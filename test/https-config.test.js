/**
 * HTTPS 配置与证书解析（server/boot/https-config.js）。
 *
 * 覆盖：开关取值、证书来源二选一、生成证书的复用与覆盖名、明确的失败路径。
 * 生成/校验全部走生产代码，测试里不重写 X.509 逻辑。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { X509Certificate } from 'node:crypto';
import { describe, it, before, after } from 'node:test';
import selfsigned from 'selfsigned';

import {
  HTTPS_CERT_FILE_ENV,
  HTTPS_ENABLED_ENV,
  HTTPS_KEY_FILE_ENV,
  GENERATED_CERT_FILE_NAME,
  GENERATED_KEY_FILE_NAME,
  TLS_DIR_NAME,
  collectCertificateHosts,
  ensureGeneratedCertificate,
  resolveHttpsIntent,
  resolveHttpsListenerConfig,
} from '../server/boot/https-config.js';

const quietLogger = { log() {}, warn() {} };

describe('https enable switch', () => {
  it('stays off when the variable is absent, empty or explicitly disabled', () => {
    for (const env of [{}, { [HTTPS_ENABLED_ENV]: '' }, { [HTTPS_ENABLED_ENV]: '  ' }, { [HTTPS_ENABLED_ENV]: '0' }, { [HTTPS_ENABLED_ENV]: 'false' }]) {
      assert.deepEqual(resolveHttpsIntent(env), { enabled: false });
    }
  });

  it('turns on for explicit truthy values only', () => {
    for (const value of ['1', 'true', 'TRUE', 'yes', 'on']) {
      assert.deepEqual(resolveHttpsIntent({ [HTTPS_ENABLED_ENV]: value }), { enabled: true });
    }
  });

  it('fails loudly on an unrecognized value instead of silently disabling encryption', () => {
    assert.throws(
      () => resolveHttpsIntent({ [HTTPS_ENABLED_ENV]: 'ture' }),
      /无法识别/,
    );
  });
});

describe('certificate host coverage', () => {
  it('always covers loopback and the machine hostname plus interface addresses', () => {
    const hosts = collectCertificateHosts({
      hostname: 'workstation',
      interfaces: {
        Ethernet: [{ address: '192.168.1.20' }, { address: 'fe80::1%12' }],
        Loopback: [{ address: '127.0.0.1' }, { address: '::1' }],
      },
    });
    assert.ok(hosts.dnsNames.includes('localhost'));
    assert.ok(hosts.dnsNames.includes('workstation'));
    assert.ok(hosts.ipAddresses.includes('127.0.0.1'));
    assert.ok(hosts.ipAddresses.includes('::1'));
    assert.ok(hosts.ipAddresses.includes('192.168.1.20'));
    assert.ok(!hosts.ipAddresses.some((ip) => ip.includes('%')), 'scoped IPv6 must not become a certificate SAN');
  });
});

describe('disabled state', () => {
  it('does not create the tls directory or read certificates', async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'claw-https-off-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));

    const config = await resolveHttpsListenerConfig({
      env: {},
      dataDir,
      logger: quietLogger,
    });

    assert.deepEqual(config, { enabled: false });
    assert.equal(existsSync(join(dataDir, TLS_DIR_NAME)), false);
  });
});

describe('generated certificate', () => {
  let dataDir;
  before(async () => { dataDir = await mkdtemp(join(tmpdir(), 'claw-https-gen-')); });
  after(async () => { await rm(dataDir, { recursive: true, force: true }); });

  it('generates once into the data root, covers loopback, and is reused verbatim afterwards', async () => {
    const tlsDir = join(dataDir, TLS_DIR_NAME);
    const hosts = { dnsNames: ['localhost', 'claw-host'], ipAddresses: ['127.0.0.1', '10.0.0.7'] };

    const first = await ensureGeneratedCertificate({ tlsDir, hosts, logger: quietLogger });
    const certPath = join(tlsDir, GENERATED_CERT_FILE_NAME);
    const keyPath = join(tlsDir, GENERATED_KEY_FILE_NAME);
    assert.equal(first.certPath, certPath);
    assert.ok(existsSync(keyPath), 'private key must be persisted next to the certificate');

    const parsed = new X509Certificate(first.cert);
    const san = parsed.subjectAltName || '';
    for (const name of hosts.dnsNames) assert.match(san, new RegExp(`DNS:${name}`));
    for (const ip of hosts.ipAddresses) assert.match(san, new RegExp(`IP Address:${ip.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.ok(Date.parse(parsed.validTo) - Date.now() > 300 * 24 * 60 * 60 * 1000, 'generated certificate should be long lived');

    const second = await ensureGeneratedCertificate({ tlsDir, hosts, logger: quietLogger });
    assert.equal(second.cert, first.cert, 'existing certificate must be reused, not regenerated');
    assert.equal(second.source, 'generated');
    assert.equal(await readFile(certPath, 'utf8'), first.cert);

    const resolved = await resolveHttpsListenerConfig({
      env: { [HTTPS_ENABLED_ENV]: '1' },
      dataDir,
      logger: quietLogger,
    });
    assert.equal(resolved.enabled, true);
    assert.equal(resolved.certificate.source, 'generated');
    assert.deepEqual(resolved.tlsOptions.ALPNProtocols, ['http/1.1'], 'HTTP/2 must not be negotiated');
    assert.equal(resolved.tlsOptions.minVersion, 'TLSv1.2');
  });

  it('refuses to silently regenerate when only half of the pair survived', async (t) => {
    const brokenDir = await mkdtemp(join(tmpdir(), 'claw-https-half-'));
    t.after(() => rm(brokenDir, { recursive: true, force: true }));
    const tlsDir = join(brokenDir, TLS_DIR_NAME);
    await mkdir(tlsDir, { recursive: true });
    await writeFile(join(tlsDir, GENERATED_CERT_FILE_NAME), 'placeholder');

    await assert.rejects(
      () => ensureGeneratedCertificate({ tlsDir, hosts: { dnsNames: ['localhost'], ipAddresses: [] }, logger: quietLogger }),
      /证书不完整/,
    );
  });
});

describe('configured certificate files', () => {
  let dir;
  let certPem;
  let keyPem;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'claw-https-files-'));
    const pems = await selfsigned.generate([{ name: 'commonName', value: 'claw.test' }], {
      keyType: 'rsa', keySize: 2048, algorithm: 'sha256',
      extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: 'claw.test' }] }],
    });
    certPem = pems.cert;
    keyPem = pems.private;
    await writeFile(join(dir, 'cert.pem'), certPem);
    await writeFile(join(dir, 'key.pem'), keyPem);
  });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  const enabledEnv = (extra) => ({ [HTTPS_ENABLED_ENV]: '1', ...extra });

  it('loads a matching pair and reports its source and validity', async () => {
    const config = await resolveHttpsListenerConfig({
      env: enabledEnv({
        [HTTPS_CERT_FILE_ENV]: join(dir, 'cert.pem'),
        [HTTPS_KEY_FILE_ENV]: join(dir, 'key.pem'),
      }),
      dataDir: dir,
      logger: quietLogger,
    });
    assert.equal(config.enabled, true);
    assert.equal(config.certificate.source, 'configured');
    assert.match(config.certificate.fingerprint256, /^[0-9A-F:]+$/);
    assert.match(config.certificate.subjectAltName, /claw\.test/);
  });

  it('requires the cert and key variables together', async () => {
    await assert.rejects(
      () => resolveHttpsListenerConfig({
        env: enabledEnv({ [HTTPS_CERT_FILE_ENV]: join(dir, 'cert.pem') }),
        dataDir: dir,
        logger: quietLogger,
      }),
      /必须同时给出/,
    );
    await assert.rejects(
      () => resolveHttpsListenerConfig({
        env: enabledEnv({ [HTTPS_KEY_FILE_ENV]: join(dir, 'key.pem') }),
        dataDir: dir,
        logger: quietLogger,
      }),
      /必须同时给出/,
    );
  });

  it('fails when a configured file is missing', async () => {
    await assert.rejects(
      () => resolveHttpsListenerConfig({
        env: enabledEnv({
          [HTTPS_CERT_FILE_ENV]: join(dir, 'nope.pem'),
          [HTTPS_KEY_FILE_ENV]: join(dir, 'key.pem'),
        }),
        dataDir: dir,
        logger: quietLogger,
      }),
      /不存在/,
    );
  });

  it('fails on a mismatched key instead of serving an unusable listener', async () => {
    const other = await selfsigned.generate([{ name: 'commonName', value: 'other.test' }], {
      keyType: 'rsa', keySize: 2048, algorithm: 'sha256',
    });
    await writeFile(join(dir, 'other.key'), other.private);
    await assert.rejects(
      () => resolveHttpsListenerConfig({
        env: enabledEnv({
          [HTTPS_CERT_FILE_ENV]: join(dir, 'cert.pem'),
          [HTTPS_KEY_FILE_ENV]: join(dir, 'other.key'),
        }),
        dataDir: dir,
        logger: quietLogger,
      }),
      /证书与私钥不匹配/,
    );
  });

  it('rejects an expired certificate', async (t) => {
    const expiredDir = await mkdtemp(join(tmpdir(), 'claw-https-expired-'));
    t.after(() => rm(expiredDir, { recursive: true, force: true }));
    const pems = await selfsigned.generate([{ name: 'commonName', value: 'expired.test' }], {
      keyType: 'rsa', keySize: 2048, algorithm: 'sha256',
      notBeforeDate: new Date(Date.now() - 48 * 60 * 60 * 1000),
      notAfterDate: new Date(Date.now() - 24 * 60 * 60 * 1000),
    });
    await writeFile(join(expiredDir, 'cert.pem'), pems.cert);
    await writeFile(join(expiredDir, 'key.pem'), pems.private);
    await assert.rejects(
      () => resolveHttpsListenerConfig({
        env: enabledEnv({
          [HTTPS_CERT_FILE_ENV]: join(expiredDir, 'cert.pem'),
          [HTTPS_KEY_FILE_ENV]: join(expiredDir, 'key.pem'),
        }),
        dataDir: expiredDir,
        logger: quietLogger,
      }),
      /已.*过期/,
    );
  });
});
