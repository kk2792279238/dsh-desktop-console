'use strict';

const api = window.consoleApi;
const el = {
  statusDot: document.getElementById('statusDot'),
  statusText: document.getElementById('statusText'),
  pidText: document.getElementById('pidText'),
  uptimeText: document.getElementById('uptimeText'),
  webText: document.getElementById('webText'),
  webBadge: document.getElementById('webBadge'),
  startInput: document.getElementById('startInput'),
  stopInput: document.getElementById('stopInput'),
  restartInput: document.getElementById('restartInput'),
  cwdInput: document.getElementById('cwdInput'),
  webUrlInput: document.getElementById('webUrlInput'),
  updateFeedInput: document.getElementById('updateFeedInput'),
  dshRepoInput: document.getElementById('dshRepoInput'),
  gitProxyInput: document.getElementById('gitProxyInput'),
  logsInput: document.getElementById('logsInput'),
  saveBtn: document.getElementById('saveBtn'),
  pickCwdBtn: document.getElementById('pickCwdBtn'),
  hint: document.getElementById('hint'),
  startBtn: document.getElementById('startBtn'),
  stopBtn: document.getElementById('stopBtn'),
  restartBtn: document.getElementById('restartBtn'),
  cancelBtn: document.getElementById('cancelBtn'),
  openWebBtn: document.getElementById('openWebBtn'),
  copyWebBtn: document.getElementById('copyWebBtn'),
  checkUpdateBtn: document.getElementById('checkUpdateBtn'),
  dshUpdateBtn: document.getElementById('dshUpdateBtn'),
  clearBtn: document.getElementById('clearBtn'),
  exportBtn: document.getElementById('exportBtn'),
  followToggle: document.getElementById('followToggle'),
  timeToggle: document.getElementById('timeToggle'),
  filterInput: document.getElementById('filterInput'),
  logCount: document.getElementById('logCount'),
  log: document.getElementById('log'),
  footerLeft: document.getElementById('footerLeft')
};

// 2000 行足够看完一次启动全过程，同时把 DOM 节点数和重绘耗时压到原来的 1/2。
const MAX_LINES = 2000;
const BUSY_LABELS = { start: '启动中…', stop: '停止中…', restart: '重启中…' };
const logEntries = [];

let snapshot = null;
let configFilled = false;
let hintTimer = null;
let lastSeq = 0;
let filterTerm = '';
let showTime = false;

function hasCommand(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (v) => String(v).padStart(2, '0');
  return h > 0 ? pad(h) + ':' + pad(m) + ':' + pad(s) : pad(m) + ':' + pad(s);
}

function formatClock(timestamp) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (v) => String(v).padStart(2, '0');
  return pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
}

function renderUptime() {
  if (!snapshot || !snapshot.running || !snapshot.since) {
    el.uptimeText.textContent = '—';
    return;
  }
  el.uptimeText.textContent = formatDuration(Date.now() - snapshot.since);
}

function fillConfig(config) {
  if (configFilled) return;
  configFilled = true;
  el.startInput.value = config.startCommand || '';
  el.stopInput.value = config.stopCommand || '';
  el.restartInput.value = config.restartCommand || '';
  el.cwdInput.value = config.cwd || '';
  el.webUrlInput.value = config.webUrl || '';
  el.updateFeedInput.value = config.updateFeed || '';
  el.dshRepoInput.value = config.dshRepo || '';
  el.gitProxyInput.value = config.gitProxy || '';
  el.logsInput.value = (config.logFiles || []).join(', ');
}

function setStatus(text, kind, title) {
  el.statusText.textContent = text;
  el.statusText.className = 'status-text ' + kind;
  el.statusText.title = title || '';
  el.statusDot.className = 'dot ' + kind;
}

function render(next) {
  snapshot = next;
  const running = Boolean(next.running);
  const busy = Boolean(next.busy);
  const foreign = next.foreign && next.foreign.pid ? next.foreign : null;
  const config = next.config || {};

  document.body.classList.toggle('is-running', running && !foreign);

  if (busy) {
    setStatus(BUSY_LABELS[next.busy] || '执行中…', 'busy');
  } else if (foreign) {
    setStatus(
      '端口被占用',
      'warn',
      '端口被 ' + (foreign.name || '其他进程') + '（PID ' + foreign.pid + '）占用；启动与停止已禁用'
    );
  } else {
    setStatus(running ? '运行中' : '未运行', running ? 'on' : 'off');
  }

  el.pidText.textContent = foreign
    ? String(foreign.pid)
    : running && next.pid
      ? String(next.pid)
      : '—';
  el.webText.textContent = next.webUrl || '—';

  el.webBadge.className = 'badge' + (foreign ? ' wait' : running ? ' ok' : '');
  el.webBadge.textContent = foreign ? '被占用' : running ? '端口监听' : '';
  el.webBadge.title = foreign
    ? '端口被其他进程占用'
    : running
      ? '仅表示端口可连接，不代表 HTTP 已通过鉴权'
      : '';

  const hasStart = hasCommand(config.startCommand);
  const hasStop = hasCommand(config.stopCommand);
  const hasRestart = hasCommand(config.restartCommand);

  el.startBtn.disabled = busy || running || Boolean(foreign) || !hasStart;
  el.startBtn.title = !hasStart
    ? '请先配置启动命令'
    : foreign
      ? '当前端口被其他进程占用，未执行启动'
      : '';
  el.stopBtn.disabled = busy || !running || Boolean(foreign) || !hasStop;
  el.stopBtn.title = !hasStop
    ? '未配置停止命令，按钮已禁用'
    : foreign
      ? '当前端口被其他进程占用，未执行停止'
      : '';
  el.restartBtn.disabled = busy || Boolean(foreign) || !hasRestart;
  el.restartBtn.title = !hasRestart
    ? '未配置重启命令，按钮已禁用'
    : foreign
      ? '当前端口被其他进程占用，未执行重启'
      : '';
  el.cancelBtn.hidden = !busy;
  el.openWebBtn.disabled = !running || Boolean(foreign);
  el.openWebBtn.title = foreign
    ? '端口被其他进程占用'
    : !running
      ? '服务未运行'
      : '优先打开带 token 的地址';

  const hasUpdateFeed = Boolean(config.updateFeed && String(config.updateFeed).trim());
  el.checkUpdateBtn.disabled = busy || !hasUpdateFeed;
  el.checkUpdateBtn.title = !hasUpdateFeed
    ? '请先在高级设置里填写更新源（github:owner/repo 或 update.json 的地址）'
    : '检查更新，发现新版本时可下载安装（含 SHA-256 校验）';

  // dsh 更新会操作 git 工作区，与启停命令互斥；执行中由主进程的 busy 兜底。
  el.dshUpdateBtn.disabled = busy;
  el.dshUpdateBtn.title = busy
    ? '有命令正在执行，稍后再试'
    : '检测并升级 dsh 本体（git 仓库）。会自动暂存你的本地改动，失败回滚';

  if (next.configError) {
    el.footerLeft.textContent = 'v' + (next.version || '?') + ' · 配置异常：' + next.configError;
    el.footerLeft.className = 'footer-left error';
    el.footerLeft.title = next.configError;
  } else {
    el.footerLeft.textContent = 'v' + (next.version || '?') + ' · 配置: ' + (next.configPath || '—');
    el.footerLeft.className = 'footer-left';
    el.footerLeft.title = next.configPath || '';
  }

  fillConfig(config);
  renderUptime();

  const stateIcon = busy ? '… ' : foreign ? '⚠ ' : running ? '● ' : '○ ';
  document.title = stateIcon + 'DSH 桌面控制台';
}

// 行分级：真正的报错才红，警告黄，已知无害的 PowerShell 噪音压暗并标注。
const DETAIL_LINE = /^(\s*\+|\s*所在位置|\s*At line:|\s*在 .*字符:|\s+at\s+\S)/;
const HARMLESS_LINE = /(没有找到进程|正由另一进程使用|FileOpenFailure|NativeCommandError)/;
const ERROR_LINE = /(\bERROR\b|\bError(?:s)?:|\bFATAL\b|错误|失败|异常|Exception|EADDRINUSE|EACCES|ENOENT|Traceback)/;
const WARN_LINE = /(Warning|WARN|警告|deprecated|已过期)/;

function lineClass(entry) {
  const text = String(entry.text || '');
  if (DETAIL_LINE.test(text)) return 'line detail';
  if (HARMLESS_LINE.test(text)) return 'line harmless';
  if (ERROR_LINE.test(text)) return 'line error';
  if (WARN_LINE.test(text)) return 'line warn';
  const base = entry.stream || 'system';
  return 'line ' + (base === 'stderr' ? 'info' : base);
}

function maskToken(text) {
  return String(text).replace(/(token=)[A-Za-z0-9_-]+/gi, '$1***');
}

function matchesFilter(text) {
  return !filterTerm || String(text).toLowerCase().includes(filterTerm);
}

function renderLine(entry) {
  const text = maskToken(entry.text || '');
  const display = (showTime ? '[' + formatClock(entry.t) + '] ' : '') + text;
  const line = document.createElement('div');
  line.className = lineClass(entry);
  if (line.classList.contains('harmless')) {
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = '无害';
    line.appendChild(tag);
  }
  line.appendChild(document.createTextNode(display));
  // 预先存一份小写文本，筛选时只切 hidden，不再重建 DOM。
  line.dataset.q = display.toLowerCase();
  line.hidden = !matchesFilter(display);
  return line;
}

function isNearBottom() {
  return el.log.scrollHeight - el.log.scrollTop - el.log.clientHeight < 48;
}

function updateCount() {
  const total = logEntries.length;
  if (!filterTerm) {
    el.logCount.textContent = total + ' 行';
    el.logCount.title = '';
    return;
  }
  let visible = 0;
  for (const child of el.log.children) {
    if (!child.hidden) visible += 1;
  }
  el.logCount.textContent = visible + ' / ' + total + ' 行';
  el.logCount.title = '筛选后可见 ' + visible + ' 行，共 ' + total + ' 行';
}

// 筛选只切换 hidden，避免每次输入都重建几千个节点。
function applyFilter() {
  for (const child of el.log.children) {
    child.hidden = filterTerm ? !String(child.dataset.q || '').includes(filterTerm) : false;
  }
  updateCount();
}

function renderAll() {
  const fragment = document.createDocumentFragment();
  for (const entry of logEntries) fragment.appendChild(renderLine(entry));
  el.log.replaceChildren(fragment);
  if (el.followToggle.checked) el.log.scrollTop = el.log.scrollHeight;
  updateCount();
}

function appendLogs(batch) {
  if (!batch || !batch.length) return;
  const stick = el.followToggle.checked && isNearBottom();
  const fragment = document.createDocumentFragment();
  const added = [];
  for (const entry of batch) {
    if (entry.seq) {
      if (entry.seq <= lastSeq) continue;
      lastSeq = entry.seq;
    }
    fragment.appendChild(renderLine(entry));
    added.push(entry);
  }
  if (!added.length) return;

  el.log.appendChild(fragment);
  logEntries.push(...added);
  const overflow = logEntries.length - MAX_LINES;
  if (overflow > 0) {
    logEntries.splice(0, overflow);
    for (let i = 0; i < overflow; i += 1) {
      if (el.log.firstElementChild) el.log.removeChild(el.log.firstElementChild);
    }
  }
  if (stick) el.log.scrollTop = el.log.scrollHeight;
  updateCount();
}

function flashHint(text, kind = 'success') {
  el.hint.textContent = text;
  el.hint.className = 'hint ' + kind;
  if (hintTimer) clearTimeout(hintTimer);
  hintTimer = setTimeout(() => {
    el.hint.textContent = '';
    el.hint.className = 'hint';
  }, kind === 'error' ? 4200 : 2800);
}

async function callAction(fn) {
  try {
    const result = await fn();
    if (result && result.ok === false && result.message) {
      flashHint(result.message, 'error');
    }
    return result;
  } catch (err) {
    flashHint('操作失败：' + err.message, 'error');
    return null;
  }
}

el.startBtn.addEventListener('click', () => callAction(() => api.start()));
el.stopBtn.addEventListener('click', () => callAction(() => api.stop()));
el.restartBtn.addEventListener('click', () => callAction(() => api.restart()));

el.cancelBtn.addEventListener('click', async () => {
  const label = snapshot && snapshot.busy ? (BUSY_LABELS[snapshot.busy] || '当前') : '当前';
  if (!window.confirm('终止' + label + '命令？可能留下半完成状态。')) return;
  const result = await callAction(() => api.cancel());
  if (result && result.ok !== false) flashHint(result.message || '已请求终止');
});

el.openWebBtn.addEventListener('click', async () => {
  try {
    const result = await api.openWeb();
    if (!result || result.ok === false) {
      flashHint((result && result.message) || '打开失败', 'error');
      return;
    }
    if (result.token) flashHint('已在浏览器打开（地址含 token）');
    else flashHint('已打开，但日志里没有 token，页面可能返回 401', 'warn');
  } catch (err) {
    flashHint('打开失败：' + err.message, 'error');
  }
});

el.copyWebBtn.addEventListener('click', async () => {
  try {
    const result = await api.copyWeb();
    if (!result || result.ok === false) {
      flashHint((result && result.message) || '复制失败', 'error');
      return;
    }
    if (result.token) flashHint('已复制带 token 的访问地址');
    else flashHint('已复制访问地址（未找到 token，可能需要登录）', 'warn');
  } catch (err) {
    flashHint('复制失败：' + err.message, 'error');
  }
});

el.checkUpdateBtn.addEventListener('click', async () => {
  const label = el.checkUpdateBtn.textContent;
  el.checkUpdateBtn.disabled = true;
  el.checkUpdateBtn.textContent = '检测中…';
  try {
    const result = await api.checkUpdate();
    if (!result || result.ok === false) {
      flashHint((result && result.message) || '检测更新失败', 'error');
      return;
    }
    if (!result.hasUpdate) {
      flashHint(result.message || '已是最新版本 v' + result.current);
      return;
    }
    if (!result.hasDownload) {
      flashHint('发现 v' + result.latest + '，但清单没有 downloadUrl', 'warn');
      return;
    }
    const notes = result.notes ? '\n\n' + String(result.notes).slice(0, 800) : '';
    const canInstall = Boolean(result.canInstall);
    const proceed = window.confirm(
      '发现新版本 v' + result.latest + '（当前 v' + result.current + '）。' +
        notes +
        '\n\n' +
        (canInstall
          ? '现在下载并安装？安装包会先校验 SHA-256，然后控制台退出、静默安装并自动重新打开。'
          : '是否现在打开下载页面？')
    );
    if (!proceed) {
      flashHint('已暂不更新', 'warn');
      return;
    }
    if (canInstall) {
      flashHint('正在下载 v' + result.latest + '…');
      const installed = await api.installUpdate();
      if (!installed || installed.ok === false) {
        flashHint((installed && installed.message) || '安装更新失败', 'error');
        return;
      }
      flashHint(installed.message || '已开始安装');
      return;
    }
    const opened = await api.openUpdate();
    if (!opened || opened.ok === false) {
      flashHint((opened && opened.message) || '打开下载页面失败', 'error');
      return;
    }
    flashHint(opened.message || '已打开下载地址');
  } catch (err) {
    flashHint('检测更新失败：' + err.message, 'error');
  } finally {
    el.checkUpdateBtn.textContent = label;
    if (snapshot) render(snapshot);
  }
});

el.dshUpdateBtn.addEventListener('click', async () => {
  const label = el.dshUpdateBtn.textContent;
  el.dshUpdateBtn.disabled = true;
  el.dshUpdateBtn.textContent = '检测中…';
  try {
    const result = await api.checkDshUpdate();
    if (!result || result.ok === false) {
      flashHint((result && result.message) || '检测 dsh 版本失败', 'error');
      return;
    }
    const local = result.local || {};
    if (!result.hasUpdate) {
      flashHint(result.message || 'dsh 已是最新版本 v' + result.current);
      return;
    }

    const dirty = Number(local.dirtyTracked) || 0;
    const lines = [
      '发现 dsh 新版本 v' + result.latest + '（当前 v' + result.current + '）。',
      '',
      '仓库：' + (local.repoDir || ''),
      '当前提交：' + (local.shortSha || '?') + (local.detached ? '（detached HEAD）' : ''),
      dirty
        ? '本地有 ' + dirty + ' 个文件未提交：会先 stash 暂存，更新后自动重新应用'
        : '工作区干净，无需暂存',
      '',
      '流程：git fetch → checkout ' + result.tag + ' → pnpm install。',
      '任一步失败都会自动回滚到当前提交，本地改动不会丢。',
      '',
      '更新完成后需要点「重启」才生效（launcher 会自动重建前端产物，首次启动较慢）。',
      '',
      '现在开始更新？'
    ];
    if (!window.confirm(lines.join('\n'))) {
      flashHint('已取消 dsh 更新', 'warn');
      return;
    }

    el.dshUpdateBtn.textContent = '更新中…';
    const applied = await api.applyDshUpdate(result.latest);
    if (!applied || applied.ok === false) {
      flashHint((applied && applied.message) || 'dsh 更新失败', 'error');
      return;
    }
    flashHint(applied.message || 'dsh 已更新', applied.stashKept ? 'warn' : 'success');
  } catch (err) {
    flashHint('dsh 更新失败：' + err.message, 'error');
  } finally {
    el.dshUpdateBtn.textContent = label;
    if (snapshot) render(snapshot);
  }
});

el.clearBtn.addEventListener('click', async () => {
  try {
    await api.clearLogs();
    logEntries.length = 0;
    el.log.textContent = '';
    updateCount();
    flashHint('日志已清空');
  } catch (err) {
    flashHint('清空失败：' + err.message, 'error');
  }
});

el.exportBtn.addEventListener('click', async () => {
  try {
    const result = await api.exportLogs();
    if (!result || result.ok === false) {
      if (result && result.message === '已取消') return;
      flashHint((result && result.message) || '导出失败', 'error');
      return;
    }
    flashHint('已导出到 ' + result.path);
  } catch (err) {
    flashHint('导出失败：' + err.message, 'error');
  }
});

el.pickCwdBtn.addEventListener('click', async () => {
  try {
    const dir = await api.pickCwd();
    if (dir) el.cwdInput.value = dir;
  } catch (err) {
    flashHint('选择目录失败：' + err.message, 'error');
  }
});

el.saveBtn.addEventListener('click', async () => {
  const payload = {
    startCommand: el.startInput.value.trim(),
    stopCommand: el.stopInput.value.trim(),
    restartCommand: el.restartInput.value.trim(),
    cwd: el.cwdInput.value.trim(),
    webUrl: el.webUrlInput.value.trim(),
    updateFeed: el.updateFeedInput.value.trim(),
    dshRepo: el.dshRepoInput.value.trim(),
    gitProxy: el.gitProxyInput.value.trim(),
    logFiles: el.logsInput.value
      .split(/[,，;；]/)
      .map((item) => item.trim())
      .filter(Boolean)
  };
  try {
    const saved = await api.saveConfig(payload);
    if (!saved || saved.ok === false) {
      flashHint((saved && saved.message) || '保存失败', 'error');
      return;
    }
    configFilled = false;
    fillConfig(saved.config || {});
    flashHint('已保存到 ' + (saved.configPath || '配置文件'));
  } catch (err) {
    flashHint('保存失败：' + err.message, 'error');
  }
});

let filterTimer = null;
el.filterInput.addEventListener('input', () => {
  if (filterTimer) clearTimeout(filterTimer);
  filterTimer = setTimeout(() => {
    filterTerm = el.filterInput.value.trim().toLowerCase();
    applyFilter();
  }, 120);
});

el.timeToggle.addEventListener('change', () => {
  showTime = el.timeToggle.checked;
  renderAll();
});

// 常用操作给键盘留口子：不用鼠标也能筛日志、清空、导出。
document.addEventListener('keydown', (event) => {
  if (!event.ctrlKey || event.altKey || event.metaKey) {
    if (event.key === 'Escape' && document.activeElement === el.filterInput) {
      el.filterInput.value = '';
      filterTerm = '';
      applyFilter();
    }
    return;
  }
  const key = event.key.toLowerCase();
  if (key === 'f') {
    event.preventDefault();
    el.filterInput.focus();
    el.filterInput.select();
  } else if (key === 'l') {
    event.preventDefault();
    el.clearBtn.click();
  } else if (key === 'e') {
    event.preventDefault();
    el.exportBtn.click();
  }
});

api.onState(render);
api.onLog(appendLogs);

setInterval(renderUptime, 1000);

(async () => {
  try {
    const [first, logs] = await Promise.all([api.getState(), api.getLogs()]);
    render(first);
    appendLogs(logs);
  } catch (err) {
    flashHint('初始化失败：' + err.message, 'error');
  }
})();
