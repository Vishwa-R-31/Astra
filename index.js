'use strict';
require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  EmbedBuilder, Client, Events, ActivityType, GatewayIntentBits, PermissionFlagsBits, SlashCommandBuilder,
  ChannelType, InteractionContextType, MessageFlags,
  ContainerBuilder, TextDisplayBuilder, SeparatorBuilder, SectionBuilder,
  ButtonBuilder, ButtonStyle, MediaGalleryBuilder, MediaGalleryItemBuilder,
} = require('discord.js');
const SteamUser = require('steam-user');

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */

const TOKEN = process.env.DISCORD_TOKEN;
if (!TOKEN) {
  console.error('Set DISCORD_TOKEN in .env');
  process.exit(1);
}
const DB_PATH = process.env.DATABASE_PATH || './data/astra.sqlite';
const SCAN_MS = Math.max(60, Number(process.env.CHECK_SECONDS) || 60) * 1000;
const TRACK_LIMIT = Math.max(1, Number(process.env.TRACK_LIMIT) || 50);
const POPULAR_MIN_PLAYERS = Math.max(1, Number(process.env.POPULAR_MIN_PLAYERS) || 100);  // current players for a game to count as popular
const PLAYER_CACHE_MS = 30 * 60 * 1000;
const FRESH_SECONDS = 30 * 60;          // a never-seen game whose public build changed this recently is announced
const MAX_OUTBOX_AGE = 30 * 24 * 60 * 60;    // queued alerts older than this are dropped
const { randomBytes } = require('node:crypto');
const MANUAL_CHECK_COOLDOWN = 30 * 1000;

const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (promise, ms, label) => {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/* ------------------------------------------------------------------ */
/* Database                                                            */
/* ------------------------------------------------------------------ */

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS games   (id INTEGER PRIMARY KEY, build TEXT NOT NULL, name TEXT);
  CREATE TABLE IF NOT EXISTS config  (guild TEXT PRIMARY KEY, channel TEXT, role TEXT, all_games INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS tracked (guild TEXT NOT NULL, app INTEGER NOT NULL, name TEXT, PRIMARY KEY (guild, app));
  CREATE TABLE IF NOT EXISTS meta    (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS outbox  (
    id INTEGER PRIMARY KEY, guild TEXT NOT NULL, app INTEGER NOT NULL, name TEXT,
    old TEXT, build TEXT NOT NULL, stamp INTEGER NOT NULL, UNIQUE (guild, app, build)
  );
`);

// Migration from v1: existing servers keep getting alerts; the default is now popular games (column name kept for compatibility).
if (!db.prepare('PRAGMA table_info(config)').all().some((c) => c.name === 'all_games')) {
  db.exec('ALTER TABLE config ADD COLUMN all_games INTEGER NOT NULL DEFAULT 1');
}

// Preserve v2 settings: 1 = popular, 0 = selected, 2 = all.
for (const [column, type] of [['nonce','TEXT'], ['retry_at','INTEGER NOT NULL DEFAULT 0'], ['attempts','INTEGER NOT NULL DEFAULT 0'], ['queued_at','INTEGER NOT NULL DEFAULT 0']]) {
  if (!db.prepare('PRAGMA table_info(outbox)').all().some(c => c.name === column)) db.exec(`ALTER TABLE outbox ADD COLUMN ${column} ${type}`);
}
db.prepare('UPDATE outbox SET queued_at = ? WHERE queued_at = 0').run(now());
for (const row of db.prepare('SELECT id FROM outbox WHERE nonce IS NULL').all()) db.prepare('UPDATE outbox SET nonce = ? WHERE id = ?').run(randomBytes(12).toString('hex'), row.id);
db.exec(`CREATE TABLE IF NOT EXISTS popularity_jobs (guild TEXT, app INTEGER, name TEXT, old TEXT, build TEXT, stamp INTEGER, retry_at INTEGER DEFAULT 0, PRIMARY KEY(guild,app,build));`);
db.exec(`CREATE TABLE IF NOT EXISTS popular_catalog (app INTEGER PRIMARY KEY, seen INTEGER NOT NULL);`);
const RETENTION = 30 * 86400;
const WATCH_IDS = new Set([3768760, ...(process.env.WATCH_APP_IDS || '').split(',').map(Number).filter(n => Number.isSafeInteger(n) && n > 0)]); // 007 First Light: explicit regression watch
 db.exec(`CREATE TABLE IF NOT EXISTS patch_history (app INTEGER, name TEXT, old TEXT, build TEXT, stamp INTEGER, PRIMARY KEY(app,build,stamp));
 CREATE TABLE IF NOT EXISTS sent_patches (guild TEXT, app INTEGER, build TEXT, stamp INTEGER, PRIMARY KEY(guild,app,build,stamp));`);
const rememberPopular = db.prepare('INSERT INTO popular_catalog(app,seen) VALUES (?,?) ON CONFLICT(app) DO UPDATE SET seen=excluded.seen');
const isPopular = id => WATCH_IDS.has(id) || !!db.prepare('SELECT 1 FROM popular_catalog WHERE app=? AND seen>=?').get(id,now()-RETENTION);
let lastCatalog = 0, lastBackup = 0, backupOffset = 0;
function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

db.exec('CREATE TABLE IF NOT EXISTS reconcile_apps (app INTEGER PRIMARY KEY)');
const getCursor = () => Number(db.prepare("SELECT value FROM meta WHERE key = 'cursor'").get()?.value || 0);
const setCursor = (n) => db.prepare(
  "INSERT INTO meta (key, value) VALUES ('cursor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
).run(String(n));

const CONFIG_FIELDS = new Set(['channel', 'role', 'all_games']);
function setConfig(guild, field, value) {
  if (field !== 'all_games') db.prepare('INSERT OR IGNORE INTO config (guild,all_games) VALUES (?,2)').run(guild);
  if (!CONFIG_FIELDS.has(field)) throw new Error(`Unknown config field ${field}`);
  db.prepare(
    `INSERT INTO config (guild, ${field}) VALUES (?, ?) ON CONFLICT(guild) DO UPDATE SET ${field} = excluded.${field}`,
  ).run(guild, value);
}
const getConfig = (guild) => db.prepare('SELECT * FROM config WHERE guild = ?').get(guild);
// Mode changes start a new notification window for this guild only.
if (!db.prepare('PRAGMA table_info(config)').all().some(c => c.name === 'mode_since')) {
  db.exec('ALTER TABLE config ADD COLUMN mode_since INTEGER NOT NULL DEFAULT 0');
}
function changeMode(guild, mode) {
  return tx(() => {
    if (getConfig(guild)?.all_games === mode) return 0;
    setConfig(guild, 'all_games', mode);
    db.prepare('UPDATE config SET mode_since=? WHERE guild=?').run(now(), guild);
    const pending = db.prepare('DELETE FROM outbox WHERE guild=?').run(guild).changes;
    const deferred = db.prepare('DELETE FROM popularity_jobs WHERE guild=?').run(guild).changes;
    return Number(pending) + Number(deferred);
  });
}
function patchAllowed(guild, row) {
  const cfg = getConfig(guild);
  return !!(cfg?.channel && row.stamp >= cfg.mode_since &&
    (cfg.all_games === 2 || db.prepare('SELECT 1 FROM tracked WHERE guild=? AND app=?').get(guild,row.app)
      || (cfg.all_games === 1 && isPopular(row.app))));
}
function pendingAllowed(row) {
  return !!db.prepare('SELECT 1 FROM outbox WHERE id=? AND nonce=?').get(row.id,row.nonce)
    && patchAllowed(row.guild,row);
}


/* ------------------------------------------------------------------ */
/* Steam                                                               */
/* ------------------------------------------------------------------ */

let steam;
let generation = 0, lastProgress = Date.now(), loginStarted = 0, retryDelay = 15000;
let requestTail = Promise.resolve();
const BATCH = 25;
let steamOnline = false;
let scanning = false;
let lastScan = 0;
let lastError = null;
let failedScans = 0;
let loginTimer;
const seedTried = new Set();

function requestSteam(fn, label) {
  const job = requestTail.then(async () => {
    if (!steamOnline || stopping) throw new Error('Steam offline');
    const client = steam, epoch = generation;
    try {
      const result = await withTimeout(fn(client), 45000, label);
      if (epoch !== generation) throw new Error('Steam session replaced');
      lastProgress = Date.now();
      return result;
    } catch (err) {
      if (epoch === generation) reconnect(err.message);
      throw err;
    }
  });
  requestTail = job.catch(() => {});
  return job;
}
const getChanges = since => requestSteam(c => c.getProductChanges(since), 'Steam changes');
const getInfo = ids => requestSteam(c => c.getProductInfo(ids, [], true), 'Steam product info');

/** Returns {id, name, build, updated} for a game with a public build, otherwise null. */
function readApp(id, record) {
  const data = record?.appinfo;
  if (!data || String(data.common?.type).toLowerCase() !== 'game') return null;
  const branch = data.depots?.branches?.public;
  const build = String(branch?.buildid ?? '');
  if (!/^\d+$/.test(build) || build === '0') return null;
  return {
    id: Number(id),
    name: data.common.name || `App ${id}`,
    build,
    updated: Number(branch.timeupdated) || 0,
  };
}

/** Decides whether a freshly read game counts as a patch. */
function detectPatch(game) {
  const known = db.prepare('SELECT build FROM games WHERE id = ?').get(game.id);
  if (known) return { notify: known.build !== game.build, oldBuild: known.build };
  // Never seen before: announce only if the build was pushed very recently, so first patches are not lost.
  return { notify: game.updated >= now() - FRESH_SECONDS, oldBuild: null };
}

/**
 * Stores the game's current build and, when `alert` is set, queues notifications if it changed.
 * Servers in popular mode only get it if `popular` is true; servers tracking the game always get it.
 */
function recordGame(game, alert, popular) {
  const { notify, oldBuild } = alert ? detectPatch(game) : { notify: false, oldBuild: null };
  db.prepare(
    'INSERT INTO games (id, build, name) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET build = excluded.build, name = excluded.name',
  ).run(game.id, game.build, game.name);
  if (!notify) return;
  db.prepare('INSERT OR IGNORE INTO patch_history VALUES (?,?,?,?,?)').run(game.id,game.name,oldBuild,game.build,game.updated || now());

  const guilds = db.prepare(`
    SELECT guild FROM config
    WHERE channel IS NOT NULL
      AND (all_games = 2 OR (all_games = 1 AND ?) OR EXISTS (SELECT 1 FROM tracked t WHERE t.guild = config.guild AND t.app = ?))
  `).all(popular ? 1 : 0, game.id);
  for (const g of guilds) enqueue(g.guild,{app:game.id,name:game.name,old:oldBuild,build:game.build,stamp:game.updated || now()});
  if (!popular) {
    const jobs = db.prepare('SELECT guild FROM config WHERE channel IS NOT NULL AND all_games = 1 AND mode_since <= ? AND NOT EXISTS (SELECT 1 FROM tracked WHERE guild = config.guild AND app = ?)').all(game.updated || now(),game.id);
    for (const g of jobs) db.prepare('INSERT OR IGNORE INTO popularity_jobs (guild,app,name,old,build,stamp) VALUES (?,?,?,?,?,?)').run(g.guild,game.id,game.name,oldBuild,game.build,game.updated || now());
  }
  console.log(`Patch: ${game.name} (${game.id}) ${oldBuild ?? '?'} -> ${game.build}; queued for ${guilds.length} server(s)`);
}

/* Popularity = current players right now (Steam's public player-count endpoint, no key needed). */
const playerCache = new Map();
async function playerCount(appid) {
  const hit = playerCache.get(appid);
  if (hit && Date.now() - hit.at < PLAYER_CACHE_MS) return hit.n;
  const res = await fetch(`https://api.steampowered.com/ISteamUserStats/GetNumberOfCurrentPlayers/v1/?appid=${appid}`, {
    signal: AbortSignal.timeout(8000),
    headers: { 'user-agent': 'AstraSteamTracker/3.6.2' },
  });
  let n = 0;
  if (res.ok) {
    const body = await res.json().catch(() => null);
    n = Number(body?.response?.player_count) || 0;     // apps without stats come back without a count -> 0
  } else if (res.status >= 500 || res.status === 429) {
    throw new Error(`Steam player count HTTP ${res.status}`);
  }
  if (playerCache.size > 5000) playerCache.clear();
  playerCache.set(appid, { n, at: Date.now() });
  return n;
}
const wantsPopular = () => !!db.prepare('SELECT 1 FROM config WHERE channel IS NOT NULL AND all_games = 1 LIMIT 1').get();

// Public Steam store search rankings: best effort, no SteamDB scraping.
async function refreshCatalog() {
  if (Date.now()-lastCatalog < 30*60_000) return;
  lastCatalog=Date.now();
  const sources = [
    ['most played','https://api.steampowered.com/ISteamChartsService/GetMostPlayedGames/v1/'],
    ...['topsellers','popularcomingsoon','newreleases'].map(k=>[k,`https://store.steampowered.com/search/results/?query&start=0&count=100&dynamic_data=&sort_by=_ASC&snr=1_7_7_7000_7&filter=${k}&category1=998&infinite=1&cc=us&l=english`])
  ];
  for (const [name,url] of sources) {
    try {
      const res=await fetch(url,{signal:AbortSignal.timeout(12000)});
      if(!res.ok) throw Error(`HTTP ${res.status}`);
      const body=await res.json();
      const ids=name==='most played' ? (body.response?.ranks||[]).map(r=>Number(r.appid)) : [...String(body.results_html||'').matchAll(/data-ds-appid="(\d+)"/g)].map(m=>Number(m[1]));
      const valid=[...new Set(ids.filter(n=>Number.isSafeInteger(n)&&n>0))];
      if(!valid.length) throw Error('No app IDs returned');
      tx(()=>{for(const id of valid) rememberPopular.run(id,now());});
      console.log(`Catalogue ${name}: ${valid.length} apps`);
    } catch(err) {console.warn(`Catalogue ${name}: ${err.message}`);}
  }
  db.prepare('DELETE FROM popular_catalog WHERE seen<?').run(now()-RETENTION);
  db.prepare('DELETE FROM patch_history WHERE stamp<?').run(now()-RETENTION);
  db.prepare('DELETE FROM sent_patches WHERE stamp<?').run(now()-RETENTION);
  // Re-evaluate newly eligible deferred patches immediately.
  db.prepare('UPDATE popularity_jobs SET retry_at=0 WHERE app IN (SELECT app FROM popular_catalog WHERE seen>=?)').run(now()-RETENTION);
}
function enqueue(guild,row) {
  if (!patchAllowed(guild,row)) return 0;
  if(db.prepare('SELECT 1 FROM sent_patches WHERE guild=? AND app=? AND build=? AND stamp=?').get(guild,row.app,row.build,row.stamp)) return 0;
  return Number(db.prepare('INSERT OR IGNORE INTO outbox (guild,app,name,old,build,stamp,nonce,queued_at) VALUES (?,?,?,?,?,?,?,?)').run(guild,row.app,row.name,row.old,row.build,row.stamp,randomBytes(12).toString('hex'),now()).changes);
}
// Serialized with PICS scanning to prevent stale snapshots overwriting newer builds.
async function backupScan() {
  if (Date.now()-lastBackup < 5*60_000) return;
  const ids = [...new Set([...WATCH_IDS,...db.prepare('SELECT app FROM popular_catalog WHERE seen>=? UNION SELECT app FROM tracked ORDER BY app').all(now()-RETENTION).map(r=>r.app)])];
  if (!ids.length) return;
  // Bound each pass to 1000 apps; rotate through larger catalogues.
  const start=backupOffset % ids.length;
  const batchIds=ids.slice(start,start+1000);
  for(let i=0;i<batchIds.length;i+=BATCH) {
    if(stopping || !steamOnline) return;
    const batch=batchIds.slice(i,i+BATCH);
    const {apps,unknownApps}=await getInfo(batch);
    const unknown=new Set((unknownApps||[]).map(Number));
    if(batch.some(id=>!Object.hasOwn(apps||{},id)&&!unknown.has(id))) throw new Error('Incomplete backup response');
    tx(()=>{for(const [id,record] of Object.entries(apps||{})) {
      const game=readApp(id,record);
      if(game) recordGame(game,true,isPopular(game.id));
    }});
    await sleep(250);
  }
  backupOffset=(start+batchIds.length)%ids.length;
  lastBackup=Date.now();
  console.log(`Backup build scan: ${batchIds.length} apps`);
}

/** Fetches current builds for apps without alerting (used to baseline newly tracked games). */
async function seedApps(ids) {
  const found = new Set();
  for (let i = 0; i < ids.length; i += BATCH) {
    const { apps } = await getInfo(ids.slice(i, i + BATCH));
    tx(() => {
      for (const [id, record] of Object.entries(apps || {})) {
        const game = readApp(id, record);
        if (game) { db.prepare("INSERT OR IGNORE INTO games (id,build,name) VALUES (?,?,?)").run(game.id,game.build,game.name); found.add(game.id); }
      }
    });
  }
  return found;
}

async function seedTracked() {
  const ids = db.prepare('SELECT DISTINCT app FROM tracked WHERE app NOT IN (SELECT id FROM games)')
    .all().map((r) => r.app).filter((id) => !seedTried.has(id)).slice(0, 100);
  if (!ids.length) return;
  ids.forEach((id) => seedTried.add(id));
  try {
    await seedApps(ids);
  } catch (err) {
    console.error('Seed:', err.message);
    ids.forEach((id) => seedTried.delete(id));
  }
}

/** If no server is in popular mode, only look up the apps somebody tracks. */
function filterWanted(ids) {
  const wantsAll = db.prepare('SELECT 1 FROM config WHERE channel IS NOT NULL AND all_games IN (1,2) LIMIT 1').get();
  if (wantsAll) return ids;
  const tracked = new Set(db.prepare('SELECT DISTINCT app FROM tracked').all().map((r) => r.app));
  return ids.filter((id) => tracked.has(id));
}

async function scan() {
  if (stopping || !steamOnline || scanning) return;
  scanning = true;
  try {


    const cursor = getCursor();
    const result = await getChanges(cursor);
    const current = Number(result.currentChangeNumber ?? result.currentChangenumber);
    if (!Number.isSafeInteger(current) || current < cursor) {
      throw new Error(`Invalid Steam change number ${result.currentChangeNumber} (stored cursor ${cursor})`);
    }

    const baseline = cursor === 0;
    const changed = [...new Set((result.appChanges || []).map((a) => Number(a.appid)).filter((n) => Number.isInteger(n) && n > 0))];
    const gap = !baseline && (result.forceFullUpdate || result.forceFullAppUpdate || current - cursor > 5000);
    if (gap) tx(() => {
      const add = db.prepare('INSERT OR IGNORE INTO reconcile_apps VALUES (?)');
      for (const r of db.prepare('SELECT id FROM games UNION SELECT app AS id FROM tracked UNION SELECT app AS id FROM popular_catalog').all()) add.run(r.id);
      for (const id of WATCH_IDS) add.run(id);
    });
    const ids = filterWanted(changed);
    const recovery = db.prepare('SELECT app FROM reconcile_apps ORDER BY app LIMIT 100').all().map(r=>r.app);
    if (gap) console.warn('History gap: reconciling known games; intermediate and unknown builds may be unavailable.');
    if (!baseline && !changed.length && current - cursor > 5000) {
      console.warn(`Steam change number jumped ${cursor} -> ${current} with no app list; updates in that gap were missed.`);
    }
    console.log(`Steam changes: ${changed.length} (${ids.length} relevant); cursor ${cursor} -> ${current}`);

    let failedBatches = 0;
    for (let i = 0; i < ids.length; i += BATCH) {
      if (!steamOnline || stopping) throw new Error("Steam interrupted; cursor retained");
      try {
        const batch = ids.slice(i, i + BATCH);
        const { apps, unknownApps } = await getInfo(batch);
        const unknown = new Set((unknownApps || []).map(Number));
        if (batch.some(id => !Object.hasOwn(apps || {}, id) && !unknown.has(id))) throw new Error('Incomplete Steam response');
        const games = Object.entries(apps || {}).map(([id, record]) => readApp(id, record)).filter(Boolean);
        tx(() => { for (const game of games) recordGame(game, !baseline, isPopular(game.id)); });
      } catch (err) {
        failedBatches++;
        console.error('Scan batch:', err.message);
        break;
      }
      await sleep(250);
    }

    if (failedBatches) throw new Error(`${failedBatches} batch(es) failed; cursor retained`);
    setCursor(current);
    lastScan = Date.now();
    for (let i=0;i<recovery.length;i+=BATCH) {
      if (stopping || !steamOnline) break;
      await sleep(250);
      const batch=recovery.slice(i,i+BATCH);
      const {apps,unknownApps}=await getInfo(batch);
      const unknown=new Set((unknownApps||[]).map(Number));
      if(batch.some(id=>!Object.hasOwn(apps||{},id)&&!unknown.has(id))) throw new Error('Incomplete reconciliation response');
      tx(()=>{for(const [id,record] of Object.entries(apps||{})) {const game=readApp(id,record); if(game) recordGame(game,true,isPopular(game.id));} for(const id of batch) db.prepare('DELETE FROM reconcile_apps WHERE app=?').run(id);});
    }
    await seedTracked();
    lastError = null;
  } catch (err) {
    lastError = err.message;
    console.error('Scan:', err.message);
  } finally {
    try { if (!stopping && steamOnline) { await refreshCatalog(); await backupScan(); } } catch(err) { console.error("Backup:",err.message); }
    scanning = false;
  }
}

function reconnect(reason) {
  if (stopping || loginTimer) return;
  steamOnline = false;
  lastError = String(reason);
  generation++;
  const old = steam;
  steam = null;
  if (old) { try { old.logOff(); } catch {} }
  const delay = retryDelay;
  retryDelay = Math.min(300000, retryDelay * 2);
  console.warn(`Steam reconnect in ${delay/1000}s: ${reason}`);
  loginTimer = setTimeout(() => { loginTimer = null; connectSteam(); }, delay);
}
function connectSteam() {
  if (stopping || steam) return;
  const client = new SteamUser({ enablePicsCache: false });
  steam = client;
  loginStarted = Date.now();
  client.on('loggedOn', () => {
    if (steam !== client || stopping) return;
    steamOnline = true; lastProgress = Date.now(); retryDelay = 15000;
    console.log('Steam connected'); void scan();
  });
  client.on('disconnected', (code,msg) => { if (steam === client) reconnect(msg || code); });
  client.on('error', err => { if (steam === client) reconnect(err.message); });
  try { client.logOn({anonymous:true}); } catch(err) { reconnect(err.message); }
}
setInterval(()=>{
  if(stopping || loginTimer) return;
  if(!steam) return connectSteam();
  if(!steamOnline && Date.now()-loginStarted>90000) reconnect('login timeout');
  else if(steamOnline && Date.now()-lastProgress>Math.max(180000,SCAN_MS*3)) reconnect('scanner watchdog: no Steam response');
},30000).unref();

/* ------------------------------------------------------------------ */
/* Steam store lookups (for /track)                                    */
/* ------------------------------------------------------------------ */

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(2500), headers: { 'user-agent': 'AstraSteamTracker/3.6.2' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
async function storeSearch(term) {
  const data = await fetchJson(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(term)}&l=english&cc=us`);
  return (data.items || [])
    .filter((x) => x.type === 'app' && Number.isInteger(Number(x.id)))
    .map((x) => ({ id: Number(x.id), name: String(x.name) }));
}
async function storeApp(id) {
  const data = await fetchJson(`https://store.steampowered.com/api/appdetails?appids=${id}&filters=basic`);
  const entry = data?.[id];
  return entry?.success && entry.data?.type === 'game' && entry.data?.name ? { id, name: String(entry.data.name) } : null;
}
async function resolveGame(input) {
  const text = input.trim();
  if (/^\d{1,10}$/.test(text)) {
    const id = Number(text);
    if (id <= 0) return null;
    const known = db.prepare('SELECT name FROM games WHERE id = ?').get(id);
    if (known) return { id, name: known.name };
    return storeApp(id).catch(() => null);
  }
  const results = await storeSearch(text).catch(() => []);
  return results[0] ?? null;
}

/* Banner: newer Steam apps use hashed asset paths, so the plain header.jpg URL 404s for them. */
const bannerCache = new Map();
async function imageExists(url) {
  try {
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(4000), headers: { 'user-agent': 'AstraSteamTracker/3.6.2' } });
    return res.ok && (res.headers.get('content-type') || '').startsWith('image');
  } catch {
    return false;
  }
}
async function bannerUrl(app) {
  const hit = bannerCache.get(app);
  if (hit && Date.now() < hit.until) return hit.url;
  let url = null;
  for (const candidate of [
    `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${app}/header.jpg`,
    `https://cdn.cloudflare.steamstatic.com/steam/apps/${app}/header.jpg`,
  ]) {
    if (await imageExists(candidate)) { url = candidate; break; }
  }
  if (!url) {
    // The store API returns the exact (possibly hashed) banner address.
    try {
      const data = await fetchJson(`https://store.steampowered.com/api/appdetails?appids=${app}&filters=basic`);
      const header = data?.[app]?.data?.header_image;
      if (typeof header === 'string' && header.startsWith('https://') && await imageExists(header)) url = header;
    } catch { /* no banner */ }
  }
  if (bannerCache.size >= 5000) bannerCache.delete(bannerCache.keys().next().value);
  bannerCache.set(app, { url, until: Date.now() + (url ? 24 * 3600_000 : 10 * 60_000) });
  return url;
}

/* ------------------------------------------------------------------ */
/* Discord                                                             */
/* ------------------------------------------------------------------ */

const discord = new Client({ intents: [GatewayIntentBits.Guilds] });
function updatePresence() {
  if (!discord.isReady()) return;
  try {
    discord.user.setPresence({status:'idle',activities:[{name:'Custom Status',type:ActivityType.Custom,state:'Type /help for all commands!!'}]});
    console.log('Presence submitted: Idle, Custom');
  } catch (err) { console.error('Presence submission:',err.message); }
}

const guildOnly = (b) => b
  .setContexts(InteractionContextType.Guild)
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild);

const commands = [
  new SlashCommandBuilder().setName('help').setDescription('Show all commands and their purposes').setContexts(InteractionContextType.Guild),
  guildOnly(new SlashCommandBuilder().setName('setchannel').setDescription('Set the patch notification channel')
    .addChannelOption((o) => o.setName('channel').setDescription('Text or announcement channel')
      .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true))),
  guildOnly(new SlashCommandBuilder().setName('setrole').setDescription('Set an optional role to ping (omit to clear)')
    .addRoleOption((o) => o.setName('role').setDescription('Role to mention'))),
  guildOnly(new SlashCommandBuilder().setName('track').setDescription('Choose which games to get patch alerts for')
    .addSubcommand((s) => s.setName('add').setDescription('Track a game')
      .addStringOption((o) => o.setName('game').setDescription('Game name or Steam App ID').setAutocomplete(true).setRequired(true)))
    .addSubcommand((s) => s.setName('remove').setDescription('Stop tracking a game')
      .addStringOption((o) => o.setName('game').setDescription('Tracked game').setAutocomplete(true).setRequired(true)))
    .addSubcommand((s) => s.setName('list').setDescription('List tracked games'))
    .addSubcommand(s => s.setName('mode').setDescription('Choose tracking mode').addStringOption(o => o.setName('mode').setDescription('Tracking mode').setRequired(true).addChoices({name:'All games',value:'all'},{name:'Popular games',value:'popular'},{name:'Selected games',value:'selected'})))
    .addSubcommand((s) => s.setName('popular').setDescription('Switch between popular games and tracked games only')
      .addBooleanOption((o) => o.setName('enabled').setDescription('Turn popular-games mode on or off').setRequired(true)))),
  guildOnly(new SlashCommandBuilder().setName('recover').setDescription('Recheck recent deferred patches for this server')),
  guildOnly(new SlashCommandBuilder().setName('diagnose').setDescription('Inspect a Steam app ID').addStringOption(o=>o.setName('appid').setDescription('Numeric Steam App ID').setRequired(true))),
  guildOnly(new SlashCommandBuilder().setName('status').setDescription('Show tracker status')),
  guildOnly(new SlashCommandBuilder().setName('check').setDescription('Request an immediate Steam check')),
  guildOnly(new SlashCommandBuilder().setName('test').setDescription('Send a sample patch alert to the configured channel')),
].map((c) => c.toJSON());

const commandTitles = { help: 'Astra • Command guide', recover:'Patch recovery', diagnose:'Game diagnostics', setchannel: 'Update channel', setrole: 'Notification role', status: 'Tracker status', check: 'Steam scan', test: 'Test notification', track: 'Game tracking' };
const trackTitles = { mode: 'Tracking mode', add: 'Game added', remove: 'Game removed', list: 'Tracked games', popular: 'Popular games' };
const reply = (i, content, kind = 'success') => {
  const sub = i.commandName === 'track' ? i.options.getSubcommand(false) : null;
  const title = kind === 'error' ? 'Unable to complete command' : kind === 'warning' ? 'Attention required' : (trackTitles[sub] || commandTitles[i.commandName] || 'Astra');
  const embed = new EmbedBuilder()
    .setColor(kind === 'error' ? 0xed4245 : kind === 'warning' ? 0xf0b232 : 0x7868e6)
    .setTitle(title)
    .setFooter({ text: 'Astra • Steam Patch Tracker' })
    .setTimestamp();
  if (typeof content === 'string') embed.setDescription(content.slice(0, 4096));
  else embed.addFields(content);
  const payload = { embeds: [embed], allowedMentions: { parse: [] } };
  return i.deferred || i.replied
    ? i.editReply(payload)
    : i.reply({ ...payload, flags: MessageFlags.Ephemeral });
};

let lastManualCheck = 0;

const handlers = {
  async help(i) {
    const lines = commands.flatMap(c => {
      const subs=(c.options || []).filter(o=>o.type===1);
      return subs.length ? subs.map(o=>`**/${c.name} ${o.name}** — ${o.description}`) : [`**/${c.name}** — ${c.description}`];
    });
    return reply(i, lines.join('\n') + '\n\nOnly /help is public; other commands require Manage Server.');
  },
  async recover(i) {
    const cfg=getConfig(i.guildId);
    if(!cfg?.channel) return reply(i,'Configure an update channel first.','warning');
    const n=db.prepare('UPDATE popularity_jobs SET retry_at=0 WHERE guild=?').run(i.guildId).changes;
    await reply(i,`Scheduled ${n} deferred patches for re-evaluation. Previously discarded patches cannot be reconstructed.`);
    void processPopularity().catch(console.error);
  },
  async diagnose(i) {
    const id=Number(i.options.getString('appid',true));
    if(!Number.isSafeInteger(id)||id<=0) return reply(i,'Enter a valid numeric Steam App ID.','warning');
    const game=db.prepare('SELECT * FROM games WHERE id=?').get(id);
    const jobs=db.prepare('SELECT COUNT(*) n FROM popularity_jobs WHERE guild=? AND app=?').get(i.guildId,id).n;
    const pending=db.prepare('SELECT COUNT(*) n FROM outbox WHERE guild=? AND app=?').get(i.guildId,id).n;
    return reply(i,[{name:'Game',value:game?.name||String(id)},{name:'Known build',value:game?.build||'Unknown'},{name:'Catalogue or watchlist',value:isPopular(id)?'Eligible':'Not listed'},{name:'Deferred checks',value:String(jobs)},{name:'Pending alerts',value:String(pending)}]);
  },
  async setchannel(i) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const picked = i.options.getChannel('channel', true);
    const channel = await i.guild.channels.fetch(picked.id);
    const me = await i.guild.members.fetchMe();
    const perms = channel?.permissionsFor(me);
    if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
      return reply(i, 'Astra needs View Channel and Send Messages in that channel.', 'error');
    }
    setConfig(i.guildId, 'channel', channel.id);
    const cfg = getConfig(i.guildId);
    const tracked = db.prepare('SELECT COUNT(*) AS n FROM tracked WHERE guild = ?').get(i.guildId).n;
    const hint = cfg.all_games === 2 ? '\nAll-games mode is on.' : cfg.all_games
      ? `\nAstra will post patches for popular games (${POPULAR_MIN_PLAYERS.toLocaleString('en-US')}+ players online). Use \`/track add\` to also follow specific games, or \`/track popular enabled:False\` for tracked games only.`
      : !tracked
        ? '\nNo games are tracked yet. Use `/track add` to pick games, or `/track popular enabled:True` for popular games.'
        : '';
    return reply(i, `Updates will appear in ${channel}.${hint}`);
  },

  async setrole(i) {
    const role = i.options.getRole('role');
    if (role?.id === i.guildId) return reply(i, 'Choose a role other than @everyone.', 'warning');
    setConfig(i.guildId, 'role', role?.id || null);
    return reply(i, role ? `Role configured: ${role.name}` : 'Role cleared.');
  },

  async track(i) {
    const sub = i.options.getSubcommand();

    if (sub === 'mode') {
      const mode = i.options.getString('mode',true);
      const cleared = changeMode(i.guildId, {all:2,popular:1,selected:0}[mode]);
      return reply(i, `**${mode[0].toUpperCase() + mode.slice(1)} games**\n\nYour tracking preferences have been saved. Cleared ${cleared} pending/deferred patch alerts from the previous mode. Use \`/check\` to request a scan.`);
    }
    if (sub === 'add') {
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      const count = db.prepare('SELECT COUNT(*) AS n FROM tracked WHERE guild = ?').get(i.guildId).n;
      if (count >= TRACK_LIMIT) return reply(i, `This server already tracks ${TRACK_LIMIT} games. Remove one first.`, 'warning');
      const game = await resolveGame(i.options.getString('game', true));
      if (!game) return reply(i, 'Could not find that game on Steam. Try the exact name or its App ID.', 'warning');
      if (db.prepare('SELECT COUNT(*) AS n FROM tracked WHERE guild = ?').get(i.guildId).n >= TRACK_LIMIT) return reply(i,'Tracking limit reached.');
      const added = db.prepare('INSERT OR IGNORE INTO tracked (guild, app, name) VALUES (?, ?, ?)').run(i.guildId, game.id, game.name);
      if (!added.changes) return reply(i, `**${game.name}** is already tracked.`, 'warning');

      let note = '';
      const hasBaseline = db.prepare('SELECT 1 FROM games WHERE id = ?').get(game.id);
      if (!hasBaseline && steamOnline) {
        const found = await seedApps([game.id]).catch(() => new Set());
        if (!found.has(game.id)) note = '\nSteam reports no public build for this app, so it may not be a game. Astra only alerts for games.';
      }
      const cfg = getConfig(i.guildId);
      if (!cfg?.channel) note += '\nNo channel is set yet. Use `/setchannel`.';
      return reply(i, `Now tracking **${game.name}** (${game.id}).${note}`);
    }

    if (sub === 'remove') {
      const input = i.options.getString('game', true).trim();
      const row = /^\d+$/.test(input)
        ? db.prepare('SELECT app, name FROM tracked WHERE guild = ? AND app = ?').get(i.guildId, Number(input))
        : db.prepare('SELECT app, name FROM tracked WHERE guild = ? AND lower(name) = lower(?)').get(i.guildId, input);
      if (!row) return reply(i, 'That game is not tracked. Use `/track list` to see tracked games.', 'warning');
      db.prepare('DELETE FROM tracked WHERE guild = ? AND app = ?').run(i.guildId, row.app);
      return reply(i, `Stopped tracking **${row.name}**.`);
    }

    if (sub === 'list') {
      const rows = db.prepare('SELECT app, name FROM tracked WHERE guild = ? ORDER BY name').all(i.guildId);
      const cfg = getConfig(i.guildId);
      const header = cfg?.all_games === 2 ? 'All-games mode is **on**.\n' : cfg?.all_games ? 'Popular-games mode is **on**; these games alert even when they are not popular.\n' : '';
      if (!rows.length) return reply(i, `${header}No games tracked. Use \`/track add\`.`);
      let text = `${header}Tracking ${rows.length}:\n${rows.map((r) => `• ${r.name} (${r.app})`).join('\n')}`;
      if (text.length > 1900) text = `${text.slice(0, 1890)}\n…`;
      return reply(i, text);
    }

    if (sub === 'popular') {
      const enabled = i.options.getBoolean('enabled', true);
      const cleared = changeMode(i.guildId, enabled ? 1 : 0);
      return reply(i, enabled
        ? `Popular-games mode on: patches for games with ${POPULAR_MIN_PLAYERS.toLocaleString('en-US')}+ players online are posted, plus any game you track. Cleared ${cleared} old pending/deferred alerts.`
        : `Popular-games mode off. Only tracked games will alert. Cleared ${cleared} old pending/deferred alerts. Add some with /track add.`);
    }
  },

  async status(i) {
    const cfg = getConfig(i.guildId);
    const tracked = db.prepare('SELECT COUNT(*) AS n FROM tracked WHERE guild = ?').get(i.guildId).n;
    const count = (sql, ...args) => db.prepare(sql).get(...args).n.toLocaleString('en-US');
    const time = ms => ms ? `<t:${Math.floor(ms / 1000)}:R>` : 'Not yet';
    const fields = [
      { name: 'Steam connection', value: steamOnline ? '🟢 Connected' : '🔴 Offline', inline: true },
      { name: 'Scanner', value: scanning ? '🟡 Running' : 'Idle', inline: true },
      { name: 'Polling interval', value: `${SCAN_MS / 1000} seconds`, inline: true },
      { name: 'Update channel', value: cfg?.channel ? `<#${cfg.channel}>` : 'Not set', inline: true },
      { name: 'Notification role', value: cfg?.role ? `<@&${cfg.role}>` : 'None', inline: true },
      { name: 'Tracking mode', value: cfg?.all_games === 2 ? 'All games' : cfg?.all_games ? `Popular games (${POPULAR_MIN_PLAYERS.toLocaleString('en-US')}+ players or catalogue)` : 'Selected games', inline: true },
      { name: 'Known games', value: count('SELECT COUNT(*) AS n FROM games'), inline: true },
      { name: 'Manually tracked', value: String(tracked), inline: true },
      { name: 'Pending alerts (server)', value: count('SELECT COUNT(*) AS n FROM outbox WHERE guild=?', i.guildId), inline: true },
      { name: 'Popular catalogue', value: count('SELECT COUNT(*) AS n FROM popular_catalog WHERE seen>=?', now()-RETENTION), inline: true },
      { name: 'Watchlist IDs', value: String(WATCH_IDS.size), inline: true },
      { name: 'Pending popularity checks (server)', value: count('SELECT COUNT(*) AS n FROM popularity_jobs WHERE guild=?', i.guildId), inline: true },
      { name: 'Recovery apps remaining', value: String(db.prepare('SELECT COUNT(*) AS n FROM reconcile_apps').get().n), inline: true },
      { name: 'Last Steam scan', value: time(lastScan), inline: true },
      { name: 'Last backup scan', value: time(lastBackup), inline: true },
    ];
    if (lastError) fields.push({ name: 'Last error', value: String(lastError).slice(0, 1024) });
    return reply(i, fields, steamOnline && !lastError ? 'success' : 'warning');
  },

  async test(i) {
    const cfg = getConfig(i.guildId);
    if (!cfg?.channel) return reply(i, 'No channel is set. Run `/setchannel` first.', 'warning');
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const sample = { app: 730, name: 'Sample Game (test alert)', old: '26797085', build: '27154886', stamp: now() };
    try {
      const channel = await discord.channels.fetch(cfg.channel);
      await channel.send({
        flags: MessageFlags.IsComponentsV2,
        components: [notification(sample, cfg.role, await bannerUrl(sample.app))],
        allowedMentions: { parse: [], roles: cfg.role ? [cfg.role] : [] },
      });
      return reply(i, `Test alert sent to <#${cfg.channel}>.`);
    } catch (err) {
      return reply(i, `Could not post in <#${cfg.channel}>: ${err.message}`, 'error');
    }
  },

  async check(i) {
    if (!steamOnline) return reply(i, 'Steam is offline right now.', 'warning');
    if (scanning) return reply(i, 'A scan is already running.', 'warning');
    if (Date.now() - lastManualCheck < MANUAL_CHECK_COOLDOWN) return reply(i, 'Please wait a little before checking again.', 'warning');
    lastManualCheck = Date.now();
    await reply(i, 'Scan requested.');
    void scan();
  },
};

async function handleAutocomplete(i) {
  if (i.commandName !== 'track') return;
  const sub = i.options.getSubcommand();
  const focused = String(i.options.getFocused() || '').trim();
  let choices = [];
  try {
    if (sub === 'add') {
      if (/^\d+$/.test(focused)) {
        choices = [{ name: `App ID ${focused}`, value: focused }];
      } else if (focused.length >= 2) {
        choices = (await storeSearch(focused)).map((g) => ({ name: `${g.name} (${g.id})`.slice(0, 100), value: String(g.id) }));
      }
    } else if (sub === 'remove') {
      const rows = db.prepare('SELECT app, name FROM tracked WHERE guild = ? ORDER BY name').all(i.guildId);
      choices = rows
        .filter((r) => !focused || r.name.toLowerCase().includes(focused.toLowerCase()) || String(r.app).startsWith(focused))
        .map((r) => ({ name: `${r.name} (${r.app})`.slice(0, 100), value: String(r.app) }));
    }
  } catch { /* respond with whatever we have */ }
  await i.respond(choices.slice(0, 25)).catch(() => {});
}

discord.on(Events.InteractionCreate, async (i) => {
  try {
    if (i.isAutocomplete()) return await handleAutocomplete(i);
    if (!i.isChatInputCommand()) return;
    if (!i.inGuild()) return await reply(i, 'Use this command in a server.', 'warning');
    if (i.commandName !== 'help' && !i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) return await reply(i, 'Manage Server permission required.', 'error');
    await handlers[i.commandName]?.(i);
  } catch (err) {
    console.error('Interaction error:', err);
    await reply(i, 'Command failed. Check bot logs.', 'error').catch(() => {});
  }
});

/* ------------------------------------------------------------------ */
/* Notifications                                                       */
/* ------------------------------------------------------------------ */

const escapeMd = (s) => String(s).replace(/\s+/g, ' ').replace(/[\\`*_~|<>[\]]/g, '\\$&').slice(0, 200);

function notification(row, role, banner) {
  const change = row.old ? `\`${row.old}\` ${process.env.BUILD_ARROW || '→'} \`${row.build}\`` : `Build \`${row.build}\``;
  const container = new ContainerBuilder()
    .setAccentColor(0x7868e6)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      `## [${escapeMd(row.name)}](https://store.steampowered.com/app/${row.app}/)\n`
      + 'A new version of the game has been released on the public branch.\n'
      + `<t:${row.stamp}:F> (<t:${row.stamp}:R>)`,
    ))
    .addSeparatorComponents(new SeparatorBuilder())
    .addSectionComponents(new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(
        `**Build Update**\n${change}`,
      ))
      .setButtonAccessory(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('View Patch')
        .setURL(`https://steamdb.info/patchnotes/${row.build}`)));
  if (role) {
    container.addSeparatorComponents(new SeparatorBuilder())
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(`<@&${role}>`));
  }
  if (banner) {
    container.addSeparatorComponents(new SeparatorBuilder())
      .addMediaGalleryComponents(new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(banner)));
  }
  return container;
}

/** A client error (4xx except rate limits) will never succeed on retry. */
const isPermanent = (err) => err.permanent
  || (err.name === 'DiscordAPIError' && err.status >= 400 && err.status < 500 && err.status !== 429);

let popularityRunning = false;
async function processPopularity() {
  if (stopping || popularityRunning) return;
  popularityRunning = true;
  try {
    const rows=db.prepare('SELECT * FROM popularity_jobs WHERE retry_at <= ? ORDER BY retry_at, stamp LIMIT 20').all(now());
    for(let offset=0;offset<rows.length;offset+=2) await Promise.all(rows.slice(offset,offset+2).map(async row=>{
      try {
        const cfg = getConfig(row.guild);
        let eligible = !!(cfg?.channel && (cfg.all_games === 2 || db.prepare('SELECT 1 FROM tracked WHERE guild=? AND app=?').get(row.guild,row.app)));
        if (!eligible && cfg?.channel && cfg.all_games === 1) {
          eligible = isPopular(row.app);
          if (!eligible && await playerCount(row.app) >= POPULAR_MIN_PLAYERS) {
            rememberPopular.run(row.app,now()); eligible=true;
          }
          // Revisit rejected patches for seven days in case the game becomes popular after patching.
          if (!eligible && row.stamp > now()-7*86400) {
            db.prepare('UPDATE popularity_jobs SET retry_at=? WHERE guild=? AND app=? AND build=?').run(now()+1800,row.guild,row.app,row.build);
            console.log(`Deferred ${row.app}: below ${POPULAR_MIN_PLAYERS} players and not in catalogue`);
            return;
          }
        }
        tx(() => {
          if (eligible && db.prepare('SELECT 1 FROM popularity_jobs WHERE guild=? AND app=? AND build=?').get(row.guild,row.app,row.build) && patchAllowed(row.guild,row)) { enqueue(row.guild,row); console.log(`Eligible deferred patch: ${row.app} for ${row.guild}`); }
          db.prepare('DELETE FROM popularity_jobs WHERE guild=? AND app=? AND build=?').run(row.guild,row.app,row.build);
        });
      } catch (err) {
        console.warn(`Popularity check ${row.app}: ${err.message}`);
        db.prepare('UPDATE popularity_jobs SET retry_at=? WHERE guild=? AND app=? AND build=?').run(now()+300,row.guild,row.app,row.build);
      }
    }));
  } finally { popularityRunning = false; }
}
let delivering = false;
async function deliver() {
  if (stopping || delivering || !discord.isReady()) return;
  delivering = true;
  try {
    db.prepare('DELETE FROM outbox WHERE queued_at < ?').run(now() - MAX_OUTBOX_AGE);
    const rows = db.prepare('SELECT * FROM outbox WHERE retry_at <= ? ORDER BY id LIMIT 25').all(now());
    for (const row of rows) {
      const cfg = getConfig(row.guild);
      if (!pendingAllowed(row)) {
        db.prepare('DELETE FROM outbox WHERE id = ? AND nonce=?').run(row.id,row.nonce);
        continue;
      }
      try {
        const channel = await discord.channels.fetch(cfg.channel);
        if (!channel?.isTextBased() || typeof channel.send !== 'function') {
          throw Object.assign(new Error('Channel is not available'), { permanent: true });
        }
        const banner = await bannerUrl(row.app);
        if (!pendingAllowed(row) || getConfig(row.guild)?.channel !== cfg.channel) continue;
        await channel.send({
          flags: MessageFlags.IsComponentsV2,
          components: [notification(row, cfg.role, banner)],
          allowedMentions: { parse: [], roles: cfg.role ? [cfg.role] : [] },
          nonce: row.nonce,
          enforceNonce: true,
        });
        tx(()=>{ db.prepare('INSERT OR IGNORE INTO sent_patches VALUES (?,?,?,?)').run(row.guild,row.app,row.build,row.stamp); db.prepare('DELETE FROM outbox WHERE id = ? AND nonce=?').run(row.id,row.nonce); });
      } catch (err) {
        if (isPermanent(err)) {
          console.error(`Delivery ${row.id} dropped (guild ${row.guild}): ${err.message}`);
          db.prepare('DELETE FROM outbox WHERE id = ? AND nonce=?').run(row.id,row.nonce);
        } else {
          db.prepare('UPDATE outbox SET attempts=attempts+1,retry_at=? WHERE id=? AND nonce=?').run(now()+Math.min(3600, 15*2**Math.min(row.attempts,8)),row.id,row.nonce);
          console.error(`Delivery ${row.id} will retry: ${err.message}`);
        }
      }
      await sleep(1000);
    }
  } catch (err) {
    console.error('Deliver:', err);
  } finally {
    delivering = false;
  }
}

/* ------------------------------------------------------------------ */
/* Startup and shutdown                                                */
/* ------------------------------------------------------------------ */

discord.on(Events.GuildDelete, guild => { if (guild.available === false) return; tx(() => { for (const table of ['config','tracked','outbox','popularity_jobs']) db.prepare(`DELETE FROM ${table} WHERE guild=?`).run(guild.id); }); });
discord.on(Events.Error, (err) => console.error('Discord:', err.message));
discord.once(Events.ClientReady, async () => {
  console.log(`Discord: ${discord.user.tag}; Astra 3.6.2; popularity threshold=${POPULAR_MIN_PLAYERS}; watchlist=${WATCH_IDS.size}`);
  updatePresence();
  try {
    await discord.application.commands.set(commands);
  } catch (err) {
    console.error('Command registration:', err);
  }
  setInterval(() => void deliver(), 5000);
  setInterval(() => void processPopularity().catch(console.error), 15000);
  void deliver();
});

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, shutting down`);
  clearTimeout(loginTimer);
  const deadline = Date.now()+20000;
  while ((scanning || delivering || popularityRunning) && Date.now()<deadline) await sleep(100);
  if (scanning || delivering || popularityRunning) process.exit(0);
  try { steam?.logOff(); } catch { /* ignore */ }
  try { await discord.destroy(); } catch { /* ignore */ }
  try { db.close(); } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => { console.error('Unhandled rejection:', err); if(String(err?.stack).includes('steam-user')) reconnect('Steam library rejection'); });
process.on('uncaughtException', (err) => { console.error('Uncaught exception:', err); process.exit(1); });

setInterval(() => void scan(), SCAN_MS);
discord.login(TOKEN)
  .then(() => connectSteam())
  .catch((err) => { console.error(err); process.exit(1); });
