'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, execFile } = require('node:child_process');

const dsh = require('../lib/dsh-update');

test('parseDshTag 只接受 dsh-v 前缀的合法版本', () => {
  assert.deepEqual(dsh.parseDshTag('refs/tags/dsh-v0.2.3-alpha.3'), {
    tag: 'dsh-v0.2.3-alpha.3',
    version: '0.2.3-alpha.3'
  });
  assert.equal(dsh.parseDshTag('dsh-v0.2.3').version, '0.2.3');
  assert.equal(dsh.parseDshTag('refs/tags/v0.2.3'), null, '缺 dsh- 前缀');
  assert.equal(dsh.parseDshTag('refs/tags/dsh-v0.2'), null, '版本不完整');
  assert.equal(dsh.parseDshTag('refs/tags/dsh-v0.2.3 --upload-pack=x'), null, '拒绝可疑字符');
  assert.equal(dsh.parseDshTag('refs/tags/vendor-v1.0.0'), null);
  assert.equal(dsh.parseDshTag(''), null);
});

test('pickLatestTag 按版本号取最大而不是字典序', () => {
  const rows = dsh.parseLsRemote(
    [
      '1111111111111111111111111111111111111111\trefs/tags/dsh-v0.2.9',
      '2222222222222222222222222222222222222222\trefs/tags/dsh-v0.2.10',
      '3333333333333333333333333333333333333333\trefs/tags/vendor-v2.0.0',
      '4444444444444444444444444444444444444444\trefs/tags/dsh-v0.3.0-rc.1',
      '5555555555555555555555555555555555555555\trefs/tags/dsh-v0.3.0-alpha.9'
    ].join('\n')
  );
  assert.equal(rows.length, 5);
  const latest = dsh.pickLatestTag(rows);
  assert.equal(latest.version, '0.3.0-rc.1', 'rc 高于 alpha，也高于 0.2.x');
  assert.equal(latest.sha.slice(0, 4), '4444');
});

test('pickLatestTag 忽略无关标签时返回 null', () => {
  const rows = dsh.parseLsRemote('1111111111111111111111111111111111111111\trefs/tags/vendor-v1.0.0');
  assert.equal(dsh.pickLatestTag(rows), null);
});

test('parseStatus 分开统计 tracked 改动与未跟踪文件', () => {
  const text = [' M packages/bundle/web-app/cordis.patch.yml', '?? dsh-web.out.log', 'A  new.txt', ''].join('\n');
  const result = dsh.parseStatus(text);
  assert.equal(result.tracked, 2);
  assert.equal(result.untracked, 1);
  assert.deepEqual(result.files, ['packages/bundle/web-app/cordis.patch.yml', 'new.txt']);
});

test('resolveProxy 优先级：配置 > 环境变量 > 空', () => {
  assert.equal(dsh.resolveProxy({ gitProxy: 'http://127.0.0.1:7897' }, { HTTPS_PROXY: 'http://x:1' }), 'http://127.0.0.1:7897');
  assert.equal(dsh.resolveProxy({}, { https_proxy: 'http://y:2' }), 'http://y:2');
  assert.equal(dsh.resolveProxy({ gitProxy: '' }, {}), '');
});

test('git 代理支持 host:port 简写与 direct 关键字', () => {
  assert.equal(dsh.normalizeProxy('127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(dsh.normalizeProxy('http://127.0.0.1:7897'), 'http://127.0.0.1:7897');
  assert.equal(dsh.normalizeProxy('direct'), '');
  assert.equal(dsh.normalizeProxy('直连'), '');
  assert.equal(dsh.resolveNetwork({ gitProxy: 'direct' }, {}).mode, 'direct');
  assert.equal(dsh.resolveNetwork({ gitProxy: '127.0.0.1:7897' }, {}).proxy, 'http://127.0.0.1:7897');
  assert.equal(dsh.resolveNetwork({}, {}).mode, 'auto');
});

test('直连参数会清掉 URL 级代理键（否则压不过全局配置）', async () => {
  const exec = async (file, args) => {
    if (args.includes('config')) {
      return { code: 0, stdout: 'http.https://github.com.proxy http://127.0.0.1:7897\nhttp.proxy http://127.0.0.1:7897\n', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const args = await dsh.strategyArgs({ direct: true }, '/tmp', exec);
  assert.deepEqual(args, ['-c', 'http.proxy=', '-c', 'http.https://github.com.proxy=']);
});

test('代理策略把 URL 级键改成同一个代理，避免被全局配置顶掉', async () => {
  const exec = async (file, args) => {
    if (args.includes('config')) {
      return { code: 0, stdout: 'http.https://github.com.proxy http://127.0.0.1:7897\n', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const args = await dsh.strategyArgs({ proxy: 'http://127.0.0.1:10809' }, '/tmp', exec);
  assert.deepEqual(args, [
    '-c',
    'http.proxy=http://127.0.0.1:10809',
    '-c',
    'http.https://github.com.proxy=http://127.0.0.1:10809'
  ]);
});

test('代理不可用时自动改走直连，并记录尝试过程', async () => {
  const { dir } = makeRepo();
  try {
    const exec = async (file, args, opts) => {
      if (!args.includes('ls-remote')) return dshDefaultExec(file, args, opts);
      if (args.some((arg) => arg.includes('127.0.0.1:9'))) {
        return {
          code: 128,
          stdout: '',
          stderr: "fatal: unable to access 'https://github.com/x.git/': Failed to connect to github.com:443 over proxy 127.0.0.1"
        };
      }
      return { code: 0, stdout: '1111111111111111111111111111111111111111\trefs/tags/dsh-v0.2.3-alpha.3\n', stderr: '' };
    };
    const result = await dsh.checkForDshUpdate({
      repoDir: dir,
      exec,
      network: { mode: 'proxy', proxy: 'http://127.0.0.1:9' },
      proxyPorts: [1]
    });
    assert.equal(result.ok, true);
    assert.equal(result.usedDirect, true);
    assert.equal(result.strategy.direct, true);
    assert.equal(result.attempts.length, 2);
    assert.equal(result.attempts[0].ok, false);
    assert.equal(result.attempts[1].ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('classifyGitError 区分代理、DNS、超时', () => {
  assert.equal(
    dsh.classifyGitError('Failed to connect to github.com:443 over proxy 127.0.0.1').kind,
    'proxy'
  );
  assert.equal(dsh.classifyGitError('Could not resolve host: github.com').kind, 'dns');
  assert.equal(dsh.classifyGitError('Operation timed out after 20000 ms').kind, 'timeout');
  assert.equal(dsh.classifyGitError('something odd').kind, 'other');
});

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-update-test-'));
  const run = (args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
    });
  run(['init', '-q']);
  run(['config', 'user.email', 't@t']);
  run(['config', 'user.name', 't']);
  fs.mkdirSync(path.join(dir, 'packages', 'boot', 'app-boot'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'packages', 'boot', 'app-boot', 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-app-boot', version: '0.2.3-alpha.2' })
  );
  fs.writeFileSync(path.join(dir, 'README.md'), '# dsh\n');
  run(['add', '-A']);
  run(['commit', '-q', '-m', 'init']);
  run(['remote', 'add', 'origin', 'https://github.com/deepseek-ai/deepseek-harness.git']);
  return { dir, run };
}

test('readLocalState 识别干净仓库与版本来源', async () => {
  const { dir } = makeRepo();
  try {
    const state = await dsh.readLocalState({ repoDir: dir });
    assert.equal(state.ok, true);
    assert.equal(state.version, '0.2.3-alpha.2');
    assert.equal(state.versionSource, 'packages/boot/app-boot/package.json');
    assert.equal(state.dirtyTracked, 0);
    assert.equal(state.untracked, 0);
    assert.match(state.remoteUrl, /deepseek-harness/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readLocalState 统计本地改动（dsh 升级前必须知道这些改动）', async () => {
  const { dir } = makeRepo();
  try {
    fs.writeFileSync(path.join(dir, 'README.md'), '# dsh changed\n');
    fs.writeFileSync(path.join(dir, 'extra.log'), 'noise\n');
    const state = await dsh.readLocalState({ repoDir: dir });
    assert.equal(state.dirtyTracked, 1);
    assert.equal(state.untracked, 1);
    assert.deepEqual(state.dirtyFiles, ['README.md']);
    assert.equal(state.detached, false);
    // 默认分支名取决于本机 init.defaultBranch（main 或 master），不写死。
    assert.ok(state.branch === 'main' || state.branch === 'master', '应识别出所在分支：' + state.branch);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readLocalState 对非 git 目录给出明确原因', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-notgit-'));
  try {
    const state = await dsh.readLocalState({ repoDir: dir });
    assert.equal(state.ok, false);
    assert.match(state.message, /不是 git 仓库/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 只替换远端查询：本地状态仍走真实 git，避免把要验证的东西也 mock 掉。
function remoteExec(remoteOutput, code) {
  return async (file, args) => {
    if (args.includes('ls-remote')) {
      return { code: code === undefined ? 0 : code, stdout: remoteOutput, stderr: code ? 'network down' : '' };
    }
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
}

test('checkForDshUpdate 判定有新版本', async () => {
  const { dir } = makeRepo();
  try {
    const exec = (() => {
      const base = remoteExec(
        '1111111111111111111111111111111111111111\trefs/tags/dsh-v0.2.3-alpha.3\n' +
          '2222222222222222222222222222222222222222\trefs/tags/dsh-v0.2.3-alpha.2\n'
      );
      // 本地 git 调用放行，只有 ls-remote 走假数据。
      return async (file, args, opts) => (args.includes('ls-remote') ? base(file, args, opts) : dshDefaultExec(file, args, opts));
    })();
    const result = await dsh.checkForDshUpdate({ repoDir: dir, exec });
    assert.equal(result.ok, true);
    assert.equal(result.hasUpdate, true);
    assert.equal(result.current, '0.2.3-alpha.2');
    assert.equal(result.latest.version, '0.2.3-alpha.3');
    assert.match(result.message, /发现 dsh 新版本/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkForDshUpdate 在已是最新时不误报', async () => {
  const { dir } = makeRepo();
  try {
    const exec = (() => {
      const base = remoteExec('1111111111111111111111111111111111111111\trefs/tags/dsh-v0.2.3-alpha.2\n');
      return async (file, args, opts) => (args.includes('ls-remote') ? base(file, args, opts) : dshDefaultExec(file, args, opts));
    })();
    const result = await dsh.checkForDshUpdate({ repoDir: dir, exec });
    assert.equal(result.hasUpdate, false);
    assert.match(result.message, /已是最新版本/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('checkForDshUpdate 远端失败时说明原因并可提示代理', async () => {
  const { dir } = makeRepo();
  try {
    const exec = (() => {
      const base = remoteExec('', 128);
      return async (file, args, opts) => (args.includes('ls-remote') ? base(file, args, opts) : dshDefaultExec(file, args, opts));
    })();
    const result = await dsh.checkForDshUpdate({ repoDir: dir, exec, proxyPorts: [] });
    assert.equal(result.ok, false);
    assert.match(result.message, /读取上游标签失败/);
    assert.match(result.message, /代理/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildUpdatePlan 有本地改动时计划里带 stash', () => {
  const local = {
    ok: true,
    remoteUrl: 'https://github.com/deepseek-ai/deepseek-harness.git',
    dirtyTracked: 10,
    sha: 'abc123',
    version: '0.2.3-alpha.2',
    branch: ''
  };
  const plan = dsh.buildUpdatePlan(local, { tag: 'dsh-v0.2.3-alpha.3', version: '0.2.3-alpha.3', sha: 'def456' }, { stamp: 'S' });
  assert.equal(plan.ok, true);
  assert.equal(plan.needsStash, true);
  assert.match(plan.stashMessage, /dsh-console-update-S/);
  assert.deepEqual(
    plan.steps.map((step) => step.id),
    ['stash', 'fetch', 'checkout', 'install', 'restore']
  );
  assert.equal(plan.steps[0].optional, false);
});

test('buildUpdatePlan 干净工作区跳过 stash', () => {
  const local = { ok: true, remoteUrl: 'x', dirtyTracked: 0, sha: 'a', version: '1.0.0', branch: 'master' };
  const plan = dsh.buildUpdatePlan(local, { tag: 'dsh-v1.1.0', version: '1.1.0', sha: 'b' });
  assert.equal(plan.needsStash, false);
  assert.equal(plan.steps[0].optional, true);
  assert.equal(plan.fromBranch, 'master');
});

test('buildUpdatePlan 对无效输入返回不可执行', () => {
  assert.equal(dsh.buildUpdatePlan(null, { tag: 't', version: '1.0.0' }).ok, false);
  assert.equal(dsh.buildUpdatePlan({ ok: true, remoteUrl: 'x' }, null).ok, false);
  assert.equal(
    dsh.buildUpdatePlan({ ok: true, remoteUrl: '', dirtyTracked: 0 }, { tag: 't', version: '1.0.0' }).ok,
    false
  );
});

// 供上面几个用例调用真实 git（与模块内部默认实现一致）。
const dshDefaultExec = (file, args, options) =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      { cwd: options && options.cwd, timeout: 20000, windowsHide: true },
      (error, stdout, stderr) => {
        resolve({ code: error ? 1 : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    );
  });
