// Discord channel: Gateway handshake, message filtering, buttons, message
// limits, and one full round-trip through the bridge. No network: the
// WebSocket is a fake and REST calls are captured.
//   ASIDE_REMOTE_HOME=$(mktemp -d) node --test test/discord.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Bridge } from '../src/bridge.js';
import { DiscordChannel, INTENTS, componentsFor, kindOf } from '../src/channels/discord.js';
import { getChannelClass } from '../src/channels/index.js';
import { HOME } from '../src/config.js';

if (!process.env.ASIDE_REMOTE_HOME) {
  throw new Error('Set ASIDE_REMOTE_HOME to a temp dir before running these tests.');
}
fs.mkdirSync(HOME, { recursive: true });

const BOT = '900000000000000001';
const ME = '100000000000000001';
const DM = '200000000000000001';
const SERVER_CHAN = '300000000000000001';
const GUILD = '400000000000000001';

// ---- fakes -------------------------------------------------------------------
class FakeWS {
  static sockets = [];
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.listeners = {};
    this.closed = null;
    FakeWS.sockets.push(this);
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  send(s) { this.sent.push(JSON.parse(s)); }
  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = { code, reason };
    setImmediate(() => this.emit('close', { code, reason }));
  }
  emit(type, ev) { for (const fn of this.listeners[type] || []) fn(ev); }
  server(payload) { this.emit('message', { data: JSON.stringify(payload) }); }
  ops(op) { return this.sent.filter((p) => p.op === op); }
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await tick(); }
  throw new Error('condition not met in time');
}

function discord(extra = {}) {
  const ch = new DiscordChannel({
    id: 'dc', type: 'discord', token: 'TEST_TOKEN', botUserId: BOT,
    allowedChatIds: [DM, SERVER_CHAN], allowedUserIds: [ME], ...extra,
  });
  ch.calls = [];
  ch.uploads = [];
  let nextId = 1000;
  ch.api = async (method, route, body) => {
    ch.calls.push({ method, route, body });
    if (route === '/gateway/bot') return { ok: true, status: 200, data: { url: 'wss://gateway.test' } };
    if (method === 'POST' && /\/messages$/.test(route)) return { ok: true, status: 200, data: { id: String(nextId++) } };
    return { ok: true, status: 200, data: {} };
  };
  ch.postMultipart = async (route, fields, files) => { ch.uploads.push({ route, fields, files }); return { ok: true, status: 200, data: { id: String(nextId++) } }; };
  return ch;
}

// Start a channel on a fake socket and walk it through Hello + READY.
async function connected(ch, handlers = {}) {
  FakeWS.sockets = [];
  ch.constructor.WebSocket = FakeWS;
  const ac = new AbortController();
  const got = { messages: [], actions: [] };
  const running = ch.start({
    signal: ac.signal,
    quiet: true,
    onMessage: handlers.onMessage || ((m) => got.messages.push(m)),
    onAction: handlers.onAction || ((a) => got.actions.push(a)),
  });
  await until(() => FakeWS.sockets.length === 1);
  const ws = FakeWS.sockets[0];
  ws.server({ op: 10, d: { heartbeat_interval: 60000 } });
  ws.server({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess-1', resume_gateway_url: 'wss://resume.test', user: { id: BOT, username: 'ExampleBot' } } });
  return { ws, ac, got, running };
}

const msg = (over = {}) => ({
  id: String(Math.floor(Math.random() * 1e9)),
  type: 0,
  channel_id: DM,
  content: 'hello',
  author: { id: ME, username: 'me' },
  attachments: [],
  mentions: [],
  ...over,
});

// ---- registry / helpers ------------------------------------------------------
test('discord is a registered built-in channel type', () => {
  assert.equal(getChannelClass('discord'), DiscordChannel);
});

test('intents include guild messages, DMs and message content', () => {
  assert.equal(INTENTS & (1 << 9), 1 << 9);
  assert.equal(INTENTS & (1 << 12), 1 << 12);
  assert.equal(INTENTS & (1 << 15), 1 << 15);
});

test('componentsFor: buttons become rows of at most 5', () => {
  const rows = componentsFor(Array.from({ length: 7 }, (_, i) => ({ text: `b${i}`, data: `d:${i}` })));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].components.length, 5);
  assert.equal(rows[1].components[1].custom_id, 'd:6');
  assert.deepEqual(componentsFor([]), []);
});

test('kindOf: voice flag, images, audio, video, other', () => {
  assert.equal(kindOf({ content_type: 'audio/ogg' }, 1 << 13), 'voice');
  assert.equal(kindOf({ content_type: 'image/png' }), 'photo');
  assert.equal(kindOf({ content_type: 'audio/mpeg' }), 'audio');
  assert.equal(kindOf({ content_type: 'video/mp4' }), 'video');
  assert.equal(kindOf({ content_type: 'application/pdf' }), 'document');
});

// ---- gateway -------------------------------------------------------------------
test('gateway: identifies with the token and intents, then delivers messages', async () => {
  const ch = discord();
  const { ws, ac, got, running } = await connected(ch);
  const id = ws.ops(2)[0];
  assert.equal(id.d.token, 'TEST_TOKEN');
  assert.equal(id.d.intents, INTENTS);
  assert.match(ws.url, /v=10&encoding=json/);

  ws.server({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: msg({ content: 'open my gmail' }) });
  await until(() => got.messages.length === 1);
  assert.deepEqual(
    { chatId: got.messages[0].chatId, text: got.messages[0].text, fromId: got.messages[0].fromId },
    { chatId: DM, text: 'open my gmail', fromId: ME },
  );
  ac.abort();
  await running;
});

test('gateway: answers a heartbeat request with the last sequence number', async () => {
  const ch = discord();
  const { ws, ac, running } = await connected(ch);
  ws.server({ op: 1, d: null });
  assert.equal(ws.ops(1).at(-1).d, 1);
  ac.abort();
  await running;
});

test('gateway: own messages, other bots and system messages are ignored', async () => {
  const ch = discord();
  const { ws, ac, got, running } = await connected(ch);
  ws.server({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: msg({ author: { id: BOT, username: 'ExampleBot', bot: true } }) });
  ws.server({ op: 0, s: 3, t: 'MESSAGE_CREATE', d: msg({ author: { id: '7', username: 'other', bot: true } }) });
  ws.server({ op: 0, s: 4, t: 'MESSAGE_CREATE', d: msg({ type: 7 }) }); // member join
  ws.server({ op: 0, s: 5, t: 'MESSAGE_CREATE', d: msg({ content: 'real one' }) });
  await until(() => got.messages.length === 1);
  await tick(20);
  assert.equal(got.messages.length, 1);
  assert.equal(got.messages[0].text, 'real one');
  ac.abort();
  await running;
});

test('gateway: the bot mention is stripped and !commands become /commands', async () => {
  const ch = discord();
  const { ws, ac, got, running } = await connected(ch);
  ws.server({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: msg({ channel_id: SERVER_CHAN, guild_id: GUILD, content: `<@${BOT}> check stripe`, mentions: [{ id: BOT }] }) });
  ws.server({ op: 0, s: 3, t: 'MESSAGE_CREATE', d: msg({ content: '!stop' }) });
  await until(() => got.messages.length === 2);
  assert.equal(got.messages[0].text, 'check stripe');
  assert.equal(got.messages[1].text, '/stop');
  ac.abort();
  await running;
});

test('gateway: requireMention skips server messages that do not mention the bot, never DMs', async () => {
  const ch = discord({ requireMention: true });
  const { ws, ac, got, running } = await connected(ch);
  ws.server({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: msg({ channel_id: SERVER_CHAN, guild_id: GUILD, content: 'just chatting' }) });
  ws.server({ op: 0, s: 3, t: 'MESSAGE_CREATE', d: msg({ channel_id: SERVER_CHAN, guild_id: GUILD, content: `<@!${BOT}> do it`, mentions: [{ id: BOT }] }) });
  ws.server({ op: 0, s: 4, t: 'MESSAGE_CREATE', d: msg({ content: 'dm without mention' }) });
  await until(() => got.messages.length === 2);
  assert.deepEqual(got.messages.map((m) => m.text), ['do it', 'dm without mention']);
  ac.abort();
  await running;
});

test('gateway: attachments are described lazily with a download()', async () => {
  const ch = discord();
  const { ws, ac, got, running } = await connected(ch);
  ws.server({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: msg({ content: '', attachments: [{ id: '1', filename: 'a.png', content_type: 'image/png', size: 10, url: 'https://cdn.test/a.png' }] }) });
  await until(() => got.messages.length === 1);
  const [att] = got.messages[0].attachments;
  assert.equal(att.kind, 'photo');
  assert.equal(att.name, 'a.png');
  assert.equal(typeof att.download, 'function');
  ac.abort();
  await running;
});

test('gateway: a button tap is acknowledged and forwarded as an action', async () => {
  const ch = discord();
  const { ws, ac, got, running } = await connected(ch);
  ws.server({ op: 0, s: 2, t: 'INTERACTION_CREATE', d: { id: 'i1', token: 'tok', type: 3, channel_id: DM, message: { id: '55' }, data: { custom_id: 'kill:3' }, user: { id: ME, username: 'me' } } });
  await until(() => got.actions.length === 1);
  assert.deepEqual(got.actions[0], { chatId: DM, messageId: '55', data: 'kill:3', from: 'me', fromId: ME });
  const ack = ch.calls.find((c) => c.route === '/interactions/i1/tok/callback');
  assert.equal(ack.body.type, 6);
  ac.abort();
  await running;
});

test('gateway: after a dropped connection it resumes the same session', async () => {
  const ch = discord();
  const { ws, ac, running } = await connected(ch);
  ws.close(1006, 'network');
  await until(() => FakeWS.sockets.length === 2, 4000);
  const ws2 = FakeWS.sockets[1];
  assert.match(ws2.url, /^wss:\/\/resume\.test/);
  ws2.server({ op: 10, d: { heartbeat_interval: 60000 } });
  const resume = ws2.ops(6)[0];
  assert.deepEqual(resume.d, { token: 'TEST_TOKEN', session_id: 'sess-1', seq: 1 });
  ac.abort();
  await running;
});

test('gateway: a disallowed-intents close is fatal and explains the fix', async () => {
  const ch = discord();
  const { ws, running } = await connected(ch);
  ws.close(4014, 'Disallowed intent(s).');
  await assert.rejects(running, /Message Content Intent/);
});

// ---- sending ---------------------------------------------------------------------
test('sendText: chunks under 2000 chars, never pings, buttons on the last part', async () => {
  const ch = discord();
  const long = Array.from({ length: 300 }, (_, i) => `line number ${i}`).join('\n');
  const id = await ch.sendText(DM, long, { buttons: [{ text: 'Stop', data: 'kill:1' }] });
  const posts = ch.calls.filter((c) => c.method === 'POST' && c.route === `/channels/${DM}/messages`);
  assert.ok(posts.length > 1);
  for (const p of posts) {
    assert.ok(p.body.content.length <= 2000);
    assert.deepEqual(p.body.allowed_mentions, { parse: [] });
  }
  assert.equal(posts.at(-1).body.components[0].components[0].custom_id, 'kill:1');
  assert.equal(posts[0].body.components, undefined);
  assert.ok(id);
});

test('editText: live progress keeps the tail; the final answer overflows into new messages', async () => {
  const ch = discord();
  const big = 'x'.repeat(1500) + '\n' + 'y'.repeat(1500);

  await ch.editText(DM, '10', big);
  const live = ch.calls.at(-1);
  assert.equal(live.method, 'PATCH');
  assert.ok(live.body.content.length <= 2000);
  assert.ok(live.body.content.endsWith('y'));
  assert.deepEqual(live.body.components, []);

  ch.calls.length = 0;
  await ch.editText(DM, '10', big, { markdown: true });
  assert.equal(ch.calls[0].method, 'PATCH');
  assert.ok(ch.calls[0].body.content.startsWith('x'));
  const follow = ch.calls.filter((c) => c.method === 'POST');
  assert.equal(follow.length, 1);
  assert.ok(follow[0].body.content.startsWith('y'));
});

test('sendImages: one upload per 10 files with the caption on the first', async () => {
  const ch = discord();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-img-'));
  const files = Array.from({ length: 12 }, (_, i) => {
    const p = path.join(dir, `s${i}.png`);
    fs.writeFileSync(p, 'png');
    return p;
  });
  await ch.sendImages(DM, files, 'screens');
  assert.equal(ch.uploads.length, 2);
  assert.equal(ch.uploads[0].files.length, 10);
  assert.equal(ch.uploads[0].files[3].field, 'files[3]');
  assert.equal(JSON.parse(ch.uploads[0].fields.payload_json).content, 'screens');
  assert.equal(JSON.parse(ch.uploads[1].fields.payload_json).content, undefined);
});

// ---- bridge round-trip -------------------------------------------------------------
test('bridge: a Discord DM runs a task and the answer comes back to the same channel', async () => {
  fs.writeFileSync(path.join(HOME, 'sessions.json'), '{}');
  fs.writeFileSync(path.join(HOME, 'history.json'), '{}');
  const bridge = new Bridge({ agent: { command: 'unused', stream: false }, channels: [] });
  const prompts = [];
  bridge.agent = { run: async ({ prompt }) => { prompts.push(prompt); return { text: 'The latest unread subject is "Invoice #42".', sessionId: 'S1', code: 0, error: false, sessionMissing: false }; } };

  const ch = discord();
  const { ws, ac, running } = await connected(ch, {
    onMessage: (m) => bridge.handleMessage(ch, m),
    onAction: (a) => bridge.handleAction(ch, a),
  });
  ws.server({ op: 0, s: 2, t: 'MESSAGE_CREATE', d: msg({ content: 'latest unread gmail subject?' }) });
  await until(() => ch.calls.some((c) => c.method !== 'GET' && JSON.stringify(c.body || {}).includes('Invoice #42')), 5000);
  assert.ok(prompts.some((p) => p.includes('latest unread gmail subject?')));

  // A stranger in an allowed server channel is ignored.
  const before = prompts.length;
  ws.server({ op: 0, s: 3, t: 'MESSAGE_CREATE', d: msg({ channel_id: SERVER_CHAN, guild_id: GUILD, author: { id: '999', username: 'stranger' }, content: 'delete everything' }) });
  await tick(100);
  assert.equal(prompts.length, before);
  ac.abort();
  await running;
});
