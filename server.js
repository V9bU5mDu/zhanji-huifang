'use strict';
// 战技回放 · 轻量本地服务
// 只读：战斗结束后的记录文件（tape）+ 官方插件数据库（技能名、图标映射、场次列表、Buff 数据表）
// 零依赖，只用 Node 内置模块

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

// 单文件版（Node SEA）检测：页面/图标/元数据都打包进 exe，换电脑不需要带文件夹
let SEA = null;
try {
  const s = require('node:sea');
  if (s && s.isSea && s.isSea()) SEA = s;
} catch (e) {}
const IS_SEA = !!SEA;
if (IS_SEA) { try { process.emitWarning = function () {}; } catch (e) {} }

const APP_VER = '1.1.2';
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

// 重新自动识别（官方插件升级到新的版本目录、或启动时插件还没跑过数据）
function refreshDataRoot() {
  const d = detectDataRoot();
  if (!d || !d.base) return false;
  if (d.base !== BASE) {
    DATA = d; BASE = d.base;
    RUNS_DIR = path.join(BASE, 'runs');
    DB_FILE = path.join(BASE, 'encounters.db');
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
      'SELECT id, started_at, closed_at, boss_name, gate_name, duration_seconds, row_count FROM encounters ORDER BY started_at DESC'
    ).all();
  } catch (e) { return []; }
  finally { try { db.close(); } catch (e) {} }
}

function readSkillNames() {
  const map = new Map();
  if (!DatabaseSync || !DB_FILE || !fileExists(DB_FILE)) return map;
  const db = new DatabaseSync(DB_FILE, { readOnly: true });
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
  } finally { db.close(); }
  return map;
}

function readPlayerMeta() {
  const names = new Map(), classes = new Map(), ids = new Set();
  if (!DatabaseSync || !DB_FILE || !fileExists(DB_FILE)) return { names, classes, ids };
  const db = new DatabaseSync(DB_FILE, { readOnly: true });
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
  } finally { db.close(); }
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
    return { size: st.size };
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
      let rd = '';
      try { rd = path.basename(String(e.run_dir || '')); } catch (err) {}
      if (rd !== runId) continue;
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
  // 免得插件在后台继续写心跳/后续战斗时反复解析
  if (typeof meta.lastEventMs === 'number' && meta.lastEventMs > 0) {
    const need = latestEncounterEndForRun(id);
    if (!need || meta.lastEventMs >= need - 1000) return true;
  }
  return false;
}
function isFreshCache(id, d) {
  if (!d || d.v !== DATA_VER) return false;
  return isFreshMeta(id, d);
}

// 只读文件开头判断缓存版本与记录文件是否已变化，不整份解析（列表里判断“是否已缓存”用，避免一次读几十 MB）
function readCacheHeader(id) {
  const p = cachePath(id);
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

// 缓存自动清理：旧版缓存直接删；run 缓存最多保留 80 份 / 150MB，超了从最旧的删
const CACHE_MAX_BYTES = 150 * 1024 * 1024;
const CACHE_MAX_FILES = 80;
function pruneCache(keepId) {
  let files = [];
  try { files = fs.readdirSync(CACHE_DIR).filter(f => /^run_\d{8}_\d{6}\.json$/.test(f)); } catch (e) { return; }
  const items = [];
  for (const f of files) {
    const fp = path.join(CACHE_DIR, f);
    try {
      const st = fs.statSync(fp);
      items.push({ id: f.slice(4, -5), fp, size: st.size, mt: st.mtimeMs });
    } catch (e) {}
  }
  items.sort((a, b) => b.mt - a.mt);
  let total = 0, kept = 0;
  for (const it of items) {
    if (it.id === keepId) { total += it.size; kept++; continue; }
    if (!readCacheHeader(it.id)) { try { fs.unlinkSync(it.fp); } catch (e) {} continue; } // 旧版本/损坏的缓存直接删；当前版本的就算“落后一点”也先留着
    if (total + it.size > CACHE_MAX_BYTES || kept >= CACHE_MAX_FILES) {
      try { fs.unlinkSync(it.fp); continue; } catch (e) {}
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

async function parseRun(runId) {
  const old = jobs.get(runId);
  if (old && old.running) return old;
  for (const [id, jb] of jobs) {
    if (jb.running && id !== runId) jb.canceled = true;
  }

  const job = {
    runId, running: true, phase: 'reading', percent: 0,
    readBytes: 0, totalBytes: 0, castsFound: 0,
    startedAt: Date.now(), error: null, canceled: false
  };
  jobs.set(runId, job);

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

    let read = start, lastTick = 0, carry = null;
    const stream = fs.createReadStream(tape, { start: start, highWaterMark: 8 * 1024 * 1024 });
    for await (const chunk of stream) {
      if (job.canceled) {
        jobs.delete(runId);
        job.running = false; job.phase = 'canceled';
        return job;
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
    const consumed = read - (carry ? carry.length : 0);
    carry = null;
    job.readBytes = consumed;
    job.castsFound = ctx.casts.length;
    job.phase = 'building';
    job.percent = 99;

    // 保存增量状态（只留最近两个 run）
    runStates.delete(runId);
    runStates.set(runId, { tape: tapes[tapes.length - 1], offset: consumed, ctx });
    while (runStates.size > RUN_STATES_MAX) runStates.delete(runStates.keys().next().value);

    const data = buildRunData(ctx, runId, tapes[tapes.length - 1], consumed, dbMeta);
    fs.writeFileSync(cachePath(runId), JSON.stringify(data));
    rememberRun(runId, data);
    try { pruneCache(runId); } catch (e) {}

    job.percent = 100; job.phase = 'done'; job.running = false;
  } catch (err) {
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
      const o = { name: pl.name, classId: pl.classId, k: pl.k };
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
      cached: cacheValid(runId)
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
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = decodeURIComponent(u.pathname);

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

    if (p === '/api/shutdown' && req.method === 'POST') {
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
      if (retryReq) { jobs.delete(runId); runStates.delete(runId); }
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

function onListening(port) {
  setTimeout(function () { try { pruneCache(); } catch (e) {} }, 1200);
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
listenCandidate(0);
