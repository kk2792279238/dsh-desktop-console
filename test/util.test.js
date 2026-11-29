'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  maskToken,
  extractTokenUrl,
  parseEndpoint,
  safeHttpUrl,
  parseVersion,
  compareVersions,
  sanitizeMessage,
  isLoopbackHost
} = require('../lib/util');

test('maskToken 只打码 token 值，保留其他内容', () => {
  assert.equal(
    maskToken('open http://127.0.0.1:3080/?token=abc123 now'),
    'open http://127.0.0.1:3080/?token=*** now'
  );
  assert.equal(maskToken('no secret here'), 'no secret here');
});

test('extractTokenUrl 取到带 token 的完整地址', () => {
  const url = 'http://127.0.0.1:3080/?token=AbC-9_x';
  assert.equal(extractTokenUrl('log line: ' + url + ' tail'), url);
  assert.equal(extractTokenUrl('token=abc 但没有完整地址'), null);
});

test('parseEndpoint 校验协议与端口', () => {
  assert.deepEqual(parseEndpoint('http://127.0.0.1:3080'), { host: '127.0.0.1', port: 3080 });
  assert.deepEqual(parseEndpoint('https://example.com'), { host: 'example.com', port: 443 });
  assert.deepEqual(parseEndpoint('http://[::1]:3080'), { host: '::1', port: 3080 });
  assert.equal(parseEndpoint('ftp://127.0.0.1:21'), null);
  assert.equal(parseEndpoint('不是地址'), null);
});

test('safeHttpUrl 只放行 http/https', () => {
  assert.equal(safeHttpUrl('http://a.com/x'), 'http://a.com/x');
  assert.equal(safeHttpUrl('file:///C:/x'), null);
  assert.equal(safeHttpUrl('javascript:alert(1)'), null);
});

test('compareVersions 遵循语义化版本顺序', () => {
  assert.equal(compareVersions('1.2.0', '1.1.9'), 1);
  assert.equal(compareVersions('v1.2.0', '1.2.0'), 0);
  assert.equal(compareVersions('1.2.0', '1.2.0-rc.1'), 1);
  assert.equal(compareVersions('1.2.0-rc.2', '1.2.0-rc.1'), 1);
  assert.equal(compareVersions('1.2.0-rc.1', '1.2.0-rc.1'), 0);
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1);
  assert.equal(compareVersions('bad', '1.0.0'), null);
});

test('parseVersion 接受 v 前缀与预发布后缀', () => {
  assert.deepEqual(parseVersion('v1.2.3'), { main: [1, 2, 3], pre: '' });
  assert.deepEqual(parseVersion('1.2.3-beta.1'), { main: [1, 2, 3], pre: 'beta.1' });
  assert.equal(parseVersion('1.2.3.4'), null);
});

test('sanitizeMessage 去掉控制字符并限长', () => {
  assert.equal(sanitizeMessage('a\u001b[31mb\r\nc'), 'a[31mb\nc');
  assert.equal(sanitizeMessage('x'.repeat(50), 10).length, 10);
});

test('isLoopbackHost 识别本机地址', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('192.168.1.10'), false);
});
