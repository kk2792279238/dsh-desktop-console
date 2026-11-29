'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard } = require('electron');
const { spawn } = require('node:child_process');
const { isUtf8 } = require('node:buffer');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const net = require('node:net');
const { fileURLToPath } = require('node:url');

const IS_WIN = process.platform === 'win32';
const PROBE_INTERVAL_MS = 1000;
const FLUSH_INTERVAL_MS = 80;
const FLUSH_BATCH_MAX = 400;
const FLUSH_HARD_MAX = 4000;
const RING_MAX = 4000;
const TAIL_POLL_MS = 500;
const TAIL_READ_MAX = 512 * 1024;
const TAIL_BACKLOG_MAX = 64 * 1024;
const TAIL_CARRY_MAX = 64 * 1024;
const TOKEN_SCAN_MAX = 1024 * 1024;
const UPDATE_MANIFEST_MAX = 256 * 1024;

const ACTION_LABELS = { start: '启动', stop: '停止', restart: '重启' };

const DEFAULT_CONFIG = {
  startCommand: '',
  stopCommand: '',
  restartCommand: '',
  cwd: '',
  webUrl: 'http://127.0.0.1:3080',
  logFiles: [],
  env: {},
  updateFeed: ''
};

let win = null;
let child = null;
let busyKind = null;
let probeTimer = null;
let tailTimer = null;
let tickTimer = null;
let CONFIG_PATH = null;
let quitConfirmed = false;
let lastUpdate = null;
let updateChecking = false;

const state = {
  running: false,
  pid: null,
  since: null,
  foreign: null,
  tokenUrl: null,
  configError: null,
  lastVerifyAt: 0,
  config: { ...DEFAULT_CONFIG }
};

const pendingLogs = [];
const logRing = [];
let flushTimer = null;
let logSeq = 0;

const tails = new Map();
let tailsBusy = false;

const TOKEN_URL_RE = /https?:\/\/[^\s"'<>]+?\?token=[A-Za-z0-9_-]+/;

function safeString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function maskToken(text) {
  return String(text).replace(/(token=)[A-Za-z0-9_-]+/gi, '$1***');
}

function extractTokenUrl(text) {
  const match = String(text).match(TOKEN_URL_RE);
  return match ? match[0] : null;
}

function parseEndpoint(raw) {
  try {
    const target = new URL(String(raw));
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
    const host = String(target.hostname || '127.0.0.1').replace(/^\[|\]$/g, '');
    const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
    if (!port) return null;
    return { host, port };
  } catch (err) {
    return null;
  }
}

function webEndpoint() {
  return parseEndpoint(state.config.webUrl);
}

function safeHttpUrl(raw) {
  try {
    const target = new URL(String(raw));
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
    return target.toString();
  } catch (err) {
    return null;
  }
}

// 打包后优先用 exe 旁的配置（绿色版），目录不可写时退到 %APPDATA%，
// 并把原有配置复制过去，避免“普通用户点保存永远失败”的情况。
function canWriteDir(dir) {
  const probe = path.join(dir, '.dsh-console-write-' + process.pid + '-' + Date.now() + '.tmp');
  try {
    fs.writeFileSync(probe, 'probe', 'utf8');
    fs.unlinkSync(probe);
    return true;
  } catch (err) {
    return false;
  }
}

function resolveConfigPath() {
  if (!app.isPackaged) return path.join(__dirname, 'config.json');
  const beside = path.join(path.dirname(process.execPath), 'config.json');
  if (canWriteDir(path.dirname(beside))) return beside;

  let userDir;
  try {
    userDir = app.getPath('userData');
  } catch (err) {
    return beside;
  }
  try {
    fs.mkdirSync(userDir, { recursive: true });
  } catch (err) {
    /* 目录建不出来时继续，保存阶段会给出明确错误 */
  }
  const fallback = path.join(userDir, 'config.json');
  if (!fs.existsSync(fallback) && fs.existsSync(beside)) {
    try {
      fs.copyFileSync(beside, fallback);
    } catch (err) {
      /* 复制失败则从默认配置开始 */
    }
  }
  return fallback;
}

function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const config = { ...DEFAULT_CONFIG };
  for (const key of ['startCommand', 'stopCommand', 'restartCommand', 'cwd', 'webUrl', 'updateFeed']) {
    if (typeof source[key] === 'string') config[key] = source[key].trim();
  }
  config.logFiles = Array.isArray(source.logFiles)
    ? source.logFiles
        .filter((item) => typeof item === 'string' && item.trim())
        .map((item) => item.trim())
    : [];
  config.env = {};
  if (source.env && typeof source.env === 'object' && !Array.isArray(source.env)) {
    for (const [key, value] of Object.entries(source.env)) {
      if (value === null || value === undefined || typeof value === 'object') continue;
      config.env[key] = String(value);
    }
  }
  if (!config.webUrl) config.webUrl = DEFAULT_CONFIG.webUrl;
  return config;
}

function validateConfig(config) {
  if (!config.startCommand) return '启动命令不能为空。';
  if (!parseEndpoint(config.webUrl)) {
    return 'Web 地址必须是合法的 http/https URL（例如 http://127.0.0.1:3080）。';
  }
  if (config.cwd) {
    if (!path.isAbsolute(config.cwd)) return '工作目录必须是绝对路径：' + config.cwd;
    try {
      if (!fs.statSync(config.cwd).isDirectory()) return '工作目录不是文件夹：' + config.cwd;
    } catch (err) {
      return '工作目录不存在或不可访问：' + config.cwd;
    }
  }
  if (config.updateFeed) {
    const feed = config.updateFeed;
    if (
      /^[a-z][a-z0-9+.-]*:\/\//i.test(feed) &&
      !/^https?:\/\//i.test(feed) &&
      !/^file:\/\//i.test(feed)
    ) {
      return '更新源只支持 http/https URL、file:// URL 或本地路径。';
    }
  }
  return null;
}

function readConfigObject() {
  try {
    let text = fs.readFileSync(CONFIG_PATH, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('顶层必须是 JSON 对象');
    }
    return { ok: true, raw, missing: false };
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: true, raw: {}, missing: true };
    return { ok: false, error: err };
  }
}

function backupBrokenConfig() {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = CONFIG_PATH + '.bad-' + stamp;
    fs.copyFileSync(CONFIG_PATH, target);
    return target;
  } catch (err) {
    return null;
  }
}

function writeJsonAtomic(target, value) {
  const tmp = path.join(
    path.dirname(target),
    '.' + path.basename(target) + '.tmp-' + process.pid + '-' + Date.now()
  );
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch (cleanupError) {
      /* 忽略清理失败 */
    }
    throw err;
  }
}

function loadConfig() {
  const result = readConfigObject();
  if (result.ok) {
    state.configError = null;
    state.config = normalizeConfig(result.raw);
    if (!parseEndpoint(state.config.webUrl)) {
      state.configError = 'Web 地址无效：' + state.config.webUrl;
    }
    if (result.missing) {
      if (app.isPackaged) {
        try {
          writeJsonAtomic(CONFIG_PATH, state.config);
        } catch (err) {
          /* 只读目录等情况下静默降级，界面里仍能改配置 */
        }
      }
      pushLog('system', '[控制台] 未找到配置文件，已使用默认配置：' + CONFIG_PATH);
    }
    return state.config;
  }

  state.configError = result.error.message;
  state.config = normalizeConfig({});
  const backup = backupBrokenConfig();
  pushLog(
    'stderr',
    '[控制台] 配置文件解析失败：' + result.error.message +
      '；已使用默认配置且未覆盖原文件' + (backup ? '（备份：' + backup + '）' : '') + '。'
  );
  return state.config;
}

const PATCHABLE_KEYS = [
  'startCommand',
  'stopCommand',
  'restartCommand',
  'cwd',
  'webUrl',
  'logFiles',
  'env',
  'updateFeed'
];

function saveConfig(patch) {
  const previousEndpoint = parseEndpoint(state.config.webUrl);
  const current = readConfigObject();
  if (!current.ok) {
    return {
      ok: false,
      message: '配置文件当前无法解析（' + current.error.message + '），为避免覆盖，本次未保存。'
    };
  }

  const cleanPatch = {};
  if (patch && typeof patch === 'object') {
    for (const key of PATCHABLE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) cleanPatch[key] = patch[key];
    }
  }
  const next = normalizeConfig({ ...(current.raw || {}), ...cleanPatch });
  const invalid = validateConfig(next);
  if (invalid) return { ok: false, message: invalid };

  try {
    writeJsonAtomic(CONFIG_PATH, next);
  } catch (err) {
    return { ok: false, message: '写入配置失败（' + CONFIG_PATH + '）：' + err.message };
  }

  state.config = next;
  state.configError = null;
  lastUpdate = null;
  const nextEndpoint = parseEndpoint(next.webUrl);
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
    state.lastVerifyAt = 0;
    setTimeout(pollState, 0);
  }
  syncTails();
  return { ok: true, config: next, configPath: CONFIG_PATH };
}

function workDir() {
  const dir = safeString(state.config.cwd).trim();
  if (dir) return dir;
  return app.isPackaged ? path.dirname(process.execPath) : __dirname;
}

function pushLog(stream, text) {
  const clean = String(text).replace(/^\uFEFF/, '');
  if (clean.includes('token=')) {
    const token = extractTokenUrl(clean);
    if (token) state.tokenUrl = token;
  }
  // 进入环形缓冲和界面的文本先打码，token 只留在主进程的 state.tokenUrl 里。
  const display = maskToken(clean);
  const entry = { seq: ++logSeq, t: Date.now(), stream, text: display };
  pendingLogs.push(entry);
  logRing.push(entry);
  if (logRing.length > RING_MAX) logRing.splice(0, logRing.length - RING_MAX);
  if (!flushTimer) flushTimer = setTimeout(flushLogs, FLUSH_INTERVAL_MS);
}

function flushLogs() {
  flushTimer = null;
  if (!pendingLogs.length) return;
  let batch = pendingLogs.splice(0, pendingLogs.length);
  // 首次打开时 tail 会一次性回填历史日志，几百行是正常量：分块发完，不丢。
  // 只有单轮超过硬上限（真正的输出洪水）才丢最早的并留下提示。
  if (batch.length > FLUSH_HARD_MAX) {
    const dropped = batch.length - FLUSH_HARD_MAX;
    batch = batch.slice(dropped);
    // 提示占用“最后一条被丢弃日志”的序号，保证批次内序号仍单调递增，
    // 渲染层按 seq 去重时才不会把保留的 4000 行一起丢掉。
    batch.unshift({
      seq: batch[0].seq - 1,
      t: Date.now(),
      stream: 'system',
      text: '[控制台] 输出过快，已丢弃较早的 ' + dropped + ' 行。'
    });
  }
  if (!win || win.isDestroyed()) return;
  for (let start = 0; start < batch.length; start += FLUSH_BATCH_MAX) {
    win.webContents.send('ctl:log', batch.slice(start, start + FLUSH_BATCH_MAX));
  }
}

function initialTailOffset(abs) {
  try {
    const stat = fs.statSync(abs);
    if (stat.size <= TAIL_BACKLOG_MAX) return 0;
    let start = stat.size - TAIL_BACKLOG_MAX;
    const fd = fs.openSync(abs, 'r');
    try {
      const buffer = Buffer.alloc(stat.size - start);
      const read = fs.readSync(fd, buffer, 0, buffer.length, start);
      const newline = buffer.subarray(0, read).indexOf(0x0a);
      if (newline >= 0) start += newline + 1;
    } finally {
      fs.closeSync(fd);
    }
    return start;
  } catch (err) {
    return 0;
  }
}

// 只在文件集合变化时重建 tail；保存配置时保留 offset，避免把最近 64KB 日志再刷一遍。
function syncTails() {
  const wanted = new Map();
  for (const name of state.config.logFiles || []) {
    const abs = path.resolve(workDir(), name);
    if (wanted.has(abs)) continue;
    wanted.set(abs, tails.get(abs) || { offset: initialTailOffset(abs), carry: '' });
  }

  let same = wanted.size === tails.size;
  if (same) {
    for (const key of wanted.keys()) {
      if (!tails.has(key)) {
        same = false;
        break;
      }
    }
  }
  if (same) return;

  tails.clear();
  for (const [abs, tail] of wanted) tails.set(abs, tail);

  if (tailTimer) {
    clearInterval(tailTimer);
    tailTimer = null;
  }
  if (tails.size) tailTimer = setInterval(pollTails, TAIL_POLL_MS);
}

async function pollTails() {
  if (tailsBusy) return;
  tailsBusy = true;
  try {
    for (const [abs, tail] of Array.from(tails.entries())) {
      let stat;
      try {
        stat = await fsp.stat(abs);
      } catch (err) {
        continue;
      }
      if (stat.size < tail.offset) {
        tail.offset = 0;
        tail.carry = '';
      }
      if (stat.size === tail.offset) continue;

      const length = Math.min(stat.size - tail.offset, TAIL_READ_MAX);
      let chunk = '';
      let handle = null;
      try {
        handle = await fsp.open(abs, 'r');
        const buffer = Buffer.alloc(length);
        const read = await handle.read(buffer, 0, length, tail.offset);
        if (!read.bytesRead) continue;
        chunk = buffer.subarray(0, read.bytesRead).toString('utf8');
        tail.offset += read.bytesRead;
      } catch (err) {
        continue;
      } finally {
        if (handle) {
          try {
            await handle.close();
          } catch (err) {
            /* 忽略关闭失败 */
          }
        }
      }

      const stream = /\.err\.log$|stderr/i.test(abs) ? 'stderr' : 'stdout';
      const parts = (tail.carry + chunk).split(/\r\n|\n|\r/);
      let carry = parts.pop();
      if (carry.length > TAIL_CARRY_MAX) {
        parts.push(carry.slice(0, TAIL_CARRY_MAX) + ' …[单行过长，已截断]');
        carry = '';
      }
      tail.carry = carry;
      for (const line of parts) pushLog(stream, line);
    }
  } finally {
    tailsBusy = false;
  }
}

function probePort(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
    socket.connect(port, host);
  });
}

const exeCache = new Map();
function sysExe(name) {
  if (exeCache.has(name)) return exeCache.get(name);
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const candidate = path.join(root, 'System32', name);
  const resolved = fs.existsSync(candidate) ? candidate : name;
  exeCache.set(name, resolved);
  return resolved;
}

function resolvePortOwner(port) {
  return new Promise((resolve) => {
    const args = IS_WIN ? ['-ano', '-p', 'tcp'] : ['-ano'];
    let out = '';
    let proc;
    try {
      proc = spawn(sysExe('netstat.exe'), args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      });
    } catch (err) {
      resolve(null);
      return;
    }
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      if (out.length < 4 * 1024 * 1024) out += chunk;
    });
    proc.on('error', () => resolve(null));
    proc.on('close', () => {
      const pattern = new RegExp(
        '^\\s*(TCP|tcp)\\s+\\S*[:.]' + port + '\\s+\\S+\\s+(LISTEN|LISTENING)\\s+(\\d+)',
        'gm'
      );
      let match;
      while ((match = pattern.exec(out)) !== null) {
        const pid = Number(match[3]);
        if (pid) {
          resolve(pid);
          return;
        }
      }
      resolve(null);
    });
  });
}

function resolveProcessName(pid) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(
        sysExe('tasklist.exe'),
        ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
      );
    } catch (err) {
      resolve(null);
      return;
    }
    let out = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      if (out.length < 1024 * 1024) out += chunk;
    });
    proc.on('error', () => resolve(null));
    proc.on('close', () => {
      const line = (out.trim().split(/\r?\n/)[0] || '').trim();
      const match = line.match(/^"([^"]+)"/);
      resolve(match ? match[1] : null);
    });
  });
}

function sendState() {
  if (win && !win.isDestroyed()) win.webContents.send('ctl:state', snapshot());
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
    configError: state.configError,
    tokenReady: Boolean(state.tokenUrl),
    version: app.getVersion(),
    updateFeed: state.config.updateFeed
  };
}

let polling = false;

async function pollState() {
  if (polling) return;
  polling = true;
  try {
    await pollStateOnce();
  } finally {
    polling = false;
  }
}

async function pollStateOnce() {
  const endpoint = webEndpoint();
  if (!endpoint) return;

  const alive = await probePort(endpoint.host, endpoint.port, 700);
  const recentlyVerified = Date.now() - (state.lastVerifyAt || 0) < 30000;
  const same = alive
    ? Boolean(state.running || state.foreign)
    : Boolean(!state.running && !state.foreign);
  if (same && recentlyVerified) return;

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
      state.lastVerifyAt = Date.now();
      sendState();
    }
    return;
  }

  state.lastVerifyAt = Date.now();
  const pid = await resolvePortOwner(endpoint.port);
  const name = pid ? await resolveProcessName(pid) : null;
  const foreign = Boolean(pid && name && name.toLowerCase() !== 'node.exe');

  if (foreign) {
    const previousPid = state.foreign && state.foreign.pid;
    state.running = false;
    state.pid = null;
    state.foreign = { pid, name };
    state.tokenUrl = null;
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

function startProbeLoop() {
  if (probeTimer) clearInterval(probeTimer);
  pollState();
  probeTimer = setInterval(pollState, PROBE_INTERVAL_MS);
}

function commandFor(kind) {
  if (kind === 'start') return state.config.startCommand;
  if (kind === 'stop') return state.config.stopCommand;
  if (kind === 'restart') return state.config.restartCommand;
  return '';
}

function killTree(pid) {
  try {
    if (IS_WIN) {
      const proc = spawn(sysExe('taskkill.exe'), ['/pid', String(pid), '/T', '/F'], {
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
  const command = safeString(commandFor(kind)).trim();
  if (!command) return { ok: false, message: '未配置该动作的命令，请先在配置里填写。' };

  const endpoint = webEndpoint();
  if (kind === 'start' && endpoint && (state.running || state.foreign)) {
    const detail = state.foreign
      ? '端口被 ' + (state.foreign.name || '其他进程') + '（PID ' + state.foreign.pid + '）占用'
      : 'dsh 已在运行（PID ' + (state.pid || '?') + '，' + endpoint.host + ':' + endpoint.port + '）';
    pushLog('system', '[控制台] ' + detail + '，已跳过启动，避免端口冲突。');
    return { ok: false, message: detail + '，已跳过启动' };
  }

  if (kind === 'start' || kind === 'restart') state.tokenUrl = null;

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
    setTimeout(pollState, 300);
  });

  return { ok: true, message: ACTION_LABELS[kind] + '已触发' };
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
    if (line.length > TAIL_CARRY_MAX) {
      parts.push(line.slice(0, TAIL_CARRY_MAX) + ' …[单行过长，已截断]');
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

// 子进程输出可能是 UTF-8（node/dsh），也可能是控制台代码页（Windows PowerShell 被重定向时是 GBK）。
// 先按 UTF-8 校验，不合法就切 GBK；两种都走流式解码，跨 chunk 的多字节字符不会被打断。
function utf8TailLen(buf) {
  let index = buf.length - 1;
  let continuation = 0;
  while (index >= 0 && (buf[index] & 0xc0) === 0x80 && continuation < 3) {
    index -= 1;
    continuation += 1;
  }
  if (index < 0) return continuation;
  const lead = buf[index];
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return continuation + 1 < need ? continuation + 1 : 0;
}

function makeTextDecoder(onText) {
  const utf8 = new TextDecoder('utf-8');
  const gbk = new TextDecoder('gbk');
  let decoder = null;
  let pending = [];
  const push = (chunk) => {
    if (decoder) {
      const text = decoder.decode(chunk, { stream: true });
      if (text) onText(text);
      return;
    }
    pending.push(chunk);
    const buf = Buffer.concat(pending);
    const cut = buf.length - utf8TailLen(buf);
    if (cut <= 0) return;
    const ready = buf.subarray(0, cut);
    // 纯 ASCII 在两种编码下字节一致，先照常输出，遇到非 ASCII 再定编码。
    if (/^[\x00-\x7f]*$/.test(ready.toString('latin1'))) {
      onText(ready.toString('utf8'));
      pending = [buf.subarray(cut)];
      return;
    }
    decoder = isUtf8(ready) ? utf8 : gbk;
    pending = [];
    // 把尾部可能不完整的 1-3 个字节一并交给流式解码器，
    // 不能丢，否则切换编码时第一个汉字会被劈坏。
    const text = decoder.decode(buf, { stream: true });
    if (text) onText(text);
  };
  const flush = () => {
    if (decoder) {
      const text = decoder.decode();
      if (text) onText(text);
    } else if (pending.length) {
      onText(Buffer.concat(pending).toString('utf8'));
    }
    pending = [];
  };
  return { push, flush };
}

function tokenUrlMatchesWeb(target) {
  const endpoint = webEndpoint();
  if (!endpoint) return false;
  try {
    const url = new URL(String(target));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (port !== endpoint.port) return false;
    const normalize = (host) => String(host).toLowerCase().replace(/^\[|\]$/g, '');
    const loopback = (host) =>
      host === '127.0.0.1' || host === 'localhost' || host === '::1';
    const targetHost = normalize(url.hostname);
    const endpointHost = normalize(endpoint.host);
    return targetHost === endpointHost || (loopback(targetHost) && loopback(endpointHost));
  } catch (err) {
    return false;
  }
}

function findTokenUrl() {
  if (state.tokenUrl && tokenUrlMatchesWeb(state.tokenUrl)) return state.tokenUrl;
  const files = state.config.logFiles || [];
  const re = new RegExp(TOKEN_URL_RE.source, 'g');
  for (const name of files) {
    const abs = path.resolve(workDir(), name);
    let text = '';
    try {
      const stat = fs.statSync(abs);
      const start = Math.max(0, stat.size - TOKEN_SCAN_MAX);
      const length = stat.size - start;
      if (!length) continue;
      const fd = fs.openSync(abs, 'r');
      try {
        const buffer = Buffer.alloc(length);
        const read = fs.readSync(fd, buffer, 0, length, start);
        text = buffer.subarray(0, read).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      continue;
    }
    let match;
    let last = null;
    while ((match = re.exec(text)) !== null) {
      if (tokenUrlMatchesWeb(match[0])) last = match[0];
    }
    if (last) {
      state.tokenUrl = last;
      return last;
    }
  }
  return null;
}

function parseVersion(raw) {
  const text = String(raw || '').trim().replace(/^v/i, '');
  const match = text.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/);
  if (!match) return null;
  return {
    main: [Number(match[1]), Number(match[2] || 0), Number(match[3] || 0)],
    pre: match[4] || ''
  };
}

// 返回 1 表示 left 更新，-1 表示 right 更新，0 表示相同；版本不合法返回 null。
function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i += 1) {
    if (a.main[i] !== b.main[i]) return a.main[i] > b.main[i] ? 1 : -1;
  }
  if (a.pre === b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  const ap = a.pre.split('.');
  const bp = b.pre.split('.');
  const count = Math.max(ap.length, bp.length);
  for (let i = 0; i < count; i += 1) {
    if (ap[i] === undefined) return -1;
    if (bp[i] === undefined) return 1;
    if (ap[i] === bp[i]) continue;
    const an = /^\d+$/.test(ap[i]);
    const bn = /^\d+$/.test(bp[i]);
    if (an && bn) return Number(ap[i]) > Number(bp[i]) ? 1 : -1;
    if (an !== bn) return an ? -1 : 1;
    return ap[i] > bp[i] ? 1 : -1;
  }
  return 0;
}

function resolveUpdateTarget(raw, feed, sourceKind) {
  const value = safeString(raw).trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) return { kind: 'url', value };
  if (/^file:\/\//i.test(value)) {
    return { kind: 'file', value: fileURLToPath(value) };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    throw new Error('下载地址只支持 http/https 链接或本地文件路径。');
  }
  if (sourceKind === 'url') {
    const resolved = new URL(value, feed);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      throw new Error('下载地址只支持 http/https 链接或本地文件路径。');
    }
    return { kind: 'url', value: resolved.toString() };
  }
  if (path.isAbsolute(value)) return { kind: 'file', value };
  return { kind: 'file', value: path.resolve(path.dirname(feed), value) };
}

async function readUpdateManifest() {
  const feed = safeString(state.config.updateFeed).trim();
  if (!feed) throw new Error('未配置更新源；请在高级设置里填写 update.json 的 URL 或本地路径。');

  if (/^https?:\/\//i.test(feed)) {
    let response;
    try {
      response = await fetch(feed, {
        signal: AbortSignal.timeout(8000),
        headers: { 'user-agent': 'DSH-Desktop-Console/' + app.getVersion() }
      });
    } catch (err) {
      throw new Error('无法访问更新源：' + err.message);
    }
    if (!response.ok) throw new Error('更新源返回 HTTP ' + response.status);
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > UPDATE_MANIFEST_MAX) throw new Error('更新清单过大。');
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > UPDATE_MANIFEST_MAX) throw new Error('更新清单过大。');
    return { text: buffer.toString('utf8'), feed, sourceKind: 'url' };
  }

  let abs;
  if (/^file:\/\//i.test(feed)) {
    abs = fileURLToPath(feed);
  } else {
    abs = path.isAbsolute(feed) ? feed : path.resolve(path.dirname(CONFIG_PATH), feed);
  }
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (err) {
    throw new Error('更新源文件不存在或不可访问：' + abs);
  }
  if (!stat.isFile()) throw new Error('更新源不是文件：' + abs);
  if (stat.size > UPDATE_MANIFEST_MAX) throw new Error('更新清单过大。');
  let text = fs.readFileSync(abs, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return { text, feed: abs, sourceKind: 'file' };
}

async function checkUpdate() {
  if (updateChecking) return { ok: false, message: '正在检测更新，请稍候。' };
  if (!safeString(state.config.updateFeed).trim()) {
    return { ok: false, message: '未配置更新源；请在高级设置里填写 update.json 的 URL 或本地路径。' };
  }

  updateChecking = true;
  try {
    const source = await readUpdateManifest();
    let manifest;
    try {
      manifest = JSON.parse(source.text);
    } catch (err) {
      throw new Error('更新清单不是合法 JSON：' + err.message);
    }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      throw new Error('更新清单顶层必须是 JSON 对象。');
    }
    const latest = safeString(manifest.version).trim();
    if (!latest || !parseVersion(latest)) throw new Error('更新清单缺少合法的 version。');

    const current = app.getVersion();
    const compared = compareVersions(latest, current);
    if (compared === null) throw new Error('无法比较版本号：' + current + ' / ' + latest);

    const hasUpdate = compared > 0;
    const notes = safeString(manifest.notes).slice(0, 2000);
    const target = hasUpdate ? resolveUpdateTarget(manifest.downloadUrl, source.feed, source.sourceKind) : null;
    lastUpdate = hasUpdate ? { latest, current, notes, target } : null;

    const message = hasUpdate
      ? '发现新版本 v' + latest + '（当前 v' + current + '）'
      : '已是最新版本 v' + current + (compared < 0 ? '（清单为 v' + latest + '）' : '');
    pushLog('system', '[控制台] 更新检查：' + message);
    return {
      ok: true,
      current,
      latest,
      hasUpdate,
      notes,
      hasDownload: Boolean(target),
      message
    };
  } catch (err) {
    return { ok: false, message: '检测更新失败：' + err.message };
  } finally {
    updateChecking = false;
  }
}

async function openUpdate() {
  if (!lastUpdate) return { ok: false, message: '请先点击「检测更新」。' };
  if (!lastUpdate.target) {
    return { ok: false, message: '更新清单没有可用的 downloadUrl。' };
  }
  const target = lastUpdate.target;
  if (target.kind === 'url') {
    try {
      await shell.openExternal(target.value);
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

function createWindow() {
  win = new BrowserWindow({
    width: 1100,
    height: 740,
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
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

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

function boot() {
  CONFIG_PATH = resolveConfigPath();
  loadConfig();
  createWindow();
  syncTails();
  startProbeLoop();
  tickTimer = setInterval(sendState, 30000);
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

  app.whenReady().then(boot);

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    if (probeTimer) clearInterval(probeTimer);
    if (tailTimer) clearInterval(tailTimer);
    if (tickTimer) clearInterval(tickTimer);
    if (flushTimer) clearTimeout(flushTimer);
    if (child) killTree(child.pid);
  });
}

ipcMain.handle('ctl:state', () => snapshot());
ipcMain.handle('ctl:logs', () => logRing.slice());
ipcMain.handle('ctl:logs:clear', () => {
  logRing.length = 0;
  return true;
});
ipcMain.handle('ctl:config:save', (_event, patch) => {
  const result = saveConfig(patch || {});
  sendState();
  return result;
});
ipcMain.handle('ctl:pick-cwd', async () => {
  if (!win) return null;
  const result = await dialog.showOpenDialog(win, {
    title: '选择 dsh 所在的工作目录',
    defaultPath: workDir(),
    properties: ['openDirectory']
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});
ipcMain.handle('ctl:start', () => runCommand('start'));
ipcMain.handle('ctl:stop', () => runCommand('stop'));
ipcMain.handle('ctl:restart', () => runCommand('restart'));
ipcMain.handle('ctl:cancel', () => cancelCommand());
ipcMain.handle('ctl:open-web', async () => {
  const base = safeHttpUrl(state.config.webUrl);
  if (!base) return { ok: false, message: 'Web 地址不是合法的 http/https URL。' };
  const tokenUrl = state.running && !state.foreign ? findTokenUrl() : null;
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
ipcMain.handle('ctl:web-copy', () => {
  const base = safeHttpUrl(state.config.webUrl);
  if (!base) return { ok: false, message: 'Web 地址不是合法的 http/https URL。' };
  const tokenUrl = state.running && !state.foreign ? findTokenUrl() : null;
  const target = tokenUrl || base;
  clipboard.writeText(target);
  return { ok: true, token: Boolean(tokenUrl) };
});
ipcMain.handle('ctl:update:check', () => checkUpdate());
ipcMain.handle('ctl:update:open', () => openUpdate());
ipcMain.handle('ctl:logs:export', async () => {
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
  const text = logRing
    .map(
      (entry) =>
        '[' +
        new Date(entry.t).toLocaleString('zh-CN', { hour12: false }) +
        '] [' +
        entry.stream +
        '] ' +
        maskToken(entry.text)
    )
    .join('\r\n');
  try {
    fs.writeFileSync(result.filePath, text + '\r\n', 'utf8');
  } catch (err) {
    return { ok: false, message: '写入日志失败：' + err.message };
  }
  return { ok: true, path: result.filePath };
});
