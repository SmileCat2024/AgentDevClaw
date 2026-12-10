/**
 * https-config.js — 同端口 HTTPS 的显式启用、证书来源解析与校验。
 *
 * 契约（见 docs/adr/0067-same-port-http-https-listener.md）：
 * - 默认关闭：`CLAW_HTTPS_ENABLED` 未设置（或为空/0）时不解析任何证书、不建 tls/ 目录，
 *   服务启动路径与以前完全一致。
 * - 显式开启：只认 `1` / `true` / `yes` / `on`；其他非空值明确失败——开关写错的后果是
 *   「以为加密了、实际没有」，不能让拼错的真值静默退化成关闭。
 * - 证书两来源：`CLAW_HTTPS_CERT_FILE` + `CLAW_HTTPS_KEY_FILE` 一起给出（缺一个即失败）；
 *   未给出时使用数据根 `tls/` 下的自签名证书，首次启动按需生成，之后原样复用。
 * - 任何证书错误都明确失败（缺失、不可读、证书与私钥不匹配、已过期），不静默换证、
 *   不回落明文。自动生成的证书一旦存在就不再改动：客户端为它建立的信任（含手动点过
 *   「继续前往」的例外）应当保持稳定。
 *
 * 不依赖系统 openssl：生成走 selfsigned（纯 JS，基于 node 内置 webcrypto）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';

export const HTTPS_ENABLED_ENV = 'CLAW_HTTPS_ENABLED';
export const HTTPS_CERT_FILE_ENV = 'CLAW_HTTPS_CERT_FILE';
export const HTTPS_KEY_FILE_ENV = 'CLAW_HTTPS_KEY_FILE';
/** 自动生成证书的保存目录（相对数据根）与文件名。 */
export const TLS_DIR_NAME = 'tls';
export const GENERATED_CERT_FILE_NAME = 'claw-self-signed.crt';
export const GENERATED_KEY_FILE_NAME = 'claw-self-signed.key';
const GENERATED_VALIDITY_DAYS = 3650;
/** 生成证书时提前一天生效，容忍客户端/服务端时钟偏差。 */
const GENERATED_NOT_BEFORE_SKEW_MS = 24 * 60 * 60 * 1000;
const EXPIRY_WARN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const ENABLED_VALUES = new Set(['1', 'true', 'yes', 'on']);
const DISABLED_VALUES = new Set(['0', 'false', 'no', 'off']);

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 解析开关。未设置/空/明确关闭值 → 关闭；明确开启值 → 开启；
 * 其余非空值抛错：拼错的开关不能被当成「没要求加密」。
 */
export function resolveHttpsIntent(env = process.env) {
  const raw = cleanText(env?.[HTTPS_ENABLED_ENV]);
  if (!raw) return { enabled: false };
  const normalized = raw.toLowerCase();
  if (ENABLED_VALUES.has(normalized)) return { enabled: true };
  if (DISABLED_VALUES.has(normalized)) return { enabled: false };
  throw new Error(
    `${HTTPS_ENABLED_ENV} 的取值 "${raw}" 无法识别：开启写 1/true/yes/on，`
    + `保持默认的明文 HTTP 写 0/false/no/off 或删除该变量。`,
  );
}

/**
 * 生成证书要覆盖的名字：回环地址、本机主机名、以及各网卡的当前地址。
 * 远程访问用的是「实际访问地址」，本机名和 LAN IP 都应在证书里，否则浏览器会
 * 直接因名称不匹配拒绝（自签名还能点继续，名称不匹配连例外都不稳）。
 */
export function collectCertificateHosts({
  hostname = os.hostname(),
  interfaces = os.networkInterfaces(),
} = {}) {
  const dnsNames = new Set(['localhost']);
  const ipAddresses = new Set(['127.0.0.1', '::1']);
  const normalizedHostname = cleanText(hostname).toLowerCase();
  if (normalizedHostname) dnsNames.add(normalizedHostname);
  for (const entries of Object.values(interfaces || {})) {
    for (const entry of entries || []) {
      const address = cleanText(entry?.address);
      // 带作用域的 IPv6（fe80::1%3）不是合法的证书 IP SAN
      if (!address || address.includes('%')) continue;
      ipAddresses.add(address);
    }
  }
  return { dnsNames: [...dnsNames], ipAddresses: [...ipAddresses] };
}

function describeCertificate(certPem) {
  const certificate = new X509Certificate(certPem);
  return {
    fingerprint256: certificate.fingerprint256,
    subject: certificate.subject,
    subjectAltName: certificate.subjectAltName || '',
    validFrom: certificate.validFrom,
    validTo: certificate.validTo,
    validToTime: Date.parse(certificate.validTo),
    validFromTime: Date.parse(certificate.validFrom),
  };
}

/**
 * 用 `tls.createSecureContext` 做唯一权威校验：它能同时抓住「不是证书」「不是私钥」
 * 「证书与私钥不匹配」三类错误。错误信息里只出现路径，绝不出现密钥内容。
 */
function assertUsablePair({ cert, key, label, logger }) {
  try {
    tls.createSecureContext({ cert, key });
  } catch (error) {
    const code = error?.code || '';
    const hint = code === 'ERR_OSSL_X509_KEY_VALUES_MISMATCH'
      ? '证书与私钥不匹配'
      : '证书或私钥无法解析';
    throw new Error(`${label}：${hint}（${code || error?.message || 'unknown'}）`, { cause: error });
  }
  const described = describeCertificate(cert);
  const now = Date.now();
  if (Number.isFinite(described.validToTime) && now > described.validToTime) {
    throw new Error(`${label}：证书已于 ${described.validTo} 过期，请更换证书后重启。`);
  }
  if (Number.isFinite(described.validFromTime) && now + 5 * 60 * 1000 < described.validFromTime) {
    throw new Error(`${label}：证书尚未生效（notBefore ${described.validFrom}），请检查系统时钟或更换证书。`);
  }
  if (Number.isFinite(described.validToTime) && described.validToTime - now < EXPIRY_WARN_WINDOW_MS) {
    logger?.warn?.(`[https] 证书将在 ${described.validTo} 过期；到期前请更换证书，否则 HTTPS 入口会拒绝启动。`);
  }
  return described;
}

function readConfiguredFiles({ certFile, keyFile }) {
  for (const [envName, filePath] of [[HTTPS_CERT_FILE_ENV, certFile], [HTTPS_KEY_FILE_ENV, keyFile]]) {
    if (!existsSync(filePath)) {
      throw new Error(`${envName} 指向的文件不存在：${filePath}`);
    }
  }
  let cert;
  let key;
  try {
    cert = readFileSync(certFile, 'utf8');
    key = readFileSync(keyFile, 'utf8');
  } catch (error) {
    throw new Error(`读取 HTTPS 证书失败：${error?.message || error}`, { cause: error });
  }
  return { cert, key };
}

async function writeFileAtomically(targetPath, contents, mode) {
  const tempPath = `${targetPath}.${process.pid}.tmp`;
  await fs.writeFile(tempPath, contents, { encoding: 'utf8', mode });
  try {
    await fs.chmod(tempPath, mode);
  } catch {
    // Windows does not expose Unix file modes.
  }
  await fs.rename(tempPath, targetPath);
}

function buildGeneratedAltNames(hosts) {
  const altNames = hosts.dnsNames.map((value) => ({ type: 2, value }));
  for (const ip of hosts.ipAddresses) altNames.push({ type: 7, ip });
  return altNames;
}

/**
 * 复用数据根 tls/ 下的生成证书；只有两个文件都不存在时才生成。
 * 只存在一个时明确失败：那说明证书被手工删了一半或拷贝不完整，
 * 静默重生成会换掉客户端已建立的信任。
 */
export async function ensureGeneratedCertificate({ tlsDir, hosts, logger } = {}) {
  const dir = tlsDir;
  const certPath = path.join(dir, GENERATED_CERT_FILE_NAME);
  const keyPath = path.join(dir, GENERATED_KEY_FILE_NAME);
  const hasCert = existsSync(certPath);
  const hasKey = existsSync(keyPath);
  if (hasCert && hasKey) {
    let cert;
    let key;
    try {
      [cert, key] = await Promise.all([
        fs.readFile(certPath, 'utf8'),
        fs.readFile(keyPath, 'utf8'),
      ]);
    } catch (error) {
      throw new Error(`读取自动生成的 HTTPS 证书失败：${error?.message || error}`, { cause: error });
    }
    return { cert, key, certPath, keyPath, source: 'generated' };
  }
  if (hasCert !== hasKey) {
    throw new Error(
      `自动生成的 HTTPS 证书不完整（${hasCert ? '缺私钥' : '缺证书'}）：${dir}。`
      + ' 请补回缺失文件，或同时删除两个文件让 Claw 重新生成一份新证书（换证后客户端需重新信任）。',
    );
  }

  const altNames = buildGeneratedAltNames(hosts);
  const commonName = hosts.dnsNames.find((name) => name !== 'localhost') || 'localhost';
  let pems;
  try {
    const { default: selfsigned } = await import('selfsigned');
    pems = await selfsigned.generate([{ name: 'commonName', value: commonName }], {
      keyType: 'rsa',
      keySize: 2048,
      algorithm: 'sha256',
      notBeforeDate: new Date(Date.now() - GENERATED_NOT_BEFORE_SKEW_MS),
      notAfterDate: new Date(Date.now() + GENERATED_VALIDITY_DAYS * 24 * 60 * 60 * 1000),
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames },
      ],
    });
  } catch (error) {
    throw new Error(`自动生成 HTTPS 自签名证书失败：${error?.message || error}`, { cause: error });
  }

  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await fs.chmod(dir, 0o700);
  } catch {
    // Windows does not expose Unix file modes.
  }
  await writeFileAtomically(keyPath, pems.private, 0o600);
  await writeFileAtomically(certPath, pems.cert, 0o644);
  // 目录与私钥按 0700 / 0600 落盘；Windows 不暴露 Unix 权限位，私钥的实际保护
  // 来自数据根继承的账户 ACL（用户目录默认只有本账户、Administrators 与 SYSTEM 可读）。
  logger?.log?.(`[https] 已生成自签名证书：${certPath}（私钥 ${keyPath}）`);
  logger?.log?.(`[https] 证书覆盖：${[...hosts.dnsNames, ...hosts.ipAddresses].join(', ')}`);
  return { cert: pems.cert, key: pems.private, certPath, keyPath, source: 'generated' };
}

/**
 * 解析监听所需的 TLS 选项。关闭时返回 `{ enabled: false }`，不产生任何副作用。
 * 开启但配置有误时抛错——调用方据此让启动明确失败，不做「跳过 HTTPS 继续跑明文」。
 */
export async function resolveHttpsListenerConfig({
  env = process.env,
  dataDir,
  logger = console,
  hosts,
} = {}) {
  const intent = resolveHttpsIntent(env);
  if (!intent.enabled) return { enabled: false };

  const certFile = cleanText(env?.[HTTPS_CERT_FILE_ENV]);
  const keyFile = cleanText(env?.[HTTPS_KEY_FILE_ENV]);
  if (Boolean(certFile) !== Boolean(keyFile)) {
    throw new Error(
      `${HTTPS_CERT_FILE_ENV} 与 ${HTTPS_KEY_FILE_ENV} 必须同时给出（当前只设置了`
      + `${certFile ? HTTPS_CERT_FILE_ENV : HTTPS_KEY_FILE_ENV}）。`,
    );
  }
  if (!dataDir) throw new Error('解析 HTTPS 配置需要 Claw 数据根目录');

  const material = certFile
    ? { ...readConfiguredFiles({ certFile, keyFile }), certPath: certFile, keyPath: keyFile, source: 'configured' }
    : await ensureGeneratedCertificate({
      tlsDir: path.join(dataDir, TLS_DIR_NAME),
      hosts: hosts || collectCertificateHosts(),
      logger,
    });

  const label = material.source === 'configured'
    ? `${HTTPS_CERT_FILE_ENV}/${HTTPS_KEY_FILE_ENV}`
    : '自动生成的自签名证书';
  const described = assertUsablePair({ cert: material.cert, key: material.key, label, logger });

  return {
    enabled: true,
    tlsOptions: {
      cert: material.cert,
      key: material.key,
      // 只协商 HTTP/1.1：Express 应用与本功能都不依赖 HTTP/2，明确不引入。
      ALPNProtocols: ['http/1.1'],
      minVersion: 'TLSv1.2',
    },
    certificate: {
      source: material.source,
      certPath: material.certPath,
      keyPath: material.keyPath,
      fingerprint256: described.fingerprint256,
      subjectAltName: described.subjectAltName,
      validFrom: described.validFrom,
      validTo: described.validTo,
    },
  };
}
