'use strict';

// Network/auth hiccups that usually disappear on their own (Mojang/Microsoft endpoints, timeouts, resets).
function isTransientError(e) {
  const s = typeof e === 'string' ? e : `${(e && e.code) || ''} ${(e && e.message) || ''}`;
  return /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EPIPE|EHOSTUNREACH|ENETUNREACH|socketClosed|socket hang up|network socket disconnected|Failed to obtain profile|does the account own minecraft|timed out|timeout|\b(429|500|502|503|504)\b|Too Many Requests|fetch failed|read ECONN/i.test(s);
}

const path = require('path');
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const { Vec3 } = require('vec3');
const { inside } = require('./planner');
const { installPhysicsFixes } = require('./physicsFix');
const { getPhysicsPlugin } = require('./tickEndPhysics');
const { startAutoEat } = require('./autoEat');
const { extractDeathCause, buildDeathPayload, sendWebhook, publicDeathSettings } = require('./deathNotify');
const { publicReconnectSettings, publicAutoSellSettings } = require('./botSettings');
const { startAutoSell } = require('./autoSell');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TIERS = ['wooden', 'golden', 'stone', 'iron', 'diamond', 'netherite'];
const AIR = new Set(['air', 'cave_air', 'void_air']);
const LIQUIDISH = new Set(['water', 'lava', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass']);
const FLUID = new Set(['water', 'lava']);
const NEIGHBORS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
const OFFHAND_SLOT = 45;
// Player inventory window layout: 0 craft result, 1-4 craft grid, 5-8 armor, 9-35 main, 36-44 hotbar, 45 offhand.
const FIRST_ITEM_SLOT = 5;
const DROP_CLICK_DELAY_MS = 70;

function remaining(item) {
  if (!item || !item.maxDurability) return null;
  return item.maxDurability - (item.durabilityUsed || 0);
}

function tierOf(name) {
  const i = TIERS.indexOf(name.replace('_pickaxe', ''));
  return i;
}

function hasEnchants(item) {
  try { return !!item && Array.isArray(item.enchants) && item.enchants.length > 0; } catch { return false; }
}

function hasMending(item) {
  if (!item) return false;
  if (Array.isArray(item.enchants) && item.enchants.some((e) => /mending/i.test(String(e.name || e.enchant || '')))) return true;
  // Item NBT layout differs between protocol versions; inspect serialized NBT defensively.
  try { return /mending/i.test(JSON.stringify(item.nbt || null)); } catch { return false; }
}

class BotWorker {
  constructor(manager, name) {
    this.m = manager;
    this.name = name;
    this.authMethod = 'microsoft';
    this.bot = null;
    this.spawned = false;
    this.status = 'offline';
    this.detail = '';
    this.wantConnected = false;
    // Server this bot connects to (set by the dashboard per bot). Falls back to the manager-wide default.
    this.target = null;
    this.attempts = 0;
    this.lastError = null;
    this.reconnectTimer = null;
    this.region = null;
    this.job = null;
    this.jobPromise = Promise.resolve();
    this.stats = { mined: 0, bottles: 0 };
    this.dropBusy = false;
    this.lastAutomationAt = 0;
    // Nach einem Tod: Aufgabe zum Fortsetzen und Befehl, der nach dem Respawn laufen soll.
    this.resume = null;
    this.pendingDeathCommand = null;
    // Per-bot chat throttling helps avoid silent drops on servers with anti-spam limits.
    this.lastChatAt = 0;
    this.chatQueue = Promise.resolve();
    this.profile = 'idle';
    this.profileOptions = {};
    this.resetCursor();
  }

  // ---------------------------------------------------------------- Verbindung

  setStatus(status, detail = '') {
    this.status = status;
    this.detail = detail;
    this.m.touch();
  }

  connect() {
    clearTimeout(this.reconnectTimer);
    if (this.bot) return;
    const m = this.m;
    const c = this.target || m.connection;
    this.serverAddress = { host: c.host, port: c.port || 25565 };
    const version = (this.target && this.target.version) || m.version;
    this.wantConnected = true;
    this.setStatus('connecting', 'Connecting...');

    const safe = this.name.replace(/[^A-Za-z0-9_.@-]/g, '_');
    let bot;
    try {
      bot = mineflayer.createBot({
        host: c.host,
        port: c.port || 25565,
        username: this.name,
        ...(version && version !== 'auto' ? { version } : {}),
        auth: 'microsoft',
        authTitle: '00000000402b5328',
        flow: 'sisu',
        deviceType: 'Win32',
        profilesFolder: this.profileDir || path.join(m.dataDir, 'profiles', safe),
        onMsaCode: (data) => m.setMsa(this.name, data),
        viewDistance: Math.min(16, Math.max(2, Number(process.env.VIEW_DISTANCE) || 8)),
        checkTimeoutInterval: 60000,
        // Diagnose protocol/server errors instead of silently hiding them.
        hideErrors: false,
        plugins: { physics: getPhysicsPlugin() },
      });
    } catch (e) {
      m.log(this.name, `Failed to start: ${e.message}`, 'error');
      this.setStatus('error', e.message);
      return;
    }
    this.bot = bot;
    // Keep Mineflayer's normal server-authoritative player physics enabled.
    // Knockback/velocity comes from the Minecraft server; don't pin the entity in place.
    bot.physicsEnabled = true;
    // 1.21.9+: Knockback korrekt dekodieren (lpVec3) und Spieler-Kollision (Anstupsen) nachbilden.
    // Warnings, errors and the knockback evidence ("Knockback received/result") reach the activity log.
    installPhysicsFixes(bot, (msg, level) => { if (level === 'warn' || level === 'error' || /^Knockback/.test(msg)) m.log(this.name, msg, level); }, {
      enabled: () => this.m.settings.entityPush !== false,
    });
    bot.loadPlugin(pathfinder);
    this.setupDropItems(bot);
    // Auto Eat laeuft eigenstaendig (eigener Timer), unabhaengig von Aufgaben und Drop-Items.
    this.autoEat = startAutoEat(bot, {
      getSettings: () => this.m.settings,
      canRun: () => this.bot === bot && this.spawned && !['repairing', 'depositing'].includes(this.status),
      log: (text, level) => m.log(this.name, text, level),
    });
    this.autoSell = startAutoSell(bot, {
      getSettings: () => this.autoSellSettings(),
      canRun: () => this.bot === bot && this.spawned && !['repairing', 'depositing'].includes(this.status),
      log: (text, level) => m.log(this.name, text, level),
    });
    this.setupLifecycle(bot);
    // Sneaken (pro Bot einstellbar): bei jedem Physik-Tick durchsetzen, denn Wegfindung, Tod und
    // Respawn setzen alle Steuerungen (auch Sneaken) zurueck.
    bot.on('physicsTick', () => { if (this.bot === bot) this.applySneak(); });

    bot.once('spawn', () => {
      if (this.bot !== bot) return;
      clearTimeout(this.connectTimer);
      this.spawned = true;
      this.newAccountSignIn = false;
      const wasReconnect = this.attempts > 0;
      this.attempts = 0;
      if (bot.username && bot.username !== this.accountName) {
        this.accountName = bot.username;
        this.m.accountNames[this.name] = bot.username;
        this.m.save();
      }
      m.clearMsa(this.name);
      this.setupMovements();
      m.log(this.name, 'Connected and spawned', 'info');
      this.setStatus('idle', 'Ready');
      this.afterJoin(bot, wasReconnect);
    });

    bot.on('messagestr', (msg, pos) => {
      if (pos === 'game_info' || !msg) return;
      m.log(this.name, msg, 'chat');
    });

    bot.on('kicked', (reason) => {
      let text = typeof reason === 'string' ? reason : JSON.stringify(reason);
      try {
        const ChatMessage = require('prismarine-chat')(bot.registry);
        text = ChatMessage.fromNotch(reason).toString() || text;
      } catch { /* Rohtext reicht */ }
      m.log(this.name, `Kicked: ${String(text).slice(0, 300)}`, 'warn');
    });

    this.setupResourcePack(bot);
    this.watchConnection(bot);

    bot.on('error', (e) => {
      const msg = e && e.message ? e.message : String(e);
      this.lastError = msg;
      if (isTransientError(e)) m.log(this.name, `Temporary connection problem (${msg}) - retrying automatically`, 'warn');
      else m.log(this.name, `Error: ${msg}`, 'error');
    });

    bot.on('end', (reason) => {
      clearTimeout(this.connectTimer);
      if (this.bot !== bot) return;
      this.bot = null;
      this.spawned = false;
      this.resume = null;
      this.pendingDeathCommand = null;
      this.cancelJob();
      m.log(this.name, `Connection lost (${reason || 'unknown'})`, 'warn');
      if (!this.wantConnected) { this.setStatus('offline'); return; }
      this.attempts++;
      const transient = !this.lastError || isTransientError(this.lastError);
      const max = transient ? 15 : 5;
      this.lastError = null;
      if (this.attempts > max) {
        this.wantConnected = false;
        this.setStatus('error', `Connection failed after ${max} attempts. Check the server address, version, and account access.`);
        m.log(this.name, `Stopped reconnecting after ${max} failed attempts`, 'error');
        return;
      }
      const base = Math.min(120000, 5000 * 2 ** Math.min(this.attempts - 1, 5));
      const delay = Math.round(base * (0.8 + Math.random() * 0.4)) + Math.floor(Math.random() * 3000);
      this.setStatus('reconnecting', `Retrying in ${Math.round(delay / 1000)}s (attempt ${this.attempts}/${max})`);
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    });
  }

  /**
   * A connection that neither succeeds nor fails would stay on "Connecting" forever without a word in the log.
   * This logs how far it got (connected, logged in, joined) and gives up after a minute with the stage it got
   * stuck in, so the normal reconnect starts. Waiting for the user to approve the Microsoft sign-in does not count.
   */
  watchConnection(bot) {
    let stage = 'checking the server and signing in with Microsoft (no connection to the server yet)';
    bot.once('connect', () => { stage = 'logging in to the server (connected, but the server does not finish the login)'; this.m.log(this.name, 'Connected to the server, logging in…', 'info'); });
    bot.once('login', () => { stage = 'joining the world (logged in, but the world does not load)'; this.m.log(this.name, 'Logged in, joining the world…', 'info'); });
    const limit = this.connectTimeoutMs || 60000;
    const check = () => {
      if (this.bot !== bot || this.spawned) return;
      if (this.m.msa && this.m.msa.has(this.name)) { this.connectTimer = setTimeout(check, 15000); return; } // waiting for the user's Microsoft sign-in
      this.m.log(this.name, `No answer within ${Math.round(limit / 1000)} s while ${stage}. Trying again.`, 'warn');
      this.lastError = 'connection timeout';
      try { bot.end('timeout'); } catch { /* already closed */ }
    };
    clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(check, limit);
    if (this.connectTimer.unref) this.connectTimer.unref();
  }

  /**
   * Servers that require their resource pack wait for an answer and kick or hold the player without one.
   * Mineflayer answers on its own only while the server is still configuring the connection; a pack sent
   * after joining stays unanswered. The bot downloads nothing, it only reports "accepted / loaded".
   */
  setupResourcePack(bot) {
    bot.on('resourcePack', () => {
      // Mineflayer stores the pack id/hash only after emitting the event, so answer a moment later.
      setTimeout(() => {
        if (this.bot !== bot || !bot._client || bot._client.state !== 'play') return;
        try { bot.acceptResourcePack(); this.m.log(this.name, 'Server resource pack accepted', 'info'); } catch { /* nothing to answer */ }
      }, 150);
    });
  }

  disconnect() {
    this.wantConnected = false;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.connectTimer);
    this.resume = null;
    this.pendingDeathCommand = null;
    this.cancelJob();
    const bot = this.bot;
    this.bot = null;
    this.spawned = false;
    if (this.autoEat) { this.autoEat.stop(); this.autoEat = null; }
    if (this.autoSell) { this.autoSell.stop(); this.autoSell = null; }
    if (bot) { try { bot.quit(); } catch { /* egal */ } }
    this.setStatus('offline');
  }

  // ---------------------------------------------------------------- After joining the server

  reconnectSettings() {
    const s = typeof this.m.getBotSettings === 'function' ? this.m.getBotSettings(this.name) : null;
    return (s && s.reconnect) || null;
  }

  // Runs after every successful join: first the optional join/reconnect command (once the bot is
  // really inside the server), then the interrupted task continues.
  afterJoin(bot, wasReconnect) {
    const resumeTask = () => {
      if (this.bot !== bot || !this.spawned) return;
      try {
        if (this.m.mining && this.region) this.startJob();
        else if (this.profile !== 'idle') this.startProfile(this.profile, this.profileOptions || {});
      } catch (e) {
        this.m.log(this.name, `Could not resume the task: ${e && e.message ? e.message : e}`, 'warn');
      }
    };
    const cfg = this.reconnectSettings();
    const due = !!cfg && cfg.commandEnabled && !!cfg.command && (cfg.runOn === 'always' || wasReconnect);
    if (!due) { resumeTask(); return; }
    (async () => {
      this.setStatus('idle', 'Waiting to send the join command');
      await sleep((cfg.delaySec ?? 5) * 1000);
      if (this.bot !== bot || !this.spawned) return;
      try {
        await this.chat(cfg.command);
        this.m.log(this.name, `${wasReconnect ? 'Reconnect' : 'Join'} command sent: ${cfg.command}`, 'info');
      } catch (e) {
        this.m.log(this.name, `Reconnect command failed: ${e && e.message ? e.message : e}`, 'warn');
      }
      await sleep(1500); // a teleport command needs a moment before the task continues
      if (this.bot !== bot || !this.spawned) return;
      if (this.status === 'idle' && /^Waiting to send/.test(this.detail)) this.setStatus('idle', 'Ready');
      resumeTask();
    })().catch((e) => this.m.log(this.name, `Join handling: ${e && e.message ? e.message : e}`, 'warn'));
  }

  setupMovements() {
    const bot = this.bot;
    const mv = new Movements(bot);
    mv.canDig = true;
    mv.allowSprinting = true;
    // Ausserhalb des eigenen Abschnitts wird nie etwas abgebaut (auch nicht zum Wegfinden).
    // (optional erlaubt: Einstellung "Tunnel graben", z.B. wenn der Bereich unter einer Erdschicht liegt)
    mv.exclusionAreasBreak = [(block) => {
      if (this.m.settings.allowDigOutside) return 0;
      return this.region && inside(this.region, block.position.x, block.position.y, block.position.z) ? 0 : 100;
    }];
    bot.pathfinder.setMovements(mv);
    bot.pathfinder.thinkTimeout = 8000;
  }


  // Automatisches Wegwerfen konfigurierter Items (getrennt von Auto Eat).
  setupDropItems(bot) {
    bot.on('physicsTick', async () => {
      if (this.bot !== bot || !this.spawned || this.dropBusy) return;
      const now = Date.now();
      if (now - this.lastAutomationAt < 1200) return;
      this.lastAutomationAt = now;
      const settings = this.m.settings || {};
      const dropNames = new Set((settings.dropItems || []).map((x) => String(x).trim().toLowerCase().replace(/^minecraft:/, '')).filter(Boolean));
      if (!dropNames.size) return;
      const toDrop = bot.inventory.items().find((item) => dropNames.has(item.name.toLowerCase()));
      if (!toDrop) return;
      this.dropBusy = true;
      try { await bot.tossStack(toDrop); this.m.log(this.name, `Dropped configured item: ${toDrop.name}`, 'info'); }
      catch (e) { this.m.log(this.name, `Item drop failed: ${e.message}`, 'warn'); }
      finally { this.dropBusy = false; }
    });
  }

  // ---------------------------------------------------------------- Manual item drops (dashboard)

  // requests: [{ slot, name, count }]. `count` is how many items of that stack to throw ('all' = whole stack).
  // Everything is validated first, so a stale selection never drops anything by accident.
  async dropFromSlots(requests) {
    const bot = this.bot;
    if (!bot || !this.spawned) throw new Error('This bot is not connected');
    if (this.dropBusy) throw new Error('This bot is already dropping items');
    if (!Array.isArray(requests) || !requests.length) throw new Error('Select at least one item to drop');
    if (requests.length > 50) throw new Error('Too many items selected');
    const plan = [];
    const seen = new Set();
    for (const r of requests) {
      const slot = Number(r && r.slot);
      if (!Number.isInteger(slot) || slot < FIRST_ITEM_SLOT || slot > OFFHAND_SLOT) throw new Error('Invalid inventory slot');
      if (seen.has(slot)) continue;
      seen.add(slot);
      const item = bot.inventory.slots[slot];
      if (!item) throw new Error(`Slot ${slot} is empty - the inventory changed, please select again`);
      if (r.name && String(r.name) !== item.name) throw new Error(`Slot ${slot} no longer contains ${r.name}`);
      const count = r.count === undefined || r.count === null || r.count === 'all' ? item.count : Number(r.count);
      if (!Number.isInteger(count) || count < 1) throw new Error(`Invalid amount for ${item.name}`);
      if (count > item.count) throw new Error(`Cannot drop ${count}x ${item.name}: the stack only has ${item.count}`);
      plan.push({ slot, name: item.name, count });
    }
    this.dropBusy = true;
    let total = 0;
    try {
      for (const step of plan) total += await this.dropSlot(bot, step);
    } finally {
      this.dropBusy = false;
    }
    this.m.log(this.name, `Dropped ${total} item(s): ${plan.map((p) => `${p.count}x ${p.name}`).join(', ')}`, 'info');
    this.m.touch();
    return total;
  }

  // Moves (or swaps) a stack between two inventory slots, like picking it up and placing it in the inventory screen.
  async moveItem({ from, to, name }) {
    const bot = this.bot;
    if (!bot || !this.spawned) throw new Error('This bot is not connected');
    if (this.dropBusy) throw new Error('This bot is busy with another inventory action');
    const a = Number(from), b = Number(to);
    for (const s of [a, b]) if (!Number.isInteger(s) || s < FIRST_ITEM_SLOT || s > OFFHAND_SLOT) throw new Error('Invalid inventory slot');
    if (a === b) throw new Error('Pick a different slot to move the item to');
    const item = bot.inventory.slots[a];
    if (!item) throw new Error(`Slot ${a} is empty - the inventory changed, please try again`);
    if (name && String(name) !== item.name) throw new Error(`Slot ${a} no longer contains ${name}`);
    this.dropBusy = true;
    try { await bot.moveSlotItem(a, b); } finally { this.dropBusy = false; }
    this.m.touch();
  }

  // Throws items out of one inventory slot using the "drop" click (like pressing Q / Ctrl+Q over the slot).
  async dropSlot(bot, { slot, name, count }) {
    const item = bot.inventory.slots[slot];
    if (!item || item.name !== name) throw new Error(`Slot ${slot} changed while dropping`);
    const stack = item.count;
    if (count >= stack) {
      await bot.clickWindow(slot, 1, 4); // Ctrl+Q: whole stack
      await sleep(DROP_CLICK_DELAY_MS);
      return stack;
    }
    for (let i = 0; i < count; i++) {
      if (this.bot !== bot) throw new Error('Bot disconnected while dropping');
      await bot.clickWindow(slot, 0, 4); // Q: one item
      await sleep(DROP_CLICK_DELAY_MS);
    }
    return count;
  }

  // Drops every item the bot carries. Armor and the offhand are only included when asked for.
  async dropEverything({ includeEquipped = true } = {}) {
    const bot = this.bot;
    if (!bot || !this.spawned) throw new Error('This bot is not connected');
    const requests = [];
    for (let slot = FIRST_ITEM_SLOT; slot <= OFFHAND_SLOT; slot++) {
      const isEquipped = slot < 9 || slot === OFFHAND_SLOT;
      if (isEquipped && !includeEquipped) continue;
      const item = bot.inventory.slots[slot];
      if (item) requests.push({ slot, name: item.name, count: item.count });
    }
    if (!requests.length) throw new Error('The inventory is already empty');
    // dropFromSlots limits one request to 50 stacks; a full inventory with armor/offhand has up to 41.
    return this.dropFromSlots(requests);
  }

  // ---------------------------------------------------------------- Auto Sell

  autoSellSettings() {
    const s = typeof this.m.getBotSettings === 'function' ? this.m.getBotSettings(this.name) : null;
    return publicAutoSellSettings(s && s.autoSell);
  }

  // ---------------------------------------------------------------- Sneaken

  wantSneak() {
    const s = typeof this.m.getBotSettings === 'function' ? this.m.getBotSettings(this.name) : null;
    return !!(s && s.sneak);
  }

  applySneak() {
    const bot = this.bot;
    if (!bot || !this.spawned || bot.isAlive === false || typeof bot.setControlState !== 'function') return;
    const want = this.wantSneak();
    try {
      if (bot.getControlState('sneak') !== want) bot.setControlState('sneak', want);
    } catch { /* Bot ist gerade nicht bereit; der naechste Tick versucht es erneut */ }
  }

  // ---------------------------------------------------------------- Tod / Respawn

  deathSettings() {
    const s = typeof this.m.getBotSettings === 'function' ? this.m.getBotSettings(this.name) : null;
    return (s && s.death) || null;
  }

  setupLifecycle(bot) {
    const state = { lastResetAt: 0, lastForcedAt: 0, spawns: 0, chat: [], packetCause: null };
    this.lifecycle = state;
    const stamp = () => { state.lastResetAt = Date.now(); };
    bot.on('login', stamp);
    bot.on('respawn', stamp);
    bot.on('death', stamp);
    bot.on('forcedMove', () => { state.lastForcedAt = Date.now(); });
    bot.on('messagestr', (msg) => {
      state.chat.push({ t: Date.now(), text: String(msg || '') });
      if (state.chat.length > 40) state.chat.shift();
    });
    // Die Todesnachricht des Servers (wie auf dem Todesbildschirm) enthaelt die Ursache.
    if (bot._client) {
      bot._client.on('death_combat_event', (packet) => {
        try {
          const ChatMessage = require('prismarine-chat')(bot.registry);
          state.packetCause = { t: Date.now(), text: ChatMessage.fromNotch(packet.message).toString() };
        } catch { /* Ursache faellt dann auf die Chatzeile oder "unbekannt" zurueck */ }
      });
    }
    bot.on('death', () => this.onDeath(bot, state));
    // Der erste Spawn wird in connect() behandelt; jeder weitere ist ein Respawn/Dimensionswechsel.
    bot.on('spawn', () => {
      state.spawns++;
      if (state.spawns > 1) this.handleRespawn(bot, state).catch((e) => this.m.log(this.name, `Respawn handling: ${e && e.message ? e.message : e}`, 'warn'));
    });
  }

  onDeath(bot, state) {
    if (this.bot !== bot) return;
    const pos = bot.entity && bot.entity.position;
    const server = this.serverAddress ? `${this.serverAddress.host}${this.serverAddress.port && this.serverAddress.port !== 25565 ? ':' + this.serverAddress.port : ''}` : null;
    const info = {
      server,
      position: pos && Number.isFinite(pos.x) ? `${Math.floor(pos.x)} ${Math.floor(pos.y)} ${Math.floor(pos.z)}` : null,
      dimension: bot.game && bot.game.dimension ? String(bot.game.dimension).replace(/^minecraft:/, '') : null,
      task: ({ idle: 'none', mining: 'Mining', afk: 'AFK', fishing: 'Fishing', trading: 'Trading' })[this.profile] || this.profile,
    };
    this.m.log(this.name, 'Bot died', 'warn');

    // Aufgabe pausieren statt sie mit toter Spielfigur weiterlaufen zu lassen (sonst werden
    // Bloecke faelschlich als unerreichbar markiert); nach dem Respawn geht es weiter.
    if (this.profile === 'mining' && this.m.mining && this.region) this.resume = { type: 'mining' };
    else if (this.profile === 'afk' || this.profile === 'fishing') this.resume = { type: 'profile', profile: this.profile, options: { ...this.profileOptions } };
    else this.resume = null;
    this.cancelJob();
    try { bot.pathfinder.stop(); } catch { /* egal */ }
    try { bot.clearControlStates(); } catch { /* egal */ }
    this.setStatus('idle', 'Dead – waiting for respawn');

    const settings = this.deathSettings();
    this.pendingDeathCommand = settings && settings.commandEnabled && settings.command
      ? { command: settings.command, delaySec: settings.delaySec ?? 3 }
      : null;
    if (settings && settings.webhookEnabled && settings.webhookUrl) {
      // Die Todesnachricht kommt oft einen Moment nach dem Tod: kurz warten und einsammeln.
      setTimeout(() => this.sendDeathWebhook(bot, state, info, settings.webhookUrl), 1200);
    }
  }

  async sendDeathWebhook(bot, state, info, url) {
    try {
      const fresh = state.packetCause && Date.now() - state.packetCause.t < 8000;
      const cause = extractDeathCause({
        packetText: fresh ? state.packetCause.text : '',
        chatLines: state.chat,
        names: [bot.username, this.accountName],
      });
      state.packetCause = null;
      const payload = buildDeathPayload({ ...info, minecraftName: bot.username || this.accountName || this.name, cause, time: Date.now() }, url);
      await sendWebhook(url, payload);
      this.m.log(this.name, `Death webhook sent (${cause})`, 'info');
    } catch (e) {
      this.m.log(this.name, `Death webhook failed: ${e && e.message ? e.message : e}`, 'warn');
    }
  }

  // Mineflayer schaltet die Physik bei Respawn aus und erst mit der naechsten Server-Position
  // wieder an. Bleibt die aus, stuende der Bot ohne Physik (kein Knockback/Schieben) da.
  async ensurePhysics(bot, state) {
    if (state.lastForcedAt >= state.lastResetAt) return;
    const arrived = await new Promise((resolve) => {
      const done = (value) => { clearTimeout(timer); bot.removeListener('forcedMove', onMove); bot.removeListener('end', onEnd); resolve(value); };
      const onMove = () => done(true);
      const onEnd = () => done(false);
      const timer = setTimeout(() => done(false), this.physicsWaitMs ?? 6000);
      bot.on('forcedMove', onMove);
      bot.on('end', onEnd);
    });
    if (arrived || this.bot !== bot) return;
    if (typeof bot._forcePhysicsOn === 'function') {
      bot._forcePhysicsOn();
      this.m.log(this.name, 'Server sent no position after respawn – physics re-enabled manually', 'warn');
    }
  }

  async handleRespawn(bot, state) {
    if (this.bot !== bot) return;
    await this.ensurePhysics(bot, state);
    if (this.bot !== bot) return;
    bot.physicsEnabled = true;
    try { bot.clearControlStates(); } catch { /* egal */ }

    const command = this.pendingDeathCommand;
    this.pendingDeathCommand = null;
    if (command) {
      await sleep(command.delaySec * 1000);
      if (this.bot !== bot) return;
      try {
        await this.chat(command.command);
        this.m.log(this.name, `Death command sent: ${command.command}`, 'info');
      } catch (e) {
        this.m.log(this.name, `Death command failed: ${e && e.message ? e.message : e}`, 'warn');
      }
    }

    const resume = this.resume;
    this.resume = null;
    if (resume) {
      await sleep(command ? 1500 : 500); // nach einem Teleport-Befehl kurz ankommen lassen
      if (this.bot !== bot || !this.spawned) return;
      try {
        if (resume.type === 'mining') { if (this.m.mining && this.region) this.startJob(); }
        else this.startProfile(resume.profile, resume.options);
        this.m.log(this.name, 'Task resumed after respawn', 'info');
      } catch (e) {
        this.m.log(this.name, `Could not resume the task after respawn: ${e && e.message ? e.message : e}`, 'warn');
      }
    } else if (this.status === 'idle' && /^Dead/.test(this.detail)) {
      this.setStatus('idle', 'Ready');
    }
  }

  // ---------------------------------------------------------------- Job-Steuerung

  alive(token) {
    return !token.cancelled && this.bot && this.bot.entity && this.spawned;
  }

  startJob() {
    this.profile = 'mining';
    if (!this.bot || !this.spawned || !this.region) return;
    this.cancelJob();
    const token = { cancelled: false };
    this.job = token;
    const prev = this.jobPromise;
    this.jobPromise = (async () => {
      await prev.catch(() => {});
      if (token.cancelled) return;
      await this.runJob(token);
    })().catch((e) => {
      if (!token.cancelled) {
        this.m.log(this.name, `Job error: ${e.message}`, 'error');
        this.setStatus('error', e.message);
      }
    });
  }

  stopJob() {
    this.profile = 'idle';
    this.resume = null; // wer stoppt, will nach dem Respawn nichts fortsetzen
    this.cancelJob();
    const bot = this.bot;
    if (bot && this.spawned) {
      try { bot.pathfinder.stop(); } catch { /* egal */ }
      try { bot.stopDigging(); } catch { /* egal */ }
      try { bot.deactivateItem(); } catch { /* egal */ }
      try { bot.clearControlStates(); } catch { /* egal */ }
      this.setStatus('idle', 'Gestoppt');
    }
  }

  cancelJob() {
    if (this.job) this.job.cancelled = true;
    this.job = null;
  }

  fail(message) {
    this.m.log(this.name, message, 'error');
    this.setStatus('error', message);
    return false;
  }

  async goto(goal, token, timeoutMs = 30000) {
    const bot = this.bot;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { bot.pathfinder.stop(); } catch { /* egal */ }
        reject(new Error('Pathfinding timed out'));
      }, timeoutMs);
    });
    try {
      await Promise.race([bot.pathfinder.goto(goal), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  // ------------------------------------------------------------ Aufgabenprofile

  /**
   * AFK movement: walks `steps` blocks forward in the facing direction and then exactly as many back,
   * so the bot ends up where it started. Stops early when something blocks the way.
   */
  async afkWalk(token, steps) {
    const bot = this.bot;
    const start = bot.entity.position.clone();
    const dist = () => bot.entity.position.distanceTo(start);
    const run = async (control, done, maxMs) => {
      const until = Date.now() + maxMs;
      bot.setControlState(control, true);
      try {
        while (this.alive(token) && Date.now() < until && !done()) await sleep(40);
      } finally {
        try { bot.setControlState(control, false); } catch { /* bot may be gone */ }
      }
    };
    await run('forward', () => dist() >= steps - 0.15, steps * 700 + 1500);
    if (!this.alive(token)) return 0;
    const walked = dist();
    await sleep(250);
    if (walked > 0.2) await run('back', () => dist() <= 0.3, steps * 800 + 2000);
    return Math.round(walked);
  }

  startProfile(profile, options = {}) {
    if (!this.bot || !this.spawned) throw new Error(`${this.name} is not ready`);
    if (!['afk', 'fishing', 'trading'].includes(profile)) throw new Error('Unknown task profile');
    this.cancelJob();
    this.profile = profile;
    this.profileOptions = { ...options };
    const token = { cancelled: false };
    this.job = token;
    const prev = this.jobPromise;
    this.jobPromise = (async () => {
      await prev.catch(() => {});
      if (token.cancelled || !this.alive(token)) return;
      if (profile === 'afk') {
        const every = Math.round(Number(options.moveEverySeconds) || 0);
        const intervalMs = every >= 1 ? Math.min(every, 86400) * 1000 : 0; // 0 = presence only, no walking
        const label = (s) => (s % 3600 === 0 ? `${s / 3600} h` : s % 60 === 0 ? `${s / 60} min` : `${s} s`);
        this.setStatus('idle', intervalMs ? `AFK · moves every ${label(intervalMs / 1000)}` : 'AFK / presence active');
        let nextMove = Date.now() + intervalMs;
        // Keep controls released and periodically verify that the connection is alive.
        let lastLook = Date.now();
        while (this.alive(token)) {
          if (intervalMs && Date.now() >= nextMove) {
            const steps = 1 + Math.floor(Math.random() * 5); // 1 to 5 blocks forward, the same number back
            try {
              const walked = await this.afkWalk(token, steps);
              if (this.alive(token)) this.setStatus('idle', `AFK · moved ${walked} forward and back · every ${label(intervalMs / 1000)}`);
            } catch (e) { this.m.log(this.name, `AFK move failed: ${e.message}`, 'warn'); }
            nextMove = Date.now() + intervalMs;
            lastLook = Date.now();
            continue;
          }
          // Keine künstliche Flugsteuerung: Mineflayer/Serverphysik hält den Bot am Boden.
          // Gelegentlich den Blick leicht bewegen, ohne Bewegungstasten zu drücken.
          if (Date.now() - lastLook >= 15000) {
            try { await this.bot.look(this.bot.entity.yaw + (Math.random() - 0.5) * 0.35, this.bot.entity.pitch * 0.5, true); } catch { /* Blick ist optional */ }
            lastLook = Date.now();
          }
          await sleep(1000);
        }
      } else if (profile === 'fishing') {
        const bot = this.bot;
        const fishOptions = {
          threshold: Math.max(1, Math.min(64, Number(options.threshold ?? this.m.settings.fishingThreshold ?? 20) || 20)),
          useMending: options.useMending !== undefined ? !!options.useMending : this.m.settings.fishingUseMending !== false,
          deposit: options.deposit !== undefined ? !!options.deposit : this.m.settings.fishingDeposit !== false,
        };
        const findRods = () => bot.inventory.items().filter((it) => it.name === 'fishing_rod' && (remaining(it) === null || remaining(it) > 0));
        if (!findRods().length) return this.fail('No fishing rod in the inventory');
        this.setStatus('fishing', 'Fishing active · Stop ends the task');
        while (this.alive(token) && !token.cancelled) {
          let rods = findRods();
          if (!rods.length) return this.fail('No usable fishing rod left in the inventory');
          let rod = rods.find((it) => (remaining(it) ?? 999999) > fishOptions.threshold) || rods.sort((a,b) => (remaining(b) ?? 999999) - (remaining(a) ?? 999999))[0];
          const left = remaining(rod);
          if (left !== null && left <= fishOptions.threshold) {
            if (fishOptions.useMending && hasMending(rod)) {
              const repaired = await this.repairFishingRod(token, rod, fishOptions.threshold);
              if (!this.alive(token) || token.cancelled) return;
              rods = findRods();
              const updated = rods.find((it) => it.slot === rod.slot) || rod;
              if (!repaired || (remaining(updated) !== null && remaining(updated) <= fishOptions.threshold)) {
                const spare = rods.find((it) => it.slot !== rod.slot && (remaining(it) === null || remaining(it) > fishOptions.threshold));
                if (!spare) return this.fail('Rod is below the threshold; repair failed and no spare rod is available');
                rod = spare;
              } else rod = updated;
            } else {
              const spare = rods.find((it) => it.slot !== rod.slot && (remaining(it) === null || remaining(it) > fishOptions.threshold));
              if (!spare) return this.fail('Rod without Mending is below the threshold; no spare rod is available');
              rod = spare;
              this.m.log(this.name, 'Switching to a spare rod (Mending missing or disabled)', 'info');
            }
          }
          if (fishOptions.deposit && bot.inventory.emptySlotCount() <= this.m.settings.minFreeSlots) {
            if (!this.m.settings.chest) return this.fail('Inventory almost full: set a storage chest in the settings to deposit items');
            if (!(await this.dropoff(token))) return;
            if (!this.alive(token) || token.cancelled) return;
          }
          try {
            await bot.equip(rod, 'hand');
            this.setStatus('fishing', `Fishing · rod durability ${remaining(rod) ?? '∞'}`);
            await bot.fish();
            this.stats.fishCaught = (this.stats.fishCaught || 0) + 1;
            this.m.touch();
          } catch (e) {
            if (!token.cancelled) { this.m.log(this.name, `Fishing: ${e.message}`, 'warn'); await sleep(2500); }
          }
          await sleep(400);
        }
      } else if (profile === 'trading') {
        const bot = this.bot;
        const villagers = Object.values(bot.entities).filter((e) => e && e.name === 'villager' && e.position && e.position.distanceTo(bot.entity.position) < 5);
        if (!villagers.length) return this.fail('No villager found within 5 blocks');
        this.setStatus('trading', 'Villager found – opening the trade window');
        try {
          await bot.lookAt(villagers[0].position.offset(0, 1, 0), true);
          const window = await bot.openVillager(villagers[0]);
          const offers = window.trades || [];
          const tradeCount = Math.max(1, Math.min(256, Number(options.tradeCount) || 1));
          const wanted = String(options.outputItem || '').trim().toLowerCase().replace(/^minecraft:/, '');
          let tradeIndex = Number.isInteger(Number(options.tradeIndex)) && options.tradeIndex !== '' ? Number(options.tradeIndex) : -1;
          if (wanted) {
            tradeIndex = offers.findIndex((t) => {
              const output = t && (t.outputItem || t.output || t.result);
              return output && String(output.name || '').toLowerCase().replace(/^minecraft:/, '').includes(wanted);
            });
            if (tradeIndex < 0) throw new Error(`No offer found with the result "${wanted}". Offers: ${offers.map((t, i) => `${i + 1}: ${(t.outputItem && t.outputItem.name) || 'unknown'}`).join(', ') || 'none'}`);
          }
          if (tradeIndex >= 0) {
            if (tradeIndex >= offers.length) throw new Error(`Offer ${tradeIndex + 1} does not exist; found: ${offers.length}`);
            const offer = offers[tradeIndex];
            const maxUses = Number(offer && (offer.maximumNbTradeUses ?? offer.maxUses ?? offer.maximumUses));
            const used = Number(offer && (offer.nbTradeUses ?? offer.uses ?? offer.tradeUses)) || 0;
            const available = Number.isFinite(maxUses) && maxUses > 0 ? Math.max(0, maxUses - used) : tradeCount;
            const runs = Math.min(tradeCount, available || (Number.isFinite(maxUses) && maxUses > 0 ? 0 : tradeCount));
            if (runs <= 0 || offer.tradeDisabled || offer.disabled) throw new Error('This trade offer is currently sold out or disabled');
            let completed = 0;
            for (; completed < runs && this.alive(token) && !token.cancelled; completed++) {
              await window.trade(tradeIndex, 1);
              this.stats.trades = (this.stats.trades || 0) + 1;
              this.m.touch();
              await sleep(250);
            }
            this.m.log(this.name, `Automatic trading finished: offer ${tradeIndex + 1}, ${completed} trade(s)`, 'info');
            this.setStatus('trading', `Trading: ${completed}/${runs} completed`);
            try { window.close(); } catch { /* egal */ }
          } else {
            const summary = offers.map((t, i) => `${i + 1}: ${(t.outputItem && t.outputItem.name) || 'unknown'}`).join(' | ');
            this.m.log(this.name, `Trade offers: ${summary || 'no offers'}. Enter an offer number or a result item name in the dashboard.`, 'info');
            this.setStatus('trading', `Trade window open (${offers.length} offers)`);
          }
        } catch (e) { return this.fail(`Could not open trading: ${e.message}`); }
      }
    })().catch((e) => { if (!token.cancelled) this.fail(`Task: ${e.message}`); });
  }

  stopProfile() { this.profile = 'idle'; this.profileOptions = {}; this.stopJob(); }

  async repairFishingRod(token, rod, threshold) {
    const bot = this.bot;
    const before = remaining(rod);
    const bottles = () => bot.inventory.items().find((it) => it.name === 'experience_bottle');
    if (!bottles()) {
      this.m.log(this.name, 'Rod has Mending but there are no XP bottles in the inventory', 'warn');
      return false;
    }
    this.setStatus('repairing', `Repairing rod · durability ${before}`);
    try { await bot.equip(rod, 'hand'); } catch { return false; }
    let last = before;
    let noProgress = 0;
    // Begrenzte Versuche verhindern endlose XP-Flaschen-Schleifen.
    for (let i = 0; i < 6 && this.alive(token) && !token.cancelled; i++) {
      const bottle = bottles();
      if (!bottle) break;
      try {
        await bot.equip(bottle, 'off-hand');
        await bot.look(bot.entity.yaw, -Math.PI / 2, true);
        bot.activateItem(true);
        this.stats.bottles++;
        await sleep(Math.max(500, this.m.settings.throwDelayMs));
        const current = bot.inventory.items().find((it) => it.name === 'fishing_rod' && it.slot === rod.slot) || bot.heldItem;
        const now = current && current.name === 'fishing_rod' ? remaining(current) : null;
        if (now !== null && now > last) { last = now; noProgress = 0; }
        else noProgress++;
        if (now !== null && now > threshold) { await bot.equip(current, 'hand'); this.setStatus('fishing', 'Rod repaired'); return true; }
        if (noProgress >= 3) break;
      } catch (e) { this.m.log(this.name, `Rod repair: ${e.message}`, 'warn'); break; }
    }
    const updated = bot.inventory.items().find((it) => it.name === 'fishing_rod' && it.slot === rod.slot);
    if (updated) { try { await bot.equip(updated, 'hand'); } catch { /* next task reports */ } }
    return !!(updated && remaining(updated) !== null && remaining(updated) > before);
  }

  // ---------------------------------------------------------------- Hauptschleife

  async runJob(token) {
    const bot = this.bot;
    const s = this.m.settings;
    this.setStatus('mining', 'Starting...');
    const r = this.region;
    this.m.log(this.name, `Mining section ${r.minX} ${r.minY} ${r.minZ} to ${r.maxX} ${r.maxY} ${r.maxZ}`, 'info');
    let sinceCollect = 0;

    while (this.alive(token)) {
      if (!(await this.maintainTool(token))) return;
      if (!this.alive(token)) return;

      if (bot.inventory.emptySlotCount() <= s.minFreeSlots) {
        if (!s.chest) return this.fail('Inventory full - set a chest in the settings');
        if (!(await this.dropoff(token))) return;
        if (!this.alive(token)) return;
      }

      const target = this.nextTarget();
      if (!target) {
        await this.collectDrops(token).catch(() => {});
        if (this.stats.mined === 0 && this.skip.size > 0) {
          return this.fail(`${this.skip.size} blocks are unreachable - is the area under a layer? Then enable "Allow digging outside the area"`);
        }
        this.setStatus('done', 'Section finished');
        this.m.log(this.name, 'Section finished', 'info');
        this.m.workerFinished();
        return;
      }

      this.setStatus('mining', `Block ${target.x} ${target.y} ${target.z}`);
      await this.mineAt(target, token);

      if (++sinceCollect >= s.collectEvery) {
        sinceCollect = 0;
        await this.collectDrops(token).catch(() => {});
      }
    }
  }

  // ---------------------------------------------------------------- Abbau

  resetCursor() {
    this.queue = [];
    this.queueSize = 0;
    this.layerY = null;
    this.pass = 0;
    this.skip = new Set();
    this.tries = new Map();
    this.mineErrors = 0;
  }

  // Mining errors used to be swallowed silently; show the first ones (and then every 20th) so the
  // person can see why a bot "does nothing" (unreachable block, anti-cheat, wrong tool, ...).
  noteMineError(t, e) {
    this.mineErrors = (this.mineErrors || 0) + 1;
    if (this.mineErrors <= 3 || this.mineErrors % 20 === 0) {
      this.m.log(this.name, `Could not mine ${t.x} ${t.y} ${t.z}: ${e && e.message ? e.message : e} (${this.mineErrors} so far)`, 'warn');
    }
  }

  isMinable(block) {
    if (!block || AIR.has(block.name) || LIQUIDISH.has(block.name)) return false;
    if (block.diggable === false) return false;
    const p = block.position;
    if (this.skip.has(`${p.x},${p.y},${p.z}`)) return false;
    if (this.m.settings.excludedBlocks && this.m.settings.excludedBlocks.includes(block.name)) return false;
    if (this.m.settings.avoidLiquid && this.touchesFluid(p)) return false;
    return true;
  }

  touchesFluid(p) {
    for (const [dx, dy, dz] of NEIGHBORS) {
      const b = this.bot.blockAt(new Vec3(p.x + dx, p.y + dy, p.z + dz));
      if (b && FLUID.has(b.name)) return true;
    }
    return false;
  }

  buildLayer(y) {
    const r = this.region;
    const out = [];
    let flip = false;
    for (let x = r.minX; x <= r.maxX; x++) {
      const zs = [];
      for (let z = r.minZ; z <= r.maxZ; z++) zs.push(z);
      if (flip) zs.reverse();
      flip = !flip;
      for (const z of zs) {
        const b = this.bot.blockAt(new Vec3(x, y, z));
        if (!b) out.push({ x, y, z, unloaded: true });
        else if (this.isMinable(b)) out.push({ x, y, z });
      }
    }
    return out;
  }

  nextTarget() {
    const r = this.region;
    for (;;) {
      if (this.queue.length) return this.queue.shift();
      if (this.layerY === null) { this.layerY = r.maxY; this.pass = 0; }
      if (this.layerY < r.minY) return null;
      if (this.pass === 0) {
        this.queue = this.buildLayer(this.layerY);
        this.queueSize = this.queue.length;
        this.pass = 1;
        if (!this.queue.length) { this.layerY--; this.pass = 0; }
      } else {
        // Zweiter Durchlauf: Nachzuegler (z.B. gefallener Sand/Kies)
        const rest = this.buildLayer(this.layerY);
        this.layerY--;
        this.pass = 0;
        this.queue = rest;
        this.queueSize = rest.length;
      }
    }
  }

  progress() {
    const r = this.region;
    if (!r) return 0;
    if (this.layerY === null) return 0;
    const layers = r.maxY - r.minY + 1;
    if (this.layerY < r.minY) return 1;
    const doneLayers = r.maxY - this.layerY;
    const frac = this.queueSize ? 1 - this.queue.length / this.queueSize : 0;
    return Math.min(1, (doneLayers + (this.pass === 1 ? frac : 0)) / layers);
  }

  retryOrSkip(t) {
    const key = `${t.x},${t.y},${t.z}`;
    const n = (this.tries.get(key) || 0) + 1;
    this.tries.set(key, n);
    if (n >= 2) this.skip.add(key);
    else this.queue.push({ x: t.x, y: t.y, z: t.z });
  }

  async mineAt(t, token) {
    const bot = this.bot;
    try {
      let block = bot.blockAt(new Vec3(t.x, t.y, t.z));
      if (!block) {
        // Chunk nicht geladen: in die Naehe laufen
        await this.goto(new goals.GoalNearXZ(t.x, t.z, 6), token, 30000);
        block = bot.blockAt(new Vec3(t.x, t.y, t.z));
        if (!block) { this.skip.add(`${t.x},${t.y},${t.z}`); return; }
      }
      if (!this.isMinable(block)) return;

      const center = block.position.offset(0.5, 0.5, 0.5);
      if (bot.entity.position.distanceTo(center) > 4.2 || !bot.canSeeBlock(block)) {
        await this.goto(new goals.GoalLookAtBlock(block.position, bot.world, { reach: 4 }), token, 30000);
      }
      if (!this.alive(token)) return;

      block = bot.blockAt(block.position);
      if (!this.isMinable(block)) return;
      await this.equipPickaxe();
      await bot.dig(block, true);
      this.stats.mined++;
    } catch (e) {
      if (!this.alive(token)) return;
      this.noteMineError(t, e);
      this.retryOrSkip(t);
    }
  }

  async collectDrops(token) {
    const bot = this.bot;
    const r = this.region;
    if (!bot || !r) return;
    const pad = 3;
    const here = bot.entity.position;
    const drops = Object.values(bot.entities)
      .filter((e) => e && (e.name === 'item' || e.name === 'item_entity') && e.position
        && e.position.distanceTo(here) <= 8
        && e.position.x >= r.minX - pad && e.position.x <= r.maxX + 1 + pad
        && e.position.z >= r.minZ - pad && e.position.z <= r.maxZ + 1 + pad
        && e.position.y >= r.minY - pad && e.position.y <= r.maxY + 1 + pad)
      .sort((a, b) => a.position.distanceTo(here) - b.position.distanceTo(here))
      .slice(0, 10);
    for (const e of drops) {
      if (!this.alive(token)) return;
      if (!bot.entities[e.id]) continue;
      const p = e.position;
      try { await this.goto(new goals.GoalNear(p.x, p.y, p.z, 1), token, 8000); } catch { /* naechstes Item */ }
    }
  }

  // ---------------------------------------------------------------- Werkzeug & Reparatur

  findPickaxe() {
    const picks = this.bot.inventory.items().filter((i) => /_pickaxe$/.test(i.name) && (remaining(i) === null || remaining(i) > 0));
    picks.sort((a, b) => tierOf(b.name) - tierOf(a.name) || (remaining(b) || 0) - (remaining(a) || 0));
    return picks[0] || null;
  }

  findBottle() {
    return this.bot.inventory.items().find((i) => i.name === 'experience_bottle') || null;
  }

  bottleCount() {
    const bot = this.bot;
    let n = 0;
    for (const i of bot.inventory.items()) if (i.name === 'experience_bottle') n += i.count;
    const off = bot.inventory.slots[OFFHAND_SLOT];
    if (off && off.name === 'experience_bottle') n += off.count;
    return n;
  }

  async equipPickaxe() {
    const bot = this.bot;
    const best = this.findPickaxe();
    if (!best) throw new Error('No pickaxe');
    const held = bot.heldItem;
    if (held && held.slot === best.slot) return;
    await bot.equip(best, 'hand');
  }

  async maintainTool(token) {
    const pick = this.findPickaxe();
    if (!pick) return this.fail('No pickaxe in the inventory');
    const left = remaining(pick);
    if (left !== null) {
      // Bei kleinen Spitzhacken (Holz, Gold) wuerde 300 nie erreicht werden -> max. die Haelfte
      const threshold = Math.min(this.m.settings.durabilityThreshold, Math.floor(pick.maxDurability / 2));
      if (left < threshold) return this.repair(token);
    }
    try { await this.equipPickaxe(); } catch (e) { return this.fail(e.message); }
    return true;
  }

  async repair(token) {
    const bot = this.bot;
    const s = this.m.settings;
    try { bot.pathfinder.stop(); } catch { /* egal */ }
    this.setStatus('repairing', 'Repairing pickaxe');

    let lastUsed = null;
    let noProgress = 0;
    let setupTries = 0; // Fehlversuche beim Item-Wechseln, verhindert Endlosschleifen

    while (this.alive(token)) {
      // 1. Spitzhacke in der Haupthand
      let held = bot.heldItem;
      if (!held || !/_pickaxe$/.test(held.name)) {
        const pick = this.findPickaxe();
        if (!pick) return this.fail('No pickaxe in the inventory');
        if (++setupTries > 5) return this.fail('Could not equip the pickaxe');
        await bot.equip(pick, 'hand');
        await sleep(200);
        continue;
      }
      const used = held.durabilityUsed || 0;
      if (used === 0) break; // wieder voll
      this.setStatus('repairing', `Pickaxe ${remaining(held)}/${held.maxDurability}`);

      // 2. XP-Flasche in der Nebenhand (aus Hotbar oder Inventar)
      const off = bot.inventory.slots[OFFHAND_SLOT];
      if (!off || off.name !== 'experience_bottle') {
        let bottle = this.findBottle();
        if (!bottle && s.chest) {
          await this.fetchBottles(token);
          if (!this.alive(token)) return false;
          bottle = this.findBottle();
        }
        if (!bottle) return this.fail(`No XP bottles left - the pickaxe only has ${remaining(held)} durability left`);
        if (++setupTries > 5) return this.fail('Could not move an XP bottle to the offhand');
        await bot.equip(bottle, 'off-hand');
        await sleep(200);
        continue;
      }
      setupTries = 0;

      // 3. Nach unten schauen und werfen
      await bot.look(bot.entity.yaw, -Math.PI / 2, true);
      bot.activateItem(true);
      this.stats.bottles++;
      await sleep(s.throwDelayMs);

      const now = (bot.heldItem && bot.heldItem.durabilityUsed) || 0;
      if (lastUsed !== null && now >= lastUsed) {
        if (++noProgress >= 8) {
          return this.fail('Repair is not progressing - does the pickaxe have Mending?');
        }
      } else {
        noProgress = 0;
      }
      lastUsed = now;
    }

    if (!this.alive(token)) return false;
    await sleep(300);
    try { await this.equipPickaxe(); } catch (e) { return this.fail(e.message); }
    this.m.log(this.name, 'Pickaxe repaired', 'info');
    this.setStatus(this.profile === 'fishing' ? 'fishing' : 'mining', this.profile === 'fishing' ? 'Back to fishing' : 'Back to mining');
    return true;
  }

  // ---------------------------------------------------------------- Kiste

  chestBlock() {
    const c = this.m.settings.chest;
    if (!c) return null;
    const b = this.bot.blockAt(new Vec3(c.x, c.y, c.z));
    return b && /chest|barrel/.test(b.name) ? b : null;
  }

  async openChest(token) {
    const c = this.m.settings.chest;
    await this.goto(new goals.GoalNear(c.x, c.y, c.z, 3), token, 60000);
    const block = this.chestBlock();
    if (!block) throw new Error(`There is no chest at ${c.x} ${c.y} ${c.z}`);
    return this.bot.openContainer(block);
  }

  keepItem(item) {
    if (/_pickaxe$/.test(item.name) || item.name === 'experience_bottle' || item.name === 'fishing_rod') return true;
    if (this.bot.registry.foods && this.bot.registry.foods[item.type]) return true;
    return false;
  }

  async dropoff(token) {
    const bot = this.bot;
    const s = this.m.settings;
    this.setStatus('depositing', 'Taking items to the chest');
    let container;
    try {
      container = await this.openChest(token);
      for (const item of bot.inventory.items()) {
        if (this.keepItem(item)) continue;
        try { await container.deposit(item.type, null, item.count); } catch { break; }
      }
    } catch (e) {
      if (!this.alive(token)) return false;
      return this.fail(`Chest: ${e.message}`);
    } finally {
      if (container) { try { container.close(); } catch { /* egal */ } }
    }
    if (bot.inventory.emptySlotCount() <= s.minFreeSlots) return this.fail('Chest is full or there is nothing to deposit');
    this.setStatus(this.profile === 'fishing' ? 'fishing' : 'mining', this.profile === 'fishing' ? 'Back to fishing' : 'Back to mining');
    return true;
  }

  async fetchBottles(token) {
    const bot = this.bot;
    this.setStatus('repairing', 'Fetching XP bottles from the chest');
    let container;
    try {
      container = await this.openChest(token);
      let need = this.m.settings.bottleBatch;
      for (const item of container.containerItems()) {
        if (need <= 0) break;
        if (item.name !== 'experience_bottle') continue;
        const n = Math.min(item.count, need);
        try { await container.withdraw(item.type, null, n); need -= n; } catch { break; }
      }
    } catch (e) {
      if (this.alive(token)) this.m.log(this.name, `Chest: ${e.message}`, 'warn');
    } finally {
      if (container) { try { container.close(); } catch { /* egal */ } }
    }
  }

  // ---------------------------------------------------------------- Chat / Status

  chat(text) {
    const message = String(text || '').trim();
    if (!message) throw new Error('Empty message');
    if (message.length > 256) throw new Error('At most 256 characters');
    if (/[\r\n\u0000]/.test(message)) throw new Error('Only one chat line per message is allowed');
    // A queued command belongs to this connection, never to a later login.
    const bot = this.bot;
    const isReady = () => bot && this.bot === bot && this.spawned && bot.entity && bot._client.state === 'play';

    // Serialize outgoing chat per bot and leave enough time between messages.
    // Some servers silently discard rapid messages/commands as anti-spam.
    const task = this.chatQueue.catch(() => {}).then(async () => {
      if (!isReady()) {
        throw new Error(`${this.accountName || this.name} is not connected or has not spawned yet`);
      }
      const waitMs = Math.max(0, 1500 - (Date.now() - this.lastChatAt));
      if (waitMs) await sleep(waitMs);
      if (!isReady()) {
        throw new Error(`${this.accountName || this.name} was disconnected before sending`);
      }
      let cancelEcho;
      try {
        const isCommand = message.startsWith('/');
        // Ab 1.19.3 signiert der Client Chat mit dem Profilschluessel der Sitzung. Fehlt er
        // (z.B. Zertifikate nicht geladen), geht die Nachricht unsigniert raus - Server mit
        // erzwungener sicherer Chat-Signatur verwerfen sie dann.
        const signed = !!(bot._client && bot._client.profileKeys && bot._client._session);
        if (!isCommand) cancelEcho = this.watchChatEcho(bot, message);
        bot.chat(message);
        this.lastChatAt = Date.now();
        this.m.log(this.name, `Sent ${isCommand ? 'command' : 'chat message'} (${signed ? 'signed' : 'UNSIGNED'}): ${message}`, 'chat');
      } catch (e) {
        if (cancelEcho) cancelEcho();
        this.m.log(this.name, `Failed to send chat: ${e && e.stack ? e.stack : e}`, 'error');
        throw e;
      }
    });
    this.chatQueue = task;
    return task;
  }

  // Prueft, ob der Server die eigene Chat-Nachricht zurueckspielt. Kommt nichts zurueck, wurde sie
  // vermutlich verworfen/blockiert (Meldungen des Servers dazu stehen im Aktivitaetslog).
  watchChatEcho(bot, message) {
    const needle = message.toLowerCase();
    let timer = null;
    const cleanup = () => {
      clearTimeout(timer);
      bot.removeListener('messagestr', onMessage);
      bot.removeListener('end', cleanup);
    };
    const onMessage = (text) => {
      if (!String(text || '').toLowerCase().includes(needle)) return;
      cleanup();
      this.m.log(this.name, 'Server echoed the chat message (delivered)', 'info');
    };
    timer = setTimeout(() => {
      cleanup();
      this.m.log(this.name, 'No chat echo within 5 s. This alone neither confirms delivery nor blocking; check the server messages in the log.', 'warn');
    }, 5000);
    bot.on('messagestr', onMessage);
    bot.once('end', cleanup);
    return cleanup;
  }

  snapshot() {
    const bot = this.bot;
    const ready = !!(bot && this.spawned && bot.entity);
    const snap = {
      name: this.name,
      profile: this.profile,
      accountName: this.accountName || this.m.accountNames?.[this.name] || (bot && bot.username ? bot.username : null),
      authMethod: this.authMethod || this.m.connection.auth || 'microsoft',
      newAccountSignIn: !!this.newAccountSignIn,
      status: this.status,
      detail: this.detail,
      serverAddress: ready ? (this.serverAddress || null) : null,
      mined: this.stats.mined,
      fishCaught: this.stats.fishCaught || 0,
      trades: this.stats.trades || 0,
      bottlesThrown: this.stats.bottles,
      progress: this.region ? this.progress() : null,
      hasRegion: !!this.region,
      msa: this.m.msa.get(this.name) || null,
      pos: null, health: null, food: null, pickaxe: null, bottles: null, freeSlots: null, inventory: [],
      death: publicDeathSettings(this.deathSettings()),
      reconnect: publicReconnectSettings(this.reconnectSettings()),
      sneak: this.wantSneak(),
      autoSell: this.autoSellSettings(),
    };
    if (ready) {
      const p = bot.entity.position;
      snap.pos = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
      snap.health = bot.health;
      snap.food = bot.food;
      try {
        const pick = this.findPickaxe();
        if (pick) snap.pickaxe = { name: pick.name, left: remaining(pick), max: pick.maxDurability || null };
        snap.bottles = this.bottleCount();
        snap.freeSlots = bot.inventory.emptySlotCount();
        snap.inventory = bot.inventory.items()
          .filter((it) => it.slot >= FIRST_ITEM_SLOT && it.slot <= OFFHAND_SLOT)
          .map((it) => ({
            name: it.name,
            displayName: it.displayName || null,
            count: it.count,
            stackSize: it.stackSize || 64,
            slot: it.slot,
            durabilityLeft: remaining(it),
            maxDurability: it.maxDurability || null,
            mending: hasMending(it),
            enchanted: hasEnchants(it),
          }));
      } catch { /* Inventar noch nicht bereit */ }
    }
    return snap;
  }
}

module.exports = { BotWorker, isTransientError };
