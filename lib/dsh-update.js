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

// 「不走代理」的几种写法，配置里填任意一个都表示强制直连。
const DIRECT_WORDS = /^(direct|none|off|no|直连|不走代理|不使用代理)$/i;

function isDirectWord(value) {
  return DIRECT_WORDS.test(String(value || '').trim());
}

// 允许只写 host:port：git 的 http.proxy 要求带协议头，用户少打一半很常见。
function normalizeProxy(value) {
  const text = String(value || '').trim();
  if (!text || isDirectWord(text)) return '';
  if (/^https?:\/\//i.test(text)) return text;
  if (/^[^\s/:]+:\d{1,5}$/.test(text)) return 'http://' + text;
  return text;
}

// 返回网络策略而不是单个字符串，因为「没配置」和「强制直连」必须分开：
// 前者允许自动探测本机代理，后者一步都不许碰代理。
function resolveNetwork(config, env) {
  const source = config || {};
  const raw = String(source.gitProxy || '').trim();
  if (isDirectWord(raw)) return { mode: 'direct', proxy: '', source: 'config' };
  if (raw) return { mode: 'proxy', proxy: normalizeProxy(raw), source: 'config' };

  const environment = env || process.env;
  const fromEnv = String(
    environment.HTTPS_PROXY || environment.https_proxy || environment.HTTP_PROXY || environment.http_proxy || ''
  ).trim();
  if (fromEnv) return { mode: 'proxy', proxy: normalizeProxy(fromEnv), source: 'env' };
  return { mode: 'auto', proxy: '', source: 'default' };
}

function resolveProxy(config, env) {
  return resolveNetwork(config, env).proxy;
}

// 直连时必须显式清空代理，否则 git 会继续用 ~/.gitconfig 里的设置。
// 只写 http.proxy= 不够：URL 级键（http.https://github.com.proxy）优先级更高，
// 会把泛化设置顶掉，所以要把它们逐个列出来一起清空。
async function proxyConfigKeys(cwd, exec) {
  const run = exec || defaultExec;
  const listed = await run('git', ['config', '--get-regexp', '^http\\..*\\.proxy$'], { cwd, timeout: 8000 });
  const keys = [];
  if (listed.code === 0) {
    for (const line of String(listed.stdout || '').split(/\r?\n/)) {
      const key = line.trim().split(/\s+/)[0];
      if (key && key !== 'http.proxy' && /^http\..+\.proxy$/.test(key)) keys.push(key);
    }
  }
  return keys;
}

async function directProxyArgs(cwd, exec) {
  const keys = await proxyConfigKeys(cwd, exec);
  return ['-c', 'http.proxy='].concat(keys.flatMap((key) => ['-c', key + '=']));
}

// 把策略翻译成 git 参数。
// 注意 URL 级键不能用空值来“让路”：空值的含义是该地址不走代理，会反过来把
// 我们想用的代理顶掉。所以指定代理时，把这些键一起改成同一个代理地址。
async function strategyArgs(strategy, cwd, exec) {
  const chosen = strategy || {};
  const proxy = chosen.direct ? '' : normalizeProxy(chosen.proxy);
  const keys = await proxyConfigKeys(cwd, exec);
  const generic = ['-c', 'http.proxy=' + proxy];
  return generic.concat(keys.flatMap((key) => ['-c', key + '=' + proxy]));
}

function withProxy(proxy) {
  // 兼容旧调用：只影响这一次命令，不改全局配置。
  return proxy ? ['-c', 'http.proxy=' + proxy] : [];
}

// 把 git 的英文报错归成几类，好给出能照着做的建议，而不是把原文丢给用户。
function classifyGitError(stderr) {
  const text = String(stderr || '').toLowerCase();
  if (/proxy authentication|407/.test(text)) {
    return { kind: 'proxy-auth', hint: '代理要求认证，请检查代理账号或换一个出口。' };
  }
  if (/could not resolve host|name or service not known|getaddrinfo|temporary failure in name resolution/.test(text)) {
    return { kind: 'dns', hint: '域名解析失败：检查 DNS 或网络是否可用。' };
  }
  if (/failed to connect to .* over proxy|proxy connect|connect to .* port .* failed/.test(text)) {
    return { kind: 'proxy', hint: '代理端口没有响应：清空「git 代理」或填 direct 可改走直连。' };
  }
  if (/timed out|timeout|operation too slow/.test(text)) {
    return { kind: 'timeout', hint: '连接超时：网络较慢或上游不可达，稍后重试。' };
  }
  if (/ssl|certificate|tls/.test(text)) {
    return { kind: 'tls', hint: 'TLS 证书校验失败：代理或公司网络可能在做证书替换。' };
  }
  if (/could not read username|authentication failed|403|permission denied/.test(text)) {
    return { kind: 'auth', hint: '仓库拒绝了匿名访问，需要凭据。' };
  }
  return { kind: 'other', hint: '' };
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

  // 候选顺序：配置/环境里的代理 →（自动模式下）本机探测到的代理 → 直连。
  // 直连永远兜底：代理挂了不该让整个检查失败。
  const network = opts.network || (opts.proxy ? { mode: 'proxy', proxy: opts.proxy } : resolveNetwork({}));
  const candidates = [];
  const add = (candidate) => {
    const key = candidate.direct ? 'direct' : normalizeProxy(candidate.proxy);
    if (!key) return;
    if (candidates.some((item) => (item.direct ? 'direct' : normalizeProxy(item.proxy)) === key)) return;
    candidates.push(candidate);
  };

  if (network.mode === 'proxy' && network.proxy) {
    add({ proxy: network.proxy, direct: false, label: '代理 ' + network.proxy });
  }
  // 环境变量里的代理可能是别的工具留下的临时端口（IDE、CI），经常已经失效；
  // 所以配置/环境代理之后、直连之前，再探一次本机常见端口。
  if (network.mode !== 'direct') {
    const found = await findLocalProxy(opts.proxyPorts);
    if (found) add({ proxy: found, direct: false, label: '本机代理 ' + found, auto: true });
  }
  // 直连始终作为兜底；mode=direct 时它就是唯一候选。
  add({ proxy: '', direct: true, label: '直连' });

  const attempts = [];
  let remote = null;
  let failure = null;
  let used = null;

  for (const candidate of candidates) {
    const extra = await strategyArgs(candidate, local.repoDir, exec);
    const result = await exec('git', extra.concat(['ls-remote', '--tags', '--refs', 'origin']), {
      cwd: local.repoDir,
      timeout: timeoutMs
    });
    const ok = result.code === 0;
    attempts.push({
      label: candidate.label,
      ok,
      detail: ok ? '' : String(result.stderr || '').replace(/\s+/g, ' ').trim().slice(0, 200)
    });
    if (ok) {
      used = candidate;
      remote = result;
      break;
    }
    failure = result;
  }

  if (!remote) {
    const detail = String((failure && failure.stderr) || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const kind = classifyGitError(detail);
    const tried = attempts.map((item) => item.label + (item.ok ? ' 可用' : ' 不可用')).join('、');
    return {
      ok: false,
      local,
      attempts,
      errorKind: kind.kind,
      message:
        '读取上游标签失败：' + (detail || 'git ls-remote 退出码 ' + (failure ? failure.code : '?')) +
        '（已尝试：' + tried + '）' +
        (kind.hint ? ' ' + kind.hint : '') +
        ' 若上游需要代理，在高级设置填「git 代理」；填 direct 可强制直连。'
    };
  }

  const latest = pickLatestTag(parseLsRemote(remote.stdout));
  if (!latest) {
    return { ok: false, local, attempts, message: '上游没有 dsh-v* 发布标签。' };
  }

  const compared = compareVersions(latest.version, local.version);
  const hasUpdate = compared !== null && compared > 0;
  const strategy = { proxy: used.proxy || '', direct: Boolean(used.direct) };

  return {
    ok: true,
    local,
    latest,
    strategy,
    usedProxy: used.direct ? null : used.proxy,
    usedDirect: Boolean(used.direct),
    autoProxy: used.auto ? used.proxy : null,
    attempts,
    proxy: used.direct ? '' : used.proxy,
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
  resolveNetwork,
  resolveProxy,
  normalizeProxy,
  isDirectWord,
  findLocalProxy,
  readPackageVersion,
  readLocalState,
  checkForDshUpdate,
  buildUpdatePlan,
  withProxy,
  strategyArgs,
  directProxyArgs,
  classifyGitError
};
