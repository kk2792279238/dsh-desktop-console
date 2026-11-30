'use strict';

// 开机自启只依赖系统登录项（Windows 的 HKCU\...\Run），不再往 config.json 里存一份，
// 避免「配置文件说开着、注册表其实被清理掉了」这种两套真相长期分叉。
const LAUNCH_ARG = '--autostart';

function loginItemOptions(execPath, enabled) {
  return {
    openAtLogin: Boolean(enabled),
    // 显式带上 exe 路径与参数：Electron 在 Windows 上靠 (path, args) 匹配已有登录项，
    // 不传参数会导致读回来的状态永远是 false。
    path: execPath,
    args: [LAUNCH_ARG]
  };
}

function normalizeStatus(info, supported) {
  const enabled = Boolean(info && info.openAtLogin);
  return {
    supported: Boolean(supported),
    enabled,
    // 登录项存在但指向的可执行文件已不存在（重装到别的目录）时，系统其实不会启动任何东西。
    broken: enabled && info && info.executableWillLaunchAtLogin === false,
    launchArg: LAUNCH_ARG
  };
}

function isSupported(app) {
  // 开发态运行的是 node_modules 里的 electron.exe，写进登录项只会在开机时弹一个空壳，
  // 所以只在打包后允许开关。
  return Boolean(app && app.isPackaged && process.platform === 'win32');
}

function read(app) {
  const supported = isSupported(app);
  if (!supported) {
    return { supported: false, enabled: false, broken: false, launchArg: LAUNCH_ARG };
  }
  try {
    const info = app.getLoginItemSettings(loginItemOptions(process.execPath, false));
    return normalizeStatus(info, true);
  } catch (err) {
    return {
      supported: true,
      enabled: false,
      broken: false,
      launchArg: LAUNCH_ARG,
      error: err.message
    };
  }
}

function apply(app, enabled) {
  if (!isSupported(app)) {
    return { ok: false, supported: false, enabled: false, message: '仅打包安装后的版本支持开机自启。' };
  }
  const want = Boolean(enabled);
  try {
    app.setLoginItemSettings(loginItemOptions(process.execPath, want));
  } catch (err) {
    return { ok: false, supported: true, enabled: read(app).enabled, message: '写入登录项失败：' + err.message };
  }
  const after = read(app);
  if (after.error) {
    return { ok: false, supported: true, enabled: false, message: '读取登录项失败：' + after.error };
  }
  if (after.enabled !== want) {
    return {
      ok: false,
      supported: true,
      enabled: after.enabled,
      message: want
        ? '系统没有接受自启设置，可能被组策略或安全软件拦截。'
        : '登录项未能移除，可能被组策略或安全软件锁定。'
    };
  }
  return { ok: true, supported: true, enabled: after.enabled };
}

module.exports = { LAUNCH_ARG, loginItemOptions, normalizeStatus, isSupported, read, apply };
