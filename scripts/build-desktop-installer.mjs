#!/usr/bin/env node
// AgentDevClaw 桌面安装包构建：自研 SFX 安装器（取代 Tauri NSIS 模板）。
//
// 产物布局（desktop-installer/src/payload.rs 的读取契约）：
//   [cargo 编译的安装器 exe] [payload.tar.zst] [u64 LE 压缩长度] [8B 魔数 ACLAWZST]
//
// tar 内部结构（Rust 解压直接落 <安装目录>）：
//   agentdev-claw-desktop.exe          ← desktop/target/release 主壳 exe
//   app/...                            ← dist/desktop-staging 全树
//   （对齐 NSIS 时代布局：主 exe 在根、resources 映射 app/，升级无缝）
//
// 流程：
//   1. 版本同步（根 package.json → desktop 与 desktop-installer 的声明文件）
//   2. pack:desktop 组装 staging
//   3. cargo tauri build --no-bundle 编主壳 exe
//   4. cargo build --release 编安装器（增量缓存，安装器代码不变则秒过）
//   5. 组 payload-root（app/ = staging + 主 exe）→ bsdtar + Zstandard
//   6. 拼接 exe + tar.zst + 长度 + 魔数 → bundle/setup/AgentDevClaw_<ver>_x64-setup.exe
//   7. 不提权自检：读拼接尾部，验证 Zstandard 帧及 tar 布局
//
// --payload-only：复用现有 tar.zst 与编译产物，只重拼（文件锁重试场景）。

import { spawn } from 'node:child_process';
import {
  closeSync, copyFileSync, createReadStream, createWriteStream, existsSync, linkSync, mkdirSync,
  openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { constants, createZstdCompress, createZstdDecompress } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const desktopDir = join(root, 'desktop');
const installerCrate = join(root, 'desktop-installer');
const stagingDir = join(root, 'dist', 'desktop-staging');
const payloadRoot = join(root, 'dist', 'desktop-payload');
const desktopRelease = join(desktopDir, 'target', 'release');
const installerExe = join(installerCrate, 'target', 'release', 'agentdev-claw-setup.exe');
const outputDir = join(desktopRelease, 'bundle', 'setup');
const payloadPath = join(root, 'dist', 'payload.tar.zst');
const SFX_MAGIC = Buffer.from('ACLAWZST', 'ascii');

const payloadOnly = process.argv.includes('--payload-only');

function formatDuration(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

async function timeStage(label, action) {
  const startedAt = performance.now();
  try {
    return await action();
  } finally {
    console.log(`[installer] ${label} 耗时 ${formatDuration(performance.now() - startedAt)}`);
  }
}

let installerName = '';
let installerPath = '';

function run(command, args, cwd, capture = false) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit' });
    let output = '';
    if (capture) {
      for (const [stream, destination] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
        stream.on('data', chunk => {
          destination.write(chunk);
          output = (output + chunk.toString()).slice(-16_384);
        });
      }
    }
    child.on('error', reject);
    child.on('close', code => resolvePromise({ code: code ?? 1, output }));
  });
}

async function requireRun(command, args, cwd) {
  const result = await run(command, args, cwd);
  if (result.code !== 0) throw new Error(`${command} ${args.join(' ')} 失败（退出码 ${result.code}）`);
}

function isExecutable(path) {
  try {
    const info = statSync(path);
    if (info.size < 1_000_000) return false;
    const fd = openSync(path, 'r');
    try {
      const signature = Buffer.alloc(2);
      return readSync(fd, signature, 0, 2, 0) === 2 && signature.toString() === 'MZ';
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

// 版本唯一来源是根 package.json：构建前同步进四处声明（desktop 与
// desktop-installer 的 tauri.conf.json / Cargo.toml），发版只改一处。
// desktop-installer 的 CARGO_PKG_VERSION 是安装器 UI 展示的目标版本，
// 必须与产品版本一致。
function syncVersions() {
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

  const syncJson = dir => {
    const configPath = join(dir, 'tauri.conf.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    if (config.version !== version) {
      console.log(`${configPath} 版本已同步：${config.version} -> ${version}`);
      config.version = version;
      writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
    }
  };
  const syncCargo = dir => {
    const cargoPath = join(dir, 'Cargo.toml');
    const cargo = readFileSync(cargoPath, 'utf8');
    // 只替换 [package] 的首行 version 声明；依赖行是内联表，不会被 ^version 命中
    const current = cargo.match(/^version = ".*"$/m)?.[0];
    if (current !== `version = "${version}"`) {
      if (!current) throw new Error(`${cargoPath} 中未找到 package version，无法同步版本`);
      writeFileSync(cargoPath, cargo.replace(/^version = ".*"$/m, `version = "${version}"`));
      console.log(`${cargoPath} 版本已同步：${current} -> ${version}`);
    }
  };

  syncJson(desktopDir);
  syncCargo(desktopDir);
  syncJson(installerCrate);
  syncCargo(installerCrate);
  return version;
}

// payload-root：app/ = staging 全树 + 主 exe 在根。staging 与 payload-root
// 同处本地 dist 卷，普通文件用 hard link 避免重复读写数百 MB；目录仍为独立普通目录，
// 不用 junction / directory symlink，确保 bsdtar 看到完整普通文件树。
function linkTree(source, destination) {
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const src = join(source, entry.name);
    const dest = join(destination, entry.name);
    if (entry.isDirectory()) {
      linkTree(src, dest);
    } else if (entry.isFile()) {
      linkSync(src, dest);
    } else {
      throw new Error(`payload staging 含不支持的文件系统条目：${src}`);
    }
  }
}

function buildPayloadRoot() {
  rmSync(payloadRoot, { recursive: true, force: true });
  mkdirSync(payloadRoot, { recursive: true });
  linkTree(stagingDir, join(payloadRoot, 'app'));
  copyFileSync(
    join(desktopRelease, 'agentdev-claw-desktop.exe'),
    join(payloadRoot, 'agentdev-claw-desktop.exe'),
  );
}

// 指定系统 bsdtar，避免 Git Bash 的 GNU tar 接管。只用 bsdtar 生成 PAX tar；
// 由 Node 24 压缩，Windows 自带 tar 的版本不必支持 Zstandard。
const BSDTAR = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
async function packPayload(source, destination) {
  if (!existsSync(BSDTAR)) throw new Error(`未找到系统 bsdtar：${BSDTAR}（要求 Windows 10 1803+）`);
  const temporary = `${destination}.partial`;
  const tar = spawn(BSDTAR, ['--format=pax', '-cf', '-', '-C', source, '.'], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const tarExit = checkedExit(tar, 'bsdtar 打包');
  const compress = createZstdCompress({ params: {
    [constants.ZSTD_c_compressionLevel]: 12,
    [constants.ZSTD_c_windowLog]: 23, // 与 Rust 解码器上限同步。
    [constants.ZSTD_c_checksumFlag]: 1,
  } });
  try {
    await Promise.all([tarExit, pipeline(tar.stdout, compress, createWriteStream(temporary))]);
    renameSync(temporary, destination);
    return statSync(destination).size;
  } catch (error) {
    tar.kill();
    await tarExit.catch(() => {});
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}

function checkedExit(child, label) {
  return new Promise((resolvePromise, reject) => {
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${label}失败（退出码 ${code}）`));
    });
  });
}

// 拼接 SFX 到目标路径。目标被占用（Windows 文件锁）时另存唯一名并返回
// 实际路径（对齐旧 NSIS 恢复语义：保留旧文件、不丢新产物）。
function assembleSfx(destination, { exe = installerExe, payload = payloadPath } = {}) {
  const temporary = `${destination}.partial`;
  rmSync(temporary, { force: true });
  const payloadBytes = statSync(payload).size;
  const fd = openSync(temporary, 'w');
  try {
    for (const source of [exe, payload]) {
      const buf = readFileSync(source);
      writeSync(fd, buf, 0, buf.length);
    }
    const tail = Buffer.alloc(16);
    tail.writeBigUInt64LE(BigInt(payloadBytes), 0);
    SFX_MAGIC.copy(tail, 8);
    writeSync(fd, tail, 0, 16);
  } finally {
    closeSync(fd);
  }
  try {
    rmSync(destination, { force: true });
    renameSync(temporary, destination);
    return destination;
  } catch {
    const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
    const recovered = destination.replace(/-setup\.exe$/, `-recovered-${stamp}-${process.pid}-setup.exe`);
    renameSync(temporary, recovered);
    console.warn(`固定名称的安装包被占用，本次安装包另存为：${recovered}`);
    return recovered;
  }
}

// release manifest 要求提权，构建不能启动安装器。独立校验最终 exe 的实际
// payload 区间：流式解完整个帧（含校验和），并交给 bsdtar 检查安装布局。
async function selfcheck(exePath) {
  const { size } = statSync(exePath);
  const tail = Buffer.alloc(16);
  if (size <= tail.length) throw new Error('安装包自检失败：安装包尾部不完整。');
  const fd = openSync(exePath, 'r');
  try {
    if (readSync(fd, tail, 0, tail.length, size - tail.length) !== tail.length) {
      throw new Error('安装包自检失败：安装包尾部不完整。');
    }
  } finally {
    closeSync(fd);
  }
  if (!tail.subarray(8).equals(SFX_MAGIC)) throw new Error('安装包自检失败：尾部魔数不符。');
  const bytes = tail.readBigUInt64LE(0);
  if (bytes === 0n || bytes >= BigInt(size - tail.length)) throw new Error('安装包自检失败：payload 长度非法。');

  const child = spawn(BSDTAR, ['-tf', '-'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const tarExit = checkedExit(child, 'bsdtar 读取');
  let buffer = '';
  let hasDesktop = false;
  let hasServer = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const name = line.trimEnd().replace(/^\.\//, '');
      hasDesktop ||= name === 'agentdev-claw-desktop.exe';
      hasServer ||= name === 'app/server.js';
    }
  });
  // bsdtar 到 tar 结束标记即可退出；仍要让解码器读到 Zstandard 帧尾。
  const tarInput = new Writable({
    write(chunk, _encoding, done) {
      if (child.stdin.destroyed) done();
      else child.stdin.write(chunk, error => done(error?.code === 'EPIPE' ? undefined : error));
    },
    final(done) {
      child.stdin.end();
      done();
    },
  });
  child.stdin.on('error', error => {
    if (error.code !== 'EPIPE') tarInput.destroy(error);
  });
  const checks = await Promise.allSettled([
    tarExit,
    pipeline(createReadStream(exePath, { start: size - tail.length - Number(bytes), end: size - tail.length - 1 }),
      createZstdDecompress(), tarInput).finally(() => child.stdin.end()),
  ]);
  const failed = checks.find(result => result.status === 'rejected');
  if (failed) throw new Error(`安装包自检失败：${failed.reason.message}`);
  if (!hasDesktop || !hasServer) throw new Error('安装包自检失败：缺少桌面主程序或服务入口。');
  console.log(`自检通过：payloadBytes=${bytes}，Zstandard 帧及 tar 布局有效。`);
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error('桌面安装包目前仅支持在 Windows x64 上构建。');
  }
  if (process.argv.slice(2).some(arg => arg !== '--payload-only')) {
    throw new Error('仅支持可选参数 --payload-only。');
  }

  const version = syncVersions();
  installerName = `AgentDevClaw_${version}_x64-setup.exe`;
  installerPath = join(outputDir, installerName);
  mkdirSync(outputDir, { recursive: true });

  if (payloadOnly) {
    if (!existsSync(installerExe) || !existsSync(payloadPath)) {
      throw new Error('缺少已编译的安装器或 payload.tar.zst，无法只重拼安装包。请先完整构建一次。');
    }
    console.log('复用现有安装器与 payload.tar.zst，只重拼安装包。');
  } else {
    // pack:desktop 导出工作区现状（含未提交改动）。编译与拼装分开，
    // 拼装阶段遇到文件锁时可用 --payload-only 恢复，无需重新组装和编译。
    await timeStage('pack:desktop staging 组装', () => requireRun('cmd.exe', ['/d', '/s', '/c', 'npm run pack:desktop'], root));
    await timeStage('Tauri 桌面 exe 构建', () => requireRun('cargo', ['tauri', 'build', '--no-bundle'], desktopDir));
    console.log(`桌面 exe 已生成：${join(desktopRelease, 'agentdev-claw-desktop.exe')}`);
    await timeStage('Rust 安装器 exe 构建', () => requireRun('cargo', ['build', '--release'], installerCrate));
    console.log(`安装器已生成：${installerExe}`);
    await timeStage('payload-root 文件复制', () => buildPayloadRoot());
    const payloadSize = await timeStage('payload.tar.zst 压缩', () => packPayload(payloadRoot, payloadPath));
    console.log(`payload.tar.zst 已生成：${payloadPath}（${(payloadSize / 1024 / 1024).toFixed(1)} MiB）`);
  }

  if (!isExecutable(installerExe)) {
    throw new Error('未找到有效的安装器 exe（desktop-installer/target/release/agentdev-claw-setup.exe）。');
  }

  const finalPath = await timeStage('安装包 SFX 拼接', () => assembleSfx(installerPath));
  if (!isExecutable(finalPath)) {
    throw new Error('安装包拼接失败：产物缺失或不是有效 exe。');
  }
  console.log(`安装包已生成：${finalPath}（${(statSync(finalPath).size / 1024 / 1024).toFixed(1)} MB）`);

  await timeStage('安装包自检', () => selfcheck(finalPath));

  // payload-root 是抛弃型中间产物；tar.zst 保留供 --payload-only 快速重拼
  rmSync(payloadRoot, { recursive: true, force: true });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

export { isExecutable, assembleSfx, packPayload, selfcheck };
