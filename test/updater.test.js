'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  resolveUpdateTarget,
  readUpdateManifest,
  checkForUpdate,
  parseGithubFeed,
  normalizeSha256,
  pickReleaseAsset
} = require('../lib/updater');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-upd-'));
}

test('相对地址按清单所在 URL 解析', () => {
  const target = resolveUpdateTarget('pkg-1.2.0.zip', 'https://a.com/dir/update.json', 'url');
  assert.deepEqual(target, { kind: 'url', value: 'https://a.com/dir/pkg-1.2.0.zip' });
});

test('远程清单不允许指向本地文件', () => {
  assert.throws(
    () => resolveUpdateTarget('C:\\Windows\\System32\\calc.exe', 'https://a.com/update.json', 'url'),
    /本地文件/
  );
  assert.throws(
    () => resolveUpdateTarget('file:///C:/Windows/calc.exe', 'https://a.com/update.json', 'url'),
    /本地文件/
  );
});

test('远程清单的下载地址必须是 https', () => {
  assert.throws(
    () => resolveUpdateTarget('http://evil.example.com/x.zip', 'https://a.com/update.json', 'url'),
    /https/
  );
  assert.deepEqual(
    resolveUpdateTarget('https://a.com/x.zip', 'https://a.com/update.json', 'url'),
    { kind: 'url', value: 'https://a.com/x.zip' }
  );
});

test('本机回环允许 http，方便本地调试', () => {
  assert.deepEqual(
    resolveUpdateTarget('http://127.0.0.1:8080/x.zip', 'http://127.0.0.1:8080/update.json', 'url'),
    { kind: 'url', value: 'http://127.0.0.1:8080/x.zip' }
  );
});

test('本地清单的相对地址按所在目录解析', () => {
  const dir = tempDir();
  const feed = path.join(dir, 'update.json');
  const target = resolveUpdateTarget('./pkg.zip', feed, 'file');
  assert.equal(target.kind, 'file');
  assert.equal(path.normalize(target.value), path.normalize(path.join(dir, 'pkg.zip')));
});

test('本地清单允许绝对路径与 file:// 地址', () => {
  const dir = tempDir();
  const feed = path.join(dir, 'update.json');
  const abs = path.join(dir, 'pkg.zip');
  assert.deepEqual(resolveUpdateTarget(abs, feed, 'file'), { kind: 'file', value: abs });
  const viaFileUrl = resolveUpdateTarget('file:///' + abs.replace(/\\/g, '/'), feed, 'file');
  assert.equal(viaFileUrl.kind, 'file');
});

test('空 downloadUrl 返回 null 而不是抛错', () => {
  assert.equal(resolveUpdateTarget('', 'https://a.com/update.json', 'url'), null);
  assert.equal(resolveUpdateTarget(undefined, 'https://a.com/update.json', 'url'), null);
});

test('readUpdateManifest 读取本地清单并兼容 BOM', async () => {
  const dir = tempDir();
  const feed = path.join(dir, 'update.json');
  fs.writeFileSync(feed, '\uFEFF{"version":"1.2.0"}', 'utf8');
  const source = await readUpdateManifest(feed, { configPath: path.join(dir, 'config.json') });
  assert.equal(source.sourceKind, 'file');
  assert.match(source.text, /1\.2\.0/);
});

test('readUpdateManifest 拒绝超大清单', async () => {
  const dir = tempDir();
  const feed = path.join(dir, 'update.json');
  fs.writeFileSync(feed, 'x'.repeat(2048), 'utf8');
  await assert.rejects(
    () => readUpdateManifest(feed, { maxBytes: 1024 }),
    /更新清单过大/
  );
});

test('readUpdateManifest 对不存在的文件给出明确错误', async () => {
  const dir = tempDir();
  await assert.rejects(
    () => readUpdateManifest(path.join(dir, 'missing.json'), {}),
    /不存在或不可访问/
  );
});

test('checkForUpdate 发现新版本时给出下载目标', async () => {
  const dir = tempDir();
  const feed = path.join(dir, 'update.json');
  fs.writeFileSync(
    feed,
    JSON.stringify({ version: '1.3.0', notes: '修了 X', downloadUrl: 'https://a.com/pkg.zip' }),
    'utf8'
  );
  const result = await checkForUpdate({ feed, currentVersion: '1.2.0' });
  assert.equal(result.ok, true);
  assert.equal(result.hasUpdate, true);
  assert.equal(result.latest, '1.3.0');
  assert.equal(result.hasDownload, true);
  assert.deepEqual(result.target, { kind: 'url', value: 'https://a.com/pkg.zip' });
});

test('checkForUpdate 同版本视为最新', async () => {
  const dir = tempDir();
  const feed = path.join(dir, 'update.json');
  fs.writeFileSync(feed, JSON.stringify({ version: '1.2.0' }), 'utf8');
  const result = await checkForUpdate({ feed, currentVersion: '1.2.0' });
  assert.equal(result.ok, true);
  assert.equal(result.hasUpdate, false);
  assert.match(result.message, /已是最新版本/);
});

test('checkForUpdate 对非法清单给出可读错误', async () => {
  const dir = tempDir();
  const feed = path.join(dir, 'update.json');
  fs.writeFileSync(feed, '{ not json', 'utf8');
  const bad = await checkForUpdate({ feed, currentVersion: '1.2.0' });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /不是合法 JSON/);

  fs.writeFileSync(feed, JSON.stringify({ notes: 'x' }), 'utf8');
  const noVersion = await checkForUpdate({ feed, currentVersion: '1.2.0' });
  assert.equal(noVersion.ok, false);
  assert.match(noVersion.message, /version/);
});

test('checkForUpdate 未配置更新源时直接提示', async () => {
  const result = await checkForUpdate({ feed: '', currentVersion: '1.2.0' });
  assert.equal(result.ok, false);
  assert.match(result.message, /未配置更新源/);
});

test('parseGithubFeed 只接受 owner/repo 形式', () => {
  assert.deepEqual(parseGithubFeed('github:kk2792279238/dsh-desktop-console'), {
    owner: 'kk2792279238',
    repo: 'dsh-desktop-console',
    slug: 'kk2792279238/dsh-desktop-console'
  });
  assert.equal(parseGithubFeed('github:'), null);
  assert.equal(parseGithubFeed('github:owner'), null);
  assert.equal(parseGithubFeed('github:a/b/c'), null);
  assert.equal(parseGithubFeed('https://github.com/a/b'), null);
});

test('normalizeSha256 兼容 sha256: 前缀并拒绝非法值', () => {
  const hex = 'A'.repeat(64);
  assert.equal(normalizeSha256(hex), hex.toLowerCase());
  assert.equal(normalizeSha256('sha256:' + hex), hex.toLowerCase());
  assert.equal(normalizeSha256('sha256:' + 'a'.repeat(63)), null);
  assert.equal(normalizeSha256('not-a-hash'), null);
  assert.equal(normalizeSha256(undefined), null);
});

test('pickReleaseAsset 优先选安装包，忽略非 exe', () => {
  const assets = [
    { name: 'dsh-1.3.0.zip', browser_download_url: 'https://a.com/x.zip' },
    { name: 'dsh-desktop-console-1.3.0.exe', browser_download_url: 'https://a.com/portable.exe' },
    { name: 'dsh-desktop-console-1.3.0-setup.exe', browser_download_url: 'https://a.com/setup.exe' }
  ];
  assert.equal(pickReleaseAsset(assets).name, 'dsh-desktop-console-1.3.0-setup.exe');
  assert.equal(pickReleaseAsset([{ name: 'notes.txt' }]), null);
  assert.equal(pickReleaseAsset([]), null);
  assert.equal(pickReleaseAsset(null), null);
});

test('清单带 sha256 时允许应用内安装', async () => {
  const dir = tempDir();
  const feed = path.join(dir, 'update.json');
  const digest = 'b'.repeat(64);
  fs.writeFileSync(
    feed,
    JSON.stringify({
      version: '1.3.0',
      downloadUrl: 'dsh-desktop-console-1.3.0-setup.exe',
      sha256: digest,
      size: 1024
    }),
    'utf8'
  );
  const result = await checkForUpdate({ feed, currentVersion: '1.2.0' });
  assert.equal(result.ok, true);
  assert.equal(result.canInstall, true);
  assert.equal(result.target.sha256, digest);
  assert.equal(result.target.size, 1024);
  assert.equal(result.target.kind, 'file');
});

test('清单没有 sha256 时不允许自动安装', async () => {
  const dir = tempDir();
  const feed = path.join(dir, 'update.json');
  fs.writeFileSync(
    feed,
    JSON.stringify({ version: '1.3.0', downloadUrl: 'https://a.com/pkg.exe' }),
    'utf8'
  );
  const result = await checkForUpdate({ feed, currentVersion: '1.2.0' });
  assert.equal(result.ok, true);
  assert.equal(result.canInstall, false);
  assert.equal(result.hasDownload, true);
});

test('版本相同不暴露下载目标', async () => {
  const dir = tempDir();
  const feed = path.join(dir, 'update.json');
  fs.writeFileSync(
    feed,
    JSON.stringify({ version: '1.3.0', downloadUrl: 'https://a.com/pkg.exe', sha256: 'c'.repeat(64) }),
    'utf8'
  );
  const result = await checkForUpdate({ feed, currentVersion: '1.3.0' });
  assert.equal(result.hasUpdate, false);
  assert.equal(result.canInstall, false);
  assert.equal(result.target, null);
});
