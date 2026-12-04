'use strict';
/**
 * Auto Sell: sells inventory items through the server's /sell menu (54 slots, confirm button in the
 * last slot). Works like the "Auto Sell" macro of a client mod, written for Mineflayer:
 *   1. send /sell and wait for the 54-slot menu,
 *   2. shift-click every sellable inventory stack into the menu,
 *   3. press the confirm button (slot 53), up to 3 times while items are still waiting,
 *   4. close the menu, count what was sold.
 * Items on the "never sell" list stay in the inventory. An item that the server refuses twice in a
 * row is skipped for 10 minutes so the bot does not loop on it.
 */

const CONFIRM_SLOT = 53;
const MENU_SLOTS = 54;
const MAX_CONFIRMS = 3;
const STRIKES_TO_SKIP = 2;
const SKIP_MS = 10 * 60 * 1000;
const COMMAND_COOLDOWN_MS = 4000;
const OPEN_TIMEOUT_MS = 10000;
const FAIL_COOLDOWN_MS = 30000;
const CHECK_EVERY_MS = 1000;

const DEFAULT_NEVER_SELL = [
  'netherite_sword', 'golden_apple', 'totem_of_undying', // same defaults as the client mod
  'pickaxe', 'fishing_rod', // the bot's own tools
];

/** Same matching rules as the client mod: full id, short name, or (without ":") part of the name. */
function neverSell(itemName, entries) {
  const id = `minecraft:${String(itemName || '').toLowerCase()}`;
  const short = id.slice(id.indexOf(':') + 1);
  for (const raw of entries || []) {
    const entry = String(raw || '').trim().toLowerCase();
    if (!entry) continue;
    if (id === entry || short === entry) return true;
    if (entry.includes(':')) continue;
    if (id.includes(entry)) return true;
  }
  return false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The sell menu is a 54-slot container: the player inventory starts at slot 54. */
function isSellMenu(win) {
  return !!win && win.inventoryStart === MENU_SLOTS;
}

function waitingItems(win) {
  const items = new Map();
  for (let i = 0; i < CONFIRM_SLOT; i++) {
    const it = win.slots[i];
    if (it) items.set(it.name, (items.get(it.name) || 0) + it.count);
  }
  return items;
}

/**
 * @param {object} bot  Mineflayer bot
 * @param {object} opts getSettings(): {enabled, neverSell[]}; canRun(): false = not now; log(text, level)
 * @returns {{stop: Function, tick: Function}}
 */
function startAutoSell(bot, opts = {}) {
  const getSettings = opts.getSettings || (() => ({}));
  const canRun = opts.canRun || (() => true);
  const log = opts.log || (() => {});
  let busy = false;
  let stopped = false;
  let lastCommandAt = 0;
  let nextAt = 0;
  let totalSold = 0;
  const strikes = new Map();
  const skipUntil = new Map();

  const sellable = (item, list, now) => {
    if (!item || neverSell(item.name, list)) return false;
    const until = skipUntil.get(item.name);
    if (until && now < until) return false;
    if (until) skipUntil.delete(item.name);
    return true;
  };

  // The 36 normal inventory slots (main inventory + hotbar), never armor or the off-hand.
  const inventoryItems = () => bot.inventory.slots.slice(9, 45).filter(Boolean);

  async function waitForMenu() {
    const deadline = Date.now() + OPEN_TIMEOUT_MS;
    while (Date.now() < deadline && !stopped) {
      if (isSellMenu(bot.currentWindow)) return bot.currentWindow;
      await sleep(100);
    }
    return null;
  }

  async function run(list) {
    const now = Date.now();
    lastCommandAt = now;
    bot.chat('/sell');
    const win = await waitForMenu();
    if (!win) {
      log('The sell menu did not open, trying again in 30s.', 'warn');
      nextAt = Date.now() + FAIL_COOLDOWN_MS;
      return;
    }
    await sleep(150);
    let moved = 0;
    for (let i = win.inventoryStart; i < win.inventoryEnd; i++) {
      const item = win.slots[i];
      if (!item || !sellable(item, list, Date.now())) continue;
      // inventoryEnd includes the 9 hotbar slots; armor and off-hand are not part of the menu window.
      await bot.clickWindow(i, 0, 1); // shift-click: moves the stack into the menu
      moved++;
      await sleep(40);
    }
    if (!moved) { try { bot.closeWindow(win); } catch { /* already closed */ } return; }
    const offered = waitingItems(win);
    let confirms = 0;
    await sleep(250);
    while (!stopped && confirms < MAX_CONFIRMS && bot.currentWindow === win && waitingItems(win).size) {
      await bot.clickWindow(CONFIRM_SLOT, 0, 0);
      confirms++;
      await sleep(confirms === 1 ? 250 : 900);
    }
    const left = bot.currentWindow === win ? waitingItems(win) : new Map();
    try { if (bot.currentWindow === win) bot.closeWindow(win); } catch { /* ignore */ }
    let sold = 0;
    for (const [name, count] of offered) {
      const remaining = left.get(name) || 0;
      sold += Math.max(0, count - remaining);
      if (remaining <= 0) { strikes.delete(name); continue; }
      const n = (strikes.get(name) || 0) + 1;
      if (n < STRIKES_TO_SKIP) { strikes.set(name, n); continue; }
      strikes.delete(name);
      skipUntil.set(name, Date.now() + SKIP_MS);
      log(`Could not sell ${name}, skipping it for 10 minutes.`, 'warn');
    }
    if (sold > 0) { totalSold += sold; log(`Sold ${sold} item${sold === 1 ? '' : 's'} (${totalSold} this session).`, 'info'); }
  }

  async function tick() {
    if (busy || stopped) return;
    const settings = getSettings() || {};
    if (!settings.enabled) return;
    const now = Date.now();
    if (now < nextAt || now - lastCommandAt < COMMAND_COOLDOWN_MS) return;
    if (!bot.entity || bot.isAlive === false || bot.currentWindow || !canRun()) return;
    const list = settings.neverSell || [];
    if (!inventoryItems().some((it) => sellable(it, list, now))) return;
    busy = true;
    try { await run(list); } catch (e) { log(`Auto Sell stopped: ${e.message}`, 'warn'); nextAt = Date.now() + FAIL_COOLDOWN_MS; try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow); } catch { /* ignore */ } }
    finally { busy = false; }
  }

  const timer = setInterval(tick, opts.intervalMs || CHECK_EVERY_MS);
  if (timer.unref) timer.unref();
  return { tick, stop() { stopped = true; clearInterval(timer); } };
}

module.exports = { startAutoSell, neverSell, isSellMenu, DEFAULT_NEVER_SELL };
