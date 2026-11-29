'use strict';

// 应用内更新：下载安装包 → 校验 SHA-256 → 退出 → 静默安装 → 自动重启。
//
// 不能让安装器在控制台还活着的时候覆盖 exe（Windows 会锁文件），所以由一段独立的
// PowerShell 脚本做「等服务退出 → 装 → 拉起」，控制台只需把脚本甩出去然后退出。
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
const PROGRESS_STEP = 0.1;

function sha256Matches(actual, expected) {
  const a = String(actual || '').toLowerCase();
  const b = String(expected || '').toLowerCase();
  if (a.length !== 64 || b.length !== 64) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch (err) {
    return false;
  }
}

async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', resolve);
  });
  return hash.digest('hex');
}

async function downloadTo(url, dest, options) {
  const opts = options || {};
  const maxBytes = opts.maxBytes || DEFAULT_MAX_BYTES;
  const headers = { 'user-agent': opts.userAgent || 'DSH-Desktop-Console' };
  if (opts.token) headers.authorization = 'Bearer ' + opts.token;

  let response;
  try {
    response = await fetch(url, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(opts.timeoutMs || 180000)
    });
  } catch (err) {
    throw new Error('下载失败：' + err.message);
  }
  if (!response.ok || !response.body) throw new Error('下载失败：HTTP ' + response.status);

  const declared = Number(response.headers.get('content-length') || 0);
  if (declared && declared > maxBytes) throw new Error('安装包超过大小上限（' + declared + ' 字节）');

  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(dest);
  let received = 0;
  let reported = -1;

  try {
    for await (const chunk of response.body) {
      received += chunk.length;
      if (received > maxBytes) throw new Error('安装包超过大小上限');
      hash.update(chunk);
      if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
      if (typeof opts.onProgress === 'function' && declared > 0) {
        const ratio = received / declared;
        if (ratio - reported >= PROGRESS_STEP) {
          reported = ratio;
          opts.onProgress(Math.min(1, ratio));
        }
      }
    }
    await new Promise((resolve, reject) => {
      out.end((err) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    out.destroy();
    try {
      await fsp.unlink(dest);
    } catch (cleanupError) {
      /* 清理失败不影响报错 */
    }
    throw err;
  }

  const digest = hash.digest('hex');
  if (opts.expectedSha256 && !sha256Matches(digest, opts.expectedSha256)) {
    try {
      await fsp.unlink(dest);
    } catch (err) {
      /* 忽略 */
    }
    throw new Error('安装包校验失败：实际 SHA-256 ' + digest.slice(0, 16) + '… 与清单不符');
  }
  return { sha256: digest, size: received };
}

function psQuote(value) {
  return "'" + String(value == null ? '' : value).replace(/'/g, "''") + "'";
}

// 生成的脚本必须能独立运行：父进程退出后它仍在（detached），
// 安装失败（例如用户在 UAC 点了取消）时要回滚为「重新打开旧版本」，不能把用户留在没有窗口的状态。
function buildInstallScript(options) {
  const opts = options || {};
  const lines = [
    '$ErrorActionPreference = "Continue"',
    '$log = ' + psQuote(opts.logPath),
    'function Note($m) { try { Add-Content -LiteralPath $log -Value ((Get-Date).ToString("s") + " " + $m) -Encoding UTF8 } catch {} }',
    'Note "update start, pid ' + Number(opts.waitPid || 0) + '"',
    'while (Get-Process -Id ' + Number(opts.waitPid || 0) + ' -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 400 }',
    'Note "app exited, launching installer"',
    '$code = -1',
    'try {'
  ];
  lines.push(
    '  $p = Start-Process -FilePath ' + psQuote(opts.installerPath) + ' -ArgumentList "/S" -Wait -PassThru',
    '  $code = $p.ExitCode',
    '  Note ("installer exit " + $code)',
    '} catch {',
    '  Note ("installer error: " + $_.Exception.Message)',
    '}'
  );
  lines.push(
    'if ($code -eq 0) {',
    '  Start-Sleep -Milliseconds 1200',
    '  Start-Process -FilePath ' + psQuote(opts.targetExe),
    '  Note "relaunched"',
    '} else {',
    '  Note "install failed, reopening current version"',
    '  Start-Process -FilePath ' + psQuote(opts.targetExe),
    '}'
  );
  // 自清理：脚本和下载目录都放在临时目录，装完就不该继续留着
  lines.push(
    'Start-Sleep -Milliseconds 500',
    'Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue'
  );
  return lines.join('\r\n') + '\r\n';
}

function launchInstallScript(scriptPath) {
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
    { detached: true, stdio: 'ignore', windowsHide: true }
  );
  child.unref();
  return child.pid || null;
}

module.exports = {
  DEFAULT_MAX_BYTES,
  sha256Matches,
  hashFile,
  downloadTo,
  psQuote,
  buildInstallScript,
  launchInstallScript
};
