'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  normalizeConfig,
  validateConfig,
  writeJsonAtomic,
  readConfigObject,
  backupBrokenConfig,
  resolveConfigPath
} = require('../lib/config');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cfg-'));
}

test('normalizeConfig 补齐默认值并过滤非法字段', () => {
  const config = normalizeConfig({
    startCommand: '  node server.js  ',
    webUrl: '',
    logFiles: ['a.log', '   ', 42, 'b.log'],
    env: { A: 1, B: null, C: { nested: true } },
    unknown: 'x'
  });
  assert.equal(config.startCommand, 'node server.js');
  assert.equal(config.webUrl, 'http://127.0.0.1:3080');
  assert.deepEqual(config.logFiles, ['a.log', 'b.log']);
  assert.deepEqual(config.env, { A: '1' });
  assert.equal('unknown' in config, false);
});

test('normalizeConfig 对非对象输入返回纯默认值', () => {
  const config = normalizeConfig(null);
  assert.equal(config.startCommand, '');
  assert.deepEqual(config.logFiles, []);
  assert.deepEqual(config.env, {});
});

test('validateConfig 拦住空命令与非法地址', () => {
  assert.match(validateConfig(normalizeConfig({})), /启动命令不能为空/);
  assert.match(
    validateConfig(normalizeConfig({ startCommand: 'node x', webUrl: 'ftp://a' })),
    /Web 地址必须是合法的 http\/https URL/
  );
  assert.equal(validateConfig(normalizeConfig({ startCommand: 'node x' })), null);
});

test('validateConfig 校验工作目录存在性', () => {
  const dir = tempDir();
  assert.equal(validateConfig(normalizeConfig({ startCommand: 'x', cwd: dir })), null);
  assert.match(
    validateConfig(normalizeConfig({ startCommand: 'x', cwd: path.join(dir, 'missing') })),
    /工作目录不存在或不可访问/
  );
  assert.match(validateConfig(normalizeConfig({ startCommand: 'x', cwd: 'relative/dir' })), /绝对路径/);
});

test('writeJsonAtomic 写入后可原样读回，且不留临时文件', () => {
  const dir = tempDir();
  const file = path.join(dir, 'config.json');
  const payload = { startCommand: 'node a.js', logFiles: ['x.log'] };
  writeJsonAtomic(file, payload);

  const read = readConfigObject(file);
  assert.equal(read.ok, true);
  assert.equal(read.missing, false);
  assert.deepEqual(read.raw, payload);

  const leftovers = fs.readdirSync(dir).filter((name) => name.includes('.tmp-'));
  assert.deepEqual(leftovers, []);
});

test('readConfigObject 区分缺失、损坏与正常', () => {
  const dir = tempDir();
  const missing = readConfigObject(path.join(dir, 'nope.json'));
  assert.deepEqual(missing, { ok: true, raw: {}, missing: true });

  const broken = path.join(dir, 'broken.json');
  fs.writeFileSync(broken, '{ not json', 'utf8');
  assert.equal(readConfigObject(broken).ok, false);

  const arrayTop = path.join(dir, 'array.json');
  fs.writeFileSync(arrayTop, '[1,2]', 'utf8');
  assert.equal(readConfigObject(arrayTop).ok, false);
});

test('readConfigObject 容忍 BOM', () => {
  const dir = tempDir();
  const file = path.join(dir, 'bom.json');
  fs.writeFileSync(file, '\uFEFF{"startCommand":"node a.js"}', 'utf8');
  const result = readConfigObject(file);
  assert.equal(result.ok, true);
  assert.equal(result.raw.startCommand, 'node a.js');
});

test('backupBrokenConfig 复制一份可追溯的备份', () => {
  const dir = tempDir();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{ broken', 'utf8');
  const backup = backupBrokenConfig(file);
  assert.ok(backup && fs.existsSync(backup));
  assert.equal(fs.readFileSync(backup, 'utf8'), '{ broken');
});

test('resolveConfigPath 开发模式用当前目录', () => {
  const resolved = resolveConfigPath({ getPath: () => tempDir() }, { isPackaged: false, dirname: 'D:/app' });
  assert.equal(resolved.mode, 'dev');
  assert.equal(path.normalize(resolved.path), path.normalize(path.join('D:/app', 'config.json')));
});

test('resolveConfigPath 源码测试把配置隔离到临时目录', () => {
  const dir = tempDir();
  const file = path.join(dir, 'isolated', 'config.json');
  const resolved = resolveConfigPath(
    { getPath: () => tempDir() },
    { isPackaged: false, dirname: 'D:/app', testPath: file }
  );
  assert.equal(resolved.mode, 'test');
  assert.equal(resolved.path, file);
  assert.equal(fs.existsSync(path.dirname(file)), true);
});

test('resolveConfigPath 打包后忽略源码测试配置路径', () => {
  const userDir = tempDir();
  const testDir = tempDir();
  const resolved = resolveConfigPath(
    { getPath: () => userDir },
    { isPackaged: true, testPath: path.join(testDir, 'config.json') }
  );
  assert.equal(resolved.mode, 'userdata');
  assert.equal(resolved.path, path.join(userDir, 'config.json'));
});

test('resolveConfigPath 打包后把旧配置迁移到 userData', () => {
  const userDir = tempDir();
  const appDir = tempDir();
  const beside = path.join(appDir, 'config.json');
  fs.writeFileSync(beside, '{"startCommand":"node old.js"}', 'utf8');

  const origExecPath = process.execPath;
  Object.defineProperty(process, 'execPath', { value: path.join(appDir, 'app.exe'), configurable: true });
  try {
    const resolved = resolveConfigPath({ getPath: () => userDir }, { isPackaged: true, dirname: appDir });
    assert.equal(resolved.mode, 'userdata');
    assert.equal(resolved.migratedFrom, beside);
    assert.ok(fs.existsSync(path.join(userDir, 'config.json')));
    assert.match(fs.readFileSync(path.join(userDir, 'config.json'), 'utf8'), /node old\.js/);
  } finally {
    Object.defineProperty(process, 'execPath', { value: origExecPath, configurable: true });
  }
});
