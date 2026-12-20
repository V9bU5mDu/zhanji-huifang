'use strict';
// 打包成单文件 exe（Node SEA，自带 Node 运行时 + 页面 + 图标 + 技能/Buff 元数据）
//
// 用法：
//   npm install
//   npm run build
//
// 输出：dist/战技回放.exe
//
// 需要 Node 22+（用来生成 SEA blob；基础 exe 优先用 runtime/node.exe，
// 没有的话可以用环境变量 LOA_NODE_EXE 指定 Node 22 的 node.exe，否则用当前 node）。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const BUILD = path.join(__dirname, '_build');
const DIST = path.join(ROOT, 'dist');
const OUT_NAME = '战技回放.exe';
const VERSION = '1.2.2';
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

function run(cmd, args, opts) {
  const r = spawnSync(cmd, args, Object.assign({ stdio: 'inherit' }, opts || {}));
  if (r.status !== 0) {
    throw new Error('命令失败（exit ' + r.status + '）: ' + cmd + ' ' + args.join(' '));
  }
  return r;
}

function pickBaseNode() {
  const list = [
    process.env.LOA_NODE_EXE,
    path.join(ROOT, 'runtime', 'node.exe'),
    process.execPath
  ].filter(Boolean);
  for (const p of list) {
    if (!fs.existsSync(p)) continue;
    const r = spawnSync(p, ['-e', 'const s=require("node:sea");console.log(process.versions.node+"|"+typeof s.isSea+"|"+typeof s.getAsset)'], { encoding: 'utf8' });
    const out = (r.stdout || '').trim();
    if (r.status === 0 && /\|function\|function$/.test(out)) {
      console.log('使用 Node 基础可执行文件：', p, '（' + out.split('|')[0] + '）');
      return p;
    }
  }
  throw new Error('找不到可用的 Node 22+ 运行时（需要支持 node:sea 的单文件应用特性）。请安装 Node 22，或把 node.exe 放到 runtime/node.exe。');
}

async function patchResources(exePath, iconPath) {
  const { load } = require('resedit/cjs');
  const RE = await load();
  const data = fs.readFileSync(exePath);
  const exe = RE.NtExecutable.from(data, { ignoreCert: true });
  const res = RE.NtExecutableResource.from(exe);

  // 图标：替换 Node 默认图标
  const groups = RE.Resource.IconGroupEntry.fromEntries(res.entries);
  const iconFile = RE.Data.IconFile.from(fs.readFileSync(iconPath));
  const gid = groups.length ? groups[0].id : 1;
  const glang = groups.length ? groups[0].lang : 1033;
  RE.Resource.IconGroupEntry.replaceIconsForResource(res.entries, gid, glang, iconFile.icons.map(function (i) { return i.data; }));

  // 版本信息：右键属性里显示的名称
  const vis = RE.Resource.VersionInfo.fromEntries(res.entries);
  if (vis.length) {
    const vi = vis[0];
    const lang = { lang: 1033, codepage: 1200 };
    vi.setStringValues(lang, {
      FileDescription: '战技回放',
      ProductName: '战技回放',
      CompanyName: '战技回放',
      OriginalFilename: OUT_NAME,
      InternalName: 'zhanji_huifang',
      LegalCopyright: '非官方工具，仅供学习交流；游戏数据与图标版权归原权利人所有'
    });
    vi.setFileVersion(VERSION + '.0');
    vi.setProductVersion(VERSION + '.0');
    vi.outputToResourceEntries(res.entries);
  }

  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
}

// 把 PE 子系统从“控制台(3)”改成“Windows 图形界面(2)”：双击不弹黑窗口
function patchGuiSubsystem(exePath) {
  const b = fs.readFileSync(exePath);
  const pe = b.readUInt32LE(0x3c);
  if (b.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error('不是有效的 PE 文件');
  const off = pe + 24 + 68;
  const old = b.readUInt16LE(off);
  b.writeUInt16LE(2, off);
  fs.writeFileSync(exePath, b);
  console.log('PE 子系统: ' + old + ' -> 2（无控制台窗口）');
}

async function main() {
  if (!fs.existsSync(path.join(ROOT, 'cache', 'skill_meta.json')) ||
      !fs.existsSync(path.join(ROOT, 'cache', 'buff_meta.json'))) {
    throw new Error('缺少 cache/skill_meta.json 或 cache/buff_meta.json');
  }
  const baseNode = pickBaseNode();

  fs.rmSync(BUILD, { recursive: true, force: true });
  fs.mkdirSync(BUILD, { recursive: true });
  fs.mkdirSync(DIST, { recursive: true });

  // 1) 收集内嵌资源
  const iconDir = path.join(ROOT, 'public', 'icons');
  const skillIcons = fs.readdirSync(path.join(iconDir, 'skills')).filter(function (f) { return /\.(png|svg)$/i.test(f); }).sort();
  const classIcons = fs.readdirSync(path.join(iconDir, 'classes')).filter(function (f) { return /\.png$/i.test(f); }).sort();
  const manifestPath = path.join(BUILD, 'icons-manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({ skills: skillIcons, classes: classIcons }));

  const assets = {
    'icons-manifest.json': manifestPath,
    'public/index.html': path.join(ROOT, 'public', 'index.html'),
    'cache/skill_meta.json': path.join(ROOT, 'cache', 'skill_meta.json'),
    'cache/buff_meta.json': path.join(ROOT, 'cache', 'buff_meta.json'),
    'app.ico': path.join(ROOT, 'app.ico')
  };
  for (const f of skillIcons) assets['public/icons/skills/' + f] = path.join(iconDir, 'skills', f);
  for (const f of classIcons) assets['public/icons/classes/' + f] = path.join(iconDir, 'classes', f);

  const cfgPath = path.join(BUILD, 'sea-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    main: path.join(ROOT, 'server.js'),
    output: path.join(BUILD, 'sea-prep.blob'),
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
    assets: assets
  }));

  // 2) 生成 SEA blob
  console.log('生成 SEA blob（内嵌 ' + Object.keys(assets).length + ' 个文件）…');
  run(baseNode, ['--experimental-sea-config', cfgPath], { cwd: BUILD });
  const blobPath = path.join(BUILD, 'sea-prep.blob');
  if (!fs.existsSync(blobPath)) throw new Error('没有生成 sea-prep.blob');

  // 3) 复制基础 Node exe
  const exePath = path.join(BUILD, 'app.exe');
  fs.copyFileSync(baseNode, exePath);

  // 4) 注入 SEA blob
  console.log('注入 SEA blob…');
  const postjectCli = path.join(path.dirname(require.resolve('postject')), 'cli.js');
  if (!fs.existsSync(postjectCli)) throw new Error('找不到 postject CLI，请先运行 npm install');
  run(process.execPath, [postjectCli, exePath, 'NODE_SEA_BLOB', blobPath, '--sentinel-fuse', FUSE]);

  // 5) 替换图标和版本信息，改无窗口子系统
  console.log('写入图标与版本信息…');
  await patchResources(exePath, path.join(ROOT, 'app.ico'));
  patchGuiSubsystem(exePath);

  // 6) 输出到 dist
  const outPath = path.join(DIST, OUT_NAME);
  fs.copyFileSync(exePath, outPath);
  const buf = fs.readFileSync(outPath);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  console.log('完成：' + outPath + '（' + (buf.length / 1048576).toFixed(1) + ' MB）');
  console.log('SHA256: ' + sha);

  // 清理中间产物（保留配置便于排查，删掉大文件）
  try { fs.unlinkSync(exePath); } catch (e) {}
  try { fs.unlinkSync(blobPath); } catch (e) {}
}

main().catch(function (err) {
  console.error(err && err.stack || err);
  process.exit(1);
});
