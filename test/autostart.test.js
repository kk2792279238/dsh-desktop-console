'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const autostart = require('../lib/autostart');

function fakeApp(initial, options) {
  const opts = options || {};
  const info = { openAtLogin: Boolean(initial) };
  return {
    isPackaged: opts.isPackaged !== false,
    getLoginItemSettings(settings) {
      assert.deepEqual(settings.args, ['--autostart']);
      assert.ok(settings.path);
      if (opts.readError) throw new Error(opts.readError);
      return { ...info, executableWillLaunchAtLogin: opts.broken ? false : info.openAtLogin };
    },
    setLoginItemSettings(settings) {
      if (opts.writeError) throw new Error(opts.writeError);
      if (opts.ignoreWrite) return;
      info.openAtLogin = Boolean(settings.openAtLogin);
    }
  };
}

test('loginItemOptions 带上 --autostart 参数', () => {
  const opts = autostart.loginItemOptions('C:\\x\\app.exe', true);
  assert.equal(opts.openAtLogin, true);
  assert.equal(opts.path, 'C:\\x\\app.exe');
  assert.deepEqual(opts.args, ['--autostart']);
  assert.equal(autostart.loginItemOptions('C:\\x\\app.exe', false).openAtLogin, false);
});

test('normalizeStatus 识别登录项指向的可执行文件已失效', () => {
  assert.deepEqual(autostart.normalizeStatus({ openAtLogin: true, executableWillLaunchAtLogin: true }, true), {
    supported: true,
    enabled: true,
    broken: false,
    launchArg: '--autostart'
  });
  assert.equal(autostart.normalizeStatus({ openAtLogin: true, executableWillLaunchAtLogin: false }, true).broken, true);
  assert.equal(autostart.normalizeStatus({ openAtLogin: false }, true).enabled, false);
});

test('开发态不读写系统登录项', () => {
  const app = fakeApp(false, { isPackaged: false });
  assert.equal(autostart.isSupported(app), false);
  assert.equal(autostart.read(app).supported, false);
  const result = autostart.apply(app, true);
  assert.equal(result.ok, false);
  assert.match(result.message, /打包安装/);
});

test('apply 开启后可读回 true', () => {
  const app = fakeApp(false);
  const on = autostart.apply(app, true);
  assert.equal(on.ok, true);
  assert.equal(on.enabled, true);
  assert.equal(autostart.read(app).enabled, true);
  const off = autostart.apply(app, false);
  assert.equal(off.ok, true);
  assert.equal(off.enabled, false);
});

test('apply 在系统拒绝写入时返回失败而不是假成功', () => {
  const app = fakeApp(false, { ignoreWrite: true });
  const result = autostart.apply(app, true);
  assert.equal(result.ok, false);
  assert.equal(result.enabled, false);
  assert.match(result.message, /没有接受/);
});

test('apply 捕获注册表写入异常', () => {
  const app = fakeApp(false, { writeError: '拒绝访问' });
  const result = autostart.apply(app, true);
  assert.equal(result.ok, false);
  assert.match(result.message, /拒绝访问/);
});

test('read 在读取异常时给出 error 而不是抛错', () => {
  const app = fakeApp(false, { readError: '注册表不可读' });
  const status = autostart.read(app);
  assert.equal(status.supported, true);
  assert.equal(status.enabled, false);
  assert.match(status.error, /注册表不可读/);
});
