'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const util = require('./lib/util');
const configLib = require('./lib/config');
const { LogBuffer } = require('./lib/logbuf');
const { Tailer } = require('./lib/tailer');
const { makeTextDecoder } = require('./lib/text-decoder');
const probe = require('./lib/probe');
const updater = require('./lib/updater');
const installer = require('./lib/installer');
const dshUpdate = require('./lib/dsh-update');
const windowState = require('./lib/window-state');
const autostart = require('./lib/autostart');

const IS_WIN = process.platform === 'win32';
const PROBE_INTERVAL_IDLE = 1000;
const PROBE_INTERVAL_RUNNING = 2000;
const VERIFY_TTL_MS = 10000;
const TOKEN_SCAN_MAX = 1024 * 1024;
const CHILD_LINE_MAX = 64 * 1024;
const APP_INDEX_URL = pathToFileURL(path.join(__dirname, 'renderer', 'index.html')).href;
// 只有登录项拉起的进程才带这个参数；手动双击不会自动抢跑 dsh。
const LAUNCHED_BY_AUTOSTART = process.argv.includes(autostart.LAUNCH_ARG);

const ACTION_LABELS = { start: '启动', stop: '停止', restart: '重启', 'dsh-update': 'dsh 更新' };

let win = null;
let child = null;
let busyKind = null;
let probeTimer = null;
let tickTimer = null;
let CONFIG_PATH = null;
let CONFIG_MODE = 'dev';
let quitConfirmed = false;
let lastUpdate = null;
let updateChecking = false;
// dsh 本体更新：检查与执行分开，执行期间复用 busyKind 让启停按钮同时不可点。
let lastDshUpdate = null;
let dshChecking = false;
let dshUpdateRunning = false;
let polling = false;
let pendingForce = false;
let reloadTimes = [];

const state = {
  running: false,
  pid: null,
  since: null,
  foreign: null,
  tokenUrl: null,
  tokenPid: null,
  configError: null,
  lastVerifyAt: 0,
  config: { ...configLib.DEFAULT_CONFIG }
};

const tokenScanCache = new Map();

function sendLogBatch(batch) {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('ctl:log', batch);
}

const logs = new LogBuffer({
  onBatch: sendLogBatch,
  onTokenUrl: (url) => {
    state.tokenUrl = url;
    state.tokenPid = state.pid;
  }
});

const tailer = new Tailer({ onLine: (stream, line) => logs.push(stream, line) });

function pushLog(stream, text) {
  return logs.push(stream, text);
}

/* ---------- 错误日志 ---------- */

function errorLogPath() {
  try {
    return path.join(app.getPath('userData'), 'logs', 'console-error.log');
  } catch (err) {
    return null;
  }
}

function appendErrorLog(text) {
  const file = errorLogPath();
  if (!file) return null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, file + '.1');
    } catch (err) {
      /* 文件不存在或无法轮转时继续追加 */
    }
    fs.appendFileSync(file, '[' + new Date().toISOString() + '] ' + text + '\r\n', 'utf8');
    return file;
  } catch (err) {
    return null;
  }
}

function reportFatal(scope, err) {
  const detail = err && err.stack ? err.stack : String(err);
  const file = appendErrorLog('[' + scope + '] ' + detail);
  const message = err && err.message ? err.message : String(err);
  try {
    pushLog('stderr', '[控制台] ' + scope + '：' + message + (file ? '（详见 ' + file + '）' : ''));
  } catch (logErr) {
    /* 日志系统本身不可用时不再递归 */
  }
  return file;
}

process.on('uncaughtException', (err) => {
  reportFatal('未捕获异常', err);
});
process.on('unhandledRejection', (reason) => {
  reportFatal('未处理的 Promise 拒绝', reason);
});

/* ---------- 配置 ---------- */

function workDir() {
  const dir = util.safeString(state.config.cwd).trim();
  if (dir) return dir;
  return app.isPackaged ? path.dirname(process.execPath) : __dirname;
}

function webEndpoint() {
  return util.parseEndpoint(state.config.webUrl);
}

function loadConfig() {
  const result = configLib.readConfigObject(CONFIG_PATH);
  if (result.ok) {
    state.configError = null;
    state.config = configLib.normalizeConfig(result.raw);
    if (!util.parseEndpoint(state.config.webUrl)) {
      state.configError = 'Web 地址无效：' + state.config.webUrl;
    }
    if (result.missing) {
      if (app.isPackaged) {
        try {
          configLib.writeJsonAtomic(CONFIG_PATH, state.config);
        } catch (err) {
          /* 只读目录等情况下静默降级，界面里仍能改配置 */
        }
      }
      pushLog('system', '[控制台] 未找到配置文件，已使用默认配置：' + CONFIG_PATH);
    }
    return state.config;
  }

  state.configError = result.error.message;
  state.config = configLib.normalizeConfig({});
  const backup = configLib.backupBrokenConfig(CONFIG_PATH);
  pushLog(
    'stderr',
    '[控制台] 配置文件解析失败：' + result.error.message +
      '；已使用默认配置且未覆盖原文件' + (backup ? '（备份：' + backup + '）' : '') + '。'
  );
  return state.config;
}

function saveConfig(patch) {
  const previousEndpoint = util.parseEndpoint(state.config.webUrl);
  const current = configLib.readConfigObject(CONFIG_PATH);
  if (!current.ok) {
    return {
      ok: false,
      message: '配置文件当前无法解析（' + current.error.message + '），为避免覆盖，本次未保存。'
    };
  }

  const cleanPatch = {};
  if (patch && typeof patch === 'object') {
    for (const key of configLib.PATCHABLE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) cleanPatch[key] = patch[key];
    }
  }
  const next = configLib.normalizeConfig({ ...(current.raw || {}), ...cleanPatch });
  const invalid = configLib.validateConfig(next);
  if (invalid) return { ok: false, message: invalid };

  try {
    configLib.writeJsonAtomic(CONFIG_PATH, next);
  } catch (err) {
    return { ok: false, message: '写入配置失败（' + CONFIG_PATH + '）：' + err.message };
  }

  state.config = next;
  state.configError = null;
  lastUpdate = null;
  tokenScanCache.clear();
  const nextEndpoint = util.parseEndpoint(next.webUrl);
  if (
    !previousEndpoint ||
    !nextEndpoint ||
    previousEndpoint.host !== nextEndpoint.host ||
    previousEndpoint.port !== nextEndpoint.port
  ) {
    // Web 地址变了，旧端口上的 PID/运行时长不能再沿用，立刻重新探测。
    state.running = false;
    state.pid = null;
    state.foreign = null;
    state.since = null;
    state.tokenUrl = null;
    state.tokenPid = null;
    state.lastVerifyAt = 0;
    kickProbe(0);
  }
  syncTails();
  return { ok: true, config: next, configPath: CONFIG_PATH };
}

/* ---------- 端口探测 ---------- */

function sendState() {
  if (win && !win.isDestroyed()) win.webContents.send('ctl:state', snapshot());
}

// 登录项状态每 5 秒最多读一次注册表：snapshot() 调用很密，没必要每次都问系统。
let autoStartCache = null;
let autoStartCacheAt = 0;
const AUTOSTART_TTL_MS = 5000;

function autoStartStatus(force) {
  const now = Date.now();
  if (!force && autoStartCache && now - autoStartCacheAt < AUTOSTART_TTL_MS) return autoStartCache;
  autoStartCache = autostart.read(app);
  autoStartCacheAt = now;
  return autoStartCache;
}

function snapshot() {
  return {
    running: state.running,
    pid: state.pid,
    since: state.since,
    busy: busyKind,
    foreign: state.foreign,
    webUrl: state.config.webUrl,
    config: state.config,
    configPath: CONFIG_PATH,
    configMode: CONFIG_MODE,
    configError: state.configError,
    tokenReady: Boolean(state.tokenUrl),
    version: app.getVersion(),
    updateFeed: state.config.updateFeed,
    dshRepo: dshRepoDir(),
    dshUpdating: dshUpdateRunning,
    autoStart: autoStartStatus(),
    autoStarted: LAUNCHED_BY_AUTOSTART
  };
}

async function pollState(force) {
  if (polling) {
    if (force) pendingForce = true;
    return;
  }
  polling = true;
  try {
    await pollStateOnce(Boolean(force));
    if (pendingForce) {
      pendingForce = false;
      await pollStateOnce(true);
    }
  } finally {
    polling = false;
  }
}

async function pollStateOnce(force) {
  const endpoint = webEndpoint();
  if (!endpoint) return;

  const alive = await probe.probePort(endpoint.host, endpoint.port, 700);
  const recentlyVerified = Date.now() - (state.lastVerifyAt || 0) < VERIFY_TTL_MS;
  const same = alive
    ? Boolean(state.running || state.foreign)
    : Boolean(!state.running && !state.foreign);
  // 命令结束后会强制核验一次（force），不必等 TTL 过期，避免「刚启动完仍显示未运行」。
  if (same && recentlyVerified && !force) return;

  if (!alive) {
    if (state.running || state.foreign) {
      const hadForeign = Boolean(state.foreign);
      pushLog(
        'system',
        '[控制台] ' + (hadForeign ? '端口占用已解除' : 'dsh 已停止') +
          '（' + endpoint.host + ':' + endpoint.port + ' 不再监听）。'
      );
      state.running = false;
      state.pid = null;
      state.foreign = null;
      state.since = null;
      state.tokenUrl = null;
      state.tokenPid = null;
      state.lastVerifyAt = Date.now();
      sendState();
    }
    return;
  }

  state.lastVerifyAt = Date.now();
  const pid = await probe.resolvePortOwner(endpoint.port);
  const name = pid ? await probe.resolveProcessName(pid) : null;
  const foreign = Boolean(pid && name && name.toLowerCase() !== 'node.exe');

  if (foreign) {
    const previousPid = state.foreign && state.foreign.pid;
    state.running = false;
    state.pid = null;
    state.foreign = { pid, name };
    state.tokenUrl = null;
    state.tokenPid = null;
    if (!state.since || previousPid !== pid) state.since = Date.now();
    if (previousPid !== pid) {
      pushLog(
        'stderr',
        '[控制台] ' + endpoint.host + ':' + endpoint.port + ' 被 ' + name +
          '（PID ' + pid + '）占用，可能不是 dsh；启动已禁用。'
      );
    }
    sendState();
    return;
  }

  const previousPid = state.pid;
  const wasForeign = Boolean(state.foreign);
  // 进程号变了说明 dsh 被重启过，旧 token 必然失效，必须重新从日志里取。
  if (pid && previousPid && pid !== previousPid) {
    if (state.tokenUrl) {
      pushLog(
        'system',
        '[控制台] 检测到 dsh 进程已更换（PID ' + previousPid + ' → ' + pid + '），已重置访问 token。'
      );
    }
    state.tokenUrl = null;
    state.tokenPid = null;
  }

  state.running = true;
  state.foreign = null;
  state.pid = pid || null;
  if (!state.since || wasForeign || (previousPid && state.pid && previousPid !== state.pid)) {
    state.since = Date.now();
  }
  if (pid && (!previousPid || previousPid !== pid)) {
    pushLog(
      'system',
      '[控制台] 检测到 dsh 正在运行（PID ' + pid + '，' + endpoint.host + ':' + endpoint.port + '）。'
    );
  }
  sendState();
}

function nextDelay() {
  return state.running ? PROBE_INTERVAL_RUNNING : PROBE_INTERVAL_IDLE;
}

function scheduleProbe(delay) {
  if (probeTimer) clearTimeout(probeTimer);
  probeTimer = setTimeout(runProbe, delay);
}

async function runProbe() {
  probeTimer = null;
  try {
    await pollState(false);
  } finally {
    scheduleProbe(nextDelay());
  }
}

// 强制立即核验（命令结束、切回窗口、保存配置后调用），并重置下一次轮询的节拍。
function kickProbe(delay) {
  if (probeTimer) clearTimeout(probeTimer);
  probeTimer = setTimeout(async () => {
    probeTimer = null;
    try {
      await pollState(true);
    } finally {
      scheduleProbe(nextDelay());
    }
  }, delay || 0);
}

function startProbeLoop() {
  pollState(true);
  scheduleProbe(nextDelay());
}

/* ---------- 日志文件跟随 ---------- */

function syncTails() {
  const files = (state.config.logFiles || []).map((name) => path.resolve(workDir(), name));
  tailer.sync(files);
}

/* ---------- 命令执行 ---------- */

function commandFor(kind) {
  if (kind === 'start') return state.config.startCommand;
  if (kind === 'stop') return state.config.stopCommand;
  if (kind === 'restart') return state.config.restartCommand;
  return '';
}

function killTree(pid) {
  try {
    if (IS_WIN) {
      const proc = spawn(probe.sysExe('taskkill.exe'), ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
      proc.on('error', () => {});
    } else {
      process.kill(-pid, 'SIGTERM');
    }
  } catch (err) {
    /* 瞬态进程可能已经退出 */
  }
}

async function runCommand(kind) {
  if (busyKind) {
    return { ok: false, message: '上一条命令还在执行（' + busyKind + '），请稍候。' };
  }
  const command = util.safeString(commandFor(kind)).trim();
  if (!command) return { ok: false, message: '未配置该动作的命令，请先在配置里填写。' };

  const endpoint = webEndpoint();
  if (kind === 'start' && endpoint && (state.running || state.foreign)) {
    const detail = state.foreign
      ? '端口被 ' + (state.foreign.name || '其他进程') + '（PID ' + state.foreign.pid + '）占用'
      : 'dsh 已在运行（PID ' + (state.pid || '?') + '，' + endpoint.host + ':' + endpoint.port + '）';
    pushLog('system', '[控制台] ' + detail + '，已跳过启动，避免端口冲突。');
    return { ok: false, message: detail + '，已跳过启动' };
  }

  if (kind === 'start' || kind === 'restart') {
    state.tokenUrl = null;
    state.tokenPid = null;
  }

  busyKind = kind;
  sendState();
  pushLog('system', '[控制台] ' + ACTION_LABELS[kind] + '命令: ' + command);
  pushLog('system', '[控制台] 工作目录: ' + workDir());

  const env = { ...process.env, ...(state.config.env || {}) };
  let proc;
  try {
    proc = spawn(command, {
      cwd: workDir(),
      env,
      shell: true,
      windowsHide: true,
      detached: !IS_WIN,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (err) {
    busyKind = null;
    sendState();
    pushLog('stderr', '[控制台] 启动命令失败: ' + err.message);
    return { ok: false, message: err.message };
  }

  child = proc;
  pipeChildOutput(proc.stdout, ACTION_LABELS[kind], 'print');
  pipeChildOutput(proc.stderr, ACTION_LABELS[kind], 'stderr');

  proc.on('error', (err) => {
    pushLog('stderr', '[控制台] ' + ACTION_LABELS[kind] + '命令错误: ' + err.message);
    if (child === proc) {
      child = null;
      if (busyKind === kind) {
        busyKind = null;
        sendState();
      }
    }
  });

  proc.on('exit', (code, signal) => {
    if (child === proc) child = null;
    const detail = signal ? '信号 ' + signal : '退出码 ' + code;
    pushLog('system', '[控制台] ' + ACTION_LABELS[kind] + '命令执行完毕（' + detail + '）。');
    if (busyKind === kind) busyKind = null;
    sendState();
    // 命令刚结束，端口状态一定变了，绕过节流立刻核验。
    kickProbe(300);
  });

  return { ok: true, message: ACTION_LABELS[kind] + '已触发' };
}

// 登录项拉起的进程：等首屏和第一次端口探测都跑完，再自动执行一次启动命令，
// 这样「开机自启」对用户就等于「开机后 dsh 自动就绪」。
function scheduleAutoStart() {
  pushLog('system', '[控制台] 本次由登录项启动（' + autostart.LAUNCH_ARG + '）。');
  setTimeout(() => {
    if (!util.safeString(state.config.startCommand).trim()) {
      pushLog('stderr', '[控制台] 开机自启：未配置启动命令，跳过自动启动。');
      return;
    }
    if (state.foreign) {
      pushLog('stderr', '[控制台] 开机自启：端口被其他进程占用，跳过自动启动。');
      return;
    }
    if (state.running) {
      pushLog('system', '[控制台] 开机自启：dsh 已在运行，无需再次启动。');
      return;
    }
    pushLog('system', '[控制台] 开机自启：正在启动 dsh…');
    runCommand('start').catch((err) => reportFatal('开机自启', err));
  }, 2500);
}

function cancelCommand() {
  if (!child) return { ok: false, message: '当前没有正在执行的命令。' };
  const pid = child.pid;
  const label = ACTION_LABELS[busyKind] || '当前';
  pushLog('system', '[控制台] 正在终止' + label + '命令（PID ' + pid + '）…');
  killTree(pid);
  return { ok: true, message: '已请求终止' + label + '命令' };
}

function pipeChildOutput(stream, label, renderAs) {
  let carry = '';
  const emit = (text) => {
    carry += text;
    const parts = carry.split(/\r\n|\n|\r/);
    let line = parts.pop();
    if (line.length > CHILD_LINE_MAX) {
      parts.push(line.slice(0, CHILD_LINE_MAX) + ' …[单行过长，已截断]');
      line = '';
    }
    for (const part of parts) {
      const value = part.replace(/\r$/, '');
      if (value.trim()) pushLog(renderAs, '[' + label + '] ' + value);
    }
    carry = line;
  };
  const decoder = makeTextDecoder(emit);
  stream.on('data', decoder.push);
  stream.on('end', () => {
    decoder.flush();
    if (carry.trim()) pushLog(renderAs, '[' + label + '] ' + carry.replace(/\r$/, ''));
  });
}

/* ---------- token 提取 ---------- */

function tokenUrlMatchesWeb(target) {
  const endpoint = webEndpoint();
  if (!endpoint) return false;
  try {
    const url = new URL(String(target));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (port !== endpoint.port) return false;
    const normalize = (host) => String(host).toLowerCase().replace(/^\[|\]$/g, '');
    const targetHost = normalize(url.hostname);
    const endpointHost = normalize(endpoint.host);
    return targetHost === endpointHost ||
      (util.isLoopbackHost(targetHost) && util.isLoopbackHost(endpointHost));
  } catch (err) {
    return false;
  }
}

function rememberToken(url) {
  state.tokenUrl = url;
  state.tokenPid = state.pid;
}

// 同步读 1MB 会把主进程卡住，这里改成异步读取，并按 mtime/size 缓存扫描结果。
async function findTokenUrl() {
  if (state.tokenUrl && state.tokenPid === state.pid && tokenUrlMatchesWeb(state.tokenUrl)) {
    return state.tokenUrl;
  }
  for (const name of state.config.logFiles || []) {
    const abs = path.resolve(workDir(), name);
    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch (err) {
      continue;
    }
    if (!stat.size) continue;

    const cached = tokenScanCache.get(abs);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      if (cached.url && tokenUrlMatchesWeb(cached.url)) {
        rememberToken(cached.url);
        return cached.url;
      }
      continue;
    }

    const start = Math.max(0, stat.size - TOKEN_SCAN_MAX);
    const length = stat.size - start;
    let text = '';
    try {
      const handle = await fsp.open(abs, 'r');
      try {
        const buffer = Buffer.alloc(length);
        const read = await handle.read(buffer, 0, length, start);
        text = buffer.subarray(0, read.bytesRead).toString('utf8');
      } finally {
        await handle.close();
      }
    } catch (err) {
      continue;
    }

    const re = new RegExp(util.TOKEN_URL_RE.source, 'g');
    let match;
    let last = null;
    while ((match = re.exec(text)) !== null) {
      if (tokenUrlMatchesWeb(match[0])) last = match[0];
    }
    tokenScanCache.set(abs, { mtimeMs: stat.mtimeMs, size: stat.size, url: last });
    if (last) {
      rememberToken(last);
      return last;
    }
  }
  return null;
}

/* ---------- dsh 本体更新 ---------- */
// 与上面的「控制台自身更新」完全分开：那条链路读 GitHub Release 的安装包，
// 这条链路直接操作 dsh 的 git 仓库（checkout 上游 tag + pnpm install）。
// 之所以拆开，是因为 dsh 的源码可能带着用户的定制改动，必须先 stash 再动工作区。

// 仓库位置：显式配置优先，否则沿用工作目录（dsh 就装在工作目录里）。
function dshRepoDir() {
  const configured = util.safeString(state.config.dshRepo).trim();
  return configured || workDir();
}

async function checkDshUpdate() {
  if (dshChecking) return { ok: false, message: '正在检测 dsh 版本，请稍候。' };
  dshChecking = true;
  const repoDir = dshRepoDir();
  try {
    const result = await dshUpdate.checkForDshUpdate({
      repoDir,
      network: dshUpdate.resolveNetwork(state.config)
    });
    lastDshUpdate = result.ok ? result : null;
    pushLog('system', '[控制台] dsh 更新检查：' + result.message);
    if (result.local && result.local.ok) {
      const local = result.local;
      pushLog(
        'system',
        '[控制台] 当前 dsh ' +
          (local.version || '?') +
          ' · ' +
          (local.shortSha || '') +
          (local.detached ? '（detached HEAD）' : '（' + (local.branch || '?') + '）') +
          ' · 未提交改动 ' +
          local.dirtyTracked +
          ' 个文件' +
          (local.untracked ? '，未跟踪 ' + local.untracked + ' 个' : '')
      );
      if (result.autoProxy) {
        pushLog(
          'system',
          '[控制台] 已自动经代理 ' + result.autoProxy + ' 访问上游；把该地址填进「git 代理」可省掉每次探测。'
        );
      }
      if (result.usedDirect && result.attempts && result.attempts.length > 1) {
        pushLog('system', '[控制台] 代理不可用，本次已改走直连。');
      }
      if (result.attempts && result.attempts.length > 1) {
        pushLog(
          'system',
          '[控制台] 网络出口：' + result.attempts.map((item) => item.label + (item.ok ? ' 可用' : ' 失败')).join(' → ')
        );
      }
    }
    return {
      ok: result.ok,
      current: result.current || '',
      latest: result.latest ? result.latest.version : '',
      tag: result.latest ? result.latest.tag : '',
      hasUpdate: Boolean(result.hasUpdate),
      message: result.message,
      local: result.local && result.local.ok
        ? {
            version: result.local.version,
            shortSha: result.local.shortSha,
            branch: result.local.branch,
            detached: result.local.detached,
            dirtyTracked: result.local.dirtyTracked,
            untracked: result.local.untracked,
            repoDir: result.local.repoDir
          }
        : null
    };
  } catch (err) {
    lastDshUpdate = null;
    const message = '检测 dsh 版本出错：' + err.message;
    pushLog('stderr', '[控制台] ' + message);
    return { ok: false, message };
  } finally {
    dshChecking = false;
  }
}

// 逐条执行，输出实时进日志区；child 指向当前步骤，取消按钮能打断。
function runUpdateStep(file, args, cwd) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(file, args, { cwd, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, error: err.message });
      return;
    }
    child = proc;
    pipeChildOutput(proc.stdout, 'dsh 更新', 'print');
    pipeChildOutput(proc.stderr, 'dsh 更新', 'stderr');
    proc.on('error', (err) => resolve({ code: -1, error: err.message }));
    proc.on('exit', (code, signal) => {
      if (child === proc) child = null;
      resolve({ code: signal ? -1 : code, signal });
    });
  });
}

async function gitStep(args, cwd, label, strategy) {
  const via = strategy && !strategy.direct && strategy.proxy ? '（代理 ' + strategy.proxy + '）' : '（直连）';
  pushLog('system', '[控制台] ' + label + '：git ' + args.join(' ') + via);
  // 显式指定出口：空代理时也要清掉全局配置，否则会继续走用户配的失效代理。
  const extra = await dshUpdate.strategyArgs(strategy, cwd).catch(() => dshUpdate.withProxy(strategy && strategy.proxy));
  return runUpdateStep('git', extra.concat(args), cwd);
}

// 需要读输出的短命令（git show / node -v），不往日志区灌内容。
function captureCommand(file, args, cwd) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let proc;
    try {
      proc = spawn(file, args, { cwd, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: err.message });
      return;
    }
    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    proc.on('error', (err) => resolve({ code: -1, stdout, stderr: err.message }));
    proc.on('exit', (code) => resolve({ code: code === null ? -1 : code, stdout, stderr }));
  });
}

// 目标版本可能要求更高的 Node。本机 pnpm 用的是 PATH 里的 node，和 launcher 用的
// 便携版不一定是同一个，先比一下，免得装依赖或构建时才失败。
async function preflightEngines(strategy, tag, cwd) {
  try {
    const extra = await dshUpdate.strategyArgs(strategy, cwd);
    const shown = await captureCommand('git', extra.concat(['show', tag + ':package.json']), cwd);
    if (shown.code !== 0) return;
    const pkg = JSON.parse(String(shown.stdout).replace(/^\uFEFF/, ''));
    const wanted = pkg && pkg.engines && pkg.engines.node;
    if (!wanted) return;

    const probed = await captureCommand('node', ['-v'], cwd);
    const current = String(probed.stdout || '').trim().replace(/^v/, '');
    if (probed.code !== 0 || !current) {
      pushLog('system', '[控制台] 目标版本要求 Node ' + wanted + '，读不到当前 Node 版本，跳过检查。');
      return;
    }
    const floors = String(wanted).match(/\d+\.\d+\.\d+/g) || [];
    if (!floors.length) return;
    const lowest = floors.reduce((a, b) => (util.compareVersions(a, b) <= 0 ? a : b));
    if (util.compareVersions(current, lowest) < 0) {
      pushLog(
        'stderr',
        '[控制台] 警告：目标版本要求 Node ' + wanted + '，当前 pnpm 用的是 v' + current +
          '；依赖安装或构建可能失败，可先把 PATH 里的 node 换成本机便携版。'
      );
    } else {
      pushLog('system', '[控制台] Node 版本检查通过（v' + current + ' 满足 ' + wanted + '）。');
    }
  } catch (err) {
    /* 预检本身出错不影响更新，真正的失败留给后面步骤报 */
  }
}

async function pnpmInstallStep(cwd) {
  pushLog('system', '[控制台] 安装依赖：pnpm install --frozen-lockfile（首次可能要几分钟）');
  if (IS_WIN) {
    // pnpm 在 Windows 上是 .cmd，Node 不能直接 spawn 批处理，交给 cmd 执行。
    return runUpdateStep(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'pnpm install --frozen-lockfile'], cwd);
  }
  return runUpdateStep('pnpm', ['install', '--frozen-lockfile'], cwd);
}

// apply 成功说明改动已经回到工作区，此时删掉 stash 条目等价于 stash pop；
// 冲突就保留，绝不把唯一一份本地改动丢掉。
async function restoreStash(cwd, strategy) {
  const applied = await gitStep(['stash', 'apply', 'stash@{0}'], cwd, '恢复本地改动', strategy);
  if (applied.code !== 0) return { ok: false };
  const dropped = await gitStep(['stash', 'drop', 'stash@{0}'], cwd, '清理已恢复的暂存条目', strategy);
  if (dropped.code !== 0) {
    pushLog('stderr', '[控制台] stash 条目未能自动清理，可手动执行：git stash drop stash@{0}');
  }
  return { ok: true };
}

async function applyDshUpdate(targetVersion) {
  if (dshUpdateRunning) return { ok: false, message: 'dsh 更新正在进行，请稍候。' };
  if (busyKind) {
    return {
      ok: false,
      message: '当前有「' + (ACTION_LABELS[busyKind] || busyKind) + '」命令在执行，请等它结束后再更新。'
    };
  }
  if (!lastDshUpdate || !lastDshUpdate.ok || !lastDshUpdate.latest) {
    return { ok: false, message: '请先点「更新 dsh」检测版本。' };
  }
  const target = lastDshUpdate.latest;
  const wanted = util.safeString(targetVersion).trim();
  if (wanted && wanted !== target.version) {
    return { ok: false, message: '目标版本已变化（界面为 v' + wanted + '，实际 v' + target.version + '），请重新检测。' };
  }

  const local = lastDshUpdate.local;
  const plan = dshUpdate.buildUpdatePlan(local, target);
  if (!plan.ok) return plan;

  // 复用检测阶段实际走通的出口，不再重新推导：检测用直连、执行却走代理，
  // 是上一版「检查能过、更新失败」的根因之一。
  const strategy = lastDshUpdate.strategy || {
    proxy: dshUpdate.resolveProxy(state.config),
    direct: false
  };

  const cwd = local.repoDir;
  dshUpdateRunning = true;
  busyKind = 'dsh-update';
  sendState();

  pushLog('system', '');
  pushLog('system', '[控制台] === 更新 dsh：v' + plan.fromVersion + ' → v' + plan.toVersion + '（' + plan.toTag + '）===');
  pushLog('system', '[控制台] 仓库：' + cwd + '（当前 ' + String(plan.fromSha).slice(0, 7) + '）');

  let stashed = false;
  let checkedOut = false;

  const rollback = async (reason) => {
    pushLog('stderr', '[控制台] 更新中止：' + reason);
    if (checkedOut) {
      pushLog('system', '[控制台] 回滚到 ' + String(plan.fromSha).slice(0, 7) + ' …');
      const back = await gitStep(['checkout', '--detach', plan.fromSha], cwd, '回滚版本', strategy);
      if (back.code !== 0) {
        pushLog('stderr', '[控制台] 自动回滚失败，请手动执行：git -C "' + cwd + '" checkout ' + plan.fromSha);
      }
    }
    if (stashed) {
      const restored = await restoreStash(cwd, strategy);
      if (restored.ok) {
        stashed = false;
        pushLog('system', '[控制台] 本地改动已恢复。');
      } else {
        pushLog('stderr', '[控制台] 本地改动仍在 stash@{0}，恢复命令：git stash apply stash@{0}');
      }
    }
    dshUpdateRunning = false;
    busyKind = null;
    sendState();
    kickProbe(300);
    return { ok: false, message: reason };
  };

  try {
    if (plan.needsStash) {
      pushLog('system', '[控制台] 本地有 ' + local.dirtyTracked + ' 个文件的未提交改动，先 stash 暂存（不会丢）。');
      const r = await gitStep(['stash', 'push', '-m', plan.stashMessage], cwd, '暂存本地改动', strategy);
      if (r.code !== 0) return rollback('暂存本地改动失败');
      stashed = true;
    }

    // --force：上游把同名 tag 挪到新提交时，普通 --tags 不会更新本地引用，
    // 会 checkout 到旧提交却显示“更新成功”。
    const fetched = await gitStep(['fetch', 'origin', '--tags', '--force', '--prune'], cwd, '拉取上游标签', strategy);
    if (fetched.code !== 0) return rollback('拉取上游标签失败（网络或代理问题）');

    await preflightEngines(strategy, plan.toTag, cwd);

    const switched = await gitStep(['checkout', '--detach', plan.toTag], cwd, '切换到 ' + plan.toTag, strategy);
    if (switched.code !== 0) return rollback('切换到 ' + plan.toTag + ' 失败');
    checkedOut = true;

    const installed = await pnpmInstallStep(cwd);
    if (installed.code !== 0) return rollback('依赖安装失败（退出码 ' + installed.code + '）');

    if (stashed) {
      const restore = await restoreStash(cwd, strategy);
      if (restore.ok) {
        stashed = false;
        pushLog('system', '[控制台] 本地改动已重新应用。');
      } else {
        // 冲突时保留 stash：宁可留一份等用户决定，也不能把唯一一份改动 drop 掉。
        pushLog('stderr', '[控制台] 本地改动与新版本冲突，已保留在 stash@{0}（未删除）。');
        pushLog('stderr', '[控制台] 查看：git stash show -p stash@{0}；确认无需保留后再 git stash drop');
      }
    }

    const after = await dshUpdate.readLocalState({ repoDir: cwd });
    const version = (after.ok && after.version) || plan.toVersion;
    if (after.ok && after.version && after.version !== plan.toVersion) {
      pushLog(
        'stderr',
        '[控制台] 注意：已切到 ' + plan.toTag + '，但读到的版本是 v' + after.version +
          '，与目标 v' + plan.toVersion + ' 不一致，可能被本地改动覆盖。'
      );
    }
    pushLog('system', '[控制台] dsh 已更新到 v' + version + '（' + String(plan.toSha).slice(0, 7) + '）。');
    pushLog('system', '[控制台] 点「重启」使新版本生效；launcher 会自动重建前端产物，首次启动会慢一些。');

    // 版本换了，之前从日志里提取的 token 一定失效。
    state.tokenUrl = null;
    state.tokenPid = null;

    dshUpdateRunning = false;
    busyKind = null;
    sendState();
    kickProbe(300);

    return {
      ok: true,
      version,
      fromVersion: plan.fromVersion,
      stashKept: stashed,
      message:
        'dsh 已更新到 v' + version +
        (stashed ? '（本地改动保留在 stash@{0}，需手动处理冲突）' : '') +
        '，点「重启」后生效'
    };
  } catch (err) {
    return rollback('执行出错：' + err.message);
  }
}

/* ---------- 更新 ---------- */

// 令牌只从环境变量或 userData 下单独的令牌文件读取，不写进 config.json：
// 配置文件会被复制、备份、随手发出来，令牌不该跟着跑。
function updateToken() {
  const env = util.safeString(process.env.DSH_GITHUB_TOKEN || process.env.GITHUB_TOKEN).trim();
  if (env) return env;
  try {
    const file = path.join(app.getPath('userData'), 'github-token.txt');
    return util.safeString(fs.readFileSync(file, 'utf8')).trim();
  } catch (err) {
    return '';
  }
}

async function checkUpdate() {
  if (updateChecking) return { ok: false, message: '正在检测更新，请稍候。' };

  updateChecking = true;
  try {
    const result = await updater.checkForUpdate({
      feed: state.config.updateFeed,
      currentVersion: app.getVersion(),
      configPath: CONFIG_PATH,
      token: updateToken(),
      userAgent: 'DSH-Desktop-Console/' + app.getVersion()
    });
    lastUpdate = result.ok && result.hasUpdate
      ? {
          latest: result.latest,
          current: result.current,
          notes: result.notes,
          target: result.target,
          canInstall: Boolean(result.canInstall)
        }
      : null;
    pushLog('system', '[控制台] 更新检查：' + result.message);
    return {
      ok: result.ok,
      current: result.current,
      latest: result.latest,
      hasUpdate: Boolean(result.hasUpdate),
      notes: result.notes,
      hasDownload: Boolean(result.hasDownload),
      canInstall: Boolean(result.canInstall),
      message: result.message
    };
  } finally {
    updateChecking = false;
  }
}

// 下载 → 校验 → 交给独立脚本「退出后静默安装并重启」。
// 任一环节不满足（清单无 sha256、命令执行中、非安装态）都直接拒绝，不给半成品留机会。
async function installUpdate() {
  if (!lastUpdate || !lastUpdate.target) return { ok: false, message: '请先点「检测更新」。' };
  if (busyKind) {
    return { ok: false, message: '当前有「' + (ACTION_LABELS[busyKind] || busyKind) + '」命令在执行，请等它结束后再更新。' };
  }
  if (!app.isPackaged) {
    return { ok: false, message: '源码模式下不自动安装；请用 npm run build 出包后验证。' };
  }
  const sha256 = updater.normalizeSha256(lastUpdate.target.sha256);
  if (!sha256) return { ok: false, message: '更新清单缺少 sha256，已拒绝自动安装，请手动下载安装包。' };

  const dir = path.join(app.getPath('temp'), 'dsh-update-' + Date.now());
  const fileName = util.safeString(lastUpdate.target.assetName).trim() || 'dsh-console-setup-' + lastUpdate.latest + '.exe';
  const filePath = path.join(dir, path.basename(fileName));
  const logPath = path.join(dir, 'update.log');

  pushLog('system', '[控制台] 开始下载 v' + lastUpdate.latest + ' 安装包…');
  try {
    const result = await installer.downloadTo(lastUpdate.target.value, filePath, {
      token: updateToken(),
      expectedSha256: sha256,
      userAgent: 'DSH-Desktop-Console/' + app.getVersion(),
      onProgress: (ratio) => pushLog('system', '[控制台] 下载中 ' + Math.round(ratio * 100) + '%')
    });
    pushLog(
      'system',
      '[控制台] 安装包校验通过（' + (result.size / 1024 / 1024).toFixed(1) + ' MB，SHA-256 ' + result.sha256.slice(0, 16) + '…），开始安装。'
    );
  } catch (err) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (cleanupError) {
      /* 忽略清理失败 */
    }
    return { ok: false, message: '更新失败：' + err.message };
  }

  const scriptPath = path.join(dir, 'apply-update.ps1');
  try {
    fs.writeFileSync(
      scriptPath,
      installer.buildInstallScript({
        installerPath: filePath,
        targetExe: process.execPath,
        waitPid: process.pid,
        logPath
      }),
      'utf8'
    );
    installer.launchInstallScript(scriptPath);
  } catch (err) {
    return { ok: false, message: '启动安装脚本失败：' + err.message };
  }

  pushLog('system', '[控制台] 即将退出并安装 v' + lastUpdate.latest + '，安装完成后会自动重新打开。');
  quitConfirmed = true;
  setTimeout(() => {
    if (child) killTree(child.pid);
    app.quit();
  }, 800);
  return { ok: true, message: '正在安装 v' + lastUpdate.latest + '，控制台会自动重启。' };
}

async function openUpdate() {
  if (!lastUpdate) return { ok: false, message: '请先点击「检测更新」。' };
  if (!lastUpdate.target) {
    return { ok: false, message: '更新清单没有可用的 downloadUrl。' };
  }
  const target = lastUpdate.target;
  if (target.kind === 'url') {
    const safe = util.safeHttpUrl(target.value);
    if (!safe) return { ok: false, message: '下载地址不是合法的 http/https URL。' };
    try {
      await shell.openExternal(safe);
    } catch (err) {
      return { ok: false, message: '打开下载页面失败：' + err.message };
    }
    return { ok: true, message: '已打开下载地址' };
  }

  if (!fs.existsSync(target.value)) {
    return { ok: false, message: '更新文件不存在：' + target.value };
  }
  try {
    const error = await shell.openPath(target.value);
    if (error) return { ok: false, message: '打开更新文件失败：' + error };
  } catch (err) {
    return { ok: false, message: '打开更新文件失败：' + err.message };
  }
  return { ok: true, message: '已打开下载地址' };
}

/* ---------- 窗口 ---------- */

function isAppUrl(raw) {
  const url = String(raw || '');
  return url === APP_INDEX_URL ||
    url.startsWith(APP_INDEX_URL + '#') ||
    url.startsWith(APP_INDEX_URL + '?');
}

function reloadWindow(reason) {
  const now = Date.now();
  reloadTimes = reloadTimes.filter((t) => now - t < 60000);
  if (reloadTimes.length >= 3) {
    pushLog('stderr', '[控制台] 界面已连续异常 3 次，停止自动重载；请查看日志或重启控制台。');
    return;
  }
  reloadTimes.push(now);
  pushLog('stderr', '[控制台] 界面异常（' + reason + '），正在重新载入…');
  if (win && !win.isDestroyed()) win.webContents.reload();
}

function createWindow() {
  const saved = windowState.loadWindowState(app, { width: 1100, height: 740 });

  win = new BrowserWindow({
    width: saved.width,
    height: saved.height,
    ...(saved.x !== undefined && saved.y !== undefined ? { x: saved.x, y: saved.y } : {}),
    minWidth: 860,
    minHeight: 560,
    backgroundColor: '#080b10',
    title: 'DSH 桌面控制台',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });
  if (saved.maximized) win.maximize();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  windowState.trackWindowState(app, win);

  // 只允许停留在自己的界面文件上：拖入文件或误触链接都不会把渲染进程带走。
  win.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    pushLog('stderr', '[控制台] 已拦截界面跳转：' + String(url).slice(0, 200));
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    pushLog('stderr', '[控制台] 已拦截新窗口请求：' + String(url).slice(0, 200));
    return { action: 'deny' };
  });
  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
    pushLog('stderr', '[控制台] 已拦截 webview 附加请求。');
  });

  win.webContents.on('render-process-gone', (event, details) => {
    if (!details || details.reason === 'clean-exit') return;
    reloadWindow('渲染进程退出：' + (details.reason || 'unknown'));
  });
  win.webContents.on('did-fail-load', (event, code, description, url, isMainFrame) => {
    if (!isMainFrame) return;
    if (code === -3) return; // ERR_ABORTED：reload 自身会触发，忽略
    reportFatal('界面加载失败', new Error(code + ' ' + description + ' ' + url));
    reloadWindow('加载失败 ' + code);
  });
  win.webContents.on('preload-error', (event, preloadPath, error) => {
    reportFatal('preload 脚本错误', error);
  });
  win.webContents.on('unresponsive', () => {
    pushLog('stderr', '[控制台] 界面响应缓慢，仍在等待…');
  });
  win.on('focus', () => {
    if (Date.now() - (state.lastVerifyAt || 0) > 2000) kickProbe(0);
  });

  win.on('close', (event) => {
    if (quitConfirmed || !child || !busyKind) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: ['退出并中断命令', '取消'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      title: '命令正在执行',
      message: '当前有“' + (ACTION_LABELS[busyKind] || busyKind) + '”命令正在执行。',
      detail: '退出会强制结束该命令的进程树，可能留下半启动或半停止状态。仍要退出吗？'
    });
    if (choice === 1) {
      event.preventDefault();
      return;
    }
    quitConfirmed = true;
  });

  win.on('closed', () => {
    win = null;
  });
}

/* ---------- IPC ---------- */

// 只接受来自本应用主框架的调用：即使渲染进程被导航走，桥接口也不会被外部页面调用。
function isTrustedSender(event) {
  try {
    const frame = event.senderFrame;
    if (!frame || !win || win.isDestroyed()) return false;
    if (frame === win.webContents.mainFrame) return true;
    return isAppUrl(frame.url);
  } catch (err) {
    return false;
  }
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!isTrustedSender(event)) {
      pushLog('stderr', '[控制台] 已拒绝来自非本页面的调用：' + channel);
      return { ok: false, message: '调用来源不可信，已拒绝。' };
    }
    return fn(event, ...args);
  });
}

handle('ctl:state', () => snapshot());
handle('ctl:logs', () => logs.all());
handle('ctl:logs:clear', () => {
  logs.clear();
  return true;
});
handle('ctl:config:save', (event, patch) => {
  const result = saveConfig(patch || {});
  sendState();
  return result;
});
handle('ctl:pick-cwd', async () => {
  if (!win) return null;
  const result = await dialog.showOpenDialog(win, {
    title: '选择 dsh 所在的工作目录',
    defaultPath: workDir(),
    properties: ['openDirectory']
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});
handle('ctl:start', () => runCommand('start'));
handle('ctl:stop', () => runCommand('stop'));
handle('ctl:restart', () => runCommand('restart'));
handle('ctl:cancel', () => cancelCommand());
handle('ctl:autostart:get', () => autoStartStatus(true));
handle('ctl:autostart:set', (event, enabled) => {
  const result = autostart.apply(app, Boolean(enabled));
  autoStartCache = null;
  if (result.ok) {
    pushLog(
      'system',
      '[控制台] 开机自启已' +
        (result.enabled ? '开启' : '关闭') +
        (result.enabled ? '（登录 Windows 时自动拉起控制台并启动 dsh）' : '（不会再随 Windows 登录启动）')
    );
  } else {
    pushLog('stderr', '[控制台] 开机自启设置失败：' + result.message);
  }
  sendState();
  return result;
});
handle('ctl:open-web', async () => {
  const base = util.safeHttpUrl(state.config.webUrl);
  if (!base) return { ok: false, message: 'Web 地址不是合法的 http/https URL。' };
  const tokenUrl = state.running && !state.foreign ? await findTokenUrl() : null;
  const target = tokenUrl || base;
  if (!state.running) pushLog('system', '[控制台] 当前未运行；仍将尝试打开 ' + target);
  if (!tokenUrl) {
    pushLog(
      'system',
      '[控制台] 日志中未找到带 token 的地址，将打开 ' + base + '（若返回 401 属正常鉴权拦截）。'
    );
  }
  try {
    await shell.openExternal(target);
  } catch (err) {
    return { ok: false, message: '打开浏览器失败：' + err.message };
  }
  return { ok: true, token: Boolean(tokenUrl) };
});
handle('ctl:web-copy', async () => {
  const base = util.safeHttpUrl(state.config.webUrl);
  if (!base) return { ok: false, message: 'Web 地址不是合法的 http/https URL。' };
  const tokenUrl = state.running && !state.foreign ? await findTokenUrl() : null;
  const target = tokenUrl || base;
  clipboard.writeText(target);
  return { ok: true, token: Boolean(tokenUrl) };
});
handle('ctl:update:check', () => checkUpdate());
handle('ctl:update:install', () => installUpdate());
handle('ctl:update:open', () => openUpdate());
handle('ctl:dsh:check', () => checkDshUpdate());
handle('ctl:dsh:apply', (event, version) => applyDshUpdate(version));
handle('ctl:logs:export', async () => {
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const options = {
    title: '导出控制台日志',
    defaultPath: path.join(app.getPath('documents'), 'dsh-console-' + stamp + '.log'),
    filters: [
      { name: '日志文件', extensions: ['log', 'txt'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  };
  let result;
  try {
    result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
  } catch (err) {
    return { ok: false, message: '打开保存对话框失败：' + err.message };
  }
  if (result.canceled || !result.filePath) return { ok: false, message: '已取消' };
  const text = logs
    .all()
    .map(
      (entry) =>
        '[' +
        new Date(entry.t).toLocaleString('zh-CN', { hour12: false }) +
        '] [' +
        entry.stream +
        '] ' +
        util.maskToken(entry.text)
    )
    .join('\r\n');
  try {
    fs.writeFileSync(result.filePath, text + '\r\n', 'utf8');
  } catch (err) {
    return { ok: false, message: '写入日志失败：' + err.message };
  }
  return { ok: true, path: result.filePath };
});

/* ---------- 启动 ---------- */

function boot() {
  try {
    app.setAppUserModelId('com.dsh.desktop-console');

    const resolved = configLib.resolveConfigPath(app, {
      isPackaged: app.isPackaged,
      portable: process.argv.includes('--portable'),
      dirname: __dirname,
      testPath: process.env.DSH_TEST_CONFIG_PATH || ''
    });
    CONFIG_PATH = resolved.path;
    CONFIG_MODE = resolved.mode;
    if (resolved.migratedFrom) {
      pushLog('system', '[控制台] 配置已迁移到 ' + resolved.path + '（原位置：' + resolved.migratedFrom + '）。');
    } else if (resolved.mode === 'userdata' || resolved.mode === 'portable') {
      pushLog('system', '[控制台] 配置文件：' + resolved.path);
    }

    loadConfig();
    createWindow();
    syncTails();
    startProbeLoop();
    tickTimer = setInterval(sendState, 30000);
    // 启动 8 秒后静默查一次更新：不弹窗，只写日志，避免每次开机都被对话框拦一下。
    if (state.config.updateFeed) {
      setTimeout(() => {
        checkUpdate().catch((err) => reportFatal('自动检测更新', err));
      }, 8000);
    }
    if (LAUNCHED_BY_AUTOSTART) scheduleAutoStart();
  } catch (err) {
    const file = reportFatal('启动失败', err);
    try {
      dialog.showErrorBox(
        'DSH 桌面控制台启动失败',
        (err && err.message ? err.message : String(err)) + (file ? '\n\n错误日志：' + file : '')
      );
    } catch (dialogErr) {
      /* 无法弹窗时至少已写入日志 */
    }
    app.quit();
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.on('child-process-gone', (event, details) => {
    if (!details || details.type === 'GPU') return;
    pushLog('stderr', '[控制台] 子进程退出：' + (details.type || '?') + ' / ' + (details.reason || '?'));
  });

  app.whenReady().then(boot);

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    if (probeTimer) clearTimeout(probeTimer);
    probeTimer = null;
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = null;
    tailer.stop();
    logs.dispose();
    if (child) killTree(child.pid);
  });
}
