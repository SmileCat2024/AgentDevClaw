/**
 * /protoclaw/git/diff 端点测试（真实临时 git 仓库走 HTTP）
 *
 * 覆盖：工作区对 HEAD（含暂存+未暂存合并、未跟踪、删除、空仓库）、
 * 提交相对父提交（含根提交、改名 from、二进制）、截断与 full 放宽、
 * 路径/提交校验，以及 commit_files 的改名信息。
 */

import { listenHttp } from '../local-features/http-test-listener.mjs';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'os';
import path from 'path';
import { execSync } from 'child_process';
import express from 'express';
import { setupGitRoutes } from '../server/routes/git.js';

let server;
let baseUrl;

async function makeRepo({ init = true } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'claw-git-diff-'));
  const git = (cmd) => execSync(`git ${cmd}`, { cwd: dir }).toString();
  if (init) {
    git('init -q');
    git('config user.email test@local');
    git('config user.name test');
    git('config commit.gpgsign false');
  }
  return { dir, git };
}

async function api(url, body) {
  const res = await fetch(baseUrl + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  return { code: res.status, data };
}

before(async () => {
  const app = express();
  setupGitRoutes(app, express);
  server = await listenHttp(app);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

describe('git diff: 工作区对 HEAD', () => {
  it('合并暂存与未暂存改动，返回统计、补丁、hunks 与总行数', async () => {
    const { dir, git } = await makeRepo();
    try {
      await fs.writeFile(path.join(dir, 'a.txt'), 'l1\nl2\nl3\nl4\nl5\n');
      git('add -A');
      git('commit -q -m init');

      // 暂存一处 + 工作区再改一处：git diff HEAD 应同时包含
      await fs.writeFile(path.join(dir, 'a.txt'), 'l1\nl2-staged\nl3\nl4\nl5\n');
      git('add a.txt');
      await fs.writeFile(path.join(dir, 'a.txt'), 'l1\nl2-staged\nl3\nl4\nl5-worktree\n');

      const { code, data } = await api('/protoclaw/git/diff', { dir, path: 'a.txt' });
      assert.equal(code, 200);
      assert.equal(data.ok, true);
      assert.equal(data.status, 'modified');
      assert.equal(data.added, 2);
      assert.equal(data.removed, 2);
      assert.equal(data.binary, false);
      assert.equal(data.truncated, false);
      assert.equal(data.totalLines, 5);
      // 两处改动相距不足 2×上下文行数，合并为同一个 hunk（git diff -U3 语义）
      assert.equal(data.hunks.length, 1);
      assert.equal(data.hunks[0].added, 2);
      assert.equal(data.hunks[0].removed, 2);
      assert.match(data.patch, /\+l2-staged/);
      assert.match(data.patch, /\+l5-worktree/);
      assert.match(data.patch, /-l2/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('未修改的文件返回 unchanged 与空补丁', async () => {
    const { dir, git } = await makeRepo();
    try {
      await fs.writeFile(path.join(dir, 'a.txt'), 'same\n');
      git('add -A');
      git('commit -q -m init');

      const { code, data } = await api('/protoclaw/git/diff', { dir, path: 'a.txt' });
      assert.equal(code, 200);
      assert.equal(data.status, 'unchanged');
      assert.equal(data.patch, '');
      assert.deepEqual(data.hunks, []);
      assert.equal(data.added, 0);
      assert.equal(data.removed, 0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('未跟踪文件合成为新增文件补丁', async () => {
    const { dir, git } = await makeRepo();
    try {
      await fs.writeFile(path.join(dir, 'seed.txt'), 'x\n');
      git('add -A');
      git('commit -q -m init');
      await fs.writeFile(path.join(dir, 'new file.txt'), 'alpha\nbeta\n');

      const { code, data } = await api('/protoclaw/git/diff', { dir, path: 'new file.txt' });
      assert.equal(code, 200);
      assert.equal(data.status, 'added');
      assert.equal(data.added, 2);
      assert.equal(data.totalLines, 2);
      assert.match(data.patch, /new file mode/);
      assert.match(data.patch, /\+\+\+ b\/new file\.txt/);
      assert.match(data.patch, /\+alpha\n\+beta/);
      assert.equal(data.hunks.length, 1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('未跟踪文件末尾无换行时补 no-newline 标记', async () => {
    const { dir, git } = await makeRepo();
    try {
      await fs.writeFile(path.join(dir, 'seed.txt'), 'x\n');
      git('add -A');
      git('commit -q -m init');
      await fs.writeFile(path.join(dir, 'no-eol.txt'), 'only line');

      const { data } = await api('/protoclaw/git/diff', { dir, path: 'no-eol.txt' });
      assert.equal(data.status, 'added');
      assert.match(data.patch, /\\ No newline at end of file/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('未跟踪的二进制文件标记 binary 且不给补丁', async () => {
    const { dir, git } = await makeRepo();
    try {
      await fs.writeFile(path.join(dir, 'seed.txt'), 'x\n');
      git('add -A');
      git('commit -q -m init');
      await fs.writeFile(path.join(dir, 'pic.bin'), Buffer.from([0, 1, 2, 255]));

      const { data } = await api('/protoclaw/git/diff', { dir, path: 'pic.bin' });
      assert.equal(data.status, 'added');
      assert.equal(data.binary, true);
      assert.equal(data.patch, '');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('工作区删除的文件显示为整文件删除', async () => {
    const { dir, git } = await makeRepo();
    try {
      await fs.writeFile(path.join(dir, 'gone.txt'), 'a\nb\nc\n');
      git('add -A');
      git('commit -q -m init');
      await fs.rm(path.join(dir, 'gone.txt'));

      const { data } = await api('/protoclaw/git/diff', { dir, path: 'gone.txt' });
      assert.equal(data.status, 'deleted');
      assert.equal(data.removed, 3);
      assert.equal(data.added, 0);
      assert.equal(data.totalLines, 3);
      assert.match(data.patch, /deleted file mode/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('重命名文件带上 from 时按改名比较', async () => {
    const { dir, git } = await makeRepo();
    try {
      await fs.writeFile(path.join(dir, 'old.txt'), 'l1\nl2\nl3\nl4\n');
      git('add -A');
      git('commit -q -m init');
      git('mv old.txt new.txt');
      await fs.writeFile(path.join(dir, 'new.txt'), 'l1\nl2\nl3\nl4\nl5\n');
      git('add -A');

      const { data } = await api('/protoclaw/git/diff', { dir, path: 'new.txt', from: 'old.txt' });
      assert.equal(data.status, 'renamed');
      assert.equal(data.from, 'old.txt');
      assert.equal(data.added, 1);
      assert.equal(data.removed, 0);
      assert.match(data.patch, /rename from old\.txt/);
      assert.equal(data.totalLines, 5);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('空仓库（无 HEAD）把已跟踪与未跟踪文件都按新增处理', async () => {
    const { dir, git } = await makeRepo();
    try {
      await fs.writeFile(path.join(dir, 'staged.txt'), 's1\ns2\n');
      git('add staged.txt');
      await fs.writeFile(path.join(dir, 'untracked.txt'), 'u1\n');

      const staged = await api('/protoclaw/git/diff', { dir, path: 'staged.txt' });
      assert.equal(staged.code, 200);
      assert.equal(staged.data.status, 'added');
      assert.equal(staged.data.added, 2);
      assert.match(staged.data.patch, /new file mode/);

      const untracked = await api('/protoclaw/git/diff', { dir, path: 'untracked.txt' });
      assert.equal(untracked.code, 200);
      assert.equal(untracked.data.status, 'added');
      assert.equal(untracked.data.added, 1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('git diff: 提交相对父提交', () => {
  it('根提交相对空树显示新增，非根提交显示修改', async () => {
    const { dir, git } = await makeRepo();
    try {
      await fs.writeFile(path.join(dir, 'a.txt'), 'l1\n');
      git('add -A');
      git('commit -q -m first');
      const first = git('rev-parse HEAD').trim();
      await fs.writeFile(path.join(dir, 'a.txt'), 'l1\nl2\n');
      git('add -A');
      git('commit -q -m second');
      const secondHash = git('rev-parse HEAD').trim();

      const root = await api('/protoclaw/git/diff', { dir, path: 'a.txt', commit: first });
      assert.equal(root.code, 200);
      assert.equal(root.data.status, 'added');
      assert.equal(root.data.added, 1);
      assert.match(root.data.patch, /new file mode/);

      const second = await api('/protoclaw/git/diff', { dir, path: 'a.txt', commit: secondHash.slice(0, 12) });
      assert.equal(second.data.status, 'modified');
      assert.equal(second.data.added, 1);
      assert.equal(second.data.removed, 0);
      assert.equal(second.data.totalLines, 2);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('提交中的改名文件由 commit_files 给出 from，diff 按改名展示', async () => {
    const { dir, git } = await makeRepo();
    try {
      await fs.writeFile(path.join(dir, 'dir-old.txt'), 'l1\nl2\nl3\nl4\nl5\n');
      git('add -A');
      git('commit -q -m init');
      git('mv dir-old.txt dir-new.txt');
      await fs.writeFile(path.join(dir, 'dir-new.txt'), 'l1\nl2\nl3\nl4\nl5\nl6\n');
      git('add -A');
      git('commit -q -m rename');
      const renameHash = git('rev-parse HEAD').trim();

      const list = await api('/protoclaw/git/commit_files', { dir, hash: renameHash });
      assert.equal(list.code, 200);
      assert.equal(list.data.files.length, 1);
      assert.equal(list.data.files[0].path, 'dir-new.txt');
      assert.equal(list.data.files[0].from, 'dir-old.txt');
      assert.equal(list.data.files[0].added, 1);

      const diff = await api('/protoclaw/git/diff', {
        dir,
        path: 'dir-new.txt',
        from: 'dir-old.txt',
        commit: renameHash,
      });
      assert.equal(diff.code, 200);
      assert.equal(diff.data.status, 'renamed');
      assert.equal(diff.data.added, 1);
      assert.match(diff.data.patch, /rename from dir-old\.txt/);
      assert.match(diff.data.patch, /rename to dir-new\.txt/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('提交中的二进制文件返回 binary 且不给补丁', async () => {
    const { dir, git } = await makeRepo();
    try {
      await fs.writeFile(path.join(dir, 'seed.txt'), 'x\n');
      git('add -A');
      git('commit -q -m init');
      await fs.writeFile(path.join(dir, 'b.bin'), Buffer.from([0, 3, 4, 5]));
      git('add -A');
      git('commit -q -m bin');
      const binHash = git('rev-parse HEAD').trim();

      const { data } = await api('/protoclaw/git/diff', { dir, path: 'b.bin', commit: binHash });
      assert.equal(data.status, 'added');
      assert.equal(data.binary, true);
      assert.equal(data.patch, '');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('git diff: 截断、校验与边界', () => {
  it('超过默认上限标 truncated，full=true 放宽后返回补丁', async () => {
    const { dir, git } = await makeRepo();
    try {
      await fs.writeFile(path.join(dir, 'big.txt'), 'start\n');
      git('add -A');
      git('commit -q -m init');
      const lines = Array.from({ length: 5000 }, (_, i) => `line-${i}`).join('\n') + '\n';
      await fs.writeFile(path.join(dir, 'big.txt'), lines);

      const truncated = await api('/protoclaw/git/diff', { dir, path: 'big.txt' });
      assert.equal(truncated.code, 200);
      assert.equal(truncated.data.truncated, true);
      assert.equal(truncated.data.patch, '');
      assert.equal(truncated.data.added, 5000);
      assert.equal(truncated.data.removed, 1);
      assert.deepEqual(truncated.data.hunks, []);

      const full = await api('/protoclaw/git/diff', { dir, path: 'big.txt', full: true });
      assert.equal(full.data.truncated, false);
      assert.match(full.data.patch, /\+line-0/);
      assert.ok(full.data.hunks.length >= 1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('非法路径与未知提交返回 400，非仓库返回 400', async () => {
    const { dir, git } = await makeRepo();
    try {
      await fs.writeFile(path.join(dir, 'a.txt'), 'x\n');
      git('add -A');
      git('commit -q -m init');

      assert.equal((await api('/protoclaw/git/diff', { dir })).code, 400);
      assert.equal((await api('/protoclaw/git/diff', { dir, path: '../a.txt' })).code, 400);
      assert.equal((await api('/protoclaw/git/diff', { dir, path: '/abs/a.txt' })).code, 400);
      assert.equal((await api('/protoclaw/git/diff', { dir, path: 'a.txt', commit: 'not-a-hash!' })).code, 400);
      assert.equal((await api('/protoclaw/git/diff', { dir, path: 'a.txt', commit: 'deadbeef' })).code, 400);

      const nonRepo = await makeRepo({ init: false });
      try {
        const { code } = await api('/protoclaw/git/diff', { dir: nonRepo.dir, path: 'a.txt' });
        assert.equal(code, 400);
      } finally {
        await fs.rm(nonRepo.dir, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('中文路径原样保留', async () => {
    const { dir, git } = await makeRepo();
    try {
      await fs.mkdir(path.join(dir, '文档'), { recursive: true });
      await fs.writeFile(path.join(dir, '文档', '说明.md'), 'v1\n');
      git('add -A');
      git('commit -q -m init');
      await fs.writeFile(path.join(dir, '文档', '说明.md'), 'v1\nv2\n');

      const { code, data } = await api('/protoclaw/git/diff', { dir, path: '文档/说明.md' });
      assert.equal(code, 200);
      assert.equal(data.status, 'modified');
      assert.equal(data.added, 1);
      assert.match(data.patch, /文档\/说明\.md/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
