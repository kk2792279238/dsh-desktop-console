// 受控验证 dsh 更新链路：造一个本地 bare 上游 + 克隆仓库，模拟真实场景。
// 用法：node scripts/verify-dsh-update.mjs（只动系统临时目录，不碰真实 dsh 仓库）
//   第一轮 0.1.0 → 0.2.0（依赖可安装）→ 应成功，且本地改动自动恢复
//   第二轮 0.2.0 → 0.3.0（故意缺 lockfile）→ 应失败并回滚，本地改动不丢
// 全程只动临时目录，不碰用户真实的 dsh 仓库。
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const PORT = Number(process.env.DSH_FLOW_CDP_PORT || 9340);
const APP_DIR = path.resolve(import.meta.dirname, '..');
const ELECTRON = path.join(APP_DIR, 'node_modules/electron/dist/electron.exe');
const USER_DATA = path.join(os.tmpdir(), 'dsh-flow-' + process.pid);
const TEST_CONFIG = path.join(USER_DATA, 'config.json');
const ROOT = path.join(os.tmpdir(), 'dsh-flow-repo-' + Date.now());
const BARE = path.join(ROOT, 'upstream.git');
const REPO = path.join(ROOT, 'repo');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 用 pnpm 自己生成的 lockfile：手写的容易触发格式规范化，会让「install 是否改动工作区」的断言失真。
function makeLockfile() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-'));
  fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'fake-dsh', version: '0.1.0', private: true }));
  execFileSync('pnpm install --lockfile-only', { cwd: tmp, stdio: 'ignore', shell: true });
  const text = fs.readFileSync(path.join(tmp, 'pnpm-lock.yaml'), 'utf8');
  fs.rmSync(tmp, { recursive: true, force: true });
  return text;
}

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t'
    }
  }).trim();
}

function writeVersion(version) {
  fs.writeFileSync(
    path.join(REPO, 'packages/boot/app-boot/package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-app-boot', version }, null, 2)
  );
  fs.writeFileSync(
    path.join(REPO, 'package.json'),
    JSON.stringify({ name: 'fake-dsh', version, private: true }, null, 2)
  );
  fs.writeFileSync(path.join(REPO, 'README.md'), '# fake dsh ' + version + '\n');
}

function setupRepo() {
  fs.mkdirSync(ROOT, { recursive: true });
  git(['init', '--bare', '-q', BARE]);
  git(['symbolic-ref', 'HEAD', 'refs/heads/master'], BARE);
  git(['clone', '-q', BARE, REPO]);
  fs.mkdirSync(path.join(REPO, 'packages/boot/app-boot'), { recursive: true });

  // 0.1.0：基线（local-note.txt 用来承载「用户自己的改动」）
  writeVersion('0.1.0');
  fs.writeFileSync(path.join(REPO, 'pnpm-lock.yaml'), makeLockfile());
  fs.writeFileSync(path.join(REPO, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(REPO, 'local-note.txt'), 'base\n');
  git(['add', '-A'], REPO);
  git(['commit', '-q', '-m', 'init 0.1.0'], REPO);
  git(['push', '-q', '-u', 'origin', 'master'], REPO);

  // 0.2.0：正常发布，依赖可安装
  writeVersion('0.2.0');
  git(['add', '-A'], REPO);
  git(['commit', '-q', '-m', 'release 0.2.0'], REPO);
  git(['tag', '-a', 'dsh-v0.2.0', '-m', 'dsh-v0.2.0'], REPO);
  git(['push', '-q', 'origin', 'master', 'dsh-v0.2.0'], REPO);

  // 本地回到 0.1.0，并带一处未提交改动
  git(['reset', '-q', '--hard', 'HEAD~1'], REPO);
  fs.writeFileSync(path.join(REPO, 'local-note.txt'), 'user customization\n');
  return git(['rev-parse', 'HEAD'], REPO);
}

// 第二轮用的坏版本：package.json 声明依赖但 lockfile 没更新，
// pnpm install --frozen-lockfile 必定报 OUTDATED_LOCKFILE（本地就能判定，不需联网）。
function publishBrokenVersion() {
  // 此刻仓库停在 detached at dsh-v0.2.0 且带未提交改动：
  // 先 stash 保护改动，造完标签再把 HEAD 复位，否则本地会被顺手带到 0.3.0。
  const base = git(['rev-parse', 'HEAD'], REPO);
  git(['stash', 'push', '-q', '-m', 'verify-temp'], REPO);
  writeVersion('0.3.0');
  fs.writeFileSync(
    path.join(REPO, 'package.json'),
    JSON.stringify({ name: 'fake-dsh', version: '0.3.0', private: true, dependencies: { 'left-pad': '1.3.0' } }, null, 2)
  );
  git(['add', '-A'], REPO);
  git(['commit', '-q', '-m', 'release 0.3.0 (lockfile outdated)'], REPO);
  git(['tag', '-a', 'dsh-v0.3.0', '-m', 'dsh-v0.3.0'], REPO);
  // 只推 tag：检测只读 tags，checkout 也只需要 tag。
  git(['push', '-q', 'origin', 'dsh-v0.3.0'], REPO);
  git(['reset', '-q', '--hard', base], REPO);
  git(['stash', 'pop', '-q'], REPO);
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let id = 0;
    ws.addEventListener('open', () =>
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
            }, 180000);
          });
        },
        close() {
          try {
            ws.close();
          } catch (err) {
            /* 忽略 */
          }
        }
      })
    );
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

async function waitForPage(deadline) {
  while (Date.now() < deadline) {
    try {
      const list = await getJson('http://127.0.0.1:' + PORT + '/json/list');
      const page = list.find((t) => t.type === 'page' && /index\.html/.test(t.url));
      if (page && page.webSocketDebuggerUrl) return page;
    } catch (err) {
      /* 继续等 */
    }
    await sleep(300);
  }
  throw new Error('等待渲染进程超时');
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (detail ? ' → ' + detail : ''));
}

function state() {
  return {
    head: git(['rev-parse', 'HEAD'], REPO),
    version: JSON.parse(fs.readFileSync(path.join(REPO, 'packages/boot/app-boot/package.json'), 'utf8')).version,
    note: fs.readFileSync(path.join(REPO, 'local-note.txt'), 'utf8').trim(),
    stash: git(['stash', 'list'], REPO),
    status: git(['status', '--porcelain'], REPO).trim()
  };
}

async function main() {
  const startSha = setupRepo();
  console.log('假仓库：' + REPO);
  console.log('起始：' + startSha.slice(0, 7) + ' v0.1.0 + local-note.txt 未提交改动\n');

  const env = { ...process.env, DSH_TEST_CONFIG_PATH: TEST_CONFIG };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(ELECTRON, ['.', '--remote-debugging-port=' + PORT, '--user-data-dir=' + USER_DATA], {
    cwd: APP_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env
  });

  let ws = null;
  try {
    const page = await waitForPage(Date.now() + 45000);
    ws = await connect(page.webSocketDebuggerUrl);
    await ws.send('Runtime.enable');
    const evaluate = async (expression) => {
      const result = await ws.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error('页面异常：' + JSON.stringify(result.exceptionDetails.exception));
      return result.result.value;
    };
    await sleep(1200);

    const saved = await evaluate(`window.consoleApi.saveConfig({
      startCommand: 'node -e "console.log(1)"',
      dshRepo: ${JSON.stringify(REPO)}
    })`);
    check(
      '配置写入隔离的 dshRepo',
      Boolean(saved && saved.ok && saved.configPath === TEST_CONFIG),
      saved && (saved.message || saved.configPath)
    );

    // ── 第一轮：成功更新 ──
    console.log('\n[第一轮] 0.1.0 → 0.2.0');
    const checked = await evaluate(`window.consoleApi.checkDshUpdate()`);
    check('检测到 0.2.0 且有 1 个本地改动',
      checked && checked.hasUpdate && checked.latest === '0.2.0' && checked.local.dirtyTracked === 1,
      checked && checked.current + ' → ' + checked.latest);

    const applied = await evaluate(`window.consoleApi.applyDshUpdate('0.2.0')`);
    check('更新成功', applied && applied.ok === true, applied && applied.message);
    check('返回的新版本号正确', applied && applied.version === '0.2.0', applied && applied.version);

    const after = state();
    check('仓库已切到 0.2.0', after.version === '0.2.0', after.version);
    check('本地改动已自动恢复', after.note === 'user customization', JSON.stringify(after.note));
    check('没有残留 stash', after.stash === '', after.stash || '(空)');
    check('工作区只剩那处改动', after.status.split(/\r?\n/).filter(Boolean).length === 1, JSON.stringify(after.status));

    // ── 第二轮：失败回滚 ──
    console.log('\n[第二轮] 0.2.0 → 0.3.0（lockfile 未同步，安装必失败）');
    publishBrokenVersion();
    const shaBefore = git(['rev-parse', 'HEAD'], REPO);
    fs.writeFileSync(path.join(REPO, 'local-note.txt'), 'second customization\n');

    const checked2 = await evaluate(`window.consoleApi.checkDshUpdate()`);
    check('检测到 0.3.0', checked2 && checked2.hasUpdate && checked2.latest === '0.3.0', checked2 && checked2.latest);

    const applied2 = await evaluate(`window.consoleApi.applyDshUpdate('0.3.0')`);
    check('安装失败时返回失败', applied2 && applied2.ok === false, applied2 && applied2.message);

    const rolled = state();
    check('HEAD 回滚到 0.2.0', rolled.head === shaBefore, rolled.head.slice(0, 7));
    check('回滚后版本仍是 0.2.0', rolled.version === '0.2.0', rolled.version);
    check('第二轮改动也已恢复', rolled.note === 'second customization', JSON.stringify(rolled.note));
    check('回滚后没有残留 stash', rolled.stash === '', rolled.stash || '(空)');
  } finally {
    try {
      ws && ws.close();
    } catch (err) {
      /* 忽略 */
    }
    child.kill();
    await sleep(800);
    for (const target of [ROOT, USER_DATA]) {
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch (err) {
        /* 清理失败不影响结论 */
      }
    }
  }

  const failed = results.filter((r) => !r.ok);
  console.log('\n结果：' + (results.length - failed.length) + '/' + results.length + ' 通过');
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error('验证脚本异常：' + err.message);
  process.exit(1);
});
