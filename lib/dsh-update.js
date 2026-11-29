'use strict';

// dsh 本体的更新检测与计划。
//
// 这里只做「读状态 + 算计划」，真正执行留给 main.js，因为它要把每条命令的输出
// 实时灌进日志区。模块化是为了能单测：所有网络/进程调用都能注入 exec。
//
// 一个必须守住的边界：dsh 源码里可能有用户自己的改动（本机就有 10 个 bundle
// patch），所以更新前后都要能说清楚「改动去哪了」。策略是 stash 暂存、失败回滚、
// 恢复定制单独一步且冲突时不丢 stash。

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { parseVersion, compareVersions } = require('./util');

// `dsh-v0.2.3-alpha.3` 才是 dsh 本体的发布标签；仓库里还有 vendor/desktop 等
// 其他前缀的 tag，混进来的话会把控制台引去装一个不相干的版本。
const TAG_PREFIX = 'dsh-v';

function defaultExec(file, args, options) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { cwd: options && options.cwd, timeout: (options && options.timeout) || 20000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolve({
          code,
          stdout: String(stdout || ''),
          stderr: String(stderr || '') + (error && typeof error.code !== 'number' ? String(error.message || '') : '')
        });
      }
    );
  });
}

// tag 名会进 git 参数，先卡字符集，避免把 `--upload-pack=...` 之类塞进来。
function parseDshTag(ref) {
  const text = String(ref || '').trim().replace(/^refs\/tags\//, '');
  if (!text.startsWith(TAG_PREFIX)) return null;
  const version = text.slice(TAG_PREFIX.length);
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) return null;
  if (!parseVersion(version)) return null;
  return { tag: text, version };
}

function parseLsRemote(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.match(/^([0-9a-f]{40})\s+(\S+)$/);
    if (match) rows.push({ sha: match[1], ref: match[2] });
  }
  return rows;
}

// 取「版本最高」的 dsh tag，而不是 ls-remote 的末行：git 按 refname 字典序输出，
// v0.2.9 会排在 v0.2.10 后面。
function pickLatestTag(rows) {
  let best = null;
  for (const row of rows) {
    const parsed = parseDshTag(row.ref);
    if (!parsed) continue;
    if (!best || compareVersions(parsed.version, best.version) > 0) {
      best = { tag: parsed.tag, version: parsed.version, sha: row.sha };
    }
  }
  return best;
}

function parseStatus(text) {
  const result = { tracked: 0, untracked: 0, files: [] };
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2);
    if (code === '??') {
      result.untracked += 1;
      continue;
    }
    result.tracked += 1;
    const file = line.slice(3).trim();
    if (file && result.files.length < 20) result.files.push(file);
  }
  return result;
}

// git 走 https，直连 GitHub 在这类网络环境下经常 RST；代理优先级：配置 > 环境变量。
function resolveProxy(config, env) {
  const source = config || {};
  const environment = env || process.env;
  const direct = String(source.gitProxy || '').trim();
  if (direct) return direct;
  const fromEnv = String(environment.HTTPS_PROXY || environment.https_proxy || environment.HTTP_PROXY || environment.http_proxy || '').trim();
  return fromEnv;
}

function withProxy(proxy) {
  // 只对 http/https 生效，不影响本地路径远端。
  return proxy ? ['-c', 'http.proxy=' + proxy] : [];
}

// 用 net 探一下本机常见代理端口，命中才重试，避免「检测更新」在无代理的机器上变慢。
function findLocalProxy(ports, timeoutMs) {
  const net = require('node:net');
  const candidates = ports && ports.length ? ports : [7897, 7890, 10809, 1080];
  const probeOne = (port) =>
    new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      const done = (ok) => {
        socket.removeAllListeners();
        socket.destroy();
        resolve(ok ? 'http://127.0.0.1:' + port : null);
      };
      socket.setTimeout(timeoutMs || 700);
      socket.once('connect', () => done(true));
      socket.once('timeout', () => done(false));
      socket.once('error', () => done(false));
    });
  return Promise.all(candidates.map(probeOne)).then((hits) => hits.find(Boolean) || null);
}

function readPackageVersion(repoDir) {
  // launcher.ps1 用 app-boot 的版本判定构建产物是否过期，这里跟它保持同一口径。
  const candidates = [
    path.join(repoDir, 'packages', 'boot', 'app-boot', 'package.json'),
    path.join(repoDir, 'package.json')
  ];
  for (const file of candidates) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (raw && typeof raw.version === 'string' && parseVersion(raw.version)) {
        return { version: raw.version.trim(), source: path.relative(repoDir, file).replace(/\\/g, '/'), name: raw.name || '' };
      }
    } catch (err) {
      /* 继续尝试下一个 */
    }
  }
  return null;
}

async function execGit(args, options) {
  const opts = options || {};
  const exec = opts.exec || defaultExec;
  const result = await exec('git', withProxy(opts.proxy).concat(args), {
    cwd: opts.cwd,
    timeout: opts.timeout
  });
  return result;
}

async function readLocalState(options) {
  const opts = options || {};
  const repoDir = opts.repoDir;
  const exec = opts.exec || defaultExec;

  if (!repoDir || !fs.existsSync(repoDir)) {
    return { ok: false, message: 'dsh 目录不存在：' + (repoDir || '(未配置)') };
  }

  const inside = await execGit(['rev-parse', '--is-inside-work-tree'], { cwd: repoDir, exec });
  if (inside.code !== 0 || String(inside.stdout).trim() !== 'true') {
    return { ok: false, message: '该目录不是 git 仓库，无法检测 dsh 版本：' + repoDir };
  }

  const [head, branch, status, remote] = await Promise.all([
    execGit(['rev-parse', 'HEAD'], { cwd: repoDir, exec }),
    execGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir, exec }),
    execGit(['status', '--porcelain'], { cwd: repoDir, exec }),
    execGit(['remote', 'get-url', 'origin'], { cwd: repoDir, exec })
  ]);

  const sha = String(head.stdout).trim();
  const branchName = String(branch.stdout).trim();
  const dirt = parseStatus(status.stdout);
  const pkg = readPackageVersion(repoDir);

  return {
    ok: true,
    repoDir,
    sha,
    shortSha: sha.slice(0, 7),
    branch: branchName === 'HEAD' ? '' : branchName,
    detached: branchName === 'HEAD',
    remoteUrl: String(remote.stdout).trim(),
    version: pkg ? pkg.version : '',
    versionSource: pkg ? pkg.source : '',
    packageName: pkg ? pkg.name : '',
    dirtyTracked: dirt.tracked,
    untracked: dirt.untracked,
    dirtyFiles: dirt.files
  };
}

async function checkForDshUpdate(options) {
  const opts = options || {};
  const timeoutMs = opts.timeoutMs || 25000;
  const exec = opts.exec || defaultExec;

  const local = await readLocalState({ repoDir: opts.repoDir, exec });
  if (!local.ok) return { ok: false, message: local.message, local: null };
  if (!local.remoteUrl) {
    return { ok: false, message: 'dsh 仓库没有 origin 远端，无法检测更新。', local };
  }
  if (!local.version) {
    return { ok: false, message: '读不到 dsh 版本（packages/boot/app-boot/package.json）。', local };
  }

  const runRemote = async (proxy) =>
    execGit(['ls-remote', '--tags', '--refs', 'origin'], { cwd: local.repoDir, proxy, timeout: timeoutMs, exec });

  let proxy = opts.proxy || '';
  let remote = await runRemote(proxy);
  let autoProxy = null;

  if (remote.code !== 0 && !proxy) {
    autoProxy = await findLocalProxy(opts.proxyPorts);
    if (autoProxy) {
      remote = await runRemote(autoProxy);
      if (remote.code === 0) proxy = autoProxy;
    }
  }

  if (remote.code !== 0) {
    const detail = String(remote.stderr || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    return {
      ok: false,
      local,
      message: '读取上游标签失败：' + (detail || 'git ls-remote 退出码 ' + remote.code) +
        (proxy ? '' : '（若需代理，可在高级设置里填写 git 代理）')
    };
  }

  const latest = pickLatestTag(parseLsRemote(remote.stdout));
  if (!latest) {
    return { ok: false, local, message: '上游没有 dsh-v* 发布标签。' };
  }

  const compared = compareVersions(latest.version, local.version);
  const hasUpdate = compared !== null && compared > 0;

  return {
    ok: true,
    local,
    latest,
    proxy,
    autoProxy,
    hasUpdate,
    current: local.version,
    message: hasUpdate
      ? '发现 dsh 新版本 v' + latest.version + '（当前 v' + local.version + '）'
      : 'dsh 已是最新版本 v' + local.version +
        (compared !== null && compared < 0 ? '（上游最高为 v' + latest.version + '，本地更新）' : '')
  };
}

// 生成计划的同时把「不能自动更新的原因」讲清楚。返回 ok:false 时 UI 直接展示 message，
// 不再弹二次确认 —— 这些情况强行执行只会破坏工作区。
function buildUpdatePlan(local, target, options) {
  const opts = options || {};
  if (!local || !local.ok) return { ok: false, message: '本地状态不可用。' };
  if (!target || !target.version || !target.tag) return { ok: false, message: '目标版本无效。' };
  if (!local.remoteUrl) return { ok: false, message: '仓库没有 origin 远端。' };

  const stamp = opts.stamp || new Date().toISOString().replace(/[:.]/g, '-');
  const needsStash = local.dirtyTracked > 0;

  return {
    ok: true,
    needsStash,
    stashMessage: 'dsh-console-update-' + stamp,
    fromSha: local.sha,
    fromBranch: local.branch,
    fromVersion: local.version,
    toVersion: target.version,
    toTag: target.tag,
    toSha: target.sha,
    // 未跟踪文件不 stash：里面多是 launcher 生成的日志/vbs，收进 stash 反而把
    // 「更新」变成一次文件搬家。它们留在原地，checkout 冲突时会整体回滚。
    steps: [
      { id: 'stash', label: '暂存本地改动', optional: !needsStash },
      { id: 'fetch', label: '拉取上游标签' },
      { id: 'checkout', label: '切换到 ' + target.tag },
      { id: 'install', label: '安装依赖（pnpm install）' },
      { id: 'restore', label: '恢复本地改动' }
    ]
  };
}

module.exports = {
  TAG_PREFIX,
  parseDshTag,
  parseLsRemote,
  parseStatus,
  pickLatestTag,
  resolveProxy,
  findLocalProxy,
  readPackageVersion,
  readLocalState,
  checkForDshUpdate,
  buildUpdatePlan,
  withProxy
};
