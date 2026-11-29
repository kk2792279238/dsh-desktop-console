'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { safeString, isLoopbackHost, parseVersion, compareVersions, sanitizeMessage } = require('./util');

const UPDATE_MANIFEST_MAX = 256 * 1024;

function isRemoteFeed(feed) {
  return /^https?:\/\//i.test(String(feed || ''));
}

// 远程清单只允许指向 https 目标（本机回环可用 http），杜绝清单把用户引到任意站点。
function assertRemoteTarget(value) {
  let url;
  try {
    url = new URL(String(value));
  } catch (err) {
    throw new Error('下载地址不是合法 URL。');
  }
  if (url.protocol === 'https:') return url.toString();
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url.toString();
  throw new Error('远程清单的下载地址必须是 https 链接（本机回环地址可用 http）。');
}

function resolveUpdateTarget(raw, feed, sourceKind) {
  const value = safeString(raw).trim();
  if (!value) return null;
  if (sourceKind === 'url') {
    if (/^file:\/\//i.test(value) || path.isAbsolute(value)) {
      throw new Error('远程清单不能指向本地文件，请改用 https 下载地址。');
    }
    if (/^https?:\/\//i.test(value)) return { kind: 'url', value: assertRemoteTarget(value) };
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      throw new Error('下载地址只支持 http/https 链接或本地文件路径。');
    }
    let resolved;
    try {
      resolved = new URL(value, feed);
    } catch (err) {
      throw new Error('下载地址不是合法 URL。');
    }
    return { kind: 'url', value: assertRemoteTarget(resolved.toString()) };
  }

  if (/^https?:\/\//i.test(value)) return { kind: 'url', value };
  if (/^file:\/\//i.test(value)) return { kind: 'file', value: fileURLToPath(value) };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    throw new Error('下载地址只支持 http/https 链接或本地文件路径。');
  }
  if (path.isAbsolute(value)) return { kind: 'file', value };
  return { kind: 'file', value: path.resolve(path.dirname(feed), value) };
}

async function readUpdateManifest(feed, options) {
  const opts = options || {};
  const maxBytes = opts.maxBytes || UPDATE_MANIFEST_MAX;
  if (!feed) throw new Error('未配置更新源；请在高级设置里填写 update.json 的 URL 或本地路径。');

  if (isRemoteFeed(feed)) {
    if (!/^https:\/\//i.test(feed)) {
      let parsed;
      try {
        parsed = new URL(feed);
      } catch (err) {
        throw new Error('更新源不是合法 URL。');
      }
      if (!isLoopbackHost(parsed.hostname)) {
        throw new Error('更新源必须是 https 链接（本机回环地址可用 http）。');
      }
    }
    let response;
    try {
      response = await fetch(feed, {
        signal: AbortSignal.timeout(8000),
        headers: { 'user-agent': opts.userAgent || 'DSH-Desktop-Console' }
      });
    } catch (err) {
      throw new Error('无法访问更新源：' + err.message);
    }
    if (!response.ok) throw new Error('更新源返回 HTTP ' + response.status);
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > maxBytes) throw new Error('更新清单过大。');
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw new Error('更新清单过大。');
    return { text: buffer.toString('utf8'), feed, sourceKind: 'url' };
  }

  let abs;
  if (/^file:\/\//i.test(feed)) {
    abs = fileURLToPath(feed);
  } else {
    abs = path.isAbsolute(feed) ? feed : path.resolve(path.dirname(opts.configPath || '.'), feed);
  }
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (err) {
    throw new Error('更新源文件不存在或不可访问：' + abs);
  }
  if (!stat.isFile()) throw new Error('更新源不是文件：' + abs);
  if (stat.size > maxBytes) throw new Error('更新清单过大。');
  let text = fs.readFileSync(abs, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return { text, feed: abs, sourceKind: 'file' };
}

async function checkForUpdate(options) {
  const opts = options || {};
  const feed = safeString(opts.feed).trim();
  if (!feed) {
    return { ok: false, message: '未配置更新源；请在高级设置里填写 update.json 的 URL 或本地路径。' };
  }

  try {
    const source = await readUpdateManifest(feed, opts);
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

    const current = safeString(opts.currentVersion);
    const compared = compareVersions(latest, current);
    if (compared === null) throw new Error('无法比较版本号：' + current + ' / ' + latest);

    const hasUpdate = compared > 0;
    const notes = sanitizeMessage(manifest.notes);
    const target = hasUpdate ? resolveUpdateTarget(manifest.downloadUrl, source.feed, source.sourceKind) : null;

    const message = hasUpdate
      ? '发现新版本 v' + latest + '（当前 v' + current + '）'
      : '已是最新版本 v' + current + (compared < 0 ? '（清单为 v' + latest + '）' : '');

    return {
      ok: true,
      current,
      latest,
      hasUpdate,
      notes,
      target,
      hasDownload: Boolean(target),
      message
    };
  } catch (err) {
    return { ok: false, message: '检测更新失败：' + err.message };
  }
}

module.exports = {
  UPDATE_MANIFEST_MAX,
  isRemoteFeed,
  assertRemoteTarget,
  resolveUpdateTarget,
  readUpdateManifest,
  checkForUpdate
};
