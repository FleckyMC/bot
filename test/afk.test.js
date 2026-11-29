'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { BotWorker } = require('../src/botWorker');

// Fake bot that really walks: while "forward" is held x grows, while "back" is held x shrinks (4.3 blocks/s).
function walker({ blocked = false } = {}) {
  const bot = new EventEmitter();
  const held = { forward: false, back: false };
  const pos = { x: 10, y: 64, z: 5, clone() { return { ...this, distanceTo: this.distanceTo, clone: this.clone }; }, distanceTo(o) { return Math.hypot(this.x - o.x, this.y - o.y, this.z - o.z); } };
  bot.entity = { position: pos };
  bot.setControlState = (k, v) => { held[k] = v; };
  const timer = setInterval(() => {
    if (blocked) return;
    if (held.forward) pos.x += 0.0864;
    if (held.back) pos.x -= 0.0864;
  }, 20);
  bot.stop = () => clearInterval(timer);
  bot.pos = pos; bot.held = held;
  return bot;
}
function setup(opts) {
  const m = { log() {}, touch() {}, accountNames: {}, settings: {} };
  const w = new BotWorker(m, 'TestBot');
  const bot = walker(opts);
  w.bot = bot; w.spawned = true;
  return { w, bot };
}

test('afk walk: goes the chosen number of blocks forward and the same number back', async (t) => {
  const { w, bot } = setup();
  t.after(() => bot.stop());
  const start = bot.pos.x;
  const walked = await w.afkWalk({ cancelled: false }, 3);
  assert.equal(walked, 3);
  assert.ok(Math.abs(bot.pos.x - start) < 0.4, `ends where it started (off by ${bot.pos.x - start})`);
  assert.equal(bot.held.forward, false);
  assert.equal(bot.held.back, false);
});

test('afk walk: a blocked bot does not try to come back and keys are released', async (t) => {
  const { w, bot } = setup({ blocked: true });
  t.after(() => bot.stop());
  const walked = await w.afkWalk({ cancelled: false }, 2);
  assert.equal(walked, 0);
  assert.equal(bot.held.forward, false);
  assert.equal(bot.held.back, false);
});

test('afk walk: cancelling the task releases the keys immediately', async (t) => {
  const { w, bot } = setup();
  t.after(() => bot.stop());
  const token = { cancelled: false };
  const p = w.afkWalk(token, 5);
  setTimeout(() => { token.cancelled = true; }, 100);
  await p;
  assert.equal(bot.held.forward, false);
  assert.equal(bot.held.back, false);
});

test('resource pack sent after joining is answered (Mineflayer only answers during configuration)', async () => {
  const m = { log() {}, touch() {}, accountNames: {}, settings: {} };
  const w = new BotWorker(m, 'TestBot');
  const bot = new EventEmitter();
  let accepted = 0;
  bot._client = { state: 'play' };
  bot.acceptResourcePack = () => { accepted++; };
  w.bot = bot;
  w.setupResourcePack(bot);
  bot.emit('resourcePack', 'https://example.net/pack.zip', 'hash');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(accepted, 1);
  // during configuration Mineflayer already answers, so the bot must not answer twice
  bot._client.state = 'configuration';
  bot.emit('resourcePack', 'https://example.net/pack.zip', 'hash');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(accepted, 1);
});

test('a connection that never finishes is reported with its stage and ended so it can retry', async () => {
  const logs = [];
  const m = { log: (n, t, l) => logs.push(t), touch() {}, accountNames: {}, settings: {}, msa: new Map() };
  const w = new BotWorker(m, 'TestBot');
  w.connectTimeoutMs = 80;
  const bot = new EventEmitter();
  let ended = null;
  bot.end = (r) => { ended = r; };
  w.bot = bot;
  w.watchConnection(bot);
  bot.emit('connect');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(ended, 'timeout');
  assert.ok(logs.some((l) => /logging in/.test(l) && /No answer within/.test(l)), logs.join('|'));
  assert.equal(w.lastError, 'connection timeout');
});

test('waiting for the Microsoft sign-in is not treated as a stuck connection', async () => {
  const m = { log() {}, touch() {}, accountNames: {}, settings: {}, msa: new Map([['TestBot', { code: 'ABC' }]]) };
  const w = new BotWorker(m, 'TestBot');
  w.connectTimeoutMs = 60;
  const bot = new EventEmitter();
  let ended = false;
  bot.end = () => { ended = true; };
  w.bot = bot;
  w.watchConnection(bot);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(ended, false);
  clearTimeout(w.connectTimer);
});
