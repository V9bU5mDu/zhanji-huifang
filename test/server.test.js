'use strict';
// 关键逻辑的最小自动化测试（node:test，无第三方依赖）
// 覆盖：run_dir 归一化、缓存头解析/新鲜度、official 缓存配额清理、分析失败不缓存、切换数据目录清缓存

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zhanji-test-'));
const cacheDir = path.join(tmp, 'cache');
const dataRoot = path.join(tmp, 'data');
fs.mkdirSync(cacheDir, { recursive: true });
fs.mkdirSync(dataRoot, { recursive: true });
fs.writeFileSync(path.join(dataRoot, 'encounters.db'), '');

process.env.LOA_CACHE_DIR = cacheDir;
process.env.LOA_DATA_ROOT = dataRoot;
process.env.LOA_NO_OPEN = '1';
process.env.LOA_NO_WARM = '1';

const app = require('../server.js');
const testState = app.__test;

const RUN = '20260101_010203';
const TAPE = 'truth_typed_event_tape_x.jsonl';

function tapePath(base, runId) {
  return path.join(base || dataRoot, 'runs', runId || RUN, 'captures', TAPE);
}
function writeTape(base, size, runId) {
  const p = tapePath(base, runId);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(size, 'x'));
  return p;
}
function cacheHeader(tape, tapeSize, lastEventMs, builtAt) {
  return JSON.stringify({
    v: app.DATA_VER,
    tape: tape || TAPE,
    tapeSize: tapeSize,
    lastEventMs: lastEventMs,
    builtAt: builtAt == null ? Date.now() : builtAt
  });
}
function writeRunCache(runId, text) {
  fs.writeFileSync(path.join(cacheDir, 'run_' + runId + '.json'), text);
}
function makeDb(base, opts) {
  opts = opts || {};
  fs.mkdirSync(base, { recursive: true });
  const dbFile = path.join(base, 'encounters.db');
  try { fs.unlinkSync(dbFile); } catch (e) {}
  const db = new DatabaseSync(dbFile);
  db.exec([
    'CREATE TABLE encounters (',
    '  id INTEGER PRIMARY KEY, started_at TEXT, closed_at TEXT, boss_name TEXT, gate_name TEXT,',
    '  raid_name TEXT, boss_difficulty TEXT, duration_seconds INTEGER, row_count INTEGER,',
    '  local_player_name TEXT, local_class_id INTEGER, run_dir TEXT',
    ');',
    'CREATE TABLE encounter_final_state (encounter_row_id INTEGER PRIMARY KEY, payload_json TEXT);',
    'CREATE TABLE encounter_players (',
    '  encounter_row_id INTEGER, source_id TEXT, player_name TEXT, class_id INTEGER,',
    '  total_damage REAL, damage_share REAL',
    ');'
  ].join('\n'));
  if (opts.encounter) {
    const e = opts.encounter;
    db.prepare(
      'INSERT INTO encounters (id, started_at, closed_at, boss_name, gate_name, raid_name, boss_difficulty, duration_seconds, row_count, local_player_name, local_class_id, run_dir) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      e.id, e.started_at || null, e.closed_at || null, e.boss_name || '', e.gate_name || '',
      e.raid_name || '', e.boss_difficulty || '', e.duration_seconds || 0, e.row_count || 0,
      e.local_player_name || '', e.local_class_id == null ? null : e.local_class_id, e.run_dir || ''
    );
  }
  if (opts.payload && opts.encounter) {
    db.prepare('INSERT INTO encounter_final_state (encounter_row_id, payload_json) VALUES (?, ?)')
      .run(opts.encounter.id, JSON.stringify(opts.payload));
  }
  db.close();
  return dbFile;
}

test('run_dir 归一化：正/反斜杠和末尾分隔符都能匹配 runId', function () {
  assert.equal(app.runDirName('D:\\LOA\\runs\\' + RUN + '\\'), RUN);
  assert.equal(app.runDirName('/opt/loa/runs/' + RUN + '//'), RUN);
  assert.equal(app.runDirName('D:/LOA/runs/' + RUN), RUN);
  assert.equal(app.runDirName(RUN), RUN);
  assert.equal(app.runDirName(''), '');
  assert.equal(app.runDirName(null), '');
});

test('缓存头解析与新鲜度：need=0 时不能把追加后的缓存当成已覆盖', function () {
  testState.setDataRoot(dataRoot);
  const size = 32;
  writeTape(dataRoot, size);
  writeRunCache(RUN, cacheHeader(TAPE, size, 1700000000000, Date.now()));

  const h = app.readCacheHeader(RUN);
  assert.ok(h);
  assert.equal(h.tape, TAPE);
  assert.equal(h.tapeSize, size);
  assert.equal(h.lastEventMs, 1700000000000);
  assert.equal(app.isFreshMeta(RUN, h), true);

  // 数据库此时不是有效 sqlite，latestEncounterEndForRun 返回 0；追加超过小尾巴阈值后必须判为过期
  fs.appendFileSync(tapePath(dataRoot), Buffer.alloc(2 * 1024 * 1024, 'y'));
  assert.equal(app.latestEncounterEndForRun(RUN), 0);
  assert.equal(app.isFreshMeta(RUN, h), false);
});

test('缓存新鲜度：有场次结束时间时，lastEventMs 覆盖即可复用', function () {
  testState.setDataRoot(dataRoot);
  const start = '2026-01-01T00:00:00.000Z';
  const end = '2026-01-01T00:01:00.000Z';
  makeDb(dataRoot, {
    encounter: {
      id: 7,
      started_at: start,
      closed_at: end,
      duration_seconds: 60,
      run_dir: path.join(dataRoot, 'runs', RUN) + '\\'
    }
  });
  const endMs = Date.parse(end);
  assert.equal(app.latestEncounterEndForRun(RUN), endMs);

  const fresh = JSON.parse(cacheHeader(TAPE, 32, endMs + 5000, Date.now()));
  const stale = JSON.parse(cacheHeader(TAPE, 32, endMs - 60000, Date.now()));
  assert.equal(app.isFreshMeta(RUN, fresh), true);
  assert.equal(app.isFreshMeta(RUN, stale), false);
});

test('official 缓存纳入统一配额，并保留当前正在使用的场次缓存', function () {
  const dir = path.join(tmp, 'prune-count');
  fs.mkdirSync(dir, { recursive: true });
  const keepRun = '20260101_111111';
  const names = [
    'run_' + keepRun + '.json',
    'official_run_' + keepRun + '.json',
    'official_777.json',
    'official_1.json',
    'official_2.json',
    'official_3.json',
    'run_20260101_222222.json'
  ];
  for (const f of names) {
    const text = f === 'run_20260101_222222.json' ? 'garbage' : cacheHeader(TAPE, 10, 1);
    fs.writeFileSync(path.join(dir, f), text);
  }
  app.pruneCache(keepRun, {
    dir: dir,
    maxFiles: 3,
    maxBytes: 1024 * 1024,
    keepFiles: ['official_777.json']
  });
  assert.deepEqual(fs.readdirSync(dir).sort(), [
    'official_777.json',
    'official_run_' + keepRun + '.json',
    'run_' + keepRun + '.json'
  ].sort());
});

test('缓存配额也按字节清理 official 文件', function () {
  const dir = path.join(tmp, 'prune-bytes');
  fs.mkdirSync(dir, { recursive: true });
  const files = ['official_1.json', 'official_2.json', 'official_3.json', 'official_4.json'];
  for (let i = 0; i < files.length; i++) {
    const p = path.join(dir, files[i]);
    fs.writeFileSync(p, 'x'.repeat(20));
    const t = new Date(Date.now() - (i + 1) * 1000);
    fs.utimesSync(p, t, t);
  }
  app.pruneCache(null, {
    dir: dir,
    maxFiles: 10,
    maxBytes: 50,
    keepFiles: ['official_1.json']
  });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['official_1.json', 'official_2.json']);
});

test('分析失败/空结果不缓存，数据恢复后可以重新生成', function () {
  const base = path.join(tmp, 'analysis');
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(path.join(base, 'encounters.db'), 'not a sqlite database');
  testState.setDataRoot(base);

  const first = app.readEncounterAnalysis(42);
  assert.equal(first.empty, true);
  assert.ok(first.error);
  assert.equal(testState.caches.analysisCache.size, 0);

  makeDb(base, {
    encounter: {
      id: 42,
      started_at: '2026-01-01T00:00:00.000Z',
      closed_at: '2026-01-01T00:01:00.000Z',
      duration_seconds: 60,
      run_dir: path.join(base, 'runs', RUN)
    },
    payload: {
      summary: { durationMs: 60000, totalDamage: 1234, dps: 20.5, hitCount: 10, critRate: 0.2 },
      uiRows: [{
        sourceId: '1',
        playerName: '测试玩家',
        classId: 101,
        totalDamage: 1234,
        dps: 20.5,
        hitCount: 10,
        critCount: 2
      }]
    }
  });

  const second = app.readEncounterAnalysis(42);
  assert.equal(second.empty, false);
  assert.equal(second.overview.total, 1234);
  assert.equal(testState.caches.analysisCache.size, 1);
  assert.equal(app.readEncounterAnalysis(42), second); // 成功结果命中缓存
});

test('切换数据目录会清空所有数据相关缓存和正在跑的任务', function () {
  const base2 = path.join(tmp, 'reset-target');
  fs.mkdirSync(base2, { recursive: true });
  fs.writeFileSync(path.join(base2, 'encounters.db'), '');

  testState.setDataRoot(dataRoot);
  const caches = testState.caches;
  caches.marksCache.set(1, {});
  caches.analysisCache.set(2, {});
  caches.officialCache.set('3', {});
  caches.officialRunIdx.set(RUN, {});
  caches.memCache.set(RUN, {});
  caches.runStates.set(RUN, {});
  const job = { running: true, canceled: false, phase: 'reading' };
  caches.jobs.set(RUN, job);
  testState.ownProfCache = { at: 1, val: {} };
  testState.skillNamesCache = new Map([['1', '旧技能']]);
  testState.iconMapCache = { 1: 'old.png' };

  const beforeGen = testState.dataGen;
  process.env.LOA_DATA_ROOT = base2;
  assert.equal(app.refreshDataRoot(), true);

  assert.equal(testState.base, path.resolve(base2));
  assert.equal(testState.dataGen, beforeGen + 1);
  assert.equal(caches.marksCache.size, 0);
  assert.equal(caches.analysisCache.size, 0);
  assert.equal(caches.officialCache.size, 0);
  assert.equal(caches.officialRunIdx.size, 0);
  assert.equal(caches.memCache.size, 0);
  assert.equal(caches.runStates.size, 0);
  assert.equal(caches.jobs.size, 0);
  assert.equal(job.canceled, true);
  assert.equal(job.running, false);
  assert.equal(testState.ownProfCache, null);
  assert.equal(testState.skillNamesCache, null);
  assert.equal(testState.iconMapCache, null);

  process.env.LOA_DATA_ROOT = dataRoot;
  app.refreshDataRoot();
});

test('辅助数据只列辅助职业，并且只保留烙印 / 加攻 / Z / T 四项', function () {
  const base = path.join(tmp, 'analysis-caster');
  fs.mkdirSync(base, { recursive: true });
  makeDb(base, {
    encounter: {
      id: 51,
      started_at: '2026-01-03T00:00:00.000Z',
      closed_at: '2026-01-03T00:01:00.000Z',
      duration_seconds: 60,
      run_dir: path.join(base, 'runs', RUN) + '\\'
    },
    payload: {
      summary: { durationMs: 60000, totalDamage: 1000, dps: 16.7, hitCount: 20, critRate: 0.5 },
      uiRows: [
        { sourceId: 's1', playerName: '辅助甲', classId: 204, isSupportB5A7: true, totalDamage: 100, dps: 1.7, hitCount: 5, critCount: 2 },
        { sourceId: 'd1', playerName: '输出乙', classId: 404, isSupportB5A7: false, totalDamage: 900, dps: 15, hitCount: 15, critCount: 8 }
      ],
      buffStats: {
        buffCatalog: {
          '111': { name: '护盾', icon: 'buff_18.png', category: 'buff', subCategory: 'classskill' },
          '222': { name: '输出团队增益', category: 'buff', subCategory: 'classskill' }
        },
        parties: [{ partyGroupIndex: 1, totalDamage: 1000 }],
        bySource: [
          { sourceId: 's1', buffedBy: { '111': 100 }, debuffedBy: {} },
          { sourceId: 'd1', buffedBy: { '222': 900 }, debuffedBy: {} }
        ],
        byCaster: [
          {
            casterSourceId: 's1', partyGroupIndex: 1, partyBuffTotalDamage: 100,
            partyBuffedBy: { '111': 100 },
            finalEffectiveness: {
              brand: { buffedDamage: 90, totalDamage: 100, rate: 0.9 },
              'buff_837.png': { buffedDamage: 80, totalDamage: 100, rate: 0.8 },
              'buff_838.png': { buffedDamage: 70, totalDamage: 100, rate: 0.7 },
              'buff_839.png': { buffedDamage: 60, totalDamage: 100, rate: 0.6 }
            }
          },
          {
            casterSourceId: 'd1', partyGroupIndex: 1, partyBuffTotalDamage: 900,
            partyBuffedBy: { '222': 900 },
            finalEffectiveness: {
              brand: { buffedDamage: 900, totalDamage: 900, rate: 1 }
            }
          }
        ]
      }
    }
  });
  testState.setDataRoot(base);
  const res = app.readEncounterAnalysis(51);
  assert.equal(res.empty, false);
  assert.deepEqual(res.buffByCaster.map(function (c) { return c.name; }), ['辅助甲']);
  const rows = res.buffByCaster[0].rows;
  assert.deepEqual(rows.map(function (r) { return r.name; }), ['烙印', '加攻', 'Z', 'T']);
  assert.deepEqual(rows.map(function (r) { return r.rate; }), [90, 80, 70, 60]);
  assert.deepEqual(rows.map(function (r) { return r.covered; }), [90, 80, 70, 60]);
  assert.deepEqual(rows.map(function (r) { return r.icon; }), ['buff_96.png', 'buff_837.png', 'buff_838.png', 'buff_839.png']);
});

test('增益覆盖把职业专属烙印与烙印痕迹合并成一条，统一图标并取最高覆盖', function () {
  const base = path.join(tmp, 'analysis-brand');
  fs.mkdirSync(base, { recursive: true });
  makeDb(base, {
    encounter: {
      id: 53,
      started_at: '2026-01-05T00:00:00.000Z',
      closed_at: '2026-01-05T00:01:00.000Z',
      duration_seconds: 60,
      run_dir: path.join(base, 'runs', RUN) + '\\'
    },
    payload: {
      summary: { durationMs: 60000, totalDamage: 1000, dps: 16.7, hitCount: 20, critRate: 0.5 },
      uiRows: [
        { sourceId: 'd1', playerName: '刀锋', classId: 402, isSupportB5A7: false, totalDamage: 1000, dps: 16.7, hitCount: 20, critCount: 10 }
      ],
      buffStats: {
        buffCatalog: {
          '301': { name: '光明烙印', icon: 'buff_60.png', category: 'debuff', subCategory: 'arkgrid', uniqueGroup: '210230' },
          '302': { name: '烙印痕迹', icon: 'buff_96.png', category: 'debuff', subCategory: 'arkgrid', uniqueGroup: '608241000' },
          '303': { name: '破甲', icon: 'buff_18.png', category: 'debuff', subCategory: 'classskill' },
          '304': { name: '圣光之痕', icon: 'buff_61.png', category: 'debuff', subCategory: 'arkgrid' }
        },
        parties: [{ partyGroupIndex: 1, totalDamage: 1000 }],
        bySource: [
          { sourceId: 'd1', buffedBy: {}, debuffedBy: { '301': 500, '302': 800, '303': 300, '304': 600 } }
        ]
      }
    }
  });
  testState.setDataRoot(base);
  const res = app.readEncounterAnalysis(53);
  assert.equal(res.empty, false);
  const rows = res.buffByPlayer[0].rows;
  assert.deepEqual(rows.map(function (r) { return r.name; }), ['烙印痕迹', '破甲']);
  const brand = rows[0];
  assert.equal(brand.covered, 800);
  assert.equal(brand.rate, 80);
  assert.equal(brand.icon, 'buff_96.png');
  assert.equal(brand.cat, 'debuff');
  assert.equal(brand.sub, 'arkgrid');
});

test('技能元数据里刀锋技能 25000 / 25010 不再使用诗人图标', function () {
  const meta = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'cache', 'skill_meta.json'), 'utf8')).skills;
  assert.deepEqual(meta['25000'], ['普通攻击', 'bl_skill_01_0.png']);
  assert.deepEqual(meta['25010'], ['普通攻击', 'bl_skill_01_0.png']);
  // 诗人的咏叹调 21300 仍保留自己的图标，两者不再混淆
  assert.equal(meta['21300'][1], 'bd_skill_01_29.png');
  assert.notEqual(meta['25000'][1], meta['21300'][1]);
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'public', 'icons', 'skills', meta['25000'][1])), true);
});

test('分析技能行：载荷缺少真实技能名时，图标以本地 skill_meta 为准', function () {
  const base = path.join(tmp, 'analysis-skill-icon');
  fs.mkdirSync(base, { recursive: true });
  makeDb(base, {
    encounter: {
      id: 54,
      started_at: '2026-01-06T00:00:00.000Z',
      closed_at: '2026-01-06T00:01:00.000Z',
      duration_seconds: 60,
      run_dir: path.join(base, 'runs', RUN) + '\\'
    },
    payload: {
      summary: { durationMs: 60000, totalDamage: 1000, dps: 16.7, hitCount: 20, critRate: 0.5 },
      uiRows: [
        { sourceId: 'd1', playerName: '刀锋', classId: 402, isSupportB5A7: false, totalDamage: 1000, dps: 16.7, hitCount: 20, critCount: 10 }
      ],
      sourceSkillRows: [
        {
          sourceId: 'd1', skillId: 25000, skillIcon: 'bd_skill_01_29.png', skillDisplay: 'Skill 25000',
          totalDamage: 1000, hitCount: 20, critCount: 10, castCount: 10
        }
      ]
    }
  });
  testState.setDataRoot(base);
  const res = app.readEncounterAnalysis(54);
  assert.equal(res.empty, false);
  assert.equal(res.skills.length, 1);
  assert.equal(res.skills[0].name, '普通攻击');
  assert.equal(res.skills[0].icon, 'bl_skill_01_0.png');
});

test('分析不把未确认角色的本地玩家重复算成两个人（与时间轴一致）', function () {
  const base = path.join(tmp, 'analysis-unidentified-local');
  const runId = '20260107_010203';
  const start = '2026-01-07T00:00:00.000Z';
  const end = '2026-01-07T00:01:00.000Z';
  const startMs = Date.parse(start), endMs = Date.parse(end);
  fs.mkdirSync(base, { recursive: true });
  makeDb(base, {
    encounter: {
      id: 55,
      started_at: start,
      closed_at: end,
      duration_seconds: 60,
      run_dir: path.join(base, 'runs', runId) + '\\'
    },
    payload: {
      summary: { durationMs: 60000, totalDamage: 10000, dps: 166.7, hitCount: 100, critRate: 0.5 },
      selfSummary: { localPlayerKnown: true, localPlayerName: null, localSourceId: 515 },
      uiRows: [
        { sourceId: '11', playerName: '甲', classId: 604, isSupportB5A7: false, totalDamage: 4000, dps: 66.7, hitCount: 40, critCount: 20 },
        { sourceId: '12', playerName: '乙', classId: 102, isSupportB5A7: false, totalDamage: 3000, dps: 50, hitCount: 30, critCount: 15 },
        { sourceId: '13', playerName: '丙', classId: 203, isSupportB5A7: false, totalDamage: 2000, dps: 33.3, hitCount: 20, critCount: 10 },
        { sourceId: '515', playerName: null, classId: null, isSupportB5A7: true, totalDamage: 1000, dps: 16.7, hitCount: 10, critCount: 5 }
      ],
      sourceSkillRows: [
        { sourceId: '11', skillId: 33020, totalDamage: 4000, hitCount: 40, critCount: 20, castCount: 20 },
        { sourceId: '12', skillId: 16021, totalDamage: 3000, hitCount: 30, critCount: 15, castCount: 15 },
        { sourceId: '13', skillId: 34010, totalDamage: 2000, hitCount: 20, critCount: 10, castCount: 10 },
        { sourceId: '515', skillId: 31410, totalDamage: 1000, hitCount: 10, critCount: 5, castCount: 5 }
      ],
      buffStats: {
        parties: [{ partyGroupIndex: 1, totalDamage: 10000 }],
        byCaster: [
          { casterSourceId: '515', finalEffectiveness: { brand: { buffedDamage: 900, totalDamage: 1000, rate: 0.9 } } }
        ]
      }
    }
  });
  writeTape(base, 32, runId);
  // 旧版 run 缓存没有 sids 字段：时间轴里本地玩家显示为占位名
  writeRunCache(runId, JSON.stringify({
    v: app.DATA_VER,
    tape: TAPE,
    tapeSize: 32,
    lastEventMs: endMs,
    builtAt: Date.now(),
    players: [
      { name: '甲', classId: 604, k: [[startMs + 1000, 33020, 1, 1, 100, 100, 0, 0, 0]] },
      { name: '乙', classId: 102, k: [[startMs + 1000, 16021, 1, 1, 100, 100, 0, 0, 0]] },
      { name: '丙', classId: 203, k: [[startMs + 1000, 34010, 1, 1, 100, 100, 0, 0, 0]] },
      { name: '本地玩家（未记录名字）', classId: null, k: [[startMs + 1000, 31410, 1, 0, 50, 50, 0, 0, 0]] }
    ],
    buffs: {}
  }));
  testState.setDataRoot(base);
  const res = app.readEncounterAnalysis(55);
  assert.equal(res.empty, false);
  assert.equal(res.players.length, 4);
  assert.equal(res.overview.players, 4);
  assert.deepEqual(res.players.map(function (p) { return p.name; }).sort(), ['丙', '乙', '本地玩家（未记录名字）', '甲'].sort());
  assert.equal(res.players.some(function (p) { return String(p.sid).indexOf('run:') === 0; }), false);
  const local = res.players.find(function (p) { return p.sid === '515'; });
  assert.equal(local.name, '本地玩家（未记录名字）');
  assert.equal(local.role, 'support');
  assert.equal(res.buffByCaster.length, 1);
  assert.equal(res.buffByCaster[0].sid, '515');
  assert.equal(res.buffByCaster[0].name, '本地玩家（未记录名字）');
});

test('分析按 run 缓存的 sids 合并：终态载荷没名字时用本地记录里的真实名字补全', function () {
  const base = path.join(tmp, 'analysis-merge-by-sid');
  const runId = '20260108_010203';
  const start = '2026-01-08T00:00:00.000Z';
  const end = '2026-01-08T00:01:00.000Z';
  const startMs = Date.parse(start), endMs = Date.parse(end);
  fs.mkdirSync(base, { recursive: true });
  makeDb(base, {
    encounter: {
      id: 56,
      started_at: start,
      closed_at: end,
      duration_seconds: 60,
      run_dir: path.join(base, 'runs', runId) + '\\'
    },
    payload: {
      summary: { durationMs: 60000, totalDamage: 1000, dps: 16.7, hitCount: 10, critRate: 0.5 },
      selfSummary: { localPlayerKnown: true, localPlayerName: null, localSourceId: 616 },
      uiRows: [
        { sourceId: '21', playerName: '甲', classId: 604, isSupportB5A7: false, totalDamage: 1000, dps: 16.7, hitCount: 10, critCount: 5 },
        { sourceId: '616', playerName: null, classId: null, isSupportB5A7: true, totalDamage: 0, dps: 0, hitCount: 0, critCount: 0 }
      ]
    }
  });
  writeTape(base, 32, runId);
  writeRunCache(runId, JSON.stringify({
    v: app.DATA_VER,
    tape: TAPE,
    tapeSize: 32,
    lastEventMs: endMs,
    builtAt: Date.now(),
    players: [
      { name: '甲', classId: 604, sids: ['21'], k: [[startMs + 1000, 33020, 1, 1, 100, 100, 0, 0, 0]] },
      { name: '墨灵本人', classId: 602, sids: ['616'], k: [[startMs + 1000, 31410, 1, 0, 0, 0, 0, 0, 0]] }
    ],
    buffs: {}
  }));
  testState.setDataRoot(base);
  const res = app.readEncounterAnalysis(56);
  assert.equal(res.empty, false);
  assert.equal(res.players.length, 2);
  const local = res.players.find(function (p) { return p.sid === '616'; });
  assert.equal(local.name, '墨灵本人');
  assert.equal(local.cls, 602);
  assert.equal(local.role, 'support');
  assert.equal(res.players.some(function (p) { return String(p.sid).indexOf('run:') === 0; }), false);
});

test('分析补上本地记录里有施放但终态载荷漏掉的玩家', function () {
  const base = path.join(tmp, 'analysis-run-casters');
  const runId = '20260104_010203';
  const start = '2026-01-04T00:00:00.000Z';
  const end = '2026-01-04T00:01:00.000Z';
  const startMs = Date.parse(start), endMs = Date.parse(end);
  fs.mkdirSync(base, { recursive: true });
  makeDb(base, {
    encounter: {
      id: 52,
      started_at: start,
      closed_at: end,
      duration_seconds: 60,
      run_dir: path.join(base, 'runs', runId) + '\\'
    },
    payload: {
      summary: { durationMs: 60000, totalDamage: 1000, dps: 16.7, hitCount: 10, critRate: 0.5 },
      uiRows: [
        { sourceId: '1', playerName: '甲', classId: 204, isSupportB5A7: true, totalDamage: 1000, dps: 16.7, hitCount: 10, critCount: 5 }
      ]
    }
  });
  writeTape(base, 32, runId);
  writeRunCache(runId, JSON.stringify({
    v: app.DATA_VER,
    tape: TAPE,
    tapeSize: 32,
    lastEventMs: endMs,
    builtAt: Date.now(),
    players: [
      { name: '甲', classId: 204, k: [[startMs + 1000, 21100, 0, 0, 0, 0, 0, 0, 0]] },
      { name: '额外玩家', classId: 404, k: [
        [startMs + 1000, 26020, 0, 0, 0, 0, 0, 0, 0],
        [startMs + 2000, 26570, 0, 0, 0, 0, 0, 0, 0],
        [endMs + 1, 26020, 1, 1, 100, 100, 0, 0, 0]
      ] },
      { name: '窗口外玩家', classId: 101, k: [[endMs + 1000, 16041, 1, 0, 50, 50, 0, 0, 0]] }
    ],
    buffs: {}
  }));
  testState.setDataRoot(base);
  const res = app.readEncounterAnalysis(52);
  assert.equal(res.empty, false);
  assert.deepEqual(res.players.map(function (p) { return p.name; }), ['甲', '额外玩家']);
  assert.equal(res.overview.players, 2);
  const extra = res.players[1];
  assert.equal(extra.sid, 'run:额外玩家');
  assert.equal(extra.cls, 404);
  assert.equal(extra.dmg, 0);
  assert.equal(extra.casts, 2);
  assert.equal(extra.hits, 0);
  assert.equal(extra.critRate, null);
  const extraSkills = res.skills.filter(function (s) { return s.sid === 'run:额外玩家'; });
  assert.deepEqual(extraSkills.map(function (s) { return s.sk; }).sort(), [26020, 26570]);
  assert.equal(extraSkills.reduce(function (n, s) { return n + s.casts; }, 0), 2);
});
