'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  resolveUpdateTarget,
  readUpdateManifest,
  checkForUpdate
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
