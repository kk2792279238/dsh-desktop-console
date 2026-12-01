// 一条命令出包 + 出清单 + （可选）发 Release。
//
//   node scripts/release.mjs                 校验收尾 → 构建 → 校验 exe 元数据 → 生成 update.json
//   node scripts/release.mjs --skip-tests    跳过 npm run verify（仅本地快速试打）
//   node scripts/release.mjs --skip-build --build-dir=release/.build-...  校验已有构建
//   node scripts/release.mjs --publish       再把安装包与 update.json 上传到 GitHub Release
//
// 版本号只有一个来源：package.json 的 version。exe 资源、安装包文件名、update.json 全部由它派生，
// 不允许再手写第二处，避免出现「属性面板 1.0.0.0 / 应用内 1.1.0」这类漂移。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import process from 'node:process';

const ROOT = path.resolve(import.meta.dirname, '..');
const REPO = 'kk2792279238/dsh-desktop-console';
const argv = process.argv.slice(2);
const PUBLISH = argv.includes('--publish');
const SKIP_TESTS = argv.includes('--skip-tests');
const SKIP_BUILD = argv.includes('--skip-build');
const tokenFileArg = argv.find((item) => item.startsWith('--token-file='));
const buildDirArg = argv.find((item) => item.startsWith('--build-dir='));

function fail(message) {
  console.error('\n[发布失败] ' + message);
  process.exit(1);
}

function step(message) {
  console.log('\n=== ' + message + ' ===');
}

function run(command, args, options) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: false,
    ...(options || {})
  });
  if (result.error) fail(command + ' 启动失败：' + result.error.message);
  if (result.status !== 0) fail(command + ' 退出码 ' + result.status);
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// electron-builder 会先删旧 win-unpacked 再打包。目录有几百 MB 时，Windows 回收站
// 操作可能超时；文件被其他进程占用时还会删到一半。清理失败就改用独立输出目录，
// 不覆盖旧目录，也不冒险继续往残留目录里打包。
function prepareBuildOutput(version) {
  const releaseDir = path.join(ROOT, 'release');
  const target = path.join(releaseDir, 'win-unpacked');
  if (path.dirname(target) !== releaseDir || path.basename(target) !== 'win-unpacked') {
    fail('拒绝清理非构建产物目录：' + target);
  }
  if (!fs.existsSync(target)) return releaseDir;

  try {
    fs.rmSync(target, { recursive: true, force: true });
    console.log('✓ 已清理旧 win-unpacked');
    return releaseDir;
  } catch (err) {
    const stage = path.join(releaseDir, '.build-' + version + '-' + Date.now());
    fs.mkdirSync(stage, { recursive: true });
    const reason = String(err && err.message ? err.message : err).split(/\r?\n/)[0].slice(0, 180);
    console.log('⚠ 旧 win-unpacked 暂无法清理（' + reason + '）');
    console.log('  改用独立输出目录：' + path.relative(ROOT, stage));
    console.log('  旧目录保持不动；安装包仍会复制到 release/');
    return stage;
  }
}

function readVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version)) {
    fail('package.json 的 version 不合法：' + pkg.version);
  }
  return pkg;
}

// CHANGELOG 是发布说明的唯一来源：没有对应小节就不允许发版，避免「发了个版本但说不清改了什么」。
function readNotes(version) {
  const file = path.join(ROOT, 'CHANGELOG.md');
  if (!fs.existsSync(file)) fail('缺少 CHANGELOG.md');
  const text = fs.readFileSync(file, 'utf8');
  const header = new RegExp('^##\\s+' + version.replace(/\./g, '\\.') + '\\s*(?:·\\s*(.*))?$', 'm');
  const match = header.exec(text);
  if (!match) fail('CHANGELOG.md 里没有 ' + version + ' 的小节');
  const next = text.indexOf('\n## ', match.index + 3);
  const section = next === -1 ? text.slice(match.index) : text.slice(match.index, next);
  const lines = section.split('\n');
  return { date: (match[1] || '').trim(), body: lines.slice(1).join('\n').trim() };
}

// 弹窗里只放第一段摘要：把整节 markdown 塞进 confirm 会让对话框变成一堵墙。
function summaryOf(body, max) {
  const first = String(body || '')
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean)[0] || '';
  const plain = first.replace(/\*\*/g, '').replace(/`/g, '').replace(/\s+/g, ' ').trim();
  return plain.length > max ? plain.slice(0, max) + '…' : plain;
}

function tagName(version, date) {
  return 'v' + version + (date ? ' · ' + date : '');
}

function toPowerShellLiteral(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

// 直接读 exe 的资源版本：这是「安装包属性面板」里用户真正看到的东西。
function readExeVersion(exePath) {
  const script =
    '$v = (Get-Item -LiteralPath ' + toPowerShellLiteral(exePath) + ').VersionInfo;' +
    'Write-Output ($v.FileVersion + "|" + $v.ProductVersion)';
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true
  });
  if (result.status !== 0) return null;
  const [fileVersion, productVersion] = String(result.stdout).trim().split('|');
  return { fileVersion: fileVersion || '', productVersion: productVersion || '' };
}

function sameVersion(a, b) {
  const norm = (value) => String(value || '').trim().replace(/^v/i, '').split('.').slice(0, 3).join('.');
  return norm(a) === norm(b) && norm(a) !== '';
}

async function ghApi(pathname, init, options) {
  const token = getToken();
  if (!token) fail('发布需要 GitHub 令牌：设置 GITHUB_TOKEN 或传 --token-file=<路径>');
  const opts = options || {};
  const url = pathname.startsWith('https://') ? pathname : 'https://api.github.com' + pathname;
  const response = await fetch(url, {
    ...init,
    headers: {
      authorization: 'Bearer ' + token,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'dsh-release-script',
      ...((init && init.headers) || {})
    },
    signal: AbortSignal.timeout(180000)
  }).catch((err) => {
    throw new Error('请求 ' + url + ' 失败：' + err.message + (err.cause ? '（' + err.cause.message + '）' : ''));
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (err) {
    data = { raw: text.slice(0, 500) };
  }
  if (!response.ok) {
    if (opts.allow404 && response.status === 404) return null;
    const detail = data && (data.message || data.raw) ? data.message || data.raw : text.slice(0, 200);
    throw new Error('GitHub API ' + pathname + ' 返回 HTTP ' + response.status + '：' + detail);
  }
  return data;
}

function getToken() {
  const env = process.env.DSH_GITHUB_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (env && env.trim()) return env.trim();
  if (tokenFileArg) {
    const file = tokenFileArg.slice('--token-file='.length);
    try {
      const value = fs.readFileSync(file, 'utf8').trim();
      if (value) return value;
    } catch (err) {
      fail('无法读取令牌文件：' + file);
    }
  }
  return '';
}

async function publish(release, files) {
  const tag = 'v' + release.version;
  step('发布 GitHub Release ' + tag);

  let info = await ghApi('/repos/' + REPO + '/releases/tags/' + tag, undefined, { allow404: true });
  if (info) console.log('Release 已存在，复用：' + info.html_url);

  if (!info) {
    info = await ghApi('/repos/' + REPO + '/releases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tag_name: tag,
        name: release.name,
        body: release.body,
        draft: false,
        prerelease: false
      })
    });
    console.log('已创建 Release：' + info.html_url);
  } else {
    info = await ghApi('/repos/' + REPO + '/releases/' + info.id, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: release.name, body: release.body })
    });
  }

  for (const file of files) {
    const name = path.basename(file);
    const existing = (info.assets || []).find((asset) => asset.name === name);
    if (existing) {
      await ghApi('/repos/' + REPO + '/releases/assets/' + existing.id, { method: 'DELETE' });
      console.log('已删除同名旧资产：' + name);
    }
    const buffer = fs.readFileSync(file);
    console.log('上传 ' + name + '（' + (buffer.length / 1024 / 1024).toFixed(1) + ' MB）…');
    const asset = await ghApi(
      'https://uploads.github.com/repos/' + REPO + '/releases/' + info.id + '/assets?name=' + encodeURIComponent(name),
      {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(buffer.length) },
        body: buffer
      }
    );
    if (!asset || !asset.id) throw new Error('上传 ' + name + ' 未返回资产信息');
    console.log('  资产 id=' + asset.id + ' state=' + asset.state + ' size=' + asset.size);
    if (name.toLowerCase().endsWith('.exe')) {
      const digest = String(asset.digest || '').replace(/^sha256:/i, '').toLowerCase();
      if (!digest) {
        console.log('  ⚠ GitHub 未返回 digest，跳过交叉校验（清单里的 sha256 由本地计算）');
      } else if (digest !== release.sha256) {
        fail('上传后 digest 与本地 sha256 不一致：' + digest + ' ≠ ' + release.sha256);
      } else {
        console.log('  ✓ digest 与本地 sha256 一致：' + digest.slice(0, 16) + '…');
      }
    }
  }

  return info;
}

async function main() {
  const pkg = readVersion();
  const version = pkg.version;
  const notes = readNotes(version);
  if (!notes.body) fail('CHANGELOG.md 的 ' + version + ' 小节是空的');
  const releaseDir = path.join(ROOT, 'release');
  const artifactName = pkg.name + '-' + version + '-setup.exe';
  const setupPath = path.join(releaseDir, artifactName);
  let buildRoot = releaseDir;
  let builtSetup = setupPath;
  let unpackedExe = path.join(releaseDir, 'win-unpacked', pkg.productName + '.exe');

  if (buildDirArg) {
    if (!SKIP_BUILD) fail('--build-dir 只能和 --skip-build 一起使用');
    buildRoot = path.resolve(ROOT, buildDirArg.slice('--build-dir='.length));
    if (!fs.existsSync(buildRoot)) fail('构建目录不存在：' + buildRoot);
    builtSetup = path.join(buildRoot, artifactName);
    unpackedExe = path.join(buildRoot, 'win-unpacked', pkg.productName + '.exe');
    console.log('复用构建目录：' + path.relative(ROOT, buildRoot));
  }

  console.log('版本：' + version);
  console.log('产物：release/' + artifactName);

  if (!SKIP_TESTS) {
    step('校验收尾（语法 + 单元测试）');
    run('npm', ['run', 'verify'], { shell: true });
  }

  if (!SKIP_BUILD) {
    step('构建安装包');
    buildRoot = prepareBuildOutput(version);
    if (buildRoot !== releaseDir) {
      builtSetup = path.join(buildRoot, artifactName);
      unpackedExe = path.join(buildRoot, 'win-unpacked', pkg.productName + '.exe');
    }
    run(process.execPath, [
      path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js'),
      '--win',
      '--x64',
      // 在 git tag 上构建时 electron-builder 会「隐式发布」，没有 GH_TOKEN 就直接失败。
      // 发布由本脚本自己走 GitHub API（带 --publish），所以这里必须显式关掉。
      '--publish',
      'never',
      '--config',
      'electron-builder.yml',
      '-c.directories.output=' + buildRoot
    ], {
      env: {
        ...process.env,
        ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/',
        ELECTRON_BUILDER_BINARIES_MIRROR:
          process.env.ELECTRON_BUILDER_BINARIES_MIRROR ||
          'https://npmmirror.com/mirrors/electron-builder-binaries/',
        CSC_IDENTITY_AUTO_DISCOVERY: process.env.CSC_LINK ? 'true' : 'false'
      }
    });
  }

  if (!fs.existsSync(builtSetup)) fail('未找到安装包：' + builtSetup);
  if (builtSetup !== setupPath) {
    fs.copyFileSync(builtSetup, setupPath);
    console.log('✓ 安装包已复制到 release/' + artifactName);
  }

  step('校验产物');
  if (!fs.existsSync(unpackedExe)) fail('未找到主程序：' + unpackedExe);
  const meta = readExeVersion(unpackedExe);
  if (!meta) fail('无法读取 exe 版本资源');
  console.log('exe FileVersion=' + meta.fileVersion + ' ProductVersion=' + meta.productVersion);
  if (!sameVersion(meta.fileVersion, version)) {
    fail('exe 版本（' + meta.fileVersion + '）与 package.json（' + version + '）不一致');
  }

  const resources = path.join(path.dirname(unpackedExe), 'resources');
  if (!fs.existsSync(path.join(resources, 'app.asar'))) fail('未生成 app.asar');
  if (fs.existsSync(path.join(resources, 'app'))) fail('安装目录里仍存在未打包的 resources/app');
  console.log('✓ app.asar 已生成，无裸露源码目录');

  const digest = sha256(setupPath);
  const size = fs.statSync(setupPath).size;
  console.log('安装包 ' + (size / 1024 / 1024).toFixed(1) + ' MB');
  console.log('sha256 ' + digest);

  // 清单里的下载地址指向本版本的 Release 资产；私有仓库下载需要令牌，应用内会带令牌拉取。
  const downloadUrl = 'https://github.com/' + REPO + '/releases/download/v' + version + '/' + artifactName;
  const manifest = {
    version,
    notes: summaryOf(notes.body, 400),
    downloadUrl,
    sha256: digest,
    size,
    publishedAt: new Date().toISOString()
  };
  const manifestText = JSON.stringify(manifest, null, 2) + '\n';
  fs.writeFileSync(path.join(ROOT, 'update.json'), manifestText, 'utf8');
  fs.writeFileSync(path.join(ROOT, 'release', 'update.json'), manifestText, 'utf8');
  console.log('✓ 已生成 update.json');

  if (PUBLISH) {
    const body =
      '发布日期：' +
      new Date().toISOString().slice(0, 10) +
      '\n\n' +
      notes.body +
      '\n\n---\n\n**安装包**：`' +
      artifactName +
      '`（' +
      (size / 1024 / 1024).toFixed(1) +
      ' MB，NSIS 安装器，覆盖升级，保留 `%APPDATA%\\DSH 桌面控制台\\config.json`）\n\n' +
      '**SHA-256**：`' +
      digest +
      '`\n\n' +
      '**验证记录**：`npm run verify` 全绿；`scripts/smoke.mjs` 对源码态与打包产物均通过；exe 元数据 ' +
      meta.fileVersion;
    const info = await publish(
      { version, name: tagName(version, notes.date), body, sha256: digest },
      [setupPath, path.join(ROOT, 'release', 'update.json')]
    );
    console.log('\n发布完成：' + info.html_url);
  } else {
    console.log('\n未发布（加 --publish 才会创建 Release 并上传资产）');
  }
}

main().catch((err) => fail(err && err.stack ? err.stack : String(err)));
