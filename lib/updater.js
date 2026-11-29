'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { safeString, isLoopbackHost, parseVersion, compareVersions, sanitizeMessage } = require('./util');

const UPDATE_MANIFEST_MAX = 256 * 1024;
// 安装包体积上限：超过这个量级基本可以确定不是我们的产物，直接拒收。
const INSTALLER_MAX = 512 * 1024 * 1024;
const GITHUB_FEED_RE = /^github:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;

function isRemoteFeed(feed) {
  return /^https?:\/\//i.test(String(feed || ''));
}

// github:owner/repo —— 直接读 Releases，私有仓库需要令牌。
// 之所以不用 raw.githubusercontent.com 上的清单：私有仓库拿不到，而且多一跳就得再信一个来源。
function parseGithubFeed(feed) {
  const match = GITHUB_FEED_RE.exec(safeString(feed).trim());
  if (!match) return null;
  return { owner: match[1], repo: match[2], slug: match[1] + '/' + match[2] };
}

function normalizeSha256(value) {
  const text = safeString(value).trim().replace(/^sha256:/i, '');
  return SHA256_RE.test(text) ? text.toLowerCase() : null;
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

/* ---------- GitHub Releases ---------- */

// 资产命名不固定时按「安装包优先」排序，避免把 blockmap / 符号文件当成安装包。
function pickReleaseAsset(assets) {
  const list = (Array.isArray(assets) ? assets : []).filter(
    (asset) => asset && typeof asset.name === 'string' && /\.exe$/i.test(asset.name) && asset.state !== 'starter'
  );
  if (!list.length) return null;
  const score = (name) => {
    if (/setup|install/i.test(name)) return 3;
    if (/x64|win/i.test(name)) return 2;
    return 1;
  };
  return list.slice().sort((a, b) => score(b.name) - score(a.name))[0];
}

function assetToTarget(asset) {
  if (!asset) return null;
  const url = safeString(asset.browser_download_url).trim();
  if (!url) return null;
  const target = { kind: 'url', value: assertRemoteTarget(url), assetName: asset.name };
  const size = Number(asset.size);
  if (Number.isFinite(size) && size > 0) target.size = size;
  // GitHub 新版 API 会返回 sha256 digest；没有它就不允许自动安装。
  const digest = normalizeSha256(asset.digest);
  if (digest) target.sha256 = digest;
  return target;
}

async function fetchLatestRelease(options) {
  const opts = options || {};
  const repo = opts.repo;
  if (!repo || !repo.slug) throw new Error('GitHub 更新源格式应为 github:owner/repo。');

  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': opts.userAgent || 'DSH-Desktop-Console'
  };
  if (opts.token) headers.authorization = 'Bearer ' + opts.token;

  let response;
  try {
    response = await fetch('https://api.github.com/repos/' + repo.slug + '/releases/latest', {
      headers,
      signal: AbortSignal.timeout(12000)
    });
  } catch (err) {
    throw new Error('无法访问 GitHub：' + err.message);
  }
  if (response.status === 404) {
    throw new Error(
      opts.token
        ? '仓库或 Release 不存在（检查更新源拼写与令牌权限）'
        : '仓库可能为私有：请在「高级设置」里配置 GitHub 令牌（见 README），或改用 update.json 地址'
    );
  }
  if (response.status === 401) throw new Error('GitHub 令牌无效或已过期');
  if (response.status === 403) {
    const remaining = response.headers.get('x-ratelimit-remaining');
    throw new Error(remaining === '0' ? 'GitHub API 调用次数已用尽，请稍后再试' : 'GitHub 拒绝访问（403）');
  }
  if (!response.ok) throw new Error('GitHub API 返回 HTTP ' + response.status);

  let release;
  try {
    release = await response.json();
  } catch (err) {
    throw new Error('GitHub 返回的不是合法 JSON');
  }
  if (!release || typeof release !== 'object') throw new Error('GitHub 返回内容为空');

  const tag = safeString(release.tag_name || release.name).trim();
  return {
    version: tag.replace(/^v/i, ''),
    tag,
    notes: sanitizeMessage(release.body),
    htmlUrl: safeString(release.html_url),
    prerelease: Boolean(release.prerelease),
    asset: pickReleaseAsset(release.assets)
  };
}

/* ---------- 检查更新 ---------- */

function buildResult(fields) {
  const { current, latest, compared, notes, target, message } = fields;
  const hasUpdate = compared > 0;
  return {
    ok: true,
    current,
    latest,
    hasUpdate,
    notes,
    target: hasUpdate ? target : null,
    hasDownload: Boolean(hasUpdate && target),
    // 只有带 sha256 的安装包才允许应用内自动安装
    canInstall: Boolean(hasUpdate && target && target.sha256),
    message
  };
}

function compareOrThrow(latest, current) {
  const compared = compareVersions(latest, current);
  if (compared === null) throw new Error('无法比较版本号：' + current + ' / ' + latest);
  return compared;
}

function latestMessage(current, latest, compared) {
  return compared > 0
    ? '发现新版本 v' + latest + '（当前 v' + current + '）'
    : '已是最新版本 v' + current + (compared < 0 ? '（清单为 v' + latest + '）' : '');
}

async function checkGithubUpdate(opts, repo) {
  const release = await fetchLatestRelease({
    repo,
    token: opts.token,
    userAgent: opts.userAgent
  });
  const latest = release.version;
  if (!latest || !parseVersion(latest)) throw new Error('Release 的 tag 不是合法版本号：' + latest);

  const current = safeString(opts.currentVersion);
  const compared = compareOrThrow(latest, current);
  const target = release.asset ? assetToTarget(release.asset) : null;
  return buildResult({
    current,
    latest,
    compared,
    notes: release.notes,
    target,
    message: latestMessage(current, latest, compared) + (release.prerelease ? '（预发布）' : '')
  });
}

async function checkForUpdate(options) {
  const opts = options || {};
  const feed = safeString(opts.feed).trim();
  if (!feed) {
    return { ok: false, message: '未配置更新源；请在高级设置里填写 update.json 的 URL 或本地路径。' };
  }

  try {
    const repo = parseGithubFeed(feed);
    if (repo) return await checkGithubUpdate(opts, repo);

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
    const compared = compareOrThrow(latest, current);

    const notes = sanitizeMessage(manifest.notes);
    const target = resolveUpdateTarget(manifest.downloadUrl, source.feed, source.sourceKind);
    if (target) {
      const digest = normalizeSha256(manifest.sha256);
      if (digest) target.sha256 = digest;
      const size = Number(manifest.size);
      if (Number.isFinite(size) && size > 0 && size <= INSTALLER_MAX) target.size = size;
    }

    return buildResult({
      current,
      latest,
      compared,
      notes,
      target,
      message: latestMessage(current, latest, compared)
    });
  } catch (err) {
    return { ok: false, message: '检测更新失败：' + err.message };
  }
}

module.exports = {
  UPDATE_MANIFEST_MAX,
  INSTALLER_MAX,
  isRemoteFeed,
  parseGithubFeed,
  normalizeSha256,
  pickReleaseAsset,
  assertRemoteTarget,
  resolveUpdateTarget,
  readUpdateManifest,
  fetchLatestRelease,
  checkForUpdate
};
