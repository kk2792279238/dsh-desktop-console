'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseEndpoint } = require('./util');

const DEFAULT_CONFIG = {
  startCommand: '',
  stopCommand: '',
  restartCommand: '',
  cwd: '',
  webUrl: 'http://127.0.0.1:3080',
  logFiles: [],
  env: {},
  updateFeed: '',
  // dsh 仓库目录（留空=沿用工作目录）；dsh 更新要走 git，必须能定位到仓库根。
  dshRepo: '',
  // git 拉取用的 http 代理；留空则读 HTTPS_PROXY/HTTP_PROXY，再不行由程序自动探测本机常见端口。
  gitProxy: ''
};

const PATCHABLE_KEYS = [
  'startCommand',
  'stopCommand',
  'restartCommand',
  'cwd',
  'webUrl',
  'logFiles',
  'env',
  'updateFeed',
  'dshRepo',
  'gitProxy'
];

const STRING_KEYS = [
  'startCommand',
  'stopCommand',
  'restartCommand',
  'cwd',
  'webUrl',
  'updateFeed',
  'dshRepo',
  'gitProxy'
];

function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const config = { ...DEFAULT_CONFIG };
  for (const key of STRING_KEYS) {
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
  if (config.dshRepo) {
    if (!path.isAbsolute(config.dshRepo)) return 'dsh 仓库目录必须是绝对路径：' + config.dshRepo;
    try {
      if (!fs.statSync(config.dshRepo).isDirectory()) return 'dsh 仓库目录不是文件夹：' + config.dshRepo;
    } catch (err) {
      return 'dsh 仓库目录不存在或不可访问：' + config.dshRepo;
    }
  }
  if (config.gitProxy) {
    // 接受三种写法：http://host:port、host:port（自动补协议头）、direct（强制直连）。
    // 只放行 http(s)，避免把别的协议塞进 git -c http.proxy。
    const raw = String(config.gitProxy).trim();
    const directWords = /^(direct|none|off|no|直连|不走代理|不使用代理)$/i;
    if (!directWords.test(raw)) {
      const candidate = /^https?:\/\//i.test(raw) ? raw : 'http://' + raw;
      let parsed = null;
      try {
        parsed = new URL(candidate);
      } catch (err) {
        parsed = null;
      }
      if (!parsed || !/^https?:$/.test(parsed.protocol) || !parsed.hostname || /\s/.test(raw)) {
        return 'git 代理填 http://127.0.0.1:7897、127.0.0.1:7897，或 direct（强制直连）。';
      }
    }
  }
  return null;
}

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

function userDataConfigPath(app) {
  try {
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, 'config.json');
  } catch (err) {
    return null;
  }
}

// 配置只认一个位置：打包后固定在 %APPDATA%\<产品名>\config.json。
// 只有显式传 --portable（且目录可写）时才用 exe 同目录，避免“管理员运行写 Program Files、
// 普通用户运行写 AppData”导致的两份配置长期分叉。
// 首次切换到新位置时，把旧的 exe 旁配置复制过来，不让用户丢配置。
function resolveConfigPath(app, options) {
  const opts = options || {};
  const isPackaged = Boolean(opts.isPackaged);
  const dirname = opts.dirname || __dirname;
  const testPath = typeof opts.testPath === 'string' ? opts.testPath.trim() : '';

  // 自动化测试可显式隔离源码态配置；安装版始终忽略该入口，避免环境变量改变真实配置位置。
  if (!isPackaged && testPath) {
    if (!path.isAbsolute(testPath)) throw new Error('测试配置路径必须是绝对路径：' + testPath);
    fs.mkdirSync(path.dirname(testPath), { recursive: true });
    return { path: path.resolve(testPath), migratedFrom: null, mode: 'test' };
  }

  if (!isPackaged) {
    return { path: path.join(dirname, 'config.json'), migratedFrom: null, mode: 'dev' };
  }

  const beside = path.join(path.dirname(process.execPath), 'config.json');
  const fallback = userDataConfigPath(app);

  if (opts.portable && canWriteDir(path.dirname(beside))) {
    return { path: beside, migratedFrom: null, mode: 'portable' };
  }

  if (!fallback) {
    return { path: beside, migratedFrom: null, mode: 'beside' };
  }
  if (!fs.existsSync(fallback) && fs.existsSync(beside)) {
    try {
      fs.copyFileSync(beside, fallback);
      return { path: fallback, migratedFrom: beside, mode: 'userdata' };
    } catch (err) {
      return { path: beside, migratedFrom: null, mode: 'beside' };
    }
  }
  return { path: fallback, migratedFrom: null, mode: 'userdata' };
}

function readConfigObject(configPath) {
  try {
    let text = fs.readFileSync(configPath, 'utf8');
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

function backupBrokenConfig(configPath) {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = configPath + '.bad-' + stamp;
    fs.copyFileSync(configPath, target);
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
  return target;
}

module.exports = {
  DEFAULT_CONFIG,
  PATCHABLE_KEYS,
  normalizeConfig,
  validateConfig,
  canWriteDir,
  resolveConfigPath,
  readConfigObject,
  backupBrokenConfig,
  writeJsonAtomic
};
