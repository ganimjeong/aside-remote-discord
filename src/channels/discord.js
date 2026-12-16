// Discord channel: a bot on the Discord Gateway (WebSocket) for incoming
// messages, the REST API for everything it sends. Like the Telegram channel it
// needs no webhook, no public URL and no hosted backend: the bridge opens an
// outbound connection and Discord pushes messages down it, so nothing runs (and
// nothing is billed) until somebody actually writes to the bot.
//
// Zero dependencies: the Gateway uses the WebSocket client built into Node 22+.
import fs from 'node:fs';
import path from 'node:path';
import { Channel } from './base.js';
import { httpsJson, httpsGetBuffer, multipartPost, sanitizeFilename, chunkText, log, sleep } from '../util.js';

const API_BASE = 'https://discord.com/api/v10';
const GATEWAY_VERSION = 10;
const USER_AGENT = 'DiscordBot (https://github.com/ganimjeong/aside-remote-discord, 0.2.0)';

// Discord's hard limits.
const MAX_CONTENT = 2000;           // characters per message
const SEND_CHUNK = 1900;            // leave room for a "…" marker
const MAX_FILES_PER_MESSAGE = 10;
const MAX_BUTTON_LABEL = 80;
const MAX_CUSTOM_ID = 100;
// Non-boosted servers accept uploads up to 10 MB; downloads of what users send
// are capped a little higher so a Nitro user's file still has a chance.
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

// Gateway intents: GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT.
// MESSAGE_CONTENT is privileged: switch it on in the Developer Portal
// (Bot -> Privileged Gateway Intents), or server messages arrive empty.
export const INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

// Bot permissions asked for by the invite link the setup wizard prints:
// View Channels, Send Messages, Send Messages in Threads, Embed Links,
// Attach Files, Read Message History.
const INVITE_PERMISSIONS = (1n << 10n) | (1n << 11n) | (1n << 38n) | (1n << 14n) | (1n << 15n) | (1n << 16n);

// Gateway opcodes.
const OP = { DISPATCH: 0, HEARTBEAT: 1, IDENTIFY: 2, RESUME: 6, RECONNECT: 7, INVALID_SESSION: 9, HELLO: 10, HEARTBEAT_ACK: 11 };
// Close codes after which reconnecting cannot help: the token or the intents
// are wrong, and only the user can fix that.
const FATAL_CLOSE = {
  4004: 'Discord rejected the bot token (4004 Authentication failed).',
  4010: 'Invalid shard (4010).',
  4011: 'This bot needs sharding (4011); it is in too many servers for a single connection.',
  4012: 'Invalid Gateway API version (4012).',
  4013: 'Invalid intents (4013).',
  4014: 'Disallowed intents (4014): open the Developer Portal -> your app -> Bot, and turn on "Message Content Intent".',
};

// Message flag set on voice messages recorded in the Discord client.
const FLAG_IS_VOICE_MESSAGE = 1 << 13;
// Component types / styles / interaction types.
const ACTION_ROW = 1;
const BUTTON = 2;
const STYLE_SECONDARY = 2;
const INTERACTION_COMPONENT = 3;
const CALLBACK_DEFERRED_UPDATE = 6;

// The channel-agnostic [{ text, data }] list becomes Discord button rows (5 per
// row, 5 rows max). Taps come back as INTERACTION_CREATE events.
export function componentsFor(buttons) {
  if (!buttons?.length) return [];
  const rows = [];
  for (let i = 0; i < buttons.length && rows.length < 5; i += 5) {
    rows.push({
      type: ACTION_ROW,
      components: buttons.slice(i, i + 5).map((b) => ({
        type: BUTTON,
        style: STYLE_SECONDARY,
        label: String(b.text || '').slice(0, MAX_BUTTON_LABEL) || '·',
        custom_id: String(b.data || '').slice(0, MAX_CUSTOM_ID),
      })),
    });
  }
  return rows;
}

// Classify a Discord attachment as one of the bridge's attachment kinds.
export function kindOf(att, msgFlags = 0) {
  const type = String(att.content_type || '').toLowerCase();
  if ((msgFlags & FLAG_IS_VOICE_MESSAGE) || att.waveform) return 'voice';
  if (type.startsWith('image/')) return 'photo';
  if (type.startsWith('audio/')) return 'audio';
  if (type.startsWith('video/')) return 'video';
  return 'document';
}

export class DiscordChannel extends Channel {
  static type = 'discord';
  static label = 'Discord';
  // Overridable so tests can drive the Gateway without a network.
  static WebSocket = globalThis.WebSocket;

  constructor(cfg) {
    super(cfg);
    this.token = cfg.token;
    this.botUserId = cfg.botUserId ? String(cfg.botUserId) : null;
    this.seq = null;
    this.sessionId = null;
    this.resumeUrl = null;
  }

  // ---------- REST ----------

  headers() {
    return { Authorization: `Bot ${this.token}`, 'User-Agent': USER_AGENT };
  }

  // One REST call with Discord's rate limits honoured: a 429 says how long to
  // wait, so wait that long and try again (a few times, then give up).
  async api(method, route, body) {
    for (let attempt = 0; ; attempt++) {
      const res = await httpsJson(`${API_BASE}${route}`, { method, body, headers: this.headers(), timeoutMs: 30000 });
      if (res.status === 429 && attempt < 3) {
        const wait = Math.ceil(Number(res.data?.retry_after || 1) * 1000) + 50;
        await sleep(Math.min(wait, 30000));
        continue;
      }
      return res;
    }
  }

  // Single seam for multipart uploads, so tests can capture what would be
  // posted without touching the network.
  postMultipart(route, fields, files) {
    return multipartPost(`${API_BASE}${route}`, { fields, files, headers: this.headers() });
  }

  // ---------- setup wizard ----------

  static async setup(io) {
    log.step('\nAdd a Discord channel');
    log.dim('  1. https://discord.com/developers/applications -> New Application.');
    log.dim('  2. Bot tab -> Reset Token -> copy it.');
    log.dim('  3. Bot tab -> Privileged Gateway Intents -> turn on "Message Content Intent".');
    const token = (await io.askRequired('  Bot token: ')).trim();

    const auth = { Authorization: `Bot ${token}`, 'User-Agent': USER_AGENT };
    const me = await httpsJson(`${API_BASE}/users/@me`, { headers: auth });
    if (!me.ok || !me.data?.id) {
      throw new Error(`Discord rejected that token: ${me.data?.message || `HTTP ${me.status}`}`);
    }
    const botName = me.data.username;
    log.ok(`  Verified bot ${botName} (${me.data.id}).`);

    const app = await httpsJson(`${API_BASE}/oauth2/applications/@me`, { headers: auth }).catch(() => null);
    const appId = app?.data?.id || me.data.id;
    log.info('\n  Invite the bot to your server with this link (open it in a browser):');
    log.info(`  https://discord.com/oauth2/authorize?client_id=${appId}&scope=bot&permissions=${INVITE_PERMISSIONS}`);
    log.dim('  Or just DM the bot: it works in direct messages without being in any server.');

    const label = (await io.ask(`\n  Label for this channel [${botName}]: `)) || botName;

    let allowedChatIds = [];
    let allowedUserIds = [];
    log.dim('\n  Restrict who can control your agent (recommended).');
    const auto = await io.confirm('  Auto-detect the channel and your user id now (you send the bot a message)?', true);
    if (auto) {
      log.info(`  DM ${botName}, or write in the server channel you want to use and mention it. Waiting...`);
      const hit = await DiscordChannel.waitForFirstMessage({ token, botUserId: me.data.id }, 120000);
      if (hit) {
        allowedChatIds.push(hit.channelId);
        allowedUserIds.push(hit.userId);
        log.ok(`  Captured channel ${hit.channelId}${hit.guildId ? ' (server channel)' : ' (DM)'} and user ${hit.username} (${hit.userId}).`);
      } else {
        log.warn('  Timed out. You can add ids manually below.');
      }
    }
    const more = await io.ask('  Additional allowed channel ids (comma-separated, blank to skip): ');
    if (more) allowedChatIds.push(...more.split(',').map((s) => s.trim()).filter(Boolean));
    allowedChatIds = [...new Set(allowedChatIds)];

    if (allowedChatIds.length === 0) {
      const open = await io.confirm('  No channel ids set: ANYONE who can message the bot can control your browser. Continue open?', false);
      if (!open) throw new Error('Setup cancelled: no authorized channels.');
    }
    const requireMention = await io.confirm('  In server channels, only react when the bot is @mentioned?', false);

    return {
      id: `discord-${botName}`.toLowerCase().replace(/[^a-z0-9_-]/g, '-'),
      type: 'discord',
      label,
      token,
      botUserId: me.data.id,
      botUsername: botName,
      allowedChatIds,
      allowedUserIds,
      requireMention,
    };
  }

  // Connect just long enough to see one human message; used by the wizard.
  static async waitForFirstMessage(cfg, timeoutMs) {
    const ch = new DiscordChannel({ id: 'setup', ...cfg });
    const ac = new AbortController();
    let found = null;
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    ch.onRawMessage = (m) => {
      if (found) return;
      found = { channelId: m.channel_id, guildId: m.guild_id || null, userId: m.author.id, username: m.author.username };
      ac.abort();
    };
    try {
      await ch.start({ onMessage: () => {}, signal: ac.signal, quiet: true });
    } finally {
      clearTimeout(timer);
    }
    return found;
  }

  // ---------- Gateway ----------

  async gatewayUrl() {
    if (this.resumeUrl && this.sessionId) return this.resumeUrl;
    const r = await this.api('GET', '/gateway/bot');
    if (r.status === 401) throw Object.assign(new Error(FATAL_CLOSE[4004]), { fatal: true });
    return r.data?.url || 'wss://gateway.discord.gg';
  }

  async start({ onMessage, onAction, signal, quiet = false }) {
    const WS = this.constructor.WebSocket;
    if (typeof WS !== 'function') {
      throw new Error('The Discord channel needs Node 22 or newer (built-in WebSocket client).');
    }
    this.handlers = { onMessage, onAction };
    let backoff = 1000;
    while (!signal.aborted) {
      let outcome;
      try {
        const base = await this.gatewayUrl();
        outcome = await this.connectOnce(WS, `${base}/?v=${GATEWAY_VERSION}&encoding=json`, signal, quiet);
      } catch (e) {
        outcome = { error: e };
      }
      if (signal.aborted) break;
      if (outcome.error?.fatal) {
        log.err(`[${this.id}] ${outcome.error.message} Stopping this channel.`);
        throw outcome.error;
      }
      if (outcome.ready) backoff = 1000; // it worked for a while: reconnect promptly
      const why = outcome.error?.message || outcome.reason || 'connection closed';
      if (!quiet) log.warn(`[${this.id}] gateway: ${why}; reconnecting in ${backoff}ms`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 60000);
    }
  }

  // One WebSocket lifetime: Hello -> Identify/Resume -> events, until it closes.
  // Resolves with { ready, reason } or { error }; never rejects.
  connectOnce(WS, url, signal, quiet) {
    return new Promise((resolve) => {
      let ws;
      try { ws = new WS(url); } catch (e) { resolve({ error: e }); return; }
      let heartbeatTimer = null;
      let acked = true;
      let ready = false;
      let settled = false;

      const send = (op, d) => { try { ws.send(JSON.stringify({ op, d })); } catch { /* closing */ } };
      const beat = () => {
        if (!acked) { try { ws.close(4000, 'heartbeat not acknowledged'); } catch {} return; }
        acked = false;
        send(OP.HEARTBEAT, this.seq);
      };
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearInterval(heartbeatTimer);
        clearTimeout(heartbeatTimer);
        signal.removeEventListener?.('abort', onAbort);
        resolve({ ready, ...result });
      };
      const onAbort = () => { try { ws.close(1000, 'shutting down'); } catch {} finish({ reason: 'aborted' }); };
      signal.addEventListener?.('abort', onAbort, { once: true });

      ws.addEventListener('message', (ev) => {
        let p;
        try { p = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch { return; }
        if (p.s != null) this.seq = p.s;
        switch (p.op) {
          case OP.HELLO: {
            const every = p.d?.heartbeat_interval || 41250;
            // First beat after a random fraction of the interval, as Discord asks.
            heartbeatTimer = setTimeout(() => { beat(); heartbeatTimer = setInterval(beat, every); }, Math.floor(every * Math.random()));
            if (this.sessionId && this.seq != null) {
              send(OP.RESUME, { token: this.token, session_id: this.sessionId, seq: this.seq });
            } else {
              send(OP.IDENTIFY, {
                token: this.token,
                intents: INTENTS,
                properties: { os: process.platform, browser: 'aside-remote', device: 'aside-remote' },
              });
            }
            break;
          }
          case OP.HEARTBEAT: beat(); break;
          case OP.HEARTBEAT_ACK: acked = true; break;
          case OP.RECONNECT: try { ws.close(4000, 'reconnect requested'); } catch {} break;
          case OP.INVALID_SESSION:
            if (!p.d) { this.sessionId = null; this.seq = null; this.resumeUrl = null; }
            try { ws.close(4000, 'invalid session'); } catch {}
            break;
          case OP.DISPATCH:
            if (p.t === 'READY') {
              ready = true;
              this.sessionId = p.d.session_id;
              this.resumeUrl = p.d.resume_gateway_url || null;
              this.botUserId = String(p.d.user?.id || this.botUserId || '');
              if (!quiet) log.ok(`[${this.id}] listening as ${p.d.user?.username || '?'} on Discord`);
            } else if (p.t === 'RESUMED') {
              ready = true;
              if (!quiet) log.info(`[${this.id}] gateway session resumed`);
            } else {
              this.dispatch(p.t, p.d);
            }
            break;
          default: break;
        }
      });
      ws.addEventListener('close', (ev) => {
        const code = ev?.code;
        if (FATAL_CLOSE[code]) {
          finish({ error: Object.assign(new Error(FATAL_CLOSE[code]), { fatal: true }) });
          return;
        }
        // 4007 (bad seq) / 4009 (session timed out): resuming is pointless.
        if (code === 4007 || code === 4009) { this.sessionId = null; this.seq = null; this.resumeUrl = null; }
        finish({ reason: `closed (${code ?? '?'}${ev?.reason ? `: ${ev.reason}` : ''})` });
      });
      ws.addEventListener('error', () => { /* a close event always follows */ });
    });
  }

  // ---------- incoming events ----------

  dispatch(type, d) {
    if (type === 'MESSAGE_CREATE') return this.handleMessage(d);
    if (type === 'INTERACTION_CREATE') return this.handleInteraction(d);
    return undefined;
  }

  // Strip our own mention; in a server channel with requireMention on, a
  // message that doesn't mention us isn't for us (null).
  textFor(msg) {
    let text = String(msg.content || '');
    const me = this.botUserId;
    const mentioned = Boolean(me) && (
      (msg.mentions || []).some((u) => String(u.id) === me) || new RegExp(`<@!?${me}>`).test(text)
    );
    if (me) text = text.replace(new RegExp(`<@!?${me}>`, 'g'), ' ');
    text = text.replace(/[ \t]+/g, ' ').replace(/^\s+|\s+$/g, '');
    if (msg.guild_id && this.cfg.requireMention === true && !mentioned) return null;
    // "!stop" works as well as "/stop": the Discord client hijacks a leading
    // slash for its own slash-command picker.
    if (/^!\w/.test(text)) text = `/${text.slice(1)}`;
    return text;
  }

  handleMessage(msg) {
    if (!msg?.author) return;
    if (this.botUserId && String(msg.author.id) === this.botUserId) return; // our own replies
    if (msg.author.bot && this.cfg.allowBots !== true) return;
    if (msg.type !== 0 && msg.type !== 19) return; // plain messages and replies only
    if (this.onRawMessage) { this.onRawMessage(msg); return; }

    const text = this.textFor(msg);
    if (text === null) return;
    const attachments = this.attachmentsOf(msg);
    if (!text && !attachments.length) return;

    // Deliberately not awaited, like the Telegram channel: a task can run for a
    // long time, and the Gateway must keep reading so /stop can arrive meanwhile.
    Promise.resolve(this.handlers?.onMessage?.({
      chatId: String(msg.channel_id),
      text,
      attachments,
      messageId: msg.id,
      from: msg.author.username || msg.author.global_name || String(msg.author.id),
      fromId: String(msg.author.id),
    })).catch((e) => log.warn(`[${this.id}] message failed: ${e.message}`));
  }

  handleInteraction(it) {
    if (it?.type !== INTERACTION_COMPONENT) return;
    // Acknowledge within 3 s, or the client shows "This interaction failed".
    this.api('POST', `/interactions/${it.id}/${it.token}/callback`, { type: CALLBACK_DEFERRED_UPDATE }).catch(() => {});
    const user = it.member?.user || it.user || {};
    if (!this.handlers?.onAction || !it.message) return;
    Promise.resolve(this.handlers.onAction({
      chatId: String(it.channel_id),
      messageId: it.message.id,
      data: it.data?.custom_id || '',
      from: user.username || String(user.id || ''),
      fromId: user.id != null ? String(user.id) : undefined,
    })).catch((e) => log.warn(`[${this.id}] button failed: ${e.message}`));
  }

  // Describe a message's files as channel-neutral attachment specs. Nothing is
  // fetched here: the bridge calls download() only after authorization.
  attachmentsOf(msg) {
    return (msg.attachments || []).map((att) => {
      const kind = kindOf(att, msg.flags || 0);
      const spec = {
        kind,
        name: att.filename || kind,
        mimeType: att.content_type || undefined,
        size: att.size,
        durationSec: att.duration_secs != null ? Math.round(att.duration_secs) : undefined,
        url: att.url,
      };
      return { ...spec, download: (dir, prefix) => this.downloadFile(spec, dir, prefix) };
    });
  }

  async downloadFile(spec, destDir, prefix = '') {
    if (spec.size && spec.size > MAX_DOWNLOAD_BYTES) throw new Error('That file is too large to fetch');
    const buf = await httpsGetBuffer(spec.url, { maxBytes: MAX_DOWNLOAD_BYTES });
    const name = sanitizeFilename(spec.name || spec.kind, spec.kind);
    fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
    const dest = path.join(destDir, prefix ? `${sanitizeFilename(prefix, 'msg')}-${name}` : name);
    fs.writeFileSync(dest, buf, { mode: 0o600 });
    return dest;
  }

  // ---------- outgoing ----------

  async sendTyping(chatId) {
    try { await this.api('POST', `/channels/${chatId}/typing`); } catch {}
  }

  // Discord renders Markdown itself, so { markdown } needs no conversion.
  // allowed_mentions stays empty: an agent reply must never ping @everyone.
  async sendText(chatId, text, { buttons } = {}) {
    const parts = chunkText(String(text || '').trim() || '…', SEND_CHUNK);
    let lastId;
    for (const [i, part] of parts.entries()) {
      const last = i === parts.length - 1;
      const r = await this.api('POST', `/channels/${chatId}/messages`, {
        content: part,
        allowed_mentions: { parse: [] },
        ...(last && buttons?.length ? { components: componentsFor(buttons) } : {}),
      });
      if (!r.ok) {
        log.warn(`[${this.id}] send failed: ${r.data?.message || `HTTP ${r.status}`}`);
        continue;
      }
      lastId = r.data?.id ?? lastId;
    }
    return lastId;
  }

  // Edit a message in place (live streaming, status updates, final answer).
  // Discord caps a message at 2000 characters. The live progress view shows the
  // newest text, so it keeps the tail; the final answer (sent with markdown)
  // keeps its beginning here and the rest follows as new messages.
  async editText(chatId, messageId, text, { markdown, buttons } = {}) {
    let body = String(text || '');
    let overflow = [];
    if (body.length > MAX_CONTENT) {
      if (markdown) {
        const parts = chunkText(body, SEND_CHUNK);
        body = parts[0];
        overflow = parts.slice(1);
      } else {
        body = `…${body.slice(-(MAX_CONTENT - 1))}`;
      }
    }
    try {
      const r = await this.api('PATCH', `/channels/${chatId}/messages/${messageId}`, {
        content: body,
        allowed_mentions: { parse: [] },
        // Editing without components keeps the old buttons; clear them unless
        // this edit brings its own (Telegram behaves the same way).
        components: overflow.length ? [] : componentsFor(buttons),
      });
      if (!r.ok) return false;
    } catch {
      return false;
    }
    if (overflow.length) await this.sendText(chatId, overflow.join('\n'), { buttons });
    return true;
  }

  async deleteMessage(chatId, messageId) {
    try {
      const r = await this.api('DELETE', `/channels/${chatId}/messages/${messageId}`);
      return r.ok;
    } catch { return false; }
  }

  async sendFiles(chatId, files, caption = '') {
    const payload = { allowed_mentions: { parse: [] }, attachments: files.map((f, i) => ({ id: i, filename: f.filename })) };
    if (caption) payload.content = caption.slice(0, MAX_CONTENT);
    const res = await this.postMultipart(`/channels/${chatId}/messages`, { payload_json: JSON.stringify(payload) },
      files.map((f, i) => ({ field: `files[${i}]`, filename: f.filename, buffer: f.buffer, contentType: f.contentType })));
    if (!res?.ok) log.warn(`[${this.id}] upload failed: ${res?.data?.message || `HTTP ${res?.status}`}`);
    return res?.ok === true;
  }

  async sendImage(chatId, filePath, caption = '') {
    if (!fs.existsSync(filePath)) return false;
    return this.sendFiles(chatId, [{ filename: path.basename(filePath), buffer: fs.readFileSync(filePath) }], caption);
  }

  // Up to 10 files share one message, which Discord shows as a gallery.
  async sendImages(chatId, filePaths, caption = '') {
    const files = filePaths.filter((p) => fs.existsSync(p));
    if (files.length === 0) return false;
    for (let i = 0; i < files.length; i += MAX_FILES_PER_MESSAGE) {
      const batch = files.slice(i, i + MAX_FILES_PER_MESSAGE)
        .map((p) => ({ filename: path.basename(p), buffer: fs.readFileSync(p) }));
      await this.sendFiles(chatId, batch, i === 0 ? caption : '');
    }
    return true;
  }

  // The spoken recap arrives as a playable audio attachment.
  async sendVoice(chatId, buffer, caption = '') {
    if (!buffer || buffer.length === 0) return false;
    return this.sendFiles(chatId, [{ filename: 'summary.mp3', buffer, contentType: 'audio/mpeg' }], caption);
  }
}
