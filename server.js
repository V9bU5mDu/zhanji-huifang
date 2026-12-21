'use strict';
// 战技回放 · 轻量本地服务
// 只读：战斗结束后的记录文件（tape）+ 官方插件数据库（技能名、图标映射、场次列表、Buff 数据表）
// 零依赖，只用 Node 内置模块

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

// 单文件版（Node SEA）检测：页面/图标/元数据都打包进 exe，换电脑不需要带文件夹
let SEA = null;
try {
  const s = require('node:sea');
  if (s && s.isSea && s.isSea()) SEA = s;
} catch (e) {}
const IS_SEA = !!SEA;
if (IS_SEA) { try { process.emitWarning = function () {}; } catch (e) {} }

const APP_VER = '1.2.2';
const APP_DIR = IS_SEA ? path.dirname(process.execPath) : __dirname;
const PUBLIC_DIR = path.join(APP_DIR, 'public');
const ICONS_DIR = path.join(PUBLIC_DIR, 'icons', 'skills');
const META_DIR = path.join(APP_DIR, 'cache');
const SKILL_META_FILE = path.join(META_DIR, 'skill_meta.json');
const BUFF_META_FILE = path.join(META_DIR, 'buff_meta.json');
const PREFERRED_PORT = Number(process.env.LOA_PORT || 8787);
const DATA_VER = 5;

function fileExists(p) {
  try { fs.accessSync(p, fs.constants.R_OK); return true; } catch (e) { return false; }
}
function dirHasData(dir) {
  return !!dir && (fileExists(path.join(dir, 'encounters.db')) || fileExists(path.join(dir, 'runs')));
}

// 读取内置资源：开发时读磁盘；单文件 exe 时从 exe 的内嵌资源读（SEA assets）
const assetBufCache = new Map();
function readAsset(rel) {
  if (IS_SEA) {
    if (assetBufCache.has(rel)) return assetBufCache.get(rel);
    try {
      const ab = SEA.getAsset(rel);
      const buf = Buffer.isBuffer(ab) ? ab : Buffer.from(ab);
      assetBufCache.set(rel, buf);
      return buf;
    } catch (e) { return null; }
  }
  try { return fs.readFileSync(path.join(APP_DIR, rel)); } catch (e) { return null; }
}
function iconManifest() {
  if (IS_SEA) {
    const b = readAsset('icons-manifest.json');
    try {
      const j = JSON.parse(b.toString('utf8'));
      return { skills: new Set(j.skills || []), classes: j.classes || [] };
    } catch (e) { return { skills: new Set(), classes: [] }; }
  }
  try {
    return {
      skills: new Set(fs.readdirSync(path.join(PUBLIC_DIR, 'icons', 'skills'))),
      classes: fs.readdirSync(path.join(PUBLIC_DIR, 'icons', 'classes'))
    };
  } catch (e) { return { skills: new Set(), classes: [] }; }
}

// 自动寻找 LOA METER 的战绩数据目录（换电脑/换用户不用改配置）
// 顺序：环境变量 → 工具目录 config.json → 官方插件自己记录的战绩位置 → 常见目录 → 各盘符扫描
function detectDataRoot() {
  const tried = [];
  function pick(dir, src) {
    if (!dir) return null;
    let p = path.resolve(String(dir).trim().replace(/^"+|"+$/g, ''));
    if (/\.db$/i.test(p)) p = path.dirname(p);
    if (path.basename(p).toLowerCase() === 'runs') p = path.dirname(p);
    if (!fileExists(path.join(p, 'encounters.db'))) return null;
    return { base: p, source: src };
  }

  // 1) 环境变量
  for (const k of ['LOA_DATA_ROOT', 'LOA_BASE']) {
    if (process.env[k]) {
      const r = pick(process.env[k], '环境变量 ' + k);
      if (r) return r;
      tried.push(process.env[k]);
    }
  }

  // 2) 工具目录 config.json（可选）
  try {
    const c = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'config.json'), 'utf8'));
    if (c && c.dataRoot) {
      const r = pick(c.dataRoot, 'config.json');
      if (r) return r;
      tried.push(c.dataRoot);
    }
  } catch (e) {}

  const appDataBases = [];
  for (const b of [process.env.LOCALAPPDATA, process.env.APPDATA, path.join(os.homedir(), 'AppData', 'Local')]) {
    if (b && !appDataBases.includes(b)) appDataBases.push(b);
  }

  // 3) 官方插件在 %LOCALAPPDATA%\LOA_METER_CN\history-storage.json 里记录了战绩数据库位置
  const STORE_NAMES = ['LOA_METER_CN', 'LOA METER CN'];
  for (const b of appDataBases) {
    for (const nm of STORE_NAMES) {
      const cfg = path.join(b, nm, 'history-storage.json');
      if (!fileExists(cfg)) continue;
      try {
        const j = JSON.parse(fs.readFileSync(cfg, 'utf8'));
        if (j && j.path) {
          const r = pick(j.path, '官方插件设置');
          if (r) return r;
          tried.push(j.path);
        }
      } catch (e) {}
    }
  }

  // 4) 常见目录 + 版本子目录（例如 D:\LOA_METER_CN\版本目录）
  const roots = [];
  for (const b of appDataBases) for (const nm of STORE_NAMES) roots.push(path.join(b, nm));
  roots.push(path.join(os.homedir(), 'LOA_METER_CN'), path.join(os.homedir(), 'Documents', 'LOA_METER_CN'));

  function pickFromRoot(root) {
    if (!fileExists(root)) return null;
    const direct = pick(root, '自动识别');
    if (direct) return direct;
    let subs = [];
    try { subs = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()); } catch (e) { return null; }
    // 子目录里挑 encounters.db 最新的一份
    let best = null;
    for (const d of subs) {
      const p = path.join(root, d.name);
      const db = path.join(p, 'encounters.db');
      if (!fileExists(db)) continue;
      let mt = 0;
      try { mt = fs.statSync(db).mtimeMs; } catch (e) {}
      if (!best || mt > best.mt) best = { base: p, mt };
    }
    return best ? { base: best.base, source: '自动识别' } : null;
  }

  for (const r of roots) {
    const hit = pickFromRoot(r);
    if (hit) return hit;
    tried.push(r);
  }

  // 5) 扫描各盘符常见位置：X:\LOA_METER_CN、X:\Games\LOA_METER_CN 等
  const letters = [];
  for (let c = 67; c <= 90; c++) letters.push(String.fromCharCode(c) + ':\\'); // C: - Z:
  const DRIVE_SUBDIRS = ['', 'Games', 'Program Files', 'Program Files (x86)', 'ProgramData'];
  for (const drv of letters) {
    if (!fileExists(drv)) continue;
    for (const sub of DRIVE_SUBDIRS) {
      for (const nm of STORE_NAMES) {
        const root = sub ? path.join(drv, sub, nm) : path.join(drv, nm);
        if (!fileExists(root)) continue;
        const hit = pickFromRoot(root);
        if (hit) return hit;
      }
    }
  }

  return { base: null, source: null, tried };
}

let DATA = detectDataRoot();
let BASE = DATA.base;
let RUNS_DIR = BASE ? path.join(BASE, 'runs') : null;
let DB_FILE = BASE ? path.join(BASE, 'encounters.db') : null;
// 数据目录每换一次就 +1：旧的解析任务据此判断自己已经过期，不再写缓存/增量状态
let dataGen = 0;

function samePath(a, b) {
  if (a == null || b == null) return a === b;
  const na = path.resolve(String(a));
  const nb = path.resolve(String(b));
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

// 切换战绩数据库时，所有跟旧库 / 旧数据目录绑定的内存状态统一作废，
// 否则新旧库里同号的场次 id / runId 会串数据；正在跑的解析任务也要取消并移出 jobs，避免留下悬空任务。
function resetDataCaches() {
  dataGen++;
  if (typeof marksCache !== 'undefined') marksCache.clear();
  if (typeof analysisCache !== 'undefined') analysisCache.clear();
  if (typeof officialCache !== 'undefined') officialCache.clear();
  if (typeof officialRunIdx !== 'undefined') officialRunIdx.clear();
  if (typeof memCache !== 'undefined') memCache.clear();
  if (typeof runStates !== 'undefined') runStates.clear();
  if (typeof jobs !== 'undefined') {
    for (const [, jb] of jobs) {
      if (jb) { jb.canceled = true; jb.running = false; jb.phase = 'canceled'; }
    }
    jobs.clear();
  }
  ownProfCache = null;
  skillNamesCache = null;
  iconMapCache = null;
}

// 重新自动识别（官方插件升级到新的版本目录、或启动时插件还没跑过数据）
function refreshDataRoot() {
  const d = detectDataRoot();
  if (!d || !d.base) return false;
  if (!samePath(d.base, BASE)) {
    DATA = d; BASE = d.base;
    RUNS_DIR = path.join(BASE, 'runs');
    DB_FILE = path.join(BASE, 'encounters.db');
    resetDataCaches();
  } else if (d.source) {
    DATA = d;
  }
  return true;
}

// 缓存目录：单文件 exe 版统一放 %LOCALAPPDATA%\ZhanJiHuiFang\cache（不弄脏 exe 所在文件夹）
// 开发模式（node server.js）放项目 cache/；都不可写时退到系统临时目录
function pickCacheDir() {
  if (process.env.LOA_CACHE_DIR) {
    const d = path.resolve(process.env.LOA_CACHE_DIR);
    try { fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); return d; } catch (e) {}
  }
  const cands = [];
  if (IS_SEA) {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    cands.push(path.join(local, 'ZhanJiHuiFang', 'cache'));
    cands.push(path.join(os.tmpdir(), 'ZhanJiHuiFang_cache'));
  } else {
    cands.push(META_DIR);
    if (process.env.LOCALAPPDATA) cands.push(path.join(process.env.LOCALAPPDATA, 'ZhanJiHuiFang', 'cache'));
    cands.push(path.join(os.tmpdir(), 'ZhanJiHuiFang_cache'));
  }
  for (const d of cands) {
    try {
      fs.mkdirSync(d, { recursive: true });
      fs.accessSync(d, fs.constants.W_OK);
      return d;
    } catch (e) {}
  }
  return META_DIR;
}
const CACHE_DIR = pickCacheDir();
const APP_LOG = path.join(CACHE_DIR, 'app.log');
function appLog(msg) {
  try {
    try { if (fs.statSync(APP_LOG).size > 256 * 1024) fs.renameSync(APP_LOG, APP_LOG + '.old'); } catch (e) {}
    fs.appendFileSync(APP_LOG, '[' + new Date().toISOString() + '] ' + msg + '\r\n');
  } catch (e) {}
}
if (IS_SEA) {
  // 无窗口 exe 没有控制台：日志写到 app.log，避免向无效的 stdout/stderr 写入
  const sink = function () {
    const parts = [];
    for (let i = 0; i < arguments.length; i++) {
      const a = arguments[i];
      parts.push(typeof a === 'string' ? a : ((a && a.stack) || String(a)));
    }
    appLog(parts.join(' '));
  };
  console.log = sink; console.info = sink; console.warn = sink; console.error = sink; console.debug = function () {};
}

fs.mkdirSync(CACHE_DIR, { recursive: true });

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (e) { /* 没 sqlite 也能跑，只是没场次列表和技能名 */ }

// ---------- 工具 ----------

function parseIsoMs(s) {
  const t = Date.parse(String(s || ''));
  return Number.isFinite(t) ? t : 0;
}

// 把数据库里的 run_dir（可能是正斜杠/反斜杠、可能带末尾分隔符）统一成 run 目录名
function runDirName(runDir) {
  const s = String(runDir == null ? '' : runDir).replace(/[\\/]+$/, '');
  if (!s) return '';
  const parts = s.split(/[\\/]/);
  return parts[parts.length - 1] || '';
}

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

// ---------- 读数据库（只读） ----------

function readEncounters() {
  if (!DatabaseSync || !DB_FILE || !fileExists(DB_FILE)) return [];
  const db = new DatabaseSync(DB_FILE, { readOnly: true });
  try {
    return db.prepare(
      'SELECT id, started_at, closed_at, boss_name, gate_name, duration_seconds, row_count, local_player_name, local_class_id FROM encounters ORDER BY started_at DESC'
    ).all();
  } catch (e) { return []; }
  finally { try { db.close(); } catch (e) {} }
}

function readSkillNames() {
  const map = new Map();
  if (!DatabaseSync || !DB_FILE || !fileExists(DB_FILE)) return map;
  let db;
  try { db = new DatabaseSync(DB_FILE, { readOnly: true }); } catch (e) { return map; }
  try {
    const rows = db.prepare(
      "SELECT skill_id, skill_name FROM encounter_skill_rows WHERE skill_id IS NOT NULL AND skill_name IS NOT NULL AND skill_name <> ''"
    ).all();
    for (const r of rows) {
      const id = String(r.skill_id).trim();
      if (!id || id === '0') continue;
      const nm = String(r.skill_name).replace(/\s*\(\d+\)\s*$/, '').trim();
      if (nm && !/^Skill\s*\d+$/i.test(nm) && !map.has(id)) map.set(id, nm);
    }
  } catch (e) {
    // 官方插件版本更新、表还没建好时别让 /api/bootstrap 整个 500；能读到多少算多少
  } finally { try { db.close(); } catch (e) {} }
  return map;
}

function readPlayerMeta() {
  const names = new Map(), classes = new Map(), ids = new Set();
  if (!DatabaseSync || !DB_FILE || !fileExists(DB_FILE)) return { names, classes, ids };
  let db;
  try { db = new DatabaseSync(DB_FILE, { readOnly: true }); } catch (e) { return { names, classes, ids }; }
  try {
    const rows = db.prepare(
      'SELECT source_id, player_name, class_id FROM encounter_players WHERE source_id IS NOT NULL'
    ).all();
    for (const r of rows) {
      const sid = String(r.source_id).trim();
      if (!sid) continue;
      ids.add(sid);
      if (r.player_name != null) {
        const nm = String(r.player_name).trim();
        if (nm && nm.toLowerCase() !== 'null' && !names.has(sid)) names.set(sid, nm);
      }
      if (r.class_id != null && !classes.has(sid)) classes.set(sid, r.class_id);
    }
  } catch (e) {
    // 同上：缺表/缺列时返回已经读到的部分，不把整个接口打挂
  } finally { try { db.close(); } catch (e) {} }
  return { names, classes, ids };
}

// ---------- 玩家标注：伤害占比 / Team Con（辅助） ----------
// 口径与原版插件一致：伤害占比 = 该玩家对首领的伤害 ÷ 全队对首领的伤害；
// Team Con = 这个辅助给同队 3 名输出提供的增伤 ÷ 这 3 名输出的伤害。
// 数据来自 encounters.db 的 encounter_final_state（终态载荷），缺的时候用 encounter_players 兜底。
const SUPPORT_CLASS_IDS = new Set([105, 113, 204, 602]);
const marksCache = new Map();
const MARKS_CACHE_MAX = 24;

function isSupportRow(row) {
  if (row && row.isSupportB5A7 === true) return true;
  if (row && row.isSupportB5A7 === false) return false;
  return SUPPORT_CLASS_IDS.has(Number(row && row.classId));
}

// 和原版插件 applySupportContributionMetrics / calculateSupportContributionMetrics 同口径
function computeSupportMarks(rows, payload) {
  const result = new Map();
  const buffStats = payload.buffStats && typeof payload.buffStats === 'object' ? payload.buffStats : {};
  const si = buffStats.supportIndicators && typeof buffStats.supportIndicators === 'object' ? buffStats.supportIndicators : {};
  const authority = payload.combatAuthority;
  const hasBasis = authority != null && Object.prototype.hasOwnProperty.call(authority, 'conDamageBasis');
  const historical = hasBasis && authority.conDamageBasis === 'belgardin-g2-v1' && authority.mode === 'typed-events' && authority.ready === true;
  const partyScopeTrusted = si.partyScopeTrusted !== false;
  const histReady = !historical || (
    si.partyScopeTrusted === true && si.mechanicAuthorityVerified === true &&
    typeof si.entries === 'number' && Number.isSafeInteger(si.entries) && si.entries >= 0 && si.unresolvedContributors === 0
  );
  let unresolved = Number(payload.unresolvedRowCount);
  if (!Number.isFinite(unresolved)) unresolved = Number((payload.identityAuthority && payload.identityAuthority.unresolvedPlayerRows) || 0);
  for (const r of rows) if (r && r.identityAuthorityUnresolved === true) unresolved++;
  if (unresolved > 0 || !partyScopeTrusted || (hasBasis && !historical) || !histReady) return result;

  let pairs = (Array.isArray(si.pairs) ? si.pairs : []).map(function (pair) {
    const t = pair && pair.targetSourceId != null ? String(pair.targetSourceId).trim() : '';
    const c = pair && pair.contributorSourceId != null ? String(pair.contributorSourceId).trim() : '';
    let a = Math.trunc(Number(pair && pair.amount) || 0);
    if (a < 0) a = 0;
    return { t: t, c: c, a: a };
  }).filter(function (p) { return p.t && p.c && p.a > 0; });

  const invalid = new Set();
  if (historical) {
    const seen = new Set();
    const okPairs = Array.isArray(si.pairs) && si.pairs.every(function (pair) {
      if (!pair || typeof pair !== 'object') return false;
      const ids = [pair.targetSourceId, pair.contributorSourceId];
      for (const id of ids) {
        const ok = (typeof id === 'string' || typeof id === 'number') &&
          (typeof id !== 'number' || Number.isSafeInteger(id)) && /^[1-9]\d*$/.test(String(id));
        if (!ok) return false;
      }
      if (typeof pair.amount !== 'number' || !Number.isSafeInteger(pair.amount) || pair.amount <= 0) return false;
      const key = String(pair.targetSourceId) + ':' + String(pair.contributorSourceId);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (!okPairs) pairs = [];
    const owners = new Map();
    let conflict = false;
    for (const row of rows) {
      const ids = Array.isArray(row.conSourceIds) && row.conSourceIds.length ? row.conSourceIds : [row.sourceId];
      for (const id of ids) {
        const key = String(id), own = String(row.sourceId);
        if (owners.has(key) && owners.get(key) !== own) { conflict = true; break; }
        owners.set(key, own);
      }
      if (conflict) break;
    }
    if (conflict) return result;
    const ledger = si.contributedBySource;
    for (const row of rows) {
      if (!isSupportRow(row)) continue;
      let sum = 0;
      let valid = ledger != null && typeof ledger === 'object' && !Array.isArray(ledger);
      const ids = Array.isArray(row.conSourceIds) && row.conSourceIds.length ? row.conSourceIds : [row.sourceId];
      if (valid) {
        for (const id of ids) {
          const key = String(id);
          if (!Object.prototype.hasOwnProperty.call(ledger, key)) continue;
          const amt = ledger[key];
          if (typeof amt !== 'number' || !Number.isSafeInteger(amt) || amt < 0) { valid = false; break; }
          sum += amt;
        }
      }
      if (!valid || !Number.isSafeInteger(sum) || sum <= 0 || sum !== Number(row.supportBonusGiven)) invalid.add(String(row.sourceId));
    }
    for (const p of pairs) {
      if (owners.has(p.t)) p.t = owners.get(p.t);
      if (owners.has(p.c)) p.c = owners.get(p.c);
    }
  }

  const players = rows.filter(function (r) { return r && !r.isEsther; }).map(function (r) {
    return {
      sid: r.sourceId != null ? String(r.sourceId) : '',
      party: r.partyGroupIndex != null ? Number(r.partyGroupIndex) : null,
      support: isSupportRow(r),
      damage: Math.max(0, Number(r.totalDamage != null ? r.totalDamage : r.damage) || 0),
      conEligible: Number(r.conEligibleDamage),
      supportDamage: Math.max(0, Number(r.supportBonusGiven) || 0)
    };
  });
  function pct(num, den, hist) {
    if (hist) {
      if (!Number.isSafeInteger(den) || den <= 0 || !Number.isSafeInteger(num) || num < 0 || num > den) return null;
      return num / den * 100;
    }
    if (den <= 0) return 0;
    return Math.max(0, Math.min(100, num / den * 100));
  }
  const validHist = function (p) { return Number.isSafeInteger(p.conEligible) && p.conEligible >= 0 && p.conEligible <= p.damage; };
  const raidDen = historical
    ? (players.every(validHist) ? players.reduce(function (s, p) { return s + p.conEligible; }, 0) : NaN)
    : players.reduce(function (s, p) { return s + p.damage; }, 0);

  for (const sp of players) {
    if (!sp.support) continue;
    let teamCon = null;
    const raidCon = pct(sp.supportDamage, raidDen, historical);
    const mine = pairs.filter(function (p) { return p.c === sp.sid; });
    const dealers = players.filter(function (p) { return !p.support && p.party === sp.party; });
    const okPairSum = !historical || mine.reduce(function (s, p) { return s + p.a; }, 0) === sp.supportDamage;
    if (mine.length > 0 && okPairSum && sp.party != null && dealers.length === 3) {
      const ids = new Set(dealers.map(function (d) { return d.sid; }));
      const teamSup = mine.reduce(function (s, p) { return ids.has(p.t) ? s + Math.max(0, p.a) : s; }, 0);
      let teamDen;
      if (historical) teamDen = dealers.every(validHist) ? dealers.reduce(function (s, d) { return s + d.conEligible; }, 0) : NaN;
      else teamDen = dealers.reduce(function (s, d) { return s + d.damage; }, 0);
      const p = historical ? (Number.isInteger(teamSup) ? pct(teamSup, teamDen, true) : null) : pct(teamSup, teamDen, false);
      if (p != null) teamCon = p;
    }
    if (invalid.has(sp.sid)) { teamCon = null; }
    result.set(sp.sid, { teamCon: teamCon, raidCon: invalid.has(sp.sid) ? null : raidCon });
  }
  return result;
}

function readEncounterMarks(encId) {
  if (marksCache.has(encId)) return marksCache.get(encId);
  if (!DatabaseSync || !DB_FILE || !fileExists(DB_FILE)) return { id: encId, rows: [] };
  const db = new DatabaseSync(DB_FILE, { readOnly: true });
  try {
    const ex = db.prepare('SELECT id FROM encounters WHERE id = ?').get(encId);
    if (!ex) return { id: encId, rows: [], error: '没有这个场次' };
    let fsRow = null, dbPlayers = [];
    try { fsRow = db.prepare('SELECT payload_json FROM encounter_final_state WHERE encounter_row_id = ?').get(encId); } catch (e) {}
    try {
      dbPlayers = db.prepare(
        'SELECT source_id, player_name, class_id, total_damage, damage_share FROM encounter_players WHERE encounter_row_id = ?'
      ).all(encId);
    } catch (e) {}

    let payload = null;
    if (fsRow && fsRow.payload_json) { try { payload = JSON.parse(fsRow.payload_json); } catch (e) { payload = null; } }
    let out = null;
    if (payload) {
      let rows = [];
      if (Array.isArray(payload.uiRows) && payload.uiRows.length) rows = payload.uiRows;
      else if (Array.isArray(payload.displaySourceTotals) && payload.displaySourceTotals.length) rows = payload.displaySourceTotals;
      else if (Array.isArray(payload.sourceTotals) && payload.sourceTotals.length) rows = payload.sourceTotals;
      else if (Array.isArray(payload.playerSnapshots)) rows = payload.playerSnapshots;
      if (rows.length) {
        const con = computeSupportMarks(rows, payload);
        let sumDmg = 0;
        for (const r of rows) if (r && !r.isEsther) sumDmg += Math.max(0, Number(r.totalDamage != null ? r.totalDamage : r.damage) || 0);
        out = [];
        for (const r of rows) {
          if (!r) continue;
          const sid = r.sourceId != null ? String(r.sourceId) : '';
          const rawName = r.playerName != null ? r.playerName : (r.sourceName != null ? r.sourceName : r.sourceLabel);
          const name = rawName != null ? String(rawName).trim() : '';
          if (!name && !sid) continue;
          if (name.toLowerCase() === 'null') continue;
          const isEsther = r.isEsther === true;
          const support = !isEsther && isSupportRow(r);
          const dmg = Math.max(0, Number(r.totalDamage != null ? r.totalDamage : r.damage) || 0);
          const share = typeof r.damageShare === 'number' && Number.isFinite(r.damageShare) ? r.damageShare : (sumDmg > 0 ? dmg / sumDmg : null);
          const m = support ? con.get(sid) : null;
          out.push({
            sid: sid, name: name, cls: r.classId != null ? r.classId : null,
            role: isEsther ? 'npc' : (support ? 'support' : 'dps'),
            npc: isEsther || undefined,
            share: isEsther ? null : share,
            teamCon: m && m.teamCon != null ? Math.round(m.teamCon * 10) / 10 : null,
            raidCon: m && m.raidCon != null ? Math.round(m.raidCon * 10) / 10 : null
          });
        }
      }
    }
    if (!out || !out.length) {
      // 兜底：只有 encounter_players 时没有 Team Con 的配对证据，辅助显示 —
      out = [];
      for (const p of dbPlayers) {
        const name = p.player_name != null ? String(p.player_name).trim() : '';
        if (!name || name.toLowerCase() === 'null') continue;
        const support = SUPPORT_CLASS_IDS.has(Number(p.class_id));
        out.push({
          sid: p.source_id != null ? String(p.source_id) : '', name: name, cls: p.class_id != null ? p.class_id : null,
          role: support ? 'support' : 'dps',
          share: typeof p.damage_share === 'number' ? p.damage_share : null,
          teamCon: null, raidCon: null
        });
      }
    }
    const res = { id: encId, rows: out };
    marksCache.set(encId, res);
    while (marksCache.size > MARKS_CACHE_MAX) marksCache.delete(marksCache.keys().next().value);
    return res;
  } catch (e) {
    return { id: encId, rows: [], error: String((e && e.message) || e) };
  } finally { try { db.close(); } catch (e) {} }
}

// ---------- 单场深度分析 ----------
// 数据来源：encounters.db 的 encounter_final_state（战斗结束后的汇总）+ 本地角色面板（own-inspections）。
// 原则：有数据就生成，缺哪块就留空返回，前端按字段决定显示哪些板块，不硬凑。
const analysisCache = new Map();
const ANALYSIS_CACHE_MAX = 12;

// 图标文件名清单（技能图标和增益图标在同一个目录下）
let iconFilesCache = null;
function iconFileOk(f) {
  if (!f) return false;
  if (!iconFilesCache) iconFilesCache = iconManifest().skills;
  return iconFilesCache.has(String(f));
}

// ---------- 官方逐条归因（时间轴抓包） ----------
// 游戏每约 1 秒回传一批 officialAnalysis：{受益玩家, 贡献者, 效果编号, 金额}，
// 表示“这个贡献者的这个效果（如绘日、月隐、绘墨幽兰）给这个玩家的伤害加了多少”。
// 文件在 runs/<run>/captures/truth_typed_event_tape_<run>.jsonl，按时间窗口切出场次。
// 它和插件 supportIndicators 的总账完全对得上，属于游戏自己算的逐笔归因。
const officialCache = new Map(); // encId -> { byBen } | null
const officialRunIdx = new Map(); // runName -> { runId, dir, encTimes, files, byEnc }
const OFFICIAL_RUN_IDX_MAX = 4;
const OFFICIAL_RUN_IDX_VER = 2;
const K_OFFICIAL = Buffer.from('officialAnalysis');
const NLB = 0x0a;

// 这场 run 里有哪些场次、各自的时间窗口（用来把官方逐条归因分到对应场次）
function encounterWindowsForRun(runName) {
  const out = [];
  if (!DatabaseSync || !DB_FILE || !fileExists(DB_FILE)) return out;
  let db;
  try { db = new DatabaseSync(DB_FILE, { readOnly: true }); } catch (e) { return out; }
  try {
    const rows = db.prepare('SELECT id, started_at, closed_at, duration_seconds, run_dir FROM encounters WHERE run_dir LIKE ?').all('%' + runName + '%');
    for (const e of rows) {
      if (runDirName(e.run_dir) !== runName) continue;
      const t0 = Date.parse(e.started_at);
      const t1 = Date.parse(e.closed_at) || (t0 + Math.max(0, Number(e.duration_seconds) || 0) * 1000);
      if (!Number.isFinite(t0) || !Number.isFinite(t1) || !(t1 > t0)) continue;
      out.push({ id: String(e.id), startedAt: String(e.started_at), closedAt: e.closed_at == null ? '' : String(e.closed_at), lo: t0 - 2000, hi: t1 + 8000 });
    }
    out.sort(function (a, b) { return a.lo - b.lo; });
  } catch (e) {}
  finally { try { db.close(); } catch (e) {} }
  return out;
}

function addOfficialEvent(cell, ben, eff, cont, amt, cat) {
  let perBen = cell[ben];
  if (!perBen) perBen = cell[ben] = {};
  const c = perBen[eff];
  if (!c) {
    perBen[eff] = { amt: amt, conts: cont ? Object.assign({}, { [cont]: amt }) : {}, cat: cat };
  } else {
    c.amt += amt;
    if (cont) c.conts[cont] = (c.conts[cont] || 0) + amt;
  }
}

// 从一个位置往后增量读文件，抽出 officialAnalysis 的逐条归因，通过 onEvent 回调上报。
// 返回读到最后一个完整换行的位置（末尾还没写完的半行不消费，下次接着读）。
function scanOfficialFileRange(file, startOffset, onEvent) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch (e) { return startOffset; }
  try {
    let pos = startOffset;
    let carry = Buffer.alloc(0);
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
    for (;;) {
      let n;
      try { n = fs.readSync(fd, buf, 0, buf.length, pos); } catch (e) { break; }
      if (!(n > 0)) break;
      pos += n;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      let ls = 0, nl;
      while ((nl = data.indexOf(NLB, ls)) >= 0) {
        const le = nl;
        if (le > ls) {
          const lineBuf = data.subarray(ls, le);
          if (lineBuf.indexOf(K_OFFICIAL) >= 0) {
            let o = null;
            try { o = JSON.parse(lineBuf.toString('utf8')); } catch (e) {}
            const ev = o && o.event;
            if (ev && ev.kind === 'officialAnalysis') {
              const t = Number(ev.capturedAtMs) || 0;
              const entries = (ev.typedPayload && ev.typedPayload.entries) || [];
              for (const x of entries) {
                if (!x) continue;
                const amt = Number(x.amount) || 0;
                if (!(amt > 0)) continue;
                const ben = x.beneficiarySourceId != null ? String(x.beneficiarySourceId) : '';
                const eff = x.effectId != null ? String(x.effectId) : '';
                if (!ben || !eff) continue;
                const cont = x.contributorCharacterId != null ? String(x.contributorCharacterId) : (x.contributorSourceId != null ? 's' + x.contributorSourceId : '');
                onEvent(t, ben, eff, cont, amt, x.category || '');
              }
            }
          }
        }
        ls = nl + 1;
      }
      carry = ls < data.length ? Buffer.from(data.subarray(ls)) : Buffer.alloc(0);
    }
    return pos - carry.length;
  } finally { try { fs.closeSync(fd); } catch (e) {} }
}

// 同一份记录文件只扫一次：直接按场次聚合好官方归因，按 run 缓存（每场几 KB，不再是几十 MB 的原始事件）。
// 带每个文件已扫到的字节位置，文件变长只扫新尾巴；场次列表变了（新结算一场）就重扫这份 run。
function loadOfficialRunIndex(runName, dir, files) {
  const wins = encounterWindowsForRun(runName);
  const encTimes = {};
  for (const w of wins) encTimes[w.id] = w.startedAt + '|' + w.closedAt;
  let idx = officialRunIdx.get(runName);
  if (idx && idx.dir !== dir) idx = null;
  if (idx) officialRunIdx.delete(runName);
  if (!idx) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, 'official_run_' + runName + '.json'), 'utf8'));
      if (j && j.v === OFFICIAL_RUN_IDX_VER && j.runId === runName && j.dir === dir && j.files && j.byEnc) idx = j;
    } catch (e) {}
  }
  if (idx && JSON.stringify(idx.encTimes || {}) !== JSON.stringify(encTimes)) idx = null;
  if (!idx) idx = { v: OFFICIAL_RUN_IDX_VER, runId: runName, dir: dir, encTimes: encTimes, files: {}, byEnc: {} };
  idx.v = OFFICIAL_RUN_IDX_VER; idx.runId = runName; idx.dir = dir; idx.encTimes = encTimes;
  let changed = false;
  const fset = new Set(files);
  let reset = false;
  for (const fn of Object.keys(idx.files)) if (!fset.has(fn)) reset = true;
  for (const fn of files) {
    const rec = idx.files[fn];
    if (!rec) continue;
    let st; try { st = fs.statSync(path.join(dir, fn)); } catch (e) { reset = true; break; }
    if (st.size < rec.offset) { reset = true; break; }
  }
  if (reset) { idx.files = {}; idx.byEnc = {}; changed = true; }
  for (const fn of files) {
    const fp = path.join(dir, fn);
    let st; try { st = fs.statSync(fp); } catch (e) { continue; }
    let rec = idx.files[fn];
    if (!rec) { rec = { offset: 0 }; idx.files[fn] = rec; changed = true; }
    if (st.size > rec.offset) {
      const newoff = scanOfficialFileRange(fp, rec.offset, function (t, ben, eff, cont, amt, cat) {
        for (const w of wins) {
          if (t < w.lo) break;
          if (t <= w.hi) {
            let cell = idx.byEnc[w.id];
            if (!cell) cell = idx.byEnc[w.id] = {};
            addOfficialEvent(cell, ben, eff, cont, amt, cat);
          }
        }
      });
      if (newoff !== rec.offset) { rec.offset = newoff; changed = true; }
    }
  }
  if (changed) {
    try { fs.writeFileSync(path.join(CACHE_DIR, 'official_run_' + runName + '.json'), JSON.stringify(idx)); } catch (e) {}
  }
  officialRunIdx.set(runName, idx);
  while (officialRunIdx.size > OFFICIAL_RUN_IDX_MAX) officialRunIdx.delete(officialRunIdx.keys().next().value);
  return idx;
}

function scanOfficialTape(encId, ex) {
  if (!ex || !ex.run_dir || !ex.started_at || !ex.closed_at) return null;
  const runName = runDirName(ex.run_dir);
  if (!runName) return null;
  let dir = null;
  if (RUNS_DIR) { const d = path.join(RUNS_DIR, runName, 'captures'); if (fileExists(d)) dir = d; }
  if (!dir) { const d = path.join(String(ex.run_dir), 'captures'); if (fileExists(d)) dir = d; }
  if (!dir) return null;
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /^truth_typed_event_tape_.+\.jsonl$/.test(f)).sort(); } catch (e) { return null; }
  if (!files.length) return null;
  // 已结算场次的数据不会再变，解析一次就写盘缓存；缓存目录可能被多份数据库共用，必须核对场次时间对得上才用
  const ck = path.join(CACHE_DIR, 'official_' + encId + '.json');
  try {
    const ct = JSON.parse(fs.readFileSync(ck, 'utf8'));
    if (ct && ct.id === encId && ct.startedAt === ex.started_at && ct.closedAt === ex.closed_at && ct.byBen && Object.keys(ct.byBen).length) return ct;
  } catch (e) {}
  const t0 = Date.parse(ex.started_at), t1 = Date.parse(ex.closed_at);
  if (!Number.isFinite(t0) || !Number.isFinite(t1) || !(t1 > t0)) return null;
  const idx = loadOfficialRunIndex(runName, dir, files);
  const cell = idx.byEnc[String(encId)];
  if (!cell || !Object.keys(cell).length) return null;
  const out = { id: encId, startedAt: ex.started_at, closedAt: ex.closed_at, byBen: cell };
  try { fs.writeFileSync(ck, JSON.stringify(out)); } catch (e) {}
  return out;
}

function loadOfficialByEnc(encId, ex) {
  const key = String(encId);
  if (officialCache.has(key)) return officialCache.get(key);
  let out = null;
  try { out = scanOfficialTape(encId, ex); } catch (e) { out = null; }
  officialCache.set(key, out);
  while (officialCache.size > 24) officialCache.delete(officialCache.keys().next().value);
  return out;
}

const SLOT_CN = {
  weapon: '武器', head: '头盔', upper_body: '上装', lower_body: '下装', hand: '手套', shoulder: '肩甲',
  neck: '项链', ear1: '耳环 1', ear2: '耳环 2', finger1: '戒指 1', finger2: '戒指 2',
  ability_stone: '能力石', bracelet: '手镯', bracer: '腕甲'
};

// 把插件保存的“自己角色面板”整理成页面要显示的字段
function buildOwnProfile(o) {
  const m = (o && o.modules) || {};
  const pr = {};
  if (o.capture && o.capture.capturedAt) pr.capturedAt = String(o.capture.capturedAt);
  if (o.identity && o.identity.characterName) pr.name = String(o.identity.characterName);
  if (m.baseStats && Number.isFinite(Number(m.baseStats.combatLevel))) pr.combatLevel = Number(m.baseStats.combatLevel);
  const eq = [];
  for (const e of (Array.isArray(m.equipment) ? m.equipment : [])) {
    if (!e || !e.name) continue;
    eq.push({
      slot: SLOT_CN[e.slotName] || String(e.slotName || ''),
      name: String(e.name),
      il: e.itemLevel != null && Number.isFinite(Number(e.itemLevel)) ? Math.round(Number(e.itemLevel)) : null,
      enh: e.enhancementLevel != null && Number.isFinite(Number(e.enhancementLevel)) ? Number(e.enhancementLevel) : null
    });
  }
  if (eq.length) pr.equipment = eq;
  const gm = new Map();
  for (const g of (Array.isArray(m.gems) ? m.gems : [])) {
    const nm = g && g.name ? String(g.name) : '';
    if (!nm) continue;
    gm.set(nm, (gm.get(nm) || 0) + 1);
  }
  if (gm.size) pr.gems = Array.from(gm.entries()).map(function (x) { return { name: x[0], n: x[1] }; });
  if (m.cards && Array.isArray(m.cards.equipped)) pr.cards = m.cards.equipped.length;
  if (m.engravings && Array.isArray(m.engravings.abilities)) pr.engravings = m.engravings.abilities.map(function (a) { return a && a.abilityId != null ? Number(a.abilityId) : 0; }).filter(Boolean).length;
  if (m.arkPassive && Array.isArray(m.arkPassive.sections)) {
    pr.ark = m.arkPassive.sections.map(function (s) {
      return { spent: Number(s.spentPoints) || 0, avail: Number(s.availablePoints) || 0 };
    });
  }
  return pr;
}

// 找本地最近一次抓到的“自己角色面板”（插件只在抓到角色面板时才会写这个文件，没有就返回 null）
let ownProfCache = null; // { at, val }
function loadOwnProfile() {
  const now = Date.now();
  if (ownProfCache && now - ownProfCache.at < 20000) return ownProfCache.val;
  let val = null;
  try {
    const dir = BASE ? path.join(BASE, 'own-inspections') : '';
    if (dir && fs.existsSync(dir)) {
      const ds = fs.readdirSync(dir, { withFileTypes: true }).filter(function (d) { return d.isDirectory(); });
      const items = [];
      for (const d of ds) {
        const p = path.join(dir, d.name, 'observation.json');
        try { const st = fs.statSync(p); if (st.size > 200) items.push({ p: p, mt: st.mtimeMs }); } catch (e) {}
      }
      items.sort(function (a, b) { return b.mt - a.mt; });
      for (const it of items.slice(0, 6)) {
        try {
          const o = JSON.parse(fs.readFileSync(it.p, 'utf8'));
          if (o && o.modules && Array.isArray(o.modules.equipment) && o.modules.equipment.length) { val = buildOwnProfile(o); break; }
        } catch (e) {}
      }
    }
  } catch (e) { val = null; }
  ownProfCache = { at: now, val: val };
  return val;
}

function buildEncounterAnalysis(encId, ex, payload, rawRows) {
  const num = function (v) { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const r1 = function (v) { return Math.round(v * 10) / 10; };
  const r3 = function (v) { return Math.round(v * 1000) / 1000; };
  const pct100 = function (x) { return Math.round(Math.max(0, Math.min(1, x)) * 1000) / 10; };

  const sm = payload.summary || {};
  const disp = payload.display || {};
  const markRes = readEncounterMarks(encId);
  const markBySid = new Map(), markByName = new Map();
  for (const m of (markRes && markRes.rows) || []) {
    if (!m) continue;
    if (m.sid) markBySid.set(String(m.sid), m);
    if (m.name) markByName.set(String(m.name), m);
  }

  // ---- 玩家一览 ----
  // 本地玩家没确认角色/身份时，终态载荷里的这一行没有名字也没有职业（如 selfSummary.localSourceId 指向的行）。
  // 给它和时间轴一致的占位名，避免分析页出现空名字，也避免后面补玩家时把同一个人当成两个玩家。
  const selfSum0 = payload.selfSummary || {};
  const localSid = selfSum0.localSourceId != null ? String(selfSum0.localSourceId) : '';
  const players = [];
  const bySid = new Map();
  for (const r of rawRows) {
    if (!r) continue;
    const sid = r.sourceId != null ? String(r.sourceId) : '';
    const rawName = r.playerName != null ? r.playerName : (r.sourceName != null ? r.sourceName : r.sourceLabel);
    let name = rawName != null ? String(rawName).trim() : '';
    if ((!name || name.toLowerCase() === 'null') && sid) {
      name = sid === localSid ? '本地玩家（未记录名字）' : ('未知玩家 #' + sid);
    }
    if (!name && !sid) continue;
    if (name.toLowerCase() === 'null') continue;
    const mk = markBySid.get(sid) || markByName.get(name) || null;
    const dmg = Math.max(0, num(r.totalDamage != null ? r.totalDamage : r.damage));
    const il = r.itemLevel != null ? Number(r.itemLevel) : (r.gearScore != null ? Number(r.gearScore) : null);
    const p = {
      sid: sid, name: name, cls: r.classId != null ? Number(r.classId) : null,
      role: mk ? mk.role : (r.isEsther === true ? 'npc' : (isSupportRow(r) ? 'support' : 'dps')),
      share: mk ? mk.share : null,
      teamCon: mk ? mk.teamCon : null,
      raidCon: mk ? mk.raidCon : null,
      il: il != null && Number.isFinite(il) ? r1(il) : null,
      dmg: dmg,
      dps: r1(num(r.dps)),
      hits: num(r.hitCount), crits: num(r.critCount),
      critRate: r.critRate != null && Number.isFinite(Number(r.critRate)) ? r3(Number(r.critRate)) : null,
      addDmg: r.addDamage != null ? num(r.addDamage) : null,
      hyper: r.hyperAwakeningDamage != null ? num(r.hyperAwakeningDamage) : null,
      stagger: r.stagger != null ? num(r.stagger) : null,
      counter: r.counterCount != null ? num(r.counterCount) : null,
      block: r.blockCount != null ? num(r.blockCount) : null,
      incap: r.incapacitatedCount != null ? num(r.incapacitatedCount) : null,
      incapMs: r.incapacitatedMs != null ? num(r.incapacitatedMs) : null,
      party: r.partyGroupIndex != null ? Number(r.partyGroupIndex) : null
    };
    players.push(p);
    if (sid) bySid.set(sid, p);
  }
  players.sort(function (a, b) { return b.dmg - a.dmg; });
  const totalAll = players.reduce(function (s, p) { return s + p.dmg; }, 0);
  for (const p of players) if (p.share == null && p.role !== 'npc' && totalAll > 0) p.share = r3(p.dmg / totalAll);

  // ---- 技能明细（每个玩家每个技能一行）----
  const skills = [];
  const ssr = Array.isArray(payload.sourceSkillRows) && payload.sourceSkillRows.length
    ? payload.sourceSkillRows
    : (Array.isArray(payload.displaySourceSkillRows) ? payload.displaySourceSkillRows : []);
  for (const r of ssr) {
    if (!r) continue;
    const sid = r.sourceId != null ? String(r.sourceId) : '';
    const p = bySid.get(sid);
    if (!p) continue;
    const dmg = Math.max(0, num(r.totalDamage));
    const skId = r.skillId != null ? Number(r.skillId) : 0;
    const hits = num(r.hitCount), casts = num(r.castCount);
    if (!dmg && !hits && !casts) continue;
    const meta = skId ? (getSkillMeta()[String(skId)] || null) : null;
    let nm = r.skillName != null ? String(r.skillName).trim() : '';
    const genericName = !nm || /^Skill\s+\d+$/i.test(nm);
    if (genericName) nm = (meta && meta[0]) ? String(meta[0]) : '';
    let icon = iconFileOk(r.skillIcon) ? String(r.skillIcon) : '';
    // 载荷里没有真实技能名时（如官方把刀锋 25000 写成 Skill 25000 并带上诗人的咏叹调图标），
    // 图标以本地 skill_meta 为准，避免分析页显示成别的职业的技能
    if (genericName && meta && meta[1] && iconFileOk(meta[1])) icon = String(meta[1]);
    skills.push({
      sid: sid, sk: skId,
      name: nm || (skId === 0 ? '其他（未归类）' : ''),
      icon: icon,
      dmg: dmg,
      share: p.dmg > 0 ? r3(Math.min(1, dmg / p.dmg)) : 0,
      dps: r1(num(r.dps)),
      hits: hits, crits: num(r.critCount),
      critRate: r.critRate != null && Number.isFinite(Number(r.critRate)) ? r3(Number(r.critRate)) : null,
      casts: casts,
      maxHit: num(r.maxDamage),
      stagger: num(r.stagger),
      back: r.backAttackRate != null && Number.isFinite(Number(r.backAttackRate)) ? r3(Number(r.backAttackRate)) : null,
      front: r.frontAttackRate != null && Number.isFinite(Number(r.frontAttackRate)) ? r3(Number(r.frontAttackRate)) : null,
      hyper: r.isHyperAwakening === true || undefined,
      special: r.special === true || undefined
    });
  }
  skills.sort(function (a, b) { return b.dmg - a.dmg; });

  // 每个玩家的汇总：施放次数、最高单次、背击率 / 头击率（按各技能伤害加权）
  const agg = new Map();
  for (const s of skills) {
    let a = agg.get(s.sid);
    if (!a) { a = { casts: 0, wDmg: 0, backW: 0, frontW: 0, backHas: false, frontHas: false, maxHit: 0 }; agg.set(s.sid, a); }
    a.casts += num(s.casts);
    if (s.maxHit > a.maxHit) a.maxHit = s.maxHit;
    if (s.dmg > 0) {
      a.wDmg += s.dmg;
      if (s.back != null) { a.backW += s.back * s.dmg; a.backHas = true; }
      if (s.front != null) { a.frontW += s.front * s.dmg; a.frontHas = true; }
    }
  }
  for (const p of players) {
    const a = agg.get(p.sid);
    p.casts = a ? a.casts : 0;
    p.maxHit = a ? a.maxHit : 0;
    p.backRate = a && a.wDmg > 0 && a.backHas ? r3(a.backW / a.wDmg) : null;
    p.frontRate = a && a.wDmg > 0 && a.frontHas ? r3(a.frontW / a.wDmg) : null;
    p.pos = (p.backRate || 0) >= (p.frontRate || 0) ? 'back' : 'front';
  }

  // ---- 增益覆盖 ----
  const bs = payload.buffStats && typeof payload.buffStats === 'object' ? payload.buffStats : {};
  const catalog = bs.buffCatalog && typeof bs.buffCatalog === 'object' ? bs.buffCatalog : {};
  const bmeta = getBuffMeta();
  function buffInfo(id) {
    const key = String(id);
    const c = catalog[key] || null;
    const bm = bmeta[key] || null;
    let icon = c && c.icon ? String(c.icon) : ((bm && bm[1]) || '');
    if (!iconFileOk(icon)) icon = '';
    return {
      id: key,
      name: (c && c.name ? String(c.name) : ((bm && bm[0]) || ('#' + key))),
      icon: icon,
      ug: (c && c.uniqueGroup ? String(c.uniqueGroup) : ''),
      sup: !!(c && c.isSupportPartyBuff),
      sub: (c && c.subCategory ? String(c.subCategory) : ''),
      cat: (c && c.category ? String(c.category) : '')
    };
  }
  // 同一个烙印在上层覆盖列表里可能以职业专属名字出现（光明烙印 / 音符烙印 / 墨汁烙印 / 水墨印记 / 圣光之痕），
  // 方舟网格又单独记一条「烙印痕迹」；它们其实是同一个烙印效果。展示时统一合并成一条「烙印痕迹」，
  // 用统一图标 buff_96.png，覆盖取最大值（同一效果重叠，不相加）。
  const BRAND_TRACE_ICON = 'buff_96.png';
  function isBrandInfo(bi) {
    if (!bi) return false;
    if (bi.ug === '210230') return true;
    return /^(烙印痕迹|光明烙印|音符烙印|墨汁烙印|水墨印记|圣光之痕)$/.test(bi.name || '');
  }
  // 每个玩家：他的伤害里有多少是在某个增益/减益生效时打出的
  // 料理、宠物这类全程常驻的增益没有分析意义，直接跳过
  const buffByPlayer = [];
  if (Array.isArray(bs.bySource) && bs.bySource.length) {
    const orderMap = new Map(players.map(function (p, i) { return [p.sid, i]; }));
    for (const src of bs.bySource) {
      if (!src) continue;
      const p = bySid.get(String(src.sourceId));
      if (!p || p.role === 'npc' || !(p.dmg > 0)) continue;
      const merged = new Map();
      for (const fld of ['buffedBy', 'debuffedBy']) {
        const mp = src[fld];
        if (!mp || typeof mp !== 'object') continue;
        for (const k of Object.keys(mp)) {
          const v = num(mp[k]);
          if (v > 0) merged.set(k, (merged.get(k) || 0) + v);
        }
      }
      const cand = Array.from(merged.entries())
        .map(function (x) { return { key: x[0], covered: x[1], bi: buffInfo(x[0]) }; })
        .filter(function (x) {
          if (x.bi.sub === 'cook' || x.bi.sub === 'pet') return false;
          // 输出职业身上常驻的“方舟被动”全队增益人人都有，不说明任何事，跳过
          if (p.role !== 'support' && x.bi.sub === 'arkpassive') return false;
          return true;
        });
      // 同一个 buff 可能对应多个编号（比如技能版和被动版同名），按名字合并只留覆盖最高的一条；
      // 各种职业专属的烙印与「烙印痕迹」合并成一条统一的「烙印痕迹」
      const seen = new Map();
      for (const x of cand) {
        const gk = isBrandInfo(x.bi) ? '#brand' : x.bi.name;
        const ex = seen.get(gk);
        if (!ex || x.covered > ex.covered) seen.set(gk, x);
      }
      const rows = Array.from(seen.entries())
        .map(function (ent) {
          const x = ent[1];
          if (ent[0] !== '#brand') return x;
          const ic = iconFileOk(BRAND_TRACE_ICON) ? BRAND_TRACE_ICON : x.bi.icon;
          return {
            key: x.key, covered: x.covered,
            bi: Object.assign({}, x.bi, { name: '烙印痕迹', icon: ic, sup: false, cat: 'debuff', sub: 'arkgrid' })
          };
        })
        .sort(function (a, b) { return b.covered - a.covered; })
        .slice(0, 10)
        .map(function (x) {
          return { id: x.bi.id, name: x.bi.name, icon: x.bi.icon, sup: x.bi.sup, sub: x.bi.sub, cat: x.bi.cat, covered: Math.round(x.covered), rate: pct100(x.covered / p.dmg) };
        })
        .filter(function (b) { return b.rate > 0; });
      if (rows.length) buffByPlayer.push({ sid: p.sid, rows: rows });
    }
    buffByPlayer.sort(function (a, b) { return (orderMap.get(a.sid) || 0) - (orderMap.get(b.sid) || 0); });
  }
  // 辅助数据：原版插件在终态载荷的 byCaster[].finalEffectiveness 里已经算好每个辅助的 4 项覆盖率
  // （brand = 烙印；buff_837/838/839.png = 加攻 / Z / T）。不同职业、不同技能对应的原始 buff 编号会变，
  // 这里只认插件汇总好的 key，不再自己从 partyBuffedBy 里挑队伍增益（避免把护盾等也算进来）。
  const SUPPORT_METRICS = [
    { keys: ['brand'], name: '烙印', icon: BRAND_TRACE_ICON },
    { keys: ['buff_837.png', 'buff_837'], name: '加攻', icon: 'buff_837.png' },
    { keys: ['buff_838.png', 'buff_838'], name: 'Z', icon: 'buff_838.png' },
    { keys: ['buff_839.png', 'buff_839'], name: 'T', icon: 'buff_839.png' }
  ];
  const buffByCaster = [];
  if (Array.isArray(bs.byCaster)) {
    const seenCasters = new Set();
    for (const c of bs.byCaster) {
      if (!c) continue;
      const sid = c.casterSourceId != null ? String(c.casterSourceId) : '';
      const p = bySid.get(sid);
      if (!p) continue;
      // 只列辅助职业；输出职业自带的团队增益不展示
      if (p.role !== 'support') continue;
      if (seenCasters.has(sid)) continue;
      const fe = c.finalEffectiveness && typeof c.finalEffectiveness === 'object' ? c.finalEffectiveness : null;
      if (!fe) continue;
      const rows = [];
      for (const m of SUPPORT_METRICS) {
        let v = null;
        for (const k of m.keys) if (fe[k] && typeof fe[k] === 'object') { v = fe[k]; break; }
        if (!v) continue;
        const covered = Math.max(0, Math.round(num(v.buffedDamage)));
        const total = Math.max(0, Math.round(num(v.totalDamage)));
        const raw = v.rate != null && Number.isFinite(Number(v.rate)) ? Number(v.rate) : (total > 0 ? covered / total : NaN);
        const rate = Number.isFinite(raw) ? Math.round(Math.max(0, Math.min(1, raw)) * 1000) / 10 : null;
        rows.push({
          id: m.keys[0], name: m.name,
          icon: iconFileOk(m.icon) ? m.icon : '',
          sup: true, sub: 'supportbuff', cat: 'buff',
          covered: covered, total: total, rate: rate
        });
      }
      if (!rows.length) continue;
      seenCasters.add(sid);
      buffByCaster.push({ sid: sid, name: p.name, cls: p.cls, role: p.role, rows: rows });
    }
    buffByCaster.sort(function (a, b) {
      const ar = a.rows[0] && a.rows[0].rate != null ? a.rows[0].rate : -1;
      const br = b.rows[0] && b.rows[0].rate != null ? b.rows[0].rate : -1;
      return br - ar;
    });
  }

  // ---- 伤害来源拆解 ----
  // 插件已经算好"每位辅助给某个玩家贡献了多少加成伤害"(supportIndicators.pairs)，
  // 再把这位辅助的贡献按他各项增益的覆盖伤害 × 强度比例拆开（同一个人同一时间可以叠多个增益，所以是近似分配，合计与插件总账一致）。
  // 数值依据：能从游戏增益表/描述直接读到的用原值（换算成“生效期间占总伤害的比例” x/(1+x)）；
  // 攻击力加成的增益（绘日 / 解忧画卷 / 天籁之音等）不是固定的伤害百分比，
  // 而是“加上施放者基本攻击力的若干成”，这里按增益总账取等效强度估值约 15%。
  // 超觉醒类（米尔铭刻 319506）只加超觉醒技能，按等效 3% 算。
  // 自身增益的增伤系数（从游戏增益表 SkillBuff.passiveoption 读出）：
  // ap=攻击力提升 ev=进化型伤害提升 sd=技能伤害提升 crit=暴击率提升 cd=暴击伤害提升；数值是“生效期间”的增伤，不带覆盖率
  const SELF_BD = {
    '161201': {ap:0.06}, // 激怒
    '190916': {sd:0.4}, // 抉择
    '191542': {crit:0.03}, // 增加暴击率
    '191826': {cd:0.5}, // 锋利牌刃
    '192611': {cd:0.5}, // 锋利牌刃
    '201618': {crit:0.06}, // 光之成长
    '220307': {ap:0.2}, // 进攻准备
    '220801': {crit:0.02}, // 勇猛咆哮
    '221229': {ap:0.3}, // 进攻准备
    '221604': {ap:0.2}, // 进攻准备
    '242460': {ap:0.06}, // 队伍：斗志强化
    '260401': {crit:0.15}, // 混沌
    '314109': {cd:0.25}, // 独享画卷
    '341706': {crit:0.02}, // 恋歌功法
    '357588': {ap:0.06}, // 队伍：斗志强化
    '460501': {crit:0.2}, // 鬼神化
    '500236': {crit:0.3,cd:0.55}, // 燃烧
    '521709': {ap:0.009}, // 肾上腺素
    '521710': {ap:0.009}, // 肾上腺素
    '521711': {ap:0.009}, // 肾上腺素
    '521712': {ap:0.009}, // 肾上腺素
    '521713': {ap:0.009}, // 肾上腺素
    '521732': {ap:0.0138}, // 肾上腺素
    '521733': {ap:0.0138}, // 肾上腺素
    '521749': {ap:0.015}, // 肾上腺素
    '521750': {ap:0.015}, // 肾上腺素
    '521751': {ap:0.015}, // 肾上腺素
    '521752': {ap:0.015}, // 肾上腺素
    '521753': {ap:0.015}, // 肾上腺素
    '521769': {ap:0.0173}, // 肾上腺素
    '521770': {ap:0.0173}, // 肾上腺素
    '521771': {ap:0.0173}, // 肾上腺素
    '521772': {ap:0.0173}, // 肾上腺素
    '521773': {ap:0.0173}, // 肾上腺素
    '521790': {ap:0.0185}, // 肾上腺素
    '521793': {ap:0.0185}, // 肾上腺素
    '521809': {crit:0.14}, // 振奋感
    '521810': {crit:0.155}, // 振奋感
    '521811': {crit:0.17}, // 振奋感
    '521812': {crit:0.185}, // 振奋感
    '521813': {crit:0.2}, // 振奋感
    '521832': {crit:0.185}, // 振奋感
    '521833': {crit:0.2}, // 振奋感
    '521849': {crit:0.14}, // 振奋感
    '521850': {crit:0.155}, // 振奋感
    '521851': {crit:0.17}, // 振奋感
    '521852': {crit:0.185}, // 振奋感
    '521853': {crit:0.2}, // 振奋感
    '521869': {crit:0.14}, // 振奋感
    '521870': {crit:0.155}, // 振奋感
    '521871': {crit:0.17}, // 振奋感
    '521872': {crit:0.185}, // 振奋感
    '521873': {crit:0.2}, // 振奋感
    '521893': {crit:0.2}, // 振奋感
    '522013': {ap:0.0054}, // 以太充能
    '523413': {ap:0.116}, // 力量之珠
    '523433': {ap:0.128}, // 力量之珠
    '523451': {ap:0.123}, // 力量之珠
    '523453': {ap:0.131}, // 力量之珠
    '523473': {ap:0.137}, // 力量之珠
    '523493': {ap:0.14}, // 力量之珠
    '523513': {crit:0.174}, // 闪光珠
    '523533': {crit:0.192}, // 闪光珠
    '523553': {crit:0.1965}, // 闪光珠
    '523573': {crit:0.2055}, // 闪光珠
    '523593': {crit:0.21}, // 闪光珠
    '2000362': {ev:0.14}, // 热情之舞2
    '2160050': {ap:0.24}, // 激怒
    '2340904': {crit:0.2}, // 恋歌功法
    '10080102': {crit:0.3}, // 暴走
    '10080112': {crit:0.3}, // 暴走
  };

  // 自身增益的增伤系数（ap=攻击力 ev=进化型伤害 sd=技能伤害 crit=暴击率 cd=暴击伤害）：
  // 优先从 buff_meta.json 读（build_meta.js 已把游戏增益表 SkillBuff.passiveoption 的增伤数值写进去了），
  // 这样新版本新增的增益不用再手写；读不到才退回下面这张手写表。
  function selfStrength(id) {
    const bm = bmeta[String(id)];
    const st = bm && bm[4];
    if (st && typeof st === 'object' && Object.keys(st).length) return st;
    return SELF_BD[String(id)] || null;
  }

  const BD_STRENGTH = {
    '314010': 0.15,   // 绘日（攻击力加成）估算等效增伤
    '314181': 0.15,   // 解忧画卷（攻击力加成）
    '314184': 0.15,   // 解忧画卷（另一档编号）
    '310506': 0.1071, // 月隐 12%
    '310509': 0.1071, // 月隐 12%（另一档编号）
    '319506': 0.03,   // 米尔铭刻（超觉醒）20%，只作用于超觉醒技能
    '319503': 0.0909, // 米尔铭刻 10%
    '314260': 0.0909, // 水墨印记 10%
    '608243000': 0.0291, // 烙印痕迹 3%
    '605100062': 0.0206, // 腐蚀 2.1%
    '605100061': 0.0206, // 腐蚀 2.1%（另一档编号）
    '605100063': 0.0206, // 腐蚀 2.1%（另一档编号）
    // 队友给的减益 / 团队增益（不是辅助，但也让伤害变高）
    '161210': 0.0566, // 队伍：伤害增幅 6%
    '493103': 0.0566, // 队伍：伤害增幅 6%（方舟被动）
    '340810': 0.0909, // 弱点击破 10%
    '381203': 0.0909, // 队伍：暴露弱点 10%
    '180111': 0.0566, // 队伍：破甲 6%
    '32240': 0.1667 // 破坏防御（手雷）约 20%
  };
  // 每个施放者给全队挂了哪些增益（用来判断某个增益是谁给的；同职业两个辅助都挂同一种时按全队覆盖比例分）
  const casterMaps = new Map();
  const buffPartyTot = new Map();
  if (Array.isArray(bs.byCaster)) {
    for (const c of bs.byCaster) {
      if (!c) continue;
      const cs = c.casterSourceId != null ? String(c.casterSourceId) : '';
      if (!cs) continue;
      const m = {};
      // 覆盖统计按“队伍”分开：每个队伍的辅助覆盖只算给本队（两队合计会把本队辅助的加成压一半）
      const pk = c.partyGroupIndex != null ? String(c.partyGroupIndex) : '';
      m.party = pk;
      for (const fld of ['partyBuffedBy', 'partyDebuffedBy']) {
        m[fld] = (c[fld] && typeof c[fld] === 'object') ? c[fld] : {};
        for (const k of Object.keys(m[fld])) {
          const v = num(m[fld][k]);
          if (v > 0) {
            const kk = k + '|' + pk;
            buffPartyTot.set(kk, (buffPartyTot.get(kk) || 0) + v);
          }
        }
      }
      casterMaps.set(cs, m);
    }
  }
  const srcCov = new Map();
  if (Array.isArray(bs.bySource)) for (const s of bs.bySource) if (s) srcCov.set(String(s.sourceId), s);
  // 辅助这一侧：认识具体数值的用数值，其余辅助增益按类别给一个保守的等效强度（只影响同一辅助内部几项之间的分配比例）
  function supportWeight(k) {
    if (k === '32240') return 0;
    if (BD_STRENGTH[k]) return BD_STRENGTH[k];
    const c = catalog[k] || {};
    if (c.subCategory === 'battleitem' || c.subCategory === 'cook' || c.subCategory === 'pet') return 0;
    if (c.buffType === 'attack_power_amplify') return 0.15;
    if (c.isSupportPartyBuff === true || c.subCategory === 'supportbuff') return 0.07;
    if (c.buffType === 'instant_stat_amplify' || c.buffType === 'skill_damage_amplify') return 0.05;
    return 0;
  }
  // 队友 / 自身给的增伤、易伤类增益的强度：固定表里有的用固定值，没有就按减益名字给保守值（增伤 6%、破甲 6%、暴露弱点 / 弱点击破 10%）
  function debuffStrength(k) {
    if (BD_STRENGTH[k]) return BD_STRENGTH[k];
    const c = catalog[k] || {};
    const nm = String(c.name || '').replace(/<[^>]+>/g, '');
    if (c.buffType !== 'instant_stat_amplify' && c.buffType !== 'skill_damage_amplify' && c.buffType !== 'directional_attack_amplify') return 0;
    if (/腐蚀化/.test(nm)) return 0.1071;
    if (/破甲|减少防御力/.test(nm)) return 0.0566;
    if (/暴露弱点|弱点暴露/.test(nm)) return 0.0909;
    if (/弱点击破/.test(nm)) return 0.0909;
    if (/伤害增幅/.test(nm)) return 0.0566;
    if (/斗志强化/.test(nm)) return 0.0566;
    return 0.06;
  }
  // 全团共享的手雷类减益（黑暗手雷「破坏防御」等）：一个人丢、全团谁都能吃到，跟丢的人在哪一队、是不是辅助无关。
  // 插件按“谁丢的”分时段记录覆盖（各施放者的覆盖互不重叠，加总 = 整段覆盖），
  // 所以这里把所有施放者（自己 / 队友 / 别的队 / 辅助）的覆盖加总合并成一项，归「全团共享」，不再按施放者拆成自身 / 队友。
  function commonDebuffStrength(k) {
    const c = catalog[k] || {};
    if (c.subCategory !== 'battleitem' || c.category !== 'debuff') return 0;
    if (k === '32240' || k === '32246') return BD_STRENGTH['32240'];
    const nm = String(c.name || '').replace(/<[^>]+>/g, '');
    if (/破坏防御/.test(nm)) return BD_STRENGTH['32240'];
    return 0;
  }
  const siPairs = (bs.supportIndicators && Array.isArray(bs.supportIndicators.pairs)) ? bs.supportIndicators.pairs : [];
  const bdAgg = new Map();
  for (const pr of siPairs) {
    if (!pr) continue;
    const t = String(pr.targetSourceId || ''), c = String(pr.contributorSourceId || '');
    const amt = num(pr.amount);
    if (!t || !c || !(amt > 0)) continue;
    const p = bySid.get(t);
    if (!p || p.role === 'npc' || !(p.dmg > 0)) continue;
    const src = srcCov.get(t);
    const cm = casterMaps.get(c);
    if (!src || !cm) continue;
    const caster = bySid.get(c);
    const casterName = caster ? caster.name : '辅助';
    let st = bdAgg.get(t);
    if (!st) { st = { bonus: 0, items: new Map() }; bdAgg.set(t, st); }
    st.bonus += amt;
    const aggName = new Map();
    // 自身吃到的增益：同队有两个同职业辅助时，按该施放者在本队的覆盖占比折算到这个人身上
    const bmp = src.buffedBy && typeof src.buffedBy === 'object' ? src.buffedBy : {};
    for (const k of Object.keys(bmp)) {
      const v = num(bmp[k]), w = supportWeight(k);
      if (!(v > 0) || !w) continue;
      const mine = num(cm.partyBuffedBy[k]), all = buffPartyTot.get(k + '|' + cm.party) || 0;
      if (!(mine > 0) || !(all > 0)) continue;
      const bi = buffInfo(k);
      const cur = aggName.get(bi.name);
      const ww = v * (mine / all) * w;
      if (cur) { cur.w += ww; if (!cur.bi.icon && bi.icon) cur.bi = bi; }
      else aggName.set(bi.name, { bi: bi, w: ww });
    }
    // 减益：有逐施放者的精确覆盖就用精确值
    const dmp = src.debuffedBy && typeof src.debuffedBy === 'object' ? src.debuffedBy : {};
    const dbc = src.debuffedByCaster && typeof src.debuffedByCaster === 'object' ? src.debuffedByCaster : {};
    for (const k of Object.keys(dmp)) {
      const v = num(dmp[k]), w = supportWeight(k);
      if (!(v > 0) || !w) continue;
      let vc = 0;
      if (dbc[k] && typeof dbc[k] === 'object') vc = num(dbc[k][c]);
      else {
        const mine = num(cm.partyDebuffedBy[k]), all = buffPartyTot.get(k + '|' + cm.party) || 0;
        vc = (mine > 0 && all > 0) ? v * (mine / all) : 0;
      }
      if (!(vc > 0)) continue;
      const bi = buffInfo(k);
      const cur = aggName.get(bi.name);
      const ww = vc * w;
      if (cur) { cur.w += ww; if (!cur.bi.icon && bi.icon) cur.bi = bi; }
      else aggName.set(bi.name, { bi: bi, w: ww });
    }
    const list = Array.from(aggName.values());
    const wSum = list.reduce(function (s, x) { return s + x.w; }, 0);
    const put = function (key, name, icon, sub, cat, dmg) {
      const ex = st.items.get(key);
      if (ex) ex.dmg += dmg;
      else st.items.set(key, { name: name, icon: icon, src: casterName, srcSid: c, sub: sub, cat: cat, dmg: dmg });
    };
    if (wSum > 0) {
      for (const x of list) put(x.bi.name + '|' + c, x.bi.name, x.bi.icon, x.bi.sub, x.bi.cat, amt * x.w / wSum);
    } else {
      put('__other|' + c, '其它加成', '', '', '', amt);
    }
  }
  // 队友给的减益 / 团队增益（不是辅助，但也让伤害变高）：同一种增益只取覆盖最高的那位施放者，按强度依次从剩余伤害里折算，避免重叠重复相加
  const supByTarget = new Map();
  for (const pr of siPairs) {
    if (!pr || pr.targetSourceId == null) continue;
    const t = String(pr.targetSourceId);
    if (!supByTarget.has(t)) supByTarget.set(t, new Set());
    supByTarget.get(t).add(String(pr.contributorSourceId || ''));
  }
  const mateByTarget = new Map();
  // 自己给自己（以及全队）挂的增减益：比如输出职业自己的「队伍：伤害增幅」「破甲」「弱点暴露」「烙印痕迹」，
  // 这些只出现在 debuffedByCaster 里（不在 buffedBySelf 里），以前按“自己不算队友”直接扔掉，现在归到自身增益
  const selfDebuffByTarget = new Map();
  // 全团共享的手雷类减益（破坏防御）：所有人（含跨队、辅助）的覆盖加总，合并成一项
  const commonDebuffByTarget = new Map();
  // 全队所有辅助（自己队的 + 另一队的）：另一队辅助的减益不算进这个人的“队友加成”，
  // 插件自己的辅助贡献总账（supportIndicators）也只把同队辅助的加成算给这个人。
  const supIds = new Set();
  for (const x of players) if (x && x.role === 'support' && x.sid) supIds.add(x.sid);
  if (Array.isArray(bs.byCaster)) for (const c of bs.byCaster) if (c && c.isSupport === true && c.casterSourceId != null) supIds.add(String(c.casterSourceId));
  for (const p of players) {
    if (!p || p.role === 'npc' || !(p.dmg > 0)) continue;
    const src = srcCov.get(p.sid);
    const dbc = src && src.debuffedByCaster && typeof src.debuffedByCaster === 'object' ? src.debuffedByCaster : null;
    if (!dbc) continue;
    const sups = supByTarget.get(p.sid) || new Set();
    const mm = new Map();
    const sdm = new Map();
    const cmm = new Map();
    for (const k of Object.keys(dbc)) {
      if (!dbc[k] || typeof dbc[k] !== 'object') continue;
      const cw = commonDebuffStrength(k);
      if (cw) {
        let tot = 0;
        for (const cid of Object.keys(dbc[k])) { const vv = num(dbc[k][cid]); if (vv > 0) tot += vv; }
        if (!(tot > 0)) continue;
        const bi = buffInfo(k);
        const ex = cmm.get(bi.name);
        if (!ex || tot > ex.cov) cmm.set(bi.name, { k: k, cov: tot, bi: bi, c: cw });
        continue;
      }
      const w = debuffStrength(k);
      if (!w) continue;
      const bi = buffInfo(k);
      // 同一种增益/减益（同一个 uniqueGroup）只取覆盖最高的那一次；不同职业各自带的同名“队伍：伤害增幅”是不同的组，可以同时生效
      const gkey = bi.ug || bi.name;
      for (const cid of Object.keys(dbc[k])) {
        const vc = num(dbc[k][cid]);
        if (!(vc > 0)) continue;
        if (cid === p.sid) {
          // 辅助自己的减益已经算在官方归因里，不重复加
          if (p.role === 'support') continue;
          const exs = sdm.get(gkey);
          if (!exs || vc > exs.vc) sdm.set(gkey, { k: k, vc: vc, bi: bi, c: w });
          continue;
        }
        if (sups.has(cid) || supIds.has(cid)) continue;
        const caster = bySid.get(cid);
        if (!caster || caster.role === 'npc' || caster.role === 'support') continue;
        // 只算同队队友：别的队伍的输出给的减益 / 团队增益不算这个人的加成
        if (p.party != null && caster.party != null && Number(caster.party) !== Number(p.party)) continue;
        const ex = mm.get(gkey + '|' + cid);
        if (!ex || vc > ex.vc) mm.set(gkey + '|' + cid, { k: k, vc: vc, bi: bi, caster: caster, c: w });
      }
    }
    if (mm.size) mateByTarget.set(p.sid, mm);
    if (sdm.size) selfDebuffByTarget.set(p.sid, sdm);
    if (cmm.size) commonDebuffByTarget.set(p.sid, cmm);
  }
  // 自己给自己的增伤增益（职业增幅、刻印、方舟被动等）：buffedBySelf 里的逐项覆盖 + 增益表的增伤数值
  const selfByTarget = new Map();
  // 辅助职业的方舟被动队伍增益（如战斗祝福、热情之舞）：插件标了 isSupportPartyBuff，虽然抓包里施放者写的是本人，实际是辅助给的，记到同队辅助头上
  const supEstByTarget = new Map();
  const supByParty = new Map();
  for (const x of players) {
    if (x && x.role === 'support' && x.sid) {
      const pk = x.party != null ? String(x.party) : '';
      if (!supByParty.has(pk)) supByParty.set(pk, x);
    }
  }
  for (const p of players) {
    if (!p || p.role === 'npc' || !(p.dmg > 0)) continue;
    const src = srcCov.get(p.sid);
    const bself = src && src.buffedBySelf && typeof src.buffedBySelf === 'object' ? src.buffedBySelf : null;
    if (!bself) continue;
    const crit = p.critRate != null && p.critRate > 0.05 && p.critRate < 1 ? p.critRate : 0.65;
    const kCrit = 1 / (1 + crit);        // 每 1% 暴击率折合成的增伤（暴击按 2 倍伤害算）
    const kCd = crit / (1 + crit);       // 每 1% 暴击伤害折合成的增伤
    const mySup = p.role !== 'support' ? (supByParty.get(p.party != null ? String(p.party) : '') || null) : null;
    const mm = new Map();
    const sm = new Map();
    for (const k of Object.keys(bself)) {
      const v = num(bself[k]); if (!(v > 0)) continue;
      const s = selfStrength(k); if (!s) continue;
      const c = (s.ap || 0) + (s.ev || 0) + (s.sd || 0) + (s.crit || 0) * kCrit + (s.cd || 0) * kCd;
      if (!(c > 0)) continue;
      const bi = buffInfo(k);
      const cc = catalog[k] || {};
      // 料理、宠物这类常驻增益没有分析意义，跳过（战斗药水是玩家自己喝的实际增伤，保留）
      if (bi.sub === 'cook' || bi.sub === 'pet') continue;
      const toSup = !!(mySup && cc.isSupportPartyBuff === true);
      const dst = toSup ? sm : mm;
      const ex = dst.get(bi.name);
      if (!ex || v > ex.vc) dst.set(bi.name, { k: k, vc: v, bi: bi, c: c, caster: toSup ? mySup : null });
    }
    if (mm.size) selfByTarget.set(p.sid, mm);
    if (sm.size) supEstByTarget.set(p.sid, sm);
  }
  // 官方逐条归因：有就用它做辅助分项（按效果逐项、精确），没有才退回上面的估算
  const official = loadOfficialByEnc(encId, ex);
  const skMeta = getSkillMeta();
  const charToSid = new Map();
  for (const r of rawRows) if (r && r.characterId != null && r.sourceId != null) charToSid.set(String(r.characterId), String(r.sourceId));
  function officialItemsFor(p) {
    if (!official || !official.byBen) return null;
    const eo = official.byBen[p.sid];
    if (!eo) return null;
    const merged = new Map();
    for (const effId of Object.keys(eo)) {
      const v = eo[effId]; const amt = num(v.amt);
      if (!(amt > 0)) continue;
      const mt = skMeta[effId] || null;
      const nm = mt && mt[0] ? String(mt[0]) : ('#' + effId);
      const ic = mt && mt[1] && iconFileOk(mt[1]) ? String(mt[1]) : '';
      // 这项效果主要是哪个辅助给的
      let topC = '', topA = -1;
      for (const cid of Object.keys(v.conts || {})) { const a = num(v.conts[cid]); if (a > topA) { topA = a; topC = cid; } }
      const csid = charToSid.get(topC) || '';
      const cp = bySid.get(csid);
      const k = nm + '|' + csid;
      const ex2 = merged.get(k);
      if (ex2) ex2.dmg += amt;
      else merged.set(k, { name: nm, icon: ic, src: cp ? cp.name : '辅助', srcSid: csid, sub: 'supportbuff', cat: 'buff', dmg: amt });
    }
    const list = Array.from(merged.values());
    return list.length ? list : null;
  }
  for (const p of players) {
    const st = bdAgg.get(p.sid);
    const mm = mateByTarget.get(p.sid);
    const smm = selfByTarget.get(p.sid);
    const sem = supEstByTarget.get(p.sid);
    const cmm = commonDebuffByTarget.get(p.sid);
    const offItems = officialItemsFor(p);
    if ((!st || !st.bonus) && !mm && !smm && !sem && !cmm && !offItems) continue;
    if (!(p.dmg > 0)) continue;
    let bonus = st ? Math.min(p.dmg, Math.round(st.bonus)) : 0;
    if (!st && offItems) bonus = Math.min(p.dmg, Math.round(offItems.reduce(function (s, x) { return s + x.dmg; }, 0)));
    const items = [];
    if (offItems) {
      // 合计对齐插件总账（正常完全一致；差一点时按比例缩放，保证三项相加 = 总伤害）
      const sum = offItems.reduce(function (s, x) { return s + x.dmg; }, 0);
      if (sum > 0 && Math.abs(sum - bonus) > 1) {
        const f = bonus / sum;
        for (const x of offItems) x.dmg = Math.round(x.dmg * f);
      }
      for (const x of offItems) {
        if (x.dmg > 0) items.push({ name: x.name, icon: x.icon, src: x.src, srcSid: x.srcSid, sub: x.sub, cat: x.cat, dmg: x.dmg, share: r3(x.dmg / p.dmg) });
      }
    } else if (st) {
      for (const x of st.items.values()) {
        items.push({ name: x.name, icon: x.icon, src: x.src, srcSid: x.srcSid, sub: x.sub, cat: x.cat, dmg: Math.round(x.dmg), share: r3(x.dmg / p.dmg) });
      }
    }
    let pool = p.dmg - bonus;
    // 自身增益 + 辅助被动估算 + 队友增益：每项先算“覆盖率 × 生效期间等效增伤”= eff，
    // 再按乘算模型分摊：基础伤害 = 剩余伤害 ÷ Π(1+eff)，每项贡献取 Shapley 值（对所有先后顺序取平均）。
    // 游戏里各类增伤本来就是相乘的，这样不依赖排序，也不会把后面的项越扣越少。
    const entries = [];
    if (smm) {
      for (const e of smm.values()) {
        const f = Math.max(0, Math.min(1, e.vc / p.dmg));
        const eff = Math.min(0.95, f * e.c);
        if (eff > 0.003) entries.push({ eff: eff, self: true, bi: e.bi, caster: p });
      }
    }
    // 自己给自己挂的增减益（队伍：伤害增幅 / 破甲 / 弱点暴露 等）
    const sdm = selfDebuffByTarget.get(p.sid);
    if (sdm) {
      for (const e of sdm.values()) {
        const f = Math.max(0, Math.min(1, e.vc / p.dmg));
        const eff = Math.min(0.95, f * e.c);
        if (!(eff > 0.003)) continue;
        let dup = null;
        for (const ent of entries) if (ent.self && ent.bi.name === e.bi.name) { dup = ent; break; }
        if (dup) { if (eff > dup.eff) dup.eff = eff; }
        else entries.push({ eff: eff, self: true, bi: e.bi, caster: p });
      }
    }
    if (sem) {
      for (const e of sem.values()) {
        const f = Math.max(0, Math.min(1, e.vc / p.dmg));
        const eff = Math.min(0.95, f * e.c);
        if (eff > 0.003) entries.push({ eff: eff, self: false, supEst: true, bi: e.bi, caster: e.caster });
      }
    }
    if (mm) {
      for (const e of mm.values()) {
        const f = Math.max(0, Math.min(1, e.vc / p.dmg));
        const eff = Math.min(0.95, f * e.c);
        if (eff > 0.003) entries.push({ eff: eff, self: false, bi: e.bi, caster: e.caster });
      }
    }
    // 全团共享的手雷减益（破坏防御）：覆盖 = 所有施放者覆盖之和，只算一项
    if (cmm) {
      for (const e of cmm.values()) {
        const f = Math.max(0, Math.min(1, e.cov / p.dmg));
        const eff = Math.min(0.95, f * e.c);
        if (eff > 0.003) entries.push({ eff: eff, self: false, common: true, bi: e.bi, caster: null });
      }
    }
    const estItems = [];
    if (entries.length && pool > 0) {
      // 多项式 poly[k] = Π(1 + t·eff_i) 中 t^k 的系数，poly(1) 就是全部估算项叠起来的倍率
      let poly = [1];
      for (const e of entries) {
        const nx = new Array(poly.length + 1).fill(0);
        for (let k = 0; k < poly.length; k++) { nx[k] += poly[k]; nx[k + 1] += poly[k] * e.eff; }
        poly = nx;
      }
      let factor = 0;
      for (const c of poly) factor += c;
      const base = pool / factor;
      for (const e of entries) {
        // 去掉自己后的乘积 Q(t) = poly(t) / (1 + t·eff)，贡献 = base · eff · ∫₀¹ Q(t) dt
        const q = new Array(poly.length - 1);
        q[0] = poly[0];
        for (let k = 1; k < q.length; k++) q[k] = poly[k] - q[k - 1] * e.eff;
        let integ = 0;
        for (let k = 0; k < q.length; k++) integ += q[k] / (k + 1);
        const dmg = Math.round(e.eff > 0 ? base * e.eff * integ : 0);
        if (!(dmg > 0)) continue;
        const it = { name: e.bi.name, icon: e.bi.icon, src: e.common ? '全团共享' : (e.self ? p.name : e.caster.name), srcSid: e.common ? '' : (e.self ? p.sid : e.caster.sid), sub: e.bi.sub, cat: e.bi.cat, dmg: dmg, share: r3(dmg / p.dmg) };
        if (e.self) it.self = true;
        else if (e.supEst) it.supEst = true;
        else if (e.common) it.common = true;
        else it.mate = true;
        estItems.push(it);
      }
    }
    for (const it of estItems) items.push(it);
    // 基础伤害 = 剩余伤害 − 各项估算贡献（四舍五入后补齐，保证三项相加正好等于总伤害）
    const estSum = estItems.reduce(function (s, x) { return s + x.dmg; }, 0);
    const own = Math.max(0, Math.round(pool) - estSum);
    const mate = Math.max(0, p.dmg - bonus - own);
    const clean = items.filter(function (x) { return x.dmg > 0; }).sort(function (a, b) { return b.dmg - a.dmg; });
    p.bd = { own: own, bonus: bonus, mate: mate, items: clean, off: !!offItems };
  }

  // ---- 自己的角色面板（有才返回；并且要跟这一场的本地玩家对得上）----
  let self = loadOwnProfile();
  if (self) {
    const ss = payload.selfSummary || {};
    const myName = ss.localPlayerName != null ? String(ss.localPlayerName).trim() : '';
    if (self.name && myName && self.name.toLowerCase() !== 'null' && self.name !== myName) self = null;
  }
  if (self) {
    const ss = payload.selfSummary || {};
    const my = players.find(function (p) {
      return (ss.localSourceId != null && p.sid === String(ss.localSourceId)) || (ss.localPlayerName && p.name === String(ss.localPlayerName));
    });
    self = Object.assign({}, self, { il: my && my.il != null ? my.il : null });
  }

  const overview = {
    boss: ex.boss_name || sm.bossName || '',
    raid: ex.raid_name || sm.bossRaidName || '',
    gate: ex.gate_name || sm.bossGateName || '',
    diff: ex.boss_difficulty || sm.bossDifficulty || '',
    bossOnly: disp.bossOnly === true || sm.bossOnly === true || undefined,
    durS: Math.round(num(sm.durationMs) / 1000 || num(ex.duration_seconds)),
    total: Math.round(num(sm.totalDamage) || totalAll),
    dps: Math.round(num(sm.dps)),
    hits: Math.round(num(sm.hitCount)),
    critRate: sm.critRate != null && Number.isFinite(Number(sm.critRate)) ? r3(Number(sm.critRate)) : null,
    players: players.length
  };

  const selfSum = payload.selfSummary || {};
  const localName = selfSum.localPlayerName != null ? String(selfSum.localPlayerName).trim() : '';

  return {
    id: encId, empty: false,
    overview: overview,
    players: players,
    skills: skills,
    buffByPlayer: buffByPlayer,
    buffByCaster: buffByCaster,
    localName: localName || null,
    self: self || null
  };
}

// 数据分析的玩家一览来自官方终态载荷；个别场次（短时间重开、掉线等）记录事件里有施放，
// 但终态载荷没把这个人纳入结算。为了和时间轴的玩家行保持一致，把同一时间窗口里只出现在
// 本地记录缓存里的施放者补进来（伤害按 0 计，技能按记录事件汇总）。
function augmentAnalysisWithRunCasters(analysis, run, start, end) {
  if (!analysis || analysis.empty || !run || !Array.isArray(run.players)) return;
  if (!(start > 0) || !(end > start)) return;
  const players = Array.isArray(analysis.players) ? analysis.players : [];
  const skills = Array.isArray(analysis.skills) ? analysis.skills : [];
  const bySid = new Map();
  const haveNames = new Set();
  for (const p of players) {
    if (!p) continue;
    if (p.sid) bySid.set(String(p.sid), p);
    if (p.name) haveNames.add(String(p.name).trim().toLowerCase());
  }
  function isPlaceholderName(n) {
    n = n == null ? '' : String(n).trim();
    return !n || n === '本地玩家（未记录名字）' || n.indexOf('未知玩家 #') === 0;
  }
  const meta = getSkillMeta();
  let skillNames = null;
  let added = 0;
  const durS = (end - start) / 1000;
  const round1 = function (v) { return Math.round(v * 10) / 10; };
  const round3 = function (v) { return Math.round(v * 1000) / 1000; };
  for (const rp of run.players) {
    if (!rp) continue;
    const name = rp.name != null ? String(rp.name).trim() : '';
    if (!name || name.toLowerCase() === 'null') continue;
    if (haveNames.has(name.toLowerCase())) continue;
    // 本地记录里的玩家如果其实就是终态载荷里同一个人（按 sourceId，或本地占位名 / 未知玩家 #ID），
    // 只补全载荷里缺失的名字/职业，不要再新增一行。典型情况：本地玩家没确认角色，
    // 载荷里是空名字的辅助行，本地记录里叫「本地玩家（未记录名字）」。
    let matched = null;
    if (Array.isArray(rp.sids)) {
      for (const s of rp.sids) {
        const hit = bySid.get(String(s));
        if (hit) { matched = hit; break; }
      }
    }
    if (!matched && name === '本地玩家（未记录名字）') {
      for (const p of players) {
        if (p && isPlaceholderName(p.name)) { matched = p; break; }
      }
    } else if (!matched && name.indexOf('未知玩家 #') === 0) {
      matched = bySid.get(name.slice('未知玩家 #'.length)) || null;
    }
    if (matched) {
      if (isPlaceholderName(matched.name)) matched.name = name;
      if (matched.cls == null && rp.classId != null) {
        matched.cls = rp.classId;
        if (matched.role !== 'support' && SUPPORT_CLASS_IDS.has(Number(rp.classId))) matched.role = 'support';
      }
      haveNames.add(name.toLowerCase());
      if (matched.name) haveNames.add(String(matched.name).trim().toLowerCase());
      continue;
    }
    const casts = Array.isArray(rp.k) ? rp.k.filter(function (c) {
      return Array.isArray(c) && c[0] >= start && c[0] <= end;
    }) : [];
    if (!casts.length) continue;

    let hits = 0, crits = 0, dmg = 0, maxHit = 0, backHits = 0, frontHits = 0, stagger = 0;
    const bySkill = new Map();
    for (const c of casts) {
      const chits = Number(c[2]) || 0;
      const ccrits = Number(c[3]) || 0;
      const cdmg = Math.max(0, Number(c[4]) || 0);
      const cmax = Math.max(0, Number(c[5]) || 0);
      const cback = Number(c[6]) || 0;
      const cfront = Number(c[7]) || 0;
      const cstag = Number(c[8]) || 0;
      hits += chits; crits += ccrits; dmg += cdmg; if (cmax > maxHit) maxHit = cmax;
      if (chits > 0) { backHits += cback; frontHits += cfront; }
      stagger += cstag;
      const sk = c[1] != null ? Number(c[1]) : 0;
      const key = String(sk);
      let a = bySkill.get(key);
      if (!a) { a = { sk: sk, casts: 0, hits: 0, crits: 0, dmg: 0, maxHit: 0, back: 0, front: 0, stagger: 0 }; bySkill.set(key, a); }
      a.casts++; a.hits += chits; a.crits += ccrits; a.dmg += cdmg;
      if (cmax > a.maxHit) a.maxHit = cmax;
      if (chits > 0) { a.back += cback; a.front += cfront; }
      a.stagger += cstag;
    }
    const clsRaw = rp.classId != null && Number.isFinite(Number(rp.classId)) ? Number(rp.classId) : null;
    const role = clsRaw != null && SUPPORT_CLASS_IDS.has(clsRaw) ? 'support' : 'dps';
    const critRate = hits > 0 ? round3(crits / hits) : null;
    const backRate = hits > 0 ? round3(backHits / hits) : null;
    const frontRate = hits > 0 ? round3(frontHits / hits) : null;
    players.push({
      sid: 'run:' + name, name: name, cls: clsRaw, role: role,
      share: 0, teamCon: null, raidCon: null, il: null,
      dmg: dmg, dps: round1(durS > 0 ? dmg / durS : 0),
      hits: hits, crits: crits, critRate: critRate,
      addDmg: null, hyper: null, stagger: stagger,
      counter: null, block: null, incap: null, incapMs: null,
      casts: casts.length, maxHit: maxHit, backRate: backRate, frontRate: frontRate,
      pos: (backRate || 0) >= (frontRate || 0) ? 'back' : 'front',
      party: null
    });
    haveNames.add(name.toLowerCase());
    added++;

    for (const sk of bySkill.values()) {
      const info = meta[String(sk.sk)] || null;
      if (!skillNames) skillNames = skillNamesCache || readSkillNames();
      const icon = info && iconFileOk(info[1]) ? String(info[1]) : '';
      const nm = (info && info[0]) || skillNames.get(String(sk.sk)) || (sk.sk === 0 ? '其他（未归类）' : '');
      skills.push({
        sid: 'run:' + name, sk: sk.sk,
        name: nm, icon: icon,
        dmg: sk.dmg,
        share: dmg > 0 ? round3(Math.min(1, sk.dmg / dmg)) : 0,
        dps: round1(durS > 0 ? sk.dmg / durS : 0),
        hits: sk.hits, crits: sk.crits,
        critRate: sk.hits > 0 ? round3(sk.crits / sk.hits) : null,
        casts: sk.casts,
        maxHit: sk.maxHit,
        stagger: sk.stagger,
        back: sk.hits > 0 ? round3(sk.back / sk.hits) : null,
        front: sk.hits > 0 ? round3(sk.front / sk.hits) : null
      });
    }
  }
  if (!added) return;
  players.sort(function (a, b) { return b.dmg - a.dmg; });
  skills.sort(function (a, b) { return b.dmg - a.dmg; });
  analysis.players = players;
  analysis.skills = skills;
  if (analysis.overview) analysis.overview.players = players.length;
}

function readEncounterAnalysis(encId) {
  if (analysisCache.has(encId)) return analysisCache.get(encId);
  let result;
  if (!DatabaseSync || !DB_FILE || !fileExists(DB_FILE)) {
    result = { id: encId, empty: true, error: '没有找到官方插件的战绩数据库。' };
  } else {
    let db;
    try {
      db = new DatabaseSync(DB_FILE, { readOnly: true });
      let ex = null;
      try {
        ex = db.prepare(
          'SELECT id, boss_name, gate_name, raid_name, boss_difficulty, duration_seconds, started_at, closed_at, run_dir FROM encounters WHERE id = ?'
        ).get(encId);
      } catch (e0) {
        ex = db.prepare(
          'SELECT id, boss_name, gate_name, raid_name, boss_difficulty, duration_seconds FROM encounters WHERE id = ?'
        ).get(encId);
      }
      if (!ex) result = { id: encId, empty: true, error: '没有这个场次。' };
      else {
        let payload = null;
        try {
          const f = db.prepare('SELECT payload_json FROM encounter_final_state WHERE encounter_row_id = ?').get(encId);
          if (f && f.payload_json) payload = JSON.parse(f.payload_json);
        } catch (e) { payload = null; }
        let rawRows = [];
        if (payload) {
          if (Array.isArray(payload.uiRows) && payload.uiRows.length) rawRows = payload.uiRows;
          else if (Array.isArray(payload.playerSnapshots) && payload.playerSnapshots.length) rawRows = payload.playerSnapshots;
          else if (Array.isArray(payload.sourceTotals) && payload.sourceTotals.length) rawRows = payload.sourceTotals;
        }
        if (!payload || !rawRows.length) {
          result = { id: encId, empty: true, error: '这一场官方记录里没有保存完整的战斗数据（战斗结束时的汇总缺失），所以生成不了分析。' };
        } else {
          result = buildEncounterAnalysis(encId, ex, payload, rawRows);
          if (!result.empty) {
            let runId = runDirName(ex.run_dir);
            if (!runId && ex.started_at) runId = matchRun(listRunDirs(), parseIsoMs(ex.started_at));
            if (runId) {
              const run = loadRunCache(runId);
              if (run) {
                const start = parseIsoMs(ex.started_at);
                const end = parseIsoMs(ex.closed_at) || (start + Math.max(0, Number(ex.duration_seconds) || 0) * 1000);
                augmentAnalysisWithRunCasters(result, run, start, end);
              }
            }
          }
        }
      }
    } catch (e) {
      result = { id: encId, empty: true, error: '读取分析数据失败：' + String((e && e.message) || e) };
    } finally { if (db) try { db.close(); } catch (e) {} }
  }
  // 只缓存成功生成的分析。战斗刚结束/数据库暂不可读时得到的空结果或错误结果不缓存，
  // 等数据恢复后再请求会重新读取，不会把一次失败永久留在缓存里。
  if (result && !result.empty) {
    analysisCache.set(encId, result);
    while (analysisCache.size > ANALYSIS_CACHE_MAX) analysisCache.delete(analysisCache.keys().next().value);
  }
  return result;
}

// 技能元数据（由 tools/build_meta.js 从官方 Skill.json 生成）
// 单文件版已内嵌在 exe 里；开发模式读 cache/skill_meta.json
let skillMetaCache = null;
function getSkillMeta() {
  if (skillMetaCache) return skillMetaCache;
  let raw = readAsset('cache/skill_meta.json');
  if (!raw) { try { raw = fs.readFileSync(path.join(CACHE_DIR, 'skill_meta.json')); } catch (e) {} }
  try { const j = JSON.parse(raw.toString('utf8')); skillMetaCache = (j && j.skills) || {}; }
  catch (e) { skillMetaCache = {}; }
  return skillMetaCache;
}

// Buff 元数据（由 tools/build_meta.js 从官方 SkillBuff.json 生成）
let buffMetaCache = null;
function getBuffMeta() {
  if (buffMetaCache) return buffMetaCache;
  let raw = readAsset('cache/buff_meta.json');
  if (!raw) { try { raw = fs.readFileSync(path.join(CACHE_DIR, 'buff_meta.json')); } catch (e) {} }
  try { const j = JSON.parse(raw.toString('utf8')); buffMetaCache = (j && j.buffs) || {}; }
  catch (e) { buffMetaCache = {}; }
  return buffMetaCache;
}

let iconMapCache = null;
function getSkillIcons() {
  if (iconMapCache) return iconMapCache;
  const meta = getSkillMeta();
  const files = iconManifest().skills;
  const icons = {};
  for (const id of Object.keys(meta)) {
    const f = meta[id] && meta[id][1];
    if (f && files.has(f)) icons[id] = f;
  }
  iconMapCache = icons;
  return iconMapCache;
}

// ---------- 场次 ↔ 记录目录 ----------

function runStartMs(id) {
  const m = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/.exec(id);
  if (!m) return 0;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

function listRunDirs() {
  if (!RUNS_DIR) return [];
  let ents = [];
  try { ents = fs.readdirSync(RUNS_DIR, { withFileTypes: true }); } catch (e) { return []; }
  return ents
    .filter(d => d.isDirectory() && /^\d{8}_\d{6}$/.test(d.name))
    .map(d => ({ id: d.name, t: runStartMs(d.name) }))
    .sort((a, b) => a.t - b.t);
}

function matchRun(runs, t) {
  let hit = null;
  for (const r of runs) { if (r.t <= t) hit = r; else break; }
  return hit ? hit.id : null;
}

function cachePath(id) { return path.join(CACHE_DIR, 'run_' + id + '.json'); }

const memCache = new Map();
const MEM_CACHE_MAX = 2; // 内存里最多保留最近看过的 2 个 run，避免开久了内存一直涨

function rememberRun(id, data) {
  if (memCache.has(id)) memCache.delete(id);
  memCache.set(id, data);
  while (memCache.size > MEM_CACHE_MAX) {
    const first = memCache.keys().next().value;
    memCache.delete(first);
  }
}

// 插件更新后会在一场运行里持续往同一个记录文件后面追加内容（后续战斗、心跳），
// 所以缓存要记住“解析时文件有多长、覆盖到什么时间”，记录文件变长后按需重新解析。
function tapeInfoForRun(id, tapeName) {
  try {
    if (!RUNS_DIR || !tapeName) return null;
    const st = fs.statSync(path.join(RUNS_DIR, id, 'captures', tapeName));
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch (e) { return null; }
}
// 同一场运行里最新一场“已结束”战斗的结束时间，用来判断缓存是否已经覆盖到它
function latestEncounterEndForRun(runId) {
  if (!DatabaseSync || !DB_FILE || !fileExists(DB_FILE)) return 0;
  let db;
  try {
    db = new DatabaseSync(DB_FILE, { readOnly: true });
    const rows = db.prepare('SELECT started_at, closed_at, duration_seconds, run_dir FROM encounters WHERE run_dir LIKE ?').all('%' + runId + '%');
    let max = 0;
    for (const e of rows) {
      if (runDirName(e.run_dir) !== runId) continue;
      const start = parseIsoMs(e.started_at);
      const end = parseIsoMs(e.closed_at) || (start + Math.max(0, Number(e.duration_seconds) || 0) * 1000);
      if (end > max) max = end;
    }
    return max;
  } catch (e) { return 0; }
  finally { if (db) try { db.close(); } catch (e) {} }
}
function isFreshMeta(id, meta) {
  if (!meta || typeof meta.tape !== 'string' || typeof meta.tapeSize !== 'number') return false;
  const ti = tapeInfoForRun(id, meta.tape);
  if (!ti) return false;
  if (ti.size < meta.tapeSize) return false; // 记录文件被替换或截短
  if (ti.size === meta.tapeSize) return true;
  // 只多了一点点（正在边打边写的心跳/零碎事件）且刚刚才解析过：先用现有结果，别为这点尾巴反复重算
  if (ti.size - meta.tapeSize <= 1536 * 1024 && Date.now() - (meta.builtAt || 0) < 120000) return true;
  // 记录文件变长了：如果缓存已经覆盖到本场运行里最新一场已结束战斗的结束时间，就沿用现有结果，
  // 免得插件在后台继续写心跳/后续战斗时反复解析。
  // need === 0 表示数据库里查不到可用的场次结束时间（读库失败 / 还没落库 / run_dir 对不上），
  // 不能当成“已经覆盖”：否则 tape 追加后缓存会一直被当成新鲜的，所以这里必须要求 need > 0。
  const lastEventMs = Number(meta.lastEventMs);
  if (Number.isFinite(lastEventMs) && lastEventMs > 0) {
    const need = latestEncounterEndForRun(id);
    if (need > 0 && lastEventMs >= need - 1000) return true;
  }
  return false;
}
function isFreshCache(id, d) {
  if (!d || d.v !== DATA_VER) return false;
  return isFreshMeta(id, d);
}

// 只读文件开头判断缓存版本与记录文件是否已变化，不整份解析（列表里判断“是否已缓存”用，避免一次读几十 MB）
function readCacheHeader(id, filePath) {
  const p = filePath || cachePath(id);
  let fd;
  try {
    fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(512);
    const n = fs.readSync(fd, buf, 0, 512, 0);
    const s = buf.toString('latin1', 0, n);
    if (s.indexOf('{"v":' + DATA_VER + ',') !== 0) return null;
    const tm = /"tape":"([^"]+)"/.exec(s);
    const sm = /"tapeSize":(\d+)/.exec(s);
    const lm = /"lastEventMs":(\d+)/.exec(s);
    const bm = /"builtAt":(\d+)/.exec(s);
    if (!tm || !sm || !lm) return null;
    return { tape: tm[1], tapeSize: Number(sm[1]), lastEventMs: Number(lm[1]), builtAt: bm ? Number(bm[1]) : 0 };
  } catch (e) { return null; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (e) {} }
}
function cacheValid(id) {
  const h = readCacheHeader(id);
  if (!h) return false;
  return isFreshMeta(id, h);
}

// 缓存自动清理：旧版 run 缓存直接删；run 缓存、单场 official 归因缓存、official_run 汇总缓存
// 共用同一份配额（最多 80 份 / 150MB），超了从最久没用的删。
const CACHE_MAX_BYTES = 150 * 1024 * 1024;
const CACHE_MAX_FILES = 80;
function cacheFileKind(f) {
  if (/^run_\d{8}_\d{6}\.json$/.test(f)) return 'run';
  if (/^official_run_\d{8}_\d{6}\.json$/.test(f)) return 'official_run';
  if (/^official_\d+\.json$/.test(f)) return 'official_enc';
  return null;
}
// keepId 是当前正在使用的 run：保留它的 run 缓存、对应 run 的 official_run 汇总，
// 以及这份 run 下各场次的 official 归因缓存。
function pruneCache(keepId, opts) {
  opts = opts || {};
  const dir = opts.dir || CACHE_DIR;
  const maxBytes = opts.maxBytes != null ? opts.maxBytes : CACHE_MAX_BYTES;
  const maxFiles = opts.maxFiles != null ? opts.maxFiles : CACHE_MAX_FILES;
  const keep = new Set();
  if (Array.isArray(opts.keepFiles)) for (const f of opts.keepFiles) keep.add(f);
  if (keepId) {
    keep.add('run_' + keepId + '.json');
    keep.add('official_run_' + keepId + '.json');
    if (!opts.dir) {
      try { for (const w of encounterWindowsForRun(keepId)) keep.add('official_' + w.id + '.json'); } catch (e) {}
    }
  }
  let files = [];
  try { files = fs.readdirSync(dir); } catch (e) { return; }
  const items = [];
  for (const f of files) {
    const kind = cacheFileKind(f);
    if (!kind) continue;
    const fp = path.join(dir, f);
    try {
      const st = fs.statSync(fp);
      items.push({ f, kind, fp, size: st.size, mt: st.mtimeMs });
    } catch (e) {}
  }
  items.sort((a, b) => b.mt - a.mt);
  let total = 0, kept = 0;
  // 正在使用的缓存先占好名额，保证不会被配额清理删掉
  for (const it of items) {
    if (!keep.has(it.f)) continue;
    it.protected = true;
    total += it.size; kept++;
  }
  for (const it of items) {
    if (it.protected) continue;
    if (it.kind === 'run' && !readCacheHeader(it.f.slice(4, -5), it.fp)) { // 旧版本/损坏的缓存直接删；当前版本的就算“落后一点”也先留着
      try { fs.unlinkSync(it.fp); } catch (e) {}
      continue;
    }
    if (total + it.size > maxBytes || kept >= maxFiles) {
      try { fs.unlinkSync(it.fp); } catch (e) { total += it.size; kept++; }
      continue;
    }
    total += it.size; kept++;
  }
}

function loadRunCache(id) {
  if (memCache.has(id)) {
    const hit = memCache.get(id);
    if (!isFreshCache(id, hit)) { memCache.delete(id); return null; } // 记录文件后来又追加了内容
    memCache.delete(id); memCache.set(id, hit); // 最近用过，挪到末尾
    return hit;
  }
  const p = cachePath(id);
  if (!fs.existsSync(p)) return null;
  // 先只读文件头判断版本和记录文件是否变化，避免为已经过期的几十 MB 缓存整份 JSON.parse
  const h = readCacheHeader(id);
  if (!h || !isFreshMeta(id, h)) return null;
  try {
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!isFreshCache(id, d)) return null; // 旧版缓存或记录文件已变化，重新解析
    rememberRun(id, d);
    return d;
  } catch (e) { return null; }
}

// ---------- 解析记录文件 ----------
// 一次字节流扫描，按 "kind" 直接找 skillCast / statusApplied / statusRemoved / damage /
// ownershipLinked / identityUpdated，只对命中的行做 JSON.parse。

const NL = 10;
const K_KEY = Buffer.from('"kind":"', 'latin1');
const K_TARGET = Buffer.from('"targetId":', 'latin1');
const K_NAME = Buffer.from('"name":', 'latin1');
const K_LANE = Buffer.from('"lane":"skillStart"', 'latin1');

const jobs = new Map(); // runId -> job
let lastUserActivityAt = Date.now(); // 用户最近一次发请求的时间（后台预热缓存时避开用户操作）
// 增量解析用的中间状态：记录已经读到文件的哪个字节、以及累计的原始事件集合。
// 插件在一场运行里会持续往同一个记录文件追加内容，文件变长时只读新追加的尾巴，
// 不用从头再扫几百 MB。只放内存，服务重启后第一次会从头解析一遍。
const runStates = new Map(); // runId -> { tape, offset, ctx }
const RUN_STATES_MAX = 2;

function jobSnap(job) {
  return {
    running: !!job.running,
    phase: job.phase,
    percent: job.percent || 0,
    readBytes: job.readBytes || 0,
    totalBytes: job.totalBytes || 0,
    castsFound: job.castsFound || 0,
    startedAt: job.startedAt || Date.now(),
    error: job.error || null
  };
}

function scanRegion(region, ctx) {
  let pos = 0;
  while (true) {
    const idx = region.indexOf(K_KEY, pos);
    if (idx < 0) break;
    const ks = idx + 8;
    let kind = 0;
    const c0 = region[ks];
    if (c0 === 0x73) { // 's' -> skillCast / statusApplied / statusRemoved
      const c1 = region[ks + 1];
      if (c1 === 0x6b) kind = 1;           // sk...
      else if (c1 === 0x74) kind = region[ks + 6] === 0x41 ? 3 : 4; // statusApplied / statusRemoved
    } else if (c0 === 0x69) kind = 2;      // identityUpdated
    else if (c0 === 0x64) kind = 5;        // damage
    else if (c0 === 0x6f) kind = 6;        // ownershipLinked
    if (!kind) { pos = ks; continue; }

    const lf = region.indexOf(NL, idx);
    const end = lf < 0 ? region.length : lf;
    const ls = region.lastIndexOf(NL, idx - 1) + 1;
    pos = (lf < 0 ? region.length : lf) + 1;
    if (end <= ls) continue;

    const seg = region.subarray(ks, end);
    if (kind === 1) {
      if (seg.indexOf(K_LANE) < 0) continue;
    } else if (kind === 3 || kind === 4) {
      // 只看加在玩家身上的状态（召唤物/Boss 的状态和这里无关）
      const tp = seg.indexOf(K_TARGET);
      if (tp < 0) continue;
      let q = tp + 11, v = 0, digits = 0;
      while (q < seg.length && seg[q] >= 48 && seg[q] <= 57) { v = v * 10 + (seg[q] - 48); q++; digits++; }
      if (!digits || !ctx.playerIds.has(String(v))) continue;
    } else if (kind === 2) {
      if (seg.indexOf(K_NAME) < 0) continue;
    }

    const line = region.toString(kind === 2 ? 'utf8' : 'latin1', ls, end);
    let o;
    try { o = JSON.parse(line); } catch (e) { continue; }
    const e = o && o.event;
    if (!e) continue;
    const p = e.typedPayload || {};
    const t = Number(e.capturedAtMs);
    if (Number.isFinite(t) && t > ctx.lastEventMs) ctx.lastEventMs = t;
    if (kind === 1) {
      if (e.kind !== 'skillCast' || p.lane !== 'skillStart' || p.skillId == null || p.sourceId == null) continue;
      if (Number.isFinite(t)) ctx.casts.push([t, String(p.sourceId), Number(p.skillId)]);
    } else if (kind === 2) {
      if (e.kind !== 'identityUpdated') continue;
      if (p.sourceId == null) continue;
      const sid = String(p.sourceId);
      if (p.isLocal) ctx.locals.add(sid);
      const nm = p.name != null ? String(p.name).trim() : '';
      if (nm && nm.toLowerCase() !== 'null' && nm.toLowerCase() !== 'undefined') {
        ctx.idents.push([sid, nm, p.classId != null ? p.classId : null]);
      }
    } else if (kind === 3) {
      if (e.kind !== 'statusApplied') continue;
      if (!Number.isFinite(t) || p.statusInstanceId == null) continue;
      ctx.status.push([t, 1, Number(p.statusInstanceId), String(p.targetId), Number(p.statusEffectId) || 0]);
    } else if (kind === 4) {
      if (e.kind !== 'statusRemoved') continue;
      if (!Number.isFinite(t) || p.statusInstanceId == null) continue;
      ctx.status.push([t, 2, Number(p.statusInstanceId), String(p.targetId), 0]);
    } else if (kind === 5) {
      if (e.kind !== 'damage') continue;
      if (!Number.isFinite(t)) continue;
      ctx.damage.push([
        t, String(p.sourceId), Number(p.skillId) || 0, Number(p.damage) || 0,
        Number(p.hitFlag) || 0, Number(p.hitOption == null ? -1 : p.hitOption), Number(p.stagger) || 0
      ]);
    } else if (kind === 6) {
      if (e.kind !== 'ownershipLinked') continue;
      if (p.childId != null && p.ownerId != null) ctx.owns.push([String(p.childId), String(p.ownerId)]);
    }
  }
}

async function parseRun(runId, opts) {
  const old = jobs.get(runId);
  if (old && old.running) return old;
  const warm = !!(opts && opts.warm);
  // 只有前台解析会抢占其他任务；后台预热永远让路，不取消任何正在跑的任务
  if (!warm) {
    for (const [id, jb] of jobs) {
      if (jb.running && id !== runId) jb.canceled = true;
    }
  }

  const gen = dataGen;
  const job = {
    runId, running: true, phase: 'reading', percent: 0,
    readBytes: 0, totalBytes: 0, castsFound: 0,
    startedAt: Date.now(), error: null, canceled: false,
    warm: warm
  };
  jobs.set(runId, job);
  function canceledBeforeFinish() {
    return job.canceled || gen !== dataGen;
  }
  function finishCanceled() {
    if (jobs.get(runId) === job) jobs.delete(runId); // 不要误删新数据目录下同号 runId 的新任务
    job.running = false; job.phase = 'canceled';
    return job;
  }

  try {
    if (!RUNS_DIR || !fileExists(RUNS_DIR)) throw new Error('没有找到 LOA METER 的战绩数据目录');
    const capDir = path.join(RUNS_DIR, runId, 'captures');
    if (!fs.existsSync(capDir)) throw new Error('没有这个场次的记录目录');
    const tapes = fs.readdirSync(capDir).filter(f => /^truth_typed_event_tape_.*\.jsonl$/.test(f)).sort();
    if (!tapes.length) throw new Error('目录里没有记录文件（tape）');
    const tape = path.join(capDir, tapes[tapes.length - 1]);
    const total = fs.statSync(tape).size;
    if (!total) throw new Error('记录文件是空的');
    job.totalBytes = total;

    const dbMeta = readPlayerMeta();
    // 同一个记录文件、而且上次已经读到某个位置：从那个位置接着往后读（增量）
    let st = runStates.get(runId);
    if (st && (st.tape !== tapes[tapes.length - 1] || st.offset > total)) st = null;
    const ctx = st ? st.ctx : {
      playerIds: dbMeta.ids,
      casts: [], idents: [], locals: new Set(), status: [], damage: [], owns: [], lastEventMs: 0
    };
    const start = st ? st.offset : 0;
    job.readBytes = start;
    job.castsFound = ctx.casts.length;
    if (start > 0) job.percent = Math.min(99, Math.floor((start / total) * 100));

    let read = start, consumed = start, lastTick = 0, carry = null;
    const stream = fs.createReadStream(tape, { start: start, highWaterMark: job.warm ? 1024 * 1024 : 8 * 1024 * 1024 });
    for await (const chunk of stream) {
      if (canceledBeforeFinish()) {
        // 被用户操作打断（或后台预热让位）：把已经解析到的位置记下来，下次从这里接着读，不白扫。
        // 如果数据目录已经换了（gen 变了），旧库的增量状态直接丢弃，不能写进新库的状态里。
        if (consumed > start && gen === dataGen && jobs.get(runId) === job) {
          runStates.delete(runId);
          runStates.set(runId, { tape: tapes[tapes.length - 1], offset: consumed, ctx });
          while (runStates.size > RUN_STATES_MAX) runStates.delete(runStates.keys().next().value);
        }
        return finishCanceled();
      }
      read += chunk.length;
      let work;
      if (carry && carry.length) { work = Buffer.concat([carry, chunk]); carry = null; }
      else work = chunk;
      const lastNL = work.lastIndexOf(NL);
      if (lastNL >= 0) {
        scanRegion(work.subarray(0, lastNL + 1), ctx);
        if (lastNL + 1 < work.length) carry = Buffer.from(work.subarray(lastNL + 1));
      } else {
        carry = Buffer.from(work);
      }
      consumed = read - (carry ? carry.length : 0);
      // 后台预热时让出事件循环，别卡住用户正在打开的页面
      if (job.warm) await new Promise(function (r) { setTimeout(r, 0); });
      const now = Date.now();
      if (now - lastTick >= 100) {
        lastTick = now;
        job.readBytes = read;
        job.castsFound = ctx.casts.length;
        const pct = Math.floor((read / total) * 100);
        if (pct > job.percent) job.percent = Math.min(99, pct);
      }
    }
    // 文件末尾还没写完的半行不消费：已解析到最后一个换行处，下次增量从这个位置重读
    carry = null;
    job.readBytes = consumed;
    job.castsFound = ctx.casts.length;
    // 读完后、写缓存前再确认一次：期间数据目录换了/被抢占，就不要再把旧数据写进新库的缓存
    if (canceledBeforeFinish()) return finishCanceled();
    job.phase = 'building';
    job.percent = 99;

    // 保存增量状态（只留最近两个 run）
    runStates.delete(runId);
    runStates.set(runId, { tape: tapes[tapes.length - 1], offset: consumed, ctx });
    while (runStates.size > RUN_STATES_MAX) runStates.delete(runStates.keys().next().value);

    const data = buildRunData(ctx, runId, tapes[tapes.length - 1], consumed, dbMeta);
    if (canceledBeforeFinish()) return finishCanceled();
    fs.writeFileSync(cachePath(runId), JSON.stringify(data));
    rememberRun(runId, data);
    try { pruneCache(runId); } catch (e) {}

    job.percent = 100; job.phase = 'done'; job.running = false;
  } catch (err) {
    if (gen !== dataGen) { return finishCanceled(); }
    job.error = String((err && err.message) || err);
    job.phase = 'error'; job.running = false;
  }
  return job;
}

// 把累计的原始事件整理成前端用的结构。ctx 保持只读（不改动、不清空），
// 这样记录文件再变长时可以在同一个 ctx 上继续增量解析。
function buildRunData(ctx, runId, tapeName, offset, dbMeta) {
    // ---- 整理玩家 & 关联伤害 ----
    const names = new Map();
    for (const it of ctx.idents) names.set(it[0], { name: it[1], classId: it[2] });

    const ownerOf = new Map(ctx.owns);
    function resolveOwner(sid) {
      let x = sid, n = 0;
      while (ownerOf.has(x) && n < 8) {
        const nx = ownerOf.get(x);
        if (nx === x) break;
        x = nx; n++;
      }
      return x;
    }

    ctx.casts.sort((a, b) => a[0] - b[0]);
    const playersByName = new Map();
    const castsBySidSkill = new Map();
    for (const item of ctx.casts) {
      const t = item[0], sid = item[1], skillId = item[2];
      const info = names.get(sid);
      let nm = (info && info.name) || dbMeta.names.get(sid) || null;
      if (nm) { nm = String(nm).trim(); if (nm.toLowerCase() === 'null') nm = null; }
      if (!nm) {
        // 没有记录到名字的玩家（常见于本地玩家身份未解析）：别丢掉，给个可识别的占位名
        const known = dbMeta.ids.has(sid) || ctx.locals.has(sid);
        if (!known) continue;
        nm = ctx.locals.has(sid) ? '本地玩家（未记录名字）' : ('未知玩家 #' + sid);
      }
      let cls = (info && info.classId != null) ? info.classId : null;
      if (cls == null && dbMeta.classes.has(sid)) cls = dbMeta.classes.get(sid);
      let pl = playersByName.get(nm);
      if (!pl) { pl = { name: nm, classId: cls, sids: new Set(), k: [] }; playersByName.set(nm, pl); }
      if (pl.classId == null && cls != null) pl.classId = cls;
      pl.sids.add(sid);
      // [时间, 技能ID, 命中数, 暴击数, 总伤害, 最大单次, 背击, 头击, 硬直]
      const c = [t, skillId, 0, 0, 0, 0, 0, 0, 0];
      pl.k.push(c);
      const key = sid + '|' + skillId;
      let arr = castsBySidSkill.get(key);
      if (!arr) { arr = []; castsBySidSkill.set(key, arr); }
      arr.push(c);
    }
    for (const d of ctx.damage) {
      const t = d[0], src = d[1], skillId = d[2];
      let arr = castsBySidSkill.get(src + '|' + skillId);
      if (!arr) {
        const own = resolveOwner(src);
        if (own !== src) arr = castsBySidSkill.get(own + '|' + skillId);
      }
      if (!arr || !arr.length) continue;
      const tt = t + 120;
      let lo = 0, hi = arr.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid][0] <= tt) lo = mid + 1; else hi = mid; }
      if (lo === 0) continue;
      const c = arr[lo - 1];
      if (t - c[0] > 30000) continue;
      c[2]++;
      if (d[4] & 1) c[3]++; // hitFlag 最低位 = 暴击
      c[4] += d[3];
      if (d[3] > c[5]) c[5] = d[3];
      if (d[5] === 0) c[6]++;       // hitOption 0 = 背击
      else if (d[5] === 1) c[7]++;  // hitOption 1 = 头击/正面
      c[8] += d[6];
    }
    castsBySidSkill.clear();

    // ---- 状态区间（施放时覆盖的 Buff）----
    const buffMeta = getBuffMeta();
    ctx.status.sort((a, b) => a[0] - b[0]);
    const open = new Map();
    const spansByTarget = new Map();
    function addSpan(target, buff, start, end) {
      if (!buff || !buffMeta[String(buff)]) return; // 只保留有正式名称的增益/减益
      let arr = spansByTarget.get(target);
      if (!arr) { arr = []; spansByTarget.set(target, arr); }
      arr.push([buff, start, end]);
    }
    for (const e of ctx.status) {
      const t = e[0], type = e[1], inst = e[2], target = e[3];
      if (type === 1) {
        const ex = open.get(inst);
        if (ex) { if (!ex.buff && e[4]) ex.buff = e[4]; continue; }
        open.set(inst, { t, target, buff: e[4] });
      } else {
        const o = open.get(inst);
        if (!o) continue;
        open.delete(inst);
        if (o.buff && o.target === target) addSpan(o.target, o.buff, o.t, t);
      }
    }
    for (const o of open.values()) {
      if (o.buff) addSpan(o.target, o.buff, o.t, 0);
    }
    open.clear();

    const usedBuffs = new Set();
    for (const pl of playersByName.values()) {
      let all = [];
      for (const sid of pl.sids) {
        const arr = spansByTarget.get(sid);
        if (arr) all = all.length ? all.concat(arr) : arr;
      }
      if (all.length) {
        all.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        const merged = [];
        for (const s of all) {
          const last = merged[merged.length - 1];
          if (last && last[0] === s[0] && (last[2] === 0 || s[1] <= last[2] + 50)) {
            if (last[2] !== 0) {
              if (s[2] === 0) last[2] = 0;
              else if (s[2] > last[2]) last[2] = s[2];
            }
            continue;
          }
          merged.push([s[0], s[1], s[2]]);
        }
        pl.spans = merged;
        for (const s of merged) usedBuffs.add(String(s[0]));
      }
    }
    spansByTarget.clear();

    const players = [];
    for (const pl of playersByName.values()) {
      const o = { name: pl.name, classId: pl.classId, sids: Array.from(pl.sids), k: pl.k };
      if (pl.spans) o.spans = pl.spans;
      players.push(o);
    }
    players.sort((a, b) => b.k.length - a.k.length);
    const buffs = {};
    for (const id of usedBuffs) {
      const m = buffMeta[id];
      if (m) buffs[id] = [m[0], m[1] || '', m[2] || ''];
    }

    return { v: DATA_VER, tape: tapeName, tapeSize: offset, lastEventMs: Math.round(ctx.lastEventMs || 0), builtAt: Date.now(), players, buffs };
}

// ---------- 接口 ----------

let skillNamesCache = null;

function bootstrap() {
  refreshDataRoot(); // 官方插件升级/新装了战绩数据时，刷新页面即可识别，不用重启工具
  const runs = listRunDirs();
  const encs = readEncounters();
  const list = [];
  for (const e of encs) {
    const start = parseIsoMs(e.started_at);
    const end = parseIsoMs(e.closed_at) || (start + Math.max(0, Number(e.duration_seconds) || 0) * 1000);
    const runId = matchRun(runs, start);
    if (!runId) continue;
    list.push({
      id: e.id,
      boss: e.boss_name || '',
      gate: e.gate_name || '',
      start, end,
      dur: Number(e.duration_seconds) || Math.round((end - start) / 1000),
      rowCount: Number(e.row_count) || 0,
      runId,
      cached: cacheValid(runId),
      localName: e.local_player_name != null ? String(e.local_player_name).trim() : '',
      localClass: e.local_class_id != null && Number.isFinite(Number(e.local_class_id)) ? Number(e.local_class_id) : null
    });
  }
  if (!skillNamesCache) skillNamesCache = readSkillNames();
  const skills = {};
  const meta = getSkillMeta();
  for (const id of Object.keys(meta)) {
    const nm = meta[id] && meta[id][0];
    if (nm) skills[id] = nm;
  }
  for (const [k, v] of skillNamesCache) skills[k] = v;
  const iconMap = getSkillIcons();
  const classes = [];
  for (const f of iconManifest().classes) {
    const cm = /^(\d+)\.png$/.exec(f);
    if (cm) classes.push(Number(cm[1]));
  }
  classes.sort(function (a, b) { return a - b; });
  return {
    encounters: list, skills, icons: iconMap, classes,
    dataRoot: BASE || '',
    dataSource: DATA.source || '',
    version: APP_VER,
    dataError: BASE ? null : '还没有找到 LOA METER 的战斗记录。请先安装并运行一次官方 LOA METER 中文版，至少记录过一场战斗，然后点「重新检测」。'
  };
}

// 本地接口加固：/api/shutdown 只接受本页面自己发出的 JSON 请求。
// 跨站网页的表单 POST 带不了 application/json，也过不了 Origin / Sec-Fetch-Site 检查。
function isLocalHostname(h) {
  const x = String(h || '').toLowerCase();
  return x === '127.0.0.1' || x === 'localhost' || x === '[::1]' || x === '::1';
}
function isSameOriginRequest(req) {
  const origin = req.headers.origin;
  if (origin) {
    let o;
    try { o = new URL(origin); } catch (e) { return false; }
    if (o.protocol !== 'http:') return false;
    if (!isLocalHostname(o.hostname)) return false;
    const host = String(req.headers.host || '').toLowerCase();
    if (host && o.host.toLowerCase() !== host) return false;
  }
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return true;
}
function isJsonRequest(req) {
  const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  return ct === 'application/json';
}

function sendBuffer(res, buf, type, cache) {
  if (!buf) return json(res, 404, { error: '没有这个文件' });
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': buf.length,
    'Cache-Control': cache ? 'public, max-age=604800' : 'no-store'
  });
  return res.end(buf);
}

const server = http.createServer(async (req, res) => {
  try {
    lastUserActivityAt = Date.now();
    let u;
    try { u = new URL(req.url, 'http://127.0.0.1'); } catch (e) { return json(res, 400, { error: '请求地址不合法' }); }
    let p;
    try { p = decodeURIComponent(u.pathname); } catch (e) { return json(res, 400, { error: '请求地址编码不合法' }); }

    if (p === '/' || p === '/index.html') {
      return sendBuffer(res, readAsset('public/index.html'), 'text/html; charset=utf-8', false);
    }

    if (p === '/favicon.ico') {
      return sendBuffer(res, readAsset('app.ico'), 'image/x-icon', true);
    }

    const im = /^\/icons\/(skills|classes)\/([A-Za-z0-9_.-]+\.(?:png|svg))$/.exec(p);
    if (im) {
      const buf = readAsset('public/icons/' + im[1] + '/' + im[2]);
      if (!buf) return json(res, 404, { error: '没有这个图标' });
      return sendBuffer(res, buf, /\.svg$/i.test(im[2]) ? 'image/svg+xml; charset=utf-8' : 'image/png', true);
    }

    if (p === '/api/health') {
      return json(res, 200, { ok: true, app: 'zhanji-huifang', version: APP_VER });
    }

    if (p === '/api/bootstrap') {
      return json(res, 200, bootstrap());
    }

    const mk = /^\/api\/enc\/(\d+)\/marks$/.exec(p);
    if (mk) {
      const eid = Number(mk[1]);
      if (!Number.isFinite(eid) || eid <= 0) return json(res, 400, { error: '场次编号不对' });
      return json(res, 200, readEncounterMarks(eid));
    }

    const an = /^\/api\/enc\/(\d+)\/analysis$/.exec(p);
    if (an) {
      const eid = Number(an[1]);
      if (!Number.isFinite(eid) || eid <= 0) return json(res, 400, { error: '场次编号不对' });
      return json(res, 200, readEncounterAnalysis(eid));
    }

    if (p === '/api/shutdown') {
      if (req.method !== 'POST') return json(res, 405, { error: '只支持 POST' });
      if (!isJsonRequest(req) || !isSameOriginRequest(req)) {
        return json(res, 403, { error: '拒绝关闭：只接受本页面发出的请求' });
      }
      json(res, 200, { ok: true });
      setTimeout(() => process.exit(0), 200);
      return;
    }

    const m = /^\/api\/run\/([^/]+)(\/status)?$/.exec(p);
    if (m) {
      const runId = m[1];
      if (!/^\d{8}_\d{6}$/.test(runId)) return json(res, 400, { error: '场次编号不对' });

      if (m[2]) { // /status
        const job = jobs.get(runId);
        if (job) return json(res, 200, jobSnap(job));
        if (loadRunCache(runId)) return json(res, 200, { running: false, percent: 100, phase: 'done', error: null });
        return json(res, 200, { running: false, percent: 0, phase: 'idle', error: null });
      }

      const cached = loadRunCache(runId);
      if (cached) return json(res, 200, cached);

      const retryReq = u.searchParams.get('retry') === '1';
      if (retryReq) {
        // 正在跑的旧任务先标记取消再移出 jobs，避免它稍后仍写缓存或误删新任务
        const oldJob = jobs.get(runId);
        if (oldJob) oldJob.canceled = true;
        jobs.delete(runId);
        runStates.delete(runId);
      }
      let job = jobs.get(runId);
      // 上次解析直接报错的，别每次轮询都重来一遍，把错误原样返回让页面提示
      if (job && job.phase === 'error' && !retryReq) {
        return json(res, 202, Object.assign({ pending: true }, jobSnap(job)));
      }
      // 没有任务，或任务已经结束（done / canceled）但缓存又过期了：重新解析（有增量状态就只读新追加的尾巴）
      if (!job || !job.running) {
        parseRun(runId);
        job = jobs.get(runId);
      }
      return json(res, 202, Object.assign({ pending: true }, jobSnap(job)));
    }

    return json(res, 404, { error: '没有这个地址' });
  } catch (err) {
    return json(res, 500, { error: String((err && err.message) || err) });
  }
});

const PORT_TRIES = 20;
const portCandidates = [];
for (let i = 0; i < PORT_TRIES; i++) portCandidates.push(PREFERRED_PORT + i);

function openBrowser(port) {
  if (process.env.LOA_NO_OPEN) return;
  const url = 'http://127.0.0.1:' + port + '/';
  try {
    const c = spawn('cmd.exe', ['/c', 'start', '', url], { windowsHide: true, detached: true, stdio: 'ignore' });
    c.on('error', function () {
      try { spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' }); } catch (e) {}
    });
    c.unref();
  } catch (e) {
    try { spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' }); } catch (e2) {}
  }
}

function probeOurService(port, cb) {
  let done = false;
  function finish(v) { if (done) return; done = true; cb(v); }
  let req;
  try {
    req = http.get({ host: '127.0.0.1', port: port, path: '/api/health', timeout: 600 }, function (r) {
      let b = '';
      r.setEncoding('utf8');
      r.on('data', function (d) {
        b += d;
        if (b.length > 4000) { try { req.destroy(); } catch (e) {} finish(false); }
      });
      r.on('end', function () {
        try { const j = JSON.parse(b); finish(!!(j && j.ok && j.app === 'zhanji-huifang')); } catch (e) { finish(false); }
      });
    });
  } catch (e) { finish(false); return; }
  req.on('timeout', function () { try { req.destroy(); } catch (e) {} finish(false); });
  req.on('error', function () { finish(false); });
}

function findExistingService(idx, cb) {
  if (idx >= portCandidates.length) return cb(null);
  probeOurService(portCandidates[idx], function (ok) {
    if (ok) return cb(portCandidates[idx]);
    findExistingService(idx + 1, cb);
  });
}

// 单文件版第一次运行时，自动在桌面创建一个快捷方式（之后双击桌面图标即可）；失败不影响使用
function maybeCreateShortcut() {
  if (!IS_SEA || process.env.LOA_NO_SHORTCUT) return;
  const exe = process.execPath;
  const marker = path.join(CACHE_DIR, 'shortcut.txt');
  // 把内嵌图标按内容哈希写成独立的 .ico 文件：桌面快捷方式直接指向它。
  // 这样换了新图标后快捷方式的图标路径也会变，不会继续显示 Windows 图标缓存里的旧图标。
  let iconLoc = exe;
  try {
    const ib = readAsset('app.ico');
    if (ib) {
      const hash = require('node:crypto').createHash('sha1').update(ib).digest('hex').slice(0, 10);
      const iconDir = path.join(path.dirname(CACHE_DIR), 'icons');
      fs.mkdirSync(iconDir, { recursive: true });
      const iconFile = path.join(iconDir, 'app-' + hash + '.ico');
      if (!fileExists(iconFile)) fs.writeFileSync(iconFile, ib);
      try {
        for (const f of fs.readdirSync(iconDir)) {
          if (/^app-[0-9a-f]+\.ico$/i.test(f) && f !== path.basename(iconFile)) fs.unlinkSync(path.join(iconDir, f));
        }
      } catch (e) {}
      iconLoc = iconFile;
    }
  } catch (e) { appLog('准备图标失败: ' + ((e && e.message) || e)); }
  const markerVal = exe + '|' + iconLoc;
  if (!process.env.LOA_SHORTCUT_DIR) {
    try { if (fs.readFileSync(marker, 'utf8').replace(/^\uFEFF/, '').trim() === markerVal) return; } catch (e) {}
  }
  // 从压缩包预览/临时目录直接运行时，快捷方式会指向临时文件，先不创建
  const tmp = (process.env.TEMP || process.env.TMP || '').replace(/\\+$/, '').toLowerCase();
  if (tmp && exe.toLowerCase().indexOf(tmp) === 0) return;
  try {
    const q = function (x) { return String(x).replace(/'/g, "''"); };
    const ps = [
      "$ErrorActionPreference='SilentlyContinue'",
      "try {",
      "$exe='" + q(exe) + "'",
      "$icon='" + q(iconLoc) + "'",
      "$dir='" + q(path.dirname(exe)) + "'",
      "$marker='" + (process.env.LOA_SHORTCUT_DIR ? '' : q(marker)) + "'",
      "$markerVal='" + q(markerVal) + "'",
      "$desk=if($env:LOA_SHORTCUT_DIR){$env:LOA_SHORTCUT_DIR}else{[Environment]::GetFolderPath('Desktop')}",
      "if($env:LOA_SHORTCUT_LOG){Add-Content -LiteralPath $env:LOA_SHORTCUT_LOG -Value ('desk=' + $desk)}",
      "if($desk -and (Test-Path -LiteralPath $desk)){",
      "$lnk=Join-Path $desk '战技回放.lnk'",
      "$w=New-Object -ComObject WScript.Shell",
      "$s=$w.CreateShortcut($lnk)",
      "if((-not (Test-Path -LiteralPath $lnk)) -or ($s.TargetPath -ne $exe) -or ($s.IconLocation -ne ($icon + ',0'))){",
      "$s.TargetPath=$exe",
      "$s.WorkingDirectory=$dir",
      "$s.IconLocation=($icon + ',0')",
      "$s.Description='战技回放 - 查看 LOA METER 战斗记录'",
      "$s.Save()",
      "if($env:LOA_SHORTCUT_LOG){Add-Content -LiteralPath $env:LOA_SHORTCUT_LOG -Value ('saved=' + $lnk)}",
      "}",
      "if($marker){ Set-Content -LiteralPath $marker -Value $markerVal -Encoding UTF8 }",
      "}",
      "}catch{if($env:LOA_SHORTCUT_LOG){Add-Content -LiteralPath $env:LOA_SHORTCUT_LOG -Value ('ERR ' + $_.Exception.Message)}}"
    ].join('\n');
    const enc = Buffer.from(ps, 'utf16le').toString('base64');
    const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const shellExe = fileExists(psExe) ? psExe : 'powershell.exe';
    console.log('创建桌面快捷方式: ' + exe);
    const dbg = !!process.env.LOA_DEBUG;
    const p = spawn(shellExe, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', enc], { windowsHide: true, stdio: dbg ? ['ignore', 'pipe', 'pipe'] : 'ignore' });
    p.on('error', function (e) { appLog('创建桌面快捷方式失败: ' + ((e && e.message) || e)); });
    if (dbg) {
      p.stdout.on('data', function (d) { appLog('ps out: ' + d.toString('utf8')); });
      p.stderr.on('data', function (d) { appLog('ps err: ' + d.toString('utf8').slice(0, 300)); });
      p.on('exit', function (code) { appLog('shortcut process exit ' + code); });
    }
  } catch (e) { appLog('创建桌面快捷方式异常: ' + ((e && e.message) || e)); }
}

// 后台慢慢把还没缓存的旧记录预先解析好：用户点旧场次时就不用等解析；
// 用户一有请求就先让路（parseRun 会取消后台任务，已读到的进度会保存，下次接着读）。
let warmRunning = false;
function startWarmRunCaches() {
  if (process.env.LOA_NO_WARM) return;
  if (warmRunning || !RUNS_DIR || !fileExists(RUNS_DIR)) return;
  warmRunning = true;
  const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  (async function () {
    try {
      await sleep(2500);
      const failed = new Set();
      for (;;) {
        if (Date.now() - lastUserActivityAt < 1200) { await sleep(900); continue; }
        let anyRun = false;
        for (const [, jb] of jobs) if (jb && jb.running) { anyRun = true; break; }
        if (anyRun) { await sleep(500); continue; }
        let runs = [];
        try { runs = listRunDirs().map(function (r) { return r.id; }).reverse(); } catch (e) {}
        let pick = null;
        for (const id of runs) {
          if (failed.has(id)) continue;
          let tapeOk = false;
          try {
            const cap = path.join(RUNS_DIR, id, 'captures');
            const fs2 = fs.readdirSync(cap).filter(function (f) { return /^truth_typed_event_tape_.*\.jsonl$/.test(f); });
            if (fs2.length) { const st = fs.statSync(path.join(cap, fs2[fs2.length - 1])); tapeOk = st.size > 0; }
          } catch (e) {}
          if (!tapeOk) { failed.add(id); continue; }
          if (loadRunCache(id)) continue;
          pick = id; break;
        }
        if (!pick) break;
        if (Date.now() - lastUserActivityAt < 1200) { await sleep(900); continue; }
        try {
          const job = await parseRun(pick, { warm: true });
          if (job && job.phase === 'error') failed.add(pick);
        } catch (e) { failed.add(pick); }
        await sleep(350);
      }
    } finally { warmRunning = false; }
  })();
}

function onListening(port) {
  setTimeout(function () { try { pruneCache(); } catch (e) {} }, 1200);
  setTimeout(function () { try { startWarmRunCaches(); } catch (e) {} }, 3500);
  console.log('===================================');
  console.log('  战技回放 v' + APP_VER + (IS_SEA ? '（单文件版）' : '') + ' 已启动');
  console.log('  地址: http://127.0.0.1:' + port);
  console.log('  战绩数据: ' + (BASE ? BASE + '（' + (DATA.source || '自动识别') + '）' : '未找到，请在页面查看提示，或在工具旁放 config.json 指定 dataRoot'));
  console.log('  缓存目录: ' + CACHE_DIR);
  console.log('===================================');
  maybeCreateShortcut();
  openBrowser(port);
}

function listenCandidate(idx) {
  if (idx >= portCandidates.length) {
    console.error('没有可用端口（从 ' + PREFERRED_PORT + ' 起连续 ' + PORT_TRIES + ' 个端口都被占用）');
    process.exit(1);
    return;
  }
  const port = portCandidates[idx];
  function onError(err) {
    server.removeListener('error', onError);
    if (err && err.code === 'EADDRINUSE') {
      console.log('端口 ' + port + ' 已被占用，检查是否已有同一个工具在运行…');
      probeOurService(port, function (ours) {
        if (ours) {
          console.log('已有同一个工具在运行，直接打开页面…');
          openBrowser(port);
          setTimeout(function () { process.exit(0); }, 500);
          return;
        }
        findExistingService(0, function (found) {
          if (found) {
            console.log('发现已运行的工具（端口 ' + found + '），直接打开页面…');
            openBrowser(found);
            setTimeout(function () { process.exit(0); }, 500);
            return;
          }
          listenCandidate(idx + 1);
        });
      });
    } else {
      console.error(err);
      process.exit(1);
    }
  }
  server.once('error', onError);
  server.listen(port, '127.0.0.1', function () {
    server.removeListener('error', onError);
    server.on('error', function (e) { console.error('server error: ' + ((e && e.message) || e)); });
    onListening(port);
  });
}
if (require.main === module || IS_SEA) listenCandidate(0);

// 供 node:test 直接 require 时使用（SEA 单文件入口不受影响，仍然由上面的 listenCandidate 启动）
module.exports = {
  APP_VER,
  DATA_VER,
  CACHE_MAX_BYTES,
  CACHE_MAX_FILES,
  parseIsoMs,
  runDirName,
  samePath,
  readCacheHeader,
  cacheFileKind,
  isFreshMeta,
  isFreshCache,
  cacheValid,
  latestEncounterEndForRun,
  pruneCache,
  loadRunCache,
  readEncounterAnalysis,
  readEncounters,
  readSkillNames,
  readPlayerMeta,
  bootstrap,
  refreshDataRoot,
  resetDataCaches,
  isSameOriginRequest,
  isJsonRequest,
  __test: {
    setDataRoot(base) {
      BASE = base ? path.resolve(base) : null;
      RUNS_DIR = BASE ? path.join(BASE, 'runs') : null;
      DB_FILE = BASE ? path.join(BASE, 'encounters.db') : null;
      DATA = { base: BASE, source: BASE ? 'test' : null };
      resetDataCaches();
    },
    get dataGen() { return dataGen; },
    get cacheDir() { return CACHE_DIR; },
    get base() { return BASE; },
    get dbFile() { return DB_FILE; },
    get runsDir() { return RUNS_DIR; },
    get ownProfCache() { return ownProfCache; },
    set ownProfCache(v) { ownProfCache = v; },
    get skillNamesCache() { return skillNamesCache; },
    set skillNamesCache(v) { skillNamesCache = v; },
    get iconMapCache() { return iconMapCache; },
    set iconMapCache(v) { iconMapCache = v; },
    caches: { marksCache, analysisCache, officialCache, officialRunIdx, memCache, runStates, jobs }
  }
};
