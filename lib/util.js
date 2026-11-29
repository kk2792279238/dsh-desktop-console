'use strict';

// 纯函数集合：不依赖 electron / 文件系统，便于单元测试。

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

function isLoopbackHost(host) {
  const value = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return value === '127.0.0.1' || value === 'localhost' || value === '::1';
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

function safeHttpUrl(raw) {
  try {
    const target = new URL(String(raw));
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
    return target.toString();
  } catch (err) {
    return null;
  }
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

// 清单里的 notes 会进弹窗，去掉控制字符并限长，避免把终端转义序列塞进对话框。
function sanitizeMessage(raw, maxLength = 2000) {
  const text = String(raw == null ? '' : raw)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\r\n?/g, '\n');
  return text.slice(0, maxLength);
}

module.exports = {
  TOKEN_URL_RE,
  safeString,
  maskToken,
  extractTokenUrl,
  isLoopbackHost,
  parseEndpoint,
  safeHttpUrl,
  parseVersion,
  compareVersions,
  sanitizeMessage
};
