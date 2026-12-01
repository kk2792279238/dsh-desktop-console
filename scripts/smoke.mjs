// 启动真实 Electron 进程，通过 CDP 连进渲染进程做端到端冒烟检查：
// 桥接口可用、配置已加载、日志区已渲染、IPC 来源校验没有误伤。
// 用法：node scripts/smoke.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const EXPECTED_VERSION = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')
).version;

const PORT = Number(process.env.SMOKE_CDP_PORT || 9333);
const ELECTRON = path.join('node_modules', 'electron', 'dist', 'electron.exe');
// 设置 SMOKE_EXE 可直接对打包产物做同样的检查（验证安装态路径）。
const PACKAGED_EXE = process.env.SMOKE_EXE || '';
const TIMEOUT_MS = 45000;
// 独立 userData：已安装版本可能正在运行并持有单实例锁，用同一目录会被直接顶掉。
const USER_DATA = path.join(os.tmpdir(), 'dsh-smoke-' + process.pid);
const TEST_CONFIG = path.join(USER_DATA, 'config.json');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

async function waitForPage(deadline) {
  let lastList = [];
  while (Date.now() < deadline) {
    try {
      const list = await getJson('http://127.0.0.1:' + PORT + '/json/list');
      lastList = list;
      const page = list.find((t) => t.type === 'page' && /index\.html/.test(t.url));
      if (page && page.webSocketDebuggerUrl) return page;
    } catch (err) {
      /* 还没起来，继续等 */
    }
    await sleep(300);
  }
  throw new Error('等待渲染进程超时；当前目标：' + JSON.stringify(lastList.map((t) => [t.type, t.url])));
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let id = 0;
    ws.addEventListener('open', () => {
      resolve({
        send(method, params) {
          id += 1;
          const current = id;
          ws.send(JSON.stringify({ id: current, method, params }));
          return new Promise((res, rej) => {
            pending.set(current, { res, rej });
            setTimeout(() => {
              if (pending.has(current)) {
                pending.delete(current);
                rej(new Error(method + ' 超时'));
              }
            }, 15000);
          });
        },
        close() {
          try {
            ws.close();
          } catch (err) {
            /* 忽略 */
          }
        }
      });
    });
    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch (err) {
        return;
      }
      const item = pending.get(msg.id);
      if (!item) return;
      pending.delete(msg.id);
      if (msg.error) item.rej(new Error(msg.error.message || 'CDP 错误'));
      else item.res(msg.result);
    });
    ws.addEventListener('error', () => reject(new Error('CDP 连接失败')));
  });
}

async function main() {
  // 某些终端环境会带 ELECTRON_RUN_AS_NODE=1，那会让 Electron 退化成纯 Node，必须剔掉。
  const env = { ...process.env, DSH_TEST_CONFIG_PATH: TEST_CONFIG };
  delete env.ELECTRON_RUN_AS_NODE;

  const child = spawn(
    PACKAGED_EXE || ELECTRON,
    PACKAGED_EXE
      ? ['--remote-debugging-port=' + PORT, '--user-data-dir=' + USER_DATA]
      : ['.', '--remote-debugging-port=' + PORT, '--user-data-dir=' + USER_DATA],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env
    }
  );

  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });

  const failures = [];
  let ws = null;

  try {
    const page = await waitForPage(Date.now() + TIMEOUT_MS);
    ws = await connect(page.webSocketDebuggerUrl);
    await ws.send('Runtime.enable');

    const evaluate = async (expression) => {
      const result = await ws.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true
      });
      if (result.exceptionDetails) {
        throw new Error('页面执行异常：' + JSON.stringify(result.exceptionDetails.exception));
      }
      return result.result.value;
    };

    // 等首屏状态渲染完成
    await sleep(1500);

    const bridge = await evaluate(`(async () => {
      const state = await window.consoleApi.getState();
      const logs = await window.consoleApi.getLogs();
      return {
        bridgeType: typeof window.consoleApi,
        stateKeys: Object.keys(state || {}),
        version: state && state.version,
        configPath: state && state.configPath,
        running: state && state.running,
        busy: state && state.busy,
        logCount: Array.isArray(logs) ? logs.length : -1,
        domLines: document.querySelectorAll('#log .line').length,
        footer: document.getElementById('footerLeft').textContent,
        status: document.getElementById('statusText').textContent,
        startDisabled: document.getElementById('startBtn').disabled,
        dshBridge: typeof window.consoleApi.checkDshUpdate === 'function' &&
          typeof window.consoleApi.applyDshUpdate === 'function',
        dshButton: Boolean(document.getElementById('dshUpdateBtn')),
        autoStartBridge: typeof window.consoleApi.getAutoStart === 'function' &&
          typeof window.consoleApi.setAutoStart === 'function',
        autoStartSwitch: (() => {
          const btn = document.getElementById('autoStartBtn');
          return Boolean(btn) && btn.getAttribute('role') === 'switch' &&
            typeof btn.getAttribute('aria-checked') === 'string';
        })(),
        autoStartState: document.getElementById('autoStartState') &&
          document.getElementById('autoStartState').textContent,
        configCollapsed: document.getElementById('configPanel').hidden,
        summary: document.getElementById('configSummary').textContent
      };
    })()`);

    // 配置抽屉：默认收起，点「修改」展开，Esc 收起，且收起后状态复位。
    const configPanel = await evaluate(`(async () => {
      const panel = document.getElementById('configPanel');
      const opener = document.getElementById('editConfigBtn');
      const before = panel.hidden;
      opener.click();
      const opened = !panel.hidden && opener.getAttribute('aria-expanded') === 'true';
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const closed = panel.hidden && opener.getAttribute('aria-expanded') === 'false';
      return { before, opened, closed };
    })()`);

    const configSave = await evaluate(`(async () => {
      const state = await window.consoleApi.getState();
      const payload = {
        startCommand: state.config.startCommand || 'node -e "console.log(1)"'
      };
      const saved = await window.consoleApi.saveConfig(payload);
      const after = await window.consoleApi.getState();
      return {
        ok: saved && saved.ok,
        configPath: saved && saved.configPath,
        savedStart: after && after.config && after.config.startCommand
      };
    })()`);

    const guards = await evaluate(`(async () => {
      const before = location.href;
      const evt = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true });
      document.dispatchEvent(evt);
      return { href: before, filterFocused: document.activeElement === document.getElementById('filterInput') };
    })()`);

    if (bridge.bridgeType !== 'object') failures.push('preload 桥未注入');
    if (!bridge.stateKeys || bridge.stateKeys.length === 0) failures.push('getState 返回空（IPC 可能被来源校验拦掉）');
    if (bridge.version !== EXPECTED_VERSION) {
      failures.push('版本号不是 ' + EXPECTED_VERSION + '，实际：' + bridge.version);
    }
    if (!bridge.configPath) failures.push('configPath 为空');
    if (bridge.logCount < 0) failures.push('getLogs 调用失败');
    if (bridge.domLines !== bridge.logCount) {
      failures.push('DOM 日志行数(' + bridge.domLines + ') 与主进程日志数(' + bridge.logCount + ') 不一致');
    }
    if (!configSave.ok) failures.push('saveConfig 调用失败');
    if (!bridge.dshBridge) failures.push('dsh 更新桥接口缺失（checkDshUpdate/applyDshUpdate）');
    if (!bridge.dshButton) failures.push('界面上没有「更新 dsh」入口');
    if (!bridge.autoStartBridge) failures.push('开机自启桥接口缺失（getAutoStart/setAutoStart）');
    if (!bridge.autoStartSwitch) failures.push('界面上没有开机自启开关（role=switch + aria-checked）');
    if (!['开', '关', '不可用', '…'].includes(String(bridge.autoStartState || '').trim())) {
      failures.push('开机自启状态文案异常：' + bridge.autoStartState);
    }
    if (!bridge.configCollapsed) failures.push('配置面板默认应收起');
    if (!bridge.summary || !String(bridge.summary).length) failures.push('配置摘要为空');
    if (!configPanel.before) failures.push('配置面板初始就处于展开状态');
    if (!configPanel.opened) failures.push('点「修改」没有展开配置面板');
    if (!configPanel.closed) failures.push('Esc 没有收起配置面板');
    if (!guards.filterFocused) failures.push('Ctrl+F 快捷键未生效');
    if (!new RegExp('^v' + EXPECTED_VERSION.replace(/\./g, '\\.')).test(bridge.footer)) {
      failures.push('页脚版本显示异常：' + bridge.footer);
    }
    // 源码态和安装态都必须写独立配置，不能污染项目或正式安装目录。
    if (path.normalize(bridge.configPath || '') !== path.normalize(TEST_CONFIG)) {
      failures.push('测试配置未隔离到 userData：' + bridge.configPath);
    }

    const summary = {
      version: bridge.version,
      status: bridge.status,
      running: bridge.running,
      logCount: bridge.logCount,
      domLines: bridge.domLines,
      configPath: bridge.configPath,
      footer: bridge.footer
    };
    console.log('冒烟结果：' + JSON.stringify(summary, null, 2));

    if (failures.length) {
      console.error('失败项：\n- ' + failures.join('\n- '));
      process.exitCode = 1;
    } else {
      console.log('全部检查通过');
    }
    if (stderr.trim()) console.log('进程 stderr：\n' + stderr.trim().slice(0, 800));
  } catch (err) {
    console.error('冒烟测试异常：' + err.message);
    if (stderr.trim()) console.error('进程 stderr：\n' + stderr.trim().slice(0, 800));
    process.exitCode = 1;
  } finally {
    if (ws) ws.close();
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch (err) {
      /* 忽略 */
    }
  }
}

main();
