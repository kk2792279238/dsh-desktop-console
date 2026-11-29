// 可复现的绿色版打包脚本：不再手工拼装目录。
// 用法：node scripts/pack.mjs   → dist/DSH桌面控制台-<version>/
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const ELECTRON_DIST = path.join(ROOT, 'node_modules', 'electron', 'dist');
const OUT_NAME = pkg.productName + '-' + pkg.version;
const OUT_DIR = path.join(ROOT, 'dist', OUT_NAME);
const APP_DIR = path.join(OUT_DIR, 'resources', 'app');

const APP_FILES = ['main.js', 'preload.js'];
const APP_DIRS = ['lib', 'renderer'];

function fail(message) {
  console.error('[打包失败] ' + message);
  process.exit(1);
}

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(src, dst);
    else fs.copyFileSync(src, dst);
  }
}

if (!fs.existsSync(path.join(ELECTRON_DIST, 'electron.exe'))) {
  fail('未找到 Electron 运行时，请先执行 npm install（或手动放置 node_modules/electron/dist）。');
}

if (fs.existsSync(OUT_DIR)) {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
}

console.log('复制 Electron 运行时…');
copyDir(ELECTRON_DIST, OUT_DIR);

// 默认应用入口（无 app 时才会用到）留着会让排障时误判，直接删掉。
const defaultApp = path.join(OUT_DIR, 'resources', 'default_app.asar');
if (fs.existsSync(defaultApp)) fs.rmSync(defaultApp, { force: true });

console.log('写入应用代码…');
fs.mkdirSync(APP_DIR, { recursive: true });

for (const name of APP_FILES) {
  const src = path.join(ROOT, name);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(APP_DIR, name));
}
for (const name of APP_DIRS) {
  const src = path.join(ROOT, name);
  if (fs.existsSync(src)) copyDir(src, path.join(APP_DIR, name));
}

// 只带运行时需要的字段：devDependencies / scripts 进包只会让人误以为能在安装目录里 npm install。
const runtimePkg = {
  name: pkg.name,
  productName: pkg.productName,
  version: pkg.version,
  description: pkg.description,
  main: pkg.main,
  private: true
};
fs.writeFileSync(path.join(APP_DIR, 'package.json'), JSON.stringify(runtimePkg, null, 2) + '\n', 'utf8');

// 应用包内不放 config.json：配置在首次启动时生成到 %APPDATA%，避免把开发机的绝对路径发给别人。
const stale = path.join(APP_DIR, 'config.json');
if (fs.existsSync(stale)) fs.rmSync(stale, { force: true });

const exeName = pkg.productName + '.exe';
const srcExe = path.join(OUT_DIR, 'electron.exe');
const dstExe = path.join(OUT_DIR, exeName);
if (fs.existsSync(srcExe)) fs.renameSync(srcExe, dstExe);

fs.writeFileSync(
  path.join(OUT_DIR, 'pack-info.json'),
  JSON.stringify(
    {
      name: pkg.productName,
      version: pkg.version,
      electron: JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'electron', 'package.json'), 'utf8')).version,
      builtAt: new Date().toISOString(),
      entry: exeName
    },
    null,
    2
  ) + '\n',
  'utf8'
);

const sizeMb = (dir) => {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? sizeMb(full) : fs.statSync(full).size;
  }
  return total;
};

console.log('完成：' + OUT_DIR);
console.log('版本：v' + pkg.version + ' · 体积：' + (sizeMb(OUT_DIR) / 1024 / 1024).toFixed(1) + ' MB');
console.log('入口：' + path.join(OUT_DIR, exeName));
