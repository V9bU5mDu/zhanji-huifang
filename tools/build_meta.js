'use strict';
// 构建技能/增益元数据缓存（只读取官方插件自带的数据表，不改动它们）
// 输出：
//   cache/skill_meta.json  { id: [名称, 图标文件名] }
//   cache/buff_meta.json   { buffId: [名称, 图标文件名, 分类] }
//
// 技能图标来源（按优先级）：
//   1. 官方后端的 Skill.json（当前版本）+ public/icons/skills 里已有的图标文件
//   2. 可选的旧版映射表（环境变量 LOA_LEGACY_SKILL_JSON 指定）或现有 skill_meta 里已修好的映射
//   3. 仍然没有图的特殊技能：即时防御 → custom_guard.svg；其余 → unknown.png
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ICONS_DIR = path.join(ROOT, 'public', 'icons', 'skills');
const CACHE_DIR = path.join(ROOT, 'cache');

function findBackendDir() {
  const cands = [];
  if (process.env.LOA_BACKEND_JSON) cands.push(process.env.LOA_BACKEND_JSON);
  const local = process.env.LOCALAPPDATA || '';
  if (local) cands.push(path.join(local, 'Programs', 'LOA METER CN', 'resources', 'backend', 'lostark_cn_python', 'out_json'));
  for (let c = 67; c <= 90; c++) {
    const drv = String.fromCharCode(c) + ':\\';
    if (!fs.existsSync(drv)) continue;
    cands.push(path.join(drv, 'Program Files', 'LOA METER CN', 'resources', 'backend', 'lostark_cn_python', 'out_json'));
    cands.push(path.join(drv, 'LOA METER CN', 'resources', 'backend', 'lostark_cn_python', 'out_json'));
  }
  return cands.find(p => p && fs.existsSync(path.join(p, 'Skill.json'))) || '';
}
const BACKEND_JSON = findBackendDir();
const SKILL_JSON = BACKEND_JSON ? path.join(BACKEND_JSON, 'Skill.json') : '';
const SKILLBUFF_JSON = BACKEND_JSON ? path.join(BACKEND_JSON, 'SkillBuff.json') : '';
const LEGACY_SKILL_JSON = process.env.LOA_LEGACY_SKILL_JSON || '';

function cleanText(s) {
  return String(s == null ? '' : s)
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\\n/g, ' ').replace(/\s+/g, ' ')
    .trim();
}

function main() {
  if (!SKILL_JSON) {
    console.log('没有找到官方插件的 out_json 目录，无法重建元数据。');
    console.log('本工具已经内置了构建好的 cache/skill_meta.json 与 cache/buff_meta.json，一般不需要运行这个脚本。');
    console.log('如果确实要重建，请设置环境变量 LOA_BACKEND_JSON 指向官方插件 resources\\backend\\lostark_cn_python\\out_json。');
    process.exit(1);
  }
  const has = new Set(fs.readdirSync(ICONS_DIR));
  const cur = JSON.parse(fs.readFileSync(SKILL_JSON, 'utf8'));
  let old = {};
  if (LEGACY_SKILL_JSON) {
    try { old = JSON.parse(fs.readFileSync(LEGACY_SKILL_JSON, 'utf8')); } catch (e) {
      console.log('没有旧版 Skill.json，跳过备用图标表:', LEGACY_SKILL_JSON);
    }
  }
  if (!Object.keys(old).length) {
    // 没有旧版映射表时：沿用现有 skill_meta 里已经修好的图标映射
    try {
      const prev = (JSON.parse(fs.readFileSync(path.join(CACHE_DIR, 'skill_meta.json'), 'utf8')).skills) || {};
      for (const id of Object.keys(prev)) old[id] = { name: prev[id][0], icon: prev[id][1] };
      console.log('沿用现有 skill_meta 图标映射:', Object.keys(old).length, '条');
    } catch (e) {}
  }

  // 已出现过的技能（已有缓存里的施放记录），用来给少数没有名字/职业的技能补兜底图标
  const used = new Set();
  try {
    for (const f of fs.readdirSync(CACHE_DIR)) {
      if (!/^run_\d{8}_\d{6}\.json$/.test(f)) continue;
      try {
        const d = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, f), 'utf8'));
        for (const p of (d.players || [])) for (const c of (p.k || [])) used.add(String(c[1]));
      } catch (e) {}
    }
  } catch (e) {}

  const skills = {};
  // 官方 / 旧版表里个别无名字技能的图标串了职业：例如 25000 / 25010 是刀锋（职业 402）的普通攻击，
  // 却被写成诗人的 bd_skill_01_29.png（咏叹调图标）。重建时强制修正，避免重新生成后又显示诗人图标。
  const SKILL_FIXES = {
    '25000': ['普通攻击', 'bl_skill_01_0.png'],
    '25010': ['普通攻击', 'bl_skill_01_0.png']
  };
  let addByCur = 0, addByOld = 0;
  const allIds = new Set([...Object.keys(cur), ...Object.keys(old), ...used]);
  for (const id of allIds) {
    const a = cur[id] || {};
    const b = old[id] || {};
    let icon = '';
    if (a.icon && has.has(a.icon)) icon = a.icon;
    else if (b.icon && has.has(b.icon)) icon = b.icon;
    let name = cleanText(a.name || b.name || '');
    if (!name && a.identitycategory && /_normal$/.test(a.identitycategory)) name = '普通攻击';
    if (!icon) {
      if (name === '即时防御') icon = 'custom_guard.svg';
      else if (name || (a.classid >= 100 && a.classid < 1000) || used.has(id)) icon = 'unknown.png';
    }
    const fix = SKILL_FIXES[id];
    if (fix) { name = fix[0]; icon = fix[1]; }
    if (!icon && !name) continue;
    skills[id] = [name, icon];
    if (icon === a.icon && a.icon) addByCur++;
    else if (icon === b.icon && b.icon) addByOld++;
  }
  // 对已出现过的技能里还没有元数据的，也补上兜底（显示 #编号 + 问号图标，不再画灰块数字）
  for (const id of used) {
    if (!skills[id]) skills[id] = ['', 'unknown.png'];
  }

  // 增伤相关的属性 → 折算用的键（数值除以 10000 就是百分比）
  const DMG_KEYS = {
    attack_power_rate: 'ap', attack_power_sub_rate_1: 'ap', attack_power_sub_rate_2: 'ap',
    evolution_dam_rate: 'ev', skill_damage_sub_rate_1: 'sd', skill_damage_sub_rate_2: 'sd',
    critical_hit_rate: 'crit', critical_dam_rate: 'cd'
  };
  const buffs = {};
  let buffCount = 0, withStats = 0;
  try {
    const sb = JSON.parse(fs.readFileSync(SKILLBUFF_JSON, 'utf8'));
    for (const id of Object.keys(sb)) {
      const b = sb[id] || {};
      const name = cleanText(b.name);
      if (!name) continue;
      const cat = b.buffcategory || b.category || '';
      // 增伤数值直接从游戏表读，后面拆解伤害来源时不用再手写一张表
      const st = {};
      for (const p of (b.passiveoption || [])) {
        if (!p || typeof p !== 'object') continue;
        const k = DMG_KEYS[p.keyStat];
        if (!k) continue;
        const v = (Number(p.value) || 0) / 10000;
        if (v) st[k] = Math.round(((st[k] || 0) + v) * 100000) / 100000;
      }
      if (Object.keys(st).length) withStats++;
      // [名称, 图标, 分类, 作用目标(self=只给自己 / self_party=全队 / none=无目标), 增伤数值]
      buffs[id] = [name, b.icon || '', cat, b.target || '', st];
      buffCount++;
    }
  } catch (e) {
    console.log('读取 SkillBuff.json 失败:', e.message);
  }

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(path.join(CACHE_DIR, 'skill_meta.json'), JSON.stringify({ builtAt: Date.now(), skills }));
  fs.writeFileSync(path.join(CACHE_DIR, 'buff_meta.json'), JSON.stringify({ builtAt: Date.now(), buffs }));

  let noName = 0, noIcon = 0;
  for (const id of used) {
    const s = skills[id];
    if (!s || !s[1]) noIcon++;
    if (!s || !s[0]) noName++;
  }
  console.log('技能元数据:', Object.keys(skills).length, '条（当前表图标', addByCur, '，旧版映射图标', addByOld + '）');
  console.log('已出现技能', used.size, '缺图标', noIcon, '缺名称', noName);
  console.log('Buff 元数据:', buffCount, '条（其中带增伤数值', withStats, '条）');
  console.log('skill_meta bytes:', fs.statSync(path.join(CACHE_DIR, 'skill_meta.json')).size,
    'buff_meta bytes:', fs.statSync(path.join(CACHE_DIR, 'buff_meta.json')).size);
}

main();
