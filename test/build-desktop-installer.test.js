import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { isExecutable, assembleSfx, packPayload, selfcheck } from '../scripts/build-desktop-installer.mjs';

// SFX 契约同步自 desktop-installer/src/payload.rs。
const MAGIC = Buffer.from('ACLAWZST', 'ascii');

const root = mkdtempSync(join(tmpdir(), 'desktop-installer-sfx-'));
after(() => rmSync(root, { recursive: true, force: true }));

function fakeExe(bytes = 1_100_000) {
  const buf = Buffer.alloc(bytes);
  buf.write('MZ');
  return buf;
}

describe('SFX 拼接（自研安装器）', () => {
  it('Windows 打包产物携带可完整读取的 Zstandard tar，保留中文路径与文件内容', { skip: process.platform !== 'win32' }, async () => {
    const exe = fakeExe();
    const tree = join(root, 'payload');
    const exePath = join(root, 'installer.exe');
    const payloadPath = join(root, 'payload.tar.zst');
    const dest = join(root, 'AgentDevClaw_0.1.0_x64-setup.exe');
    mkdirSync(join(tree, 'app', '指南'), { recursive: true });
    writeFileSync(join(tree, 'agentdev-claw-desktop.exe'), fakeExe());
    writeFileSync(join(tree, 'app', 'server.js'), 'export {};');
    writeFileSync(join(tree, 'app', '指南', '安装.txt'), '离线安装');
    writeFileSync(exePath, exe);
    await packPayload(tree, payloadPath);
    const out = assembleSfx(dest, { exe: exePath, payload: payloadPath });
    assert.equal(out, dest);

    const merged = readFileSync(dest);
    assert.deepEqual(merged.subarray(0, exe.length), exe);
    const compressed = merged.subarray(exe.length, -16);
    assert.equal(merged.readBigUInt64LE(merged.length - 16), BigInt(compressed.length));
    assert.deepEqual(merged.subarray(-8), MAGIC);
    const tar = zstdDecompressSync(compressed);
    assert.ok(tar.includes(Buffer.from('app/指南/安装.txt')));
    assert.ok(tar.includes(Buffer.from('离线安装')));
    assert.ok(isExecutable(dest));
    await selfcheck(dest);

    merged[merged.length - 17] ^= 1; // 帧校验和受损，不能只检查是否能列出条目。
    writeFileSync(dest, merged);
    await assert.rejects(selfcheck(dest), /自检失败/);
  });

  it('isExecutable 拒绝非 MZ 或过小的文件', () => {
    const small = join(root, 'small.exe');
    writeFileSync(small, Buffer.alloc(100));
    const notMz = join(root, 'not-mz.exe');
    writeFileSync(notMz, Buffer.alloc(1_100_000));
    const missing = join(root, 'missing.exe');
    assert.equal(isExecutable(small), false);
    assert.equal(isExecutable(notMz), false);
    assert.equal(isExecutable(missing), false);
  });
});
