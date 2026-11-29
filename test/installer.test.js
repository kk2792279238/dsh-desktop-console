'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const {
  sha256Matches,
  hashFile,
  downloadTo,
  psQuote,
  buildInstallScript
} = require('../lib/installer');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-inst-'));
}

function startServer(payload, headers) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-length': String(payload.length), ...(headers || {}) });
      res.end(payload);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

test('sha256Matches 只接受等长的十六进制串', () => {
  const a = 'a'.repeat(64);
  assert.equal(sha256Matches(a, a.toUpperCase()), true);
  assert.equal(sha256Matches(a, 'b'.repeat(64)), false);
  assert.equal(sha256Matches('abc', 'abc'), false);
  assert.equal(sha256Matches('', ''), false);
});

test('hashFile 与 crypto 结果一致', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'a.bin');
  const payload = crypto.randomBytes(4096);
  fs.writeFileSync(file, payload);
  assert.equal(await hashFile(file), crypto.createHash('sha256').update(payload).digest('hex'));
});

test('downloadTo 写入文件并返回哈希', async () => {
  const payload = crypto.randomBytes(8192);
  const { server, port } = await startServer(payload);
  try {
    const dir = tempDir();
    const dest = path.join(dir, 'sub', 'setup.exe');
    const result = await downloadTo('http://127.0.0.1:' + port + '/setup.exe', dest, {
      expectedSha256: crypto.createHash('sha256').update(payload).digest('hex')
    });
    assert.equal(result.size, payload.length);
    assert.deepEqual(fs.readFileSync(dest), payload);
  } finally {
    server.close();
  }
});

test('downloadTo 哈希不符时删除文件并报错', async () => {
  const payload = Buffer.from('not the installer');
  const { server, port } = await startServer(payload);
  try {
    const dest = path.join(tempDir(), 'setup.exe');
    await assert.rejects(
      () => downloadTo('http://127.0.0.1:' + port + '/setup.exe', dest, {
        expectedSha256: 'd'.repeat(64)
      }),
      /校验失败/
    );
    assert.equal(fs.existsSync(dest), false);
  } finally {
    server.close();
  }
});

test('downloadTo 拒绝超过上限的响应', async () => {
  const { server, port } = await startServer(Buffer.alloc(2048));
  try {
    await assert.rejects(
      () => downloadTo('http://127.0.0.1:' + port + '/big.exe', path.join(tempDir(), 'big.exe'), {
        maxBytes: 1024
      }),
      /大小上限/
    );
  } finally {
    server.close();
  }
});

test('psQuote 转义单引号，避免路径打断脚本', () => {
  assert.equal(psQuote("C:\\a b\\c'd.exe"), "'C:\\a b\\c''d.exe'");
});

test('buildInstallScript 等父进程退出后再静默安装并重启', () => {
  const script = buildInstallScript({
    installerPath: 'C:\\Temp\\dsh\\setup.exe',
    targetExe: 'C:\\Program Files\\DSH 桌面控制台\\DSH 桌面控制台.exe',
    waitPid: 4321,
    logPath: 'C:\\Temp\\dsh\\update.log'
  });
  assert.match(script, /Get-Process -Id 4321/);
  assert.match(script, /Start-Process -FilePath 'C:\\Temp\\dsh\\setup\.exe' -ArgumentList "\/S" -Wait/);
  assert.match(script, /if \(\$code -eq 0\)/);
  assert.match(script, /install failed, reopening current version/);
  assert.match(script, /Remove-Item -LiteralPath \$PSCommandPath/);
});
