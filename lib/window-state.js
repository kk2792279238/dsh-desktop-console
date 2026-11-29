'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { screen } = require('electron');

const MIN_WIDTH = 860;
const MIN_HEIGHT = 560;

function statePath(app) {
  try {
    return path.join(app.getPath('userData'), 'window-state.json');
  } catch (err) {
    return null;
  }
}

function isVisible(bounds) {
  try {
    const displays = screen.getAllDisplays();
    return displays.some((display) => {
      const area = display.workArea;
      const overlapX = Math.max(0, Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x));
      const overlapY = Math.max(0, Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y));
      return overlapX >= 120 && overlapY >= 80;
    });
  } catch (err) {
    return false;
  }
}

// 记住窗口尺寸/位置；换显示器或分辨率变化时把窗口拉回可见区域，避免“打开后看不见”。
function loadWindowState(app, defaults) {
  const base = { width: defaults.width, height: defaults.height, maximized: false };
  const file = statePath(app);
  if (!file) return base;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return base;
  }
  if (!raw || typeof raw !== 'object') return base;

  const width = Number(raw.width);
  const height = Number(raw.height);
  if (Number.isFinite(width) && width >= MIN_WIDTH) base.width = Math.round(width);
  if (Number.isFinite(height) && height >= MIN_HEIGHT) base.height = Math.round(height);

  const x = Number(raw.x);
  const y = Number(raw.y);
  if (Number.isFinite(x) && Number.isFinite(y)) {
    const candidate = { x: Math.round(x), y: Math.round(y), width: base.width, height: base.height };
    if (isVisible(candidate)) {
      base.x = candidate.x;
      base.y = candidate.y;
    }
  }
  base.maximized = Boolean(raw.maximized);
  return base;
}

function trackWindowState(app, win) {
  const file = statePath(app);
  if (!file) return;
  let timer = null;

  const save = () => {
    try {
      const bounds = win.getNormalBounds ? win.getNormalBounds() : win.getBounds();
      const payload = {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        maximized: win.isMaximized()
      };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    } catch (err) {
      /* 状态保存失败不影响使用 */
    }
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(save, 400);
  };

  win.on('resize', schedule);
  win.on('move', schedule);
  win.on('maximize', schedule);
  win.on('unmaximize', schedule);
  win.on('close', () => {
    if (timer) clearTimeout(timer);
    if (!win.isDestroyed() && !win.isMinimized()) save();
  });
}

module.exports = { MIN_WIDTH, MIN_HEIGHT, loadWindowState, trackWindowState };
