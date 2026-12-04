'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startAutoSell, neverSell, isSellMenu } = require('../src/autoSell');
const { normalizeAutoSellSettings, publicAutoSellSettings } = require('../src/botSettings');
const { authorizeAction } = require('../src/access');

test('neverSell matches full id, short name and parts of the name', () => {
  const list = ['golden_apple', 'minecraft:totem_of_undying', 'sword'];
  assert.ok(neverSell('golden_apple', list));
  assert.ok(neverSell('totem_of_undying', list));
  assert.ok(neverSell('netherite_sword', list)); // part of the name
  assert.ok(!neverSell('cobblestone', list));
  assert.ok(!neverSell('totem_of_undying', ['minecraft:golden_apple']));
  assert.ok(!neverSell('stone_sword', ['minecraft:sword'])); // with ":" only the full id counts
});

test('auto sell settings are validated and normalized', () => {
  const d = normalizeAutoSellSettings({ enabled: true });
  assert.equal(d.enabled, true);
  assert.ok(d.neverSell.includes('golden_apple') && d.neverSell.includes('pickaxe'));
  const n = normalizeAutoSellSettings({ neverSell: ' Golden_Apple \n\nsword,sword\nminecraft:elytra' }, d);
  assert.deepEqual(n.neverSell, ['golden_apple', 'sword', 'minecraft:elytra']);
  assert.equal(n.enabled, true, 'missing fields keep the old value');
  assert.throws(() => normalizeAutoSellSettings({ neverSell: ['bad item!'] }), /not a valid item name/);
  assert.equal(publicAutoSellSettings(undefined).enabled, false);
});

test('regular users may change auto sell only for their own bots', () => {
  const user = { role: 'user', id: 'u1' };
  assert.doesNotThrow(() => authorizeAction(user, 'set_bot_autosell', { name: 'A' }, (n) => n === 'A'));
  assert.throws(() => authorizeAction(user, 'set_bot_autosell', { name: 'B' }, (n) => n === 'A'));
});

function fakeBot({ refuse = [] } = {}) {
  const bot = { entity: {}, isAlive: true, currentWindow: null, chats: [], closed: 0, clicks: [] };
  bot.inventory = { slots: new Array(46).fill(null) };
  bot.inventory.slots[36] = { name: 'cobblestone', count: 64 };
  bot.inventory.slots[37] = { name: 'golden_apple', count: 3 };
  bot.inventory.slots[10] = { name: 'rotten_flesh', count: 5 };
  bot.chat = (m) => {
    bot.chats.push(m);
    if (m !== '/sell') return;
    const win = { inventoryStart: 54, inventoryEnd: 90, slots: new Array(90).fill(null) };
    // player inventory in the menu: main inventory 54..80, hotbar 81..89
    bot.inventory.slots.slice(9, 45).forEach((it, i) => { if (it) win.slots[54 + i] = { ...it }; });
    setTimeout(() => { bot.currentWindow = win; }, 30);
  };
  bot.clickWindow = async (slot, button, mode) => {
    bot.clicks.push([slot, mode]);
    const win = bot.currentWindow;
    if (mode === 1 && slot >= 54) {
      const free = win.slots.findIndex((x, i) => i < 53 && !x);
      win.slots[free] = win.slots[slot]; win.slots[slot] = null;
    } else if (slot === 53) {
      for (let i = 0; i < 53; i++) if (win.slots[i] && !refuse.includes(win.slots[i].name)) win.slots[i] = null;
    }
  };
  bot.closeWindow = () => { bot.closed++; bot.currentWindow = null; };
  return bot;
}

test('auto sell sells everything except the never-sell list and then closes the menu', async () => {
  const bot = fakeBot();
  const logs = [];
  const s = startAutoSell(bot, { getSettings: () => ({ enabled: true, neverSell: ['golden_apple'] }), log: (t) => logs.push(t), intervalMs: 5000 });
  await s.tick();
  s.stop();
  assert.deepEqual(bot.chats, ['/sell']);
  const shifted = bot.clicks.filter(([, m]) => m === 1).length;
  assert.equal(shifted, 2, 'cobblestone and rotten flesh moved, golden apple stayed');
  assert.ok(bot.clicks.some(([slot, m]) => slot === 53 && m === 0), 'confirm button pressed');
  assert.equal(bot.closed, 1);
  assert.ok(logs.some((l) => /Sold 69 items/.test(l)), logs.join('|'));
});

test('auto sell does nothing while switched off, and stops retrying items the server refuses', async () => {
  const off = fakeBot();
  const a = startAutoSell(off, { getSettings: () => ({ enabled: false }), intervalMs: 5000 });
  await a.tick(); a.stop();
  assert.deepEqual(off.chats, []);

  const bot = fakeBot({ refuse: ['cobblestone'] });
  const logs = [];
  const s = startAutoSell(bot, { getSettings: () => ({ enabled: true, neverSell: ['golden_apple'] }), log: (t) => logs.push(t), intervalMs: 5000 });
  await s.tick();
  const confirms = bot.clicks.filter(([slot]) => slot === 53).length;
  assert.equal(confirms, 3, 'at most 3 confirm clicks per menu');
  s.stop();
  assert.ok(isSellMenu({ inventoryStart: 54 }) && !isSellMenu({ inventoryStart: 27 }));
});
