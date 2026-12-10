/**
 * CLI integration tests for synced `ff-cli device rename <name> <new-name>`,
 * `ff-cli device sleep|wake|schedule`, and unified `ff-cli device status` /
 * `ff-cli status <name>`.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, test } from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { controllerIdOf, parseProfile } from '../src/utilities/control/codec';
import {
  createController,
  loadController,
  markEnrolled,
} from '../src/utilities/control/controller-store';
import { FakeFF1, type FakeAnswer } from './helpers/control-device';

const projectRoot = resolve(__dirname, '..');
const tsxCli = resolve(projectRoot, 'node_modules/tsx/dist/cli.mjs');
const cliEntry = resolve(projectRoot, 'index.ts');
const FIXTURES = resolve(projectRoot, 'tests', 'fixtures', 'ff1-control-v1');
const keys = JSON.parse(readFileSync(join(FIXTURES, 'keys.json'), 'utf8'));
const DEVICE_ID = keys.device.dev as string;
const NK = keys.controllers.controller.nk as string;
const profile = parseProfile(keys.device.profile);

interface TestConfig {
  defaultDuration: number;
  playlist: { privateKey: string };
  ff1Devices: {
    devices: Array<{ name?: string; host: string; id?: string; apiKey?: string }>;
  };
  experimental?: Record<string, unknown>;
}

async function runCli(
  cwd: string,
  args: string[],
  xdgConfigHome: string
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [tsxCli, cliEntry, ...args], {
      cwd,
      env: { ...process.env, XDG_CONFIG_HOME: xdgConfigHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', rejectRun);
    child.on('close', (status) => resolveRun({ status, stdout, stderr }));
  });
}

async function withFakeServer(
  role: 'owner' | 'controller',
  decide: (claims: Record<string, unknown>) => FakeAnswer,
  fn: (ctx: {
    dir: string;
    configPath: string;
    xdgDir: string;
    received: Array<{ cmd: string; req: Record<string, unknown> }>;
  }) => Promise<void>
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'ff1-device-cli-'));
  const xdgDir = join(dir, '.xdg');
  const controllerDir = join(xdgDir, 'ff-cli', 'controllers');
  createController({ profile, label: 'cli' }, { dir: controllerDir });
  markEnrolled(DEVICE_ID, { role, nk: NK }, { dir: controllerDir });
  const record = loadController(DEVICE_ID, { dir: controllerDir })!;

  const fake = new FakeFF1(
    { dev: DEVICE_ID, gen: keys.device.gen, sig: keys.device.sig, enc: keys.device.enc },
    {
      [controllerIdOf(record.keys)]: {
        kty: 'EC',
        crv: 'P-256',
        x: record.keys.sig.x,
        y: record.keys.sig.y,
      },
    },
    decide
  );
  const received: Array<{ cmd: string; req: Record<string, unknown> }> = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += String(chunk);
    });
    req.on('end', () => {
      const answer = fake.handle(JSON.parse(body));
      if (fake.seen.length > received.length) {
        const claims = fake.seen[fake.seen.length - 1];
        received.push({
          cmd: String(claims.cmd),
          req: (claims.req as Record<string, unknown>) ?? {},
        });
      }
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.json));
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  const configPath = join(dir, 'config.json');
  const config: TestConfig = {
    defaultDuration: 10,
    playlist: { privateKey: 'TESTKEY' },
    ff1Devices: {
      devices: [
        { name: 'kitchen', host: `http://127.0.0.1:${port}`, id: DEVICE_ID, apiKey: 'KEY-K' },
        { name: 'office', host: 'http://192.168.1.11:1111', id: 'FF1-OOO' },
      ],
    },
    experimental: { flagA: true, nested: { count: 3 } },
  };
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
  // Seed a "no floor" required-version cache so tests never hit the remote config host.
  writeFileSync(
    join(xdgDir, 'ff-cli', 'required-version.json'),
    JSON.stringify({ attemptedAt: Date.now(), requiredVersion: null })
  );

  try {
    await fn({ dir, configPath, xdgDir, received });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('ff-cli device rename <name> <new-name> — synced CLI integration', () => {
  test('syncs setDeviceName on the FF1 and updates config.json in place', async () => {
    await withFakeServer(
      'owner',
      (claims) => ({
        ok: true,
        res: { ok: true, deviceName: (claims.req as { name: string }).name },
      }),
      async ({ dir, configPath, xdgDir, received }) => {
        const { status, stdout, stderr } = await runCli(
          dir,
          ['device', 'rename', 'kitchen', 'gallery'],
          xdgDir
        );
        assert.equal(status, 0, `expected exit 0, got ${status}: ${stdout}\n${stderr}`);
        assert.match(stdout, /Renamed device: kitchen → gallery/);
        assert.deepEqual(received, [{ cmd: 'setDeviceName', req: { name: 'gallery' } }]);

        const written = JSON.parse(readFileSync(configPath, 'utf-8')) as TestConfig;
        assert.deepEqual(
          written.ff1Devices.devices.map((d) => d.name),
          ['gallery', 'office']
        );
        assert.equal(written.ff1Devices.devices[0].id, DEVICE_ID);
        assert.equal(written.ff1Devices.devices[0].apiKey, 'KEY-K');
        assert.equal(written.defaultDuration, 10);
        assert.equal(written.playlist.privateKey, 'TESTKEY');
        assert.deepEqual(written.experimental, { flagA: true, nested: { count: 3 } });
      }
    );
  });

  test('exits non-zero and leaves config untouched when the device is not found', async () => {
    await withFakeServer(
      'owner',
      () => ({ ok: true, res: { ok: true } }),
      async ({ dir, configPath, xdgDir, received }) => {
        const original = readFileSync(configPath, 'utf-8');
        const { status, stderr } = await runCli(
          dir,
          ['device', 'rename', 'bathroom', 'gallery'],
          xdgDir
        );
        assert.notEqual(status, 0);
        assert.match(stderr, /not found/i);
        assert.equal(received.length, 0);
        assert.equal(readFileSync(configPath, 'utf-8'), original);
      }
    );
  });

  test('exits non-zero when the new name belongs to another device', async () => {
    await withFakeServer(
      'owner',
      () => ({ ok: true, res: { ok: true } }),
      async ({ dir, configPath, xdgDir, received }) => {
        const original = readFileSync(configPath, 'utf-8');
        const { status, stderr } = await runCli(
          dir,
          ['device', 'rename', 'office', 'kitchen'],
          xdgDir
        );
        assert.notEqual(status, 0);
        assert.match(stderr, /already used/i);
        assert.equal(received.length, 0);
        assert.equal(readFileSync(configPath, 'utf-8'), original);
      }
    );
  });
});

describe('ff-cli unified status and sleep/wake CLI integration', () => {
  test('ff-cli status <name> and ff-cli device status <name> both query live FF1 status', async () => {
    await withFakeServer(
      'controller',
      (claims) => {
        if (claims.cmd === 'getDeviceStatus') {
          return {
            ok: true,
            res: {
              contract: '2',
              deviceName: 'kitchen',
              installedVersion: '3.2.0',
              sleepSchedule: {
                enabled: true,
                sleepTime: '22:00',
                wakeTime: '07:30',
                currentState: 'awake',
              },
            },
          };
        }
        return {
          ok: true,
          res: {
            message: {
              ok: true,
              index: 0,
              playlist: { title: 'Test Show', items: [{ title: 'Piece 1' }] },
            },
          },
        };
      },
      async ({ dir, xdgDir }) => {
        const viaTop = await runCli(dir, ['status', 'kitchen', '--json'], xdgDir);
        assert.equal(viaTop.status, 0, viaTop.stderr);
        const topJson = JSON.parse(viaTop.stdout);
        assert.equal(topJson.deviceStatus.installedVersion, '3.2.0');
        assert.equal(topJson.playerStatus.playlist.title, 'Test Show');

        const viaDevice = await runCli(dir, ['device', 'status', 'kitchen', '--json'], xdgDir);
        assert.equal(viaDevice.status, 0, viaDevice.stderr);
        const devJson = JSON.parse(viaDevice.stdout);
        assert.deepEqual(devJson, topJson);
      }
    );
  });

  test('ff-cli device sleep and wake work end-to-end', async () => {
    await withFakeServer(
      'controller',
      (claims) => ({
        ok: true,
        res: {
          ok: true,
          sleepSchedule: {
            enabled: false,
            currentState: claims.cmd === 'sleepNow' ? 'sleeping' : 'awake',
          },
        },
      }),
      async ({ dir, xdgDir, received }) => {
        const sleepRun = await runCli(dir, ['device', 'sleep', 'kitchen'], xdgDir);
        assert.equal(sleepRun.status, 0, sleepRun.stderr);
        assert.match(sleepRun.stdout, /kitchen is now sleeping/);

        const wakeRun = await runCli(dir, ['device', 'wake', 'kitchen'], xdgDir);
        assert.equal(wakeRun.status, 0, wakeRun.stderr);
        assert.match(wakeRun.stdout, /kitchen is now awake/);

        assert.deepEqual(
          received.map((r) => r.cmd),
          ['sleepNow', 'wakeNow']
        );
      }
    );
  });

  test('ff-cli status --json emits valid JSON with no config file', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'ff1-status-json-'));
    try {
      const res = await runCli(emptyDir, ['status', '--json'], join(emptyDir, '.xdg'));
      assert.equal(res.status, 1);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.configFound, false);
      assert.match(parsed.error, /config\.json not found/);

      const missingKey = await runCli(
        emptyDir,
        ['status', '--key-file', './missing.key', '--json'],
        join(emptyDir, '.xdg')
      );
      assert.equal(missingKey.status, 1);
      const missingParsed = JSON.parse(missingKey.stdout);
      assert.match(missingParsed.error, /missing\.key|ENOENT/i);

      writeFileSync(join(emptyDir, 'config.json'), '{', 'utf-8');
      const corruptConfig = await runCli(emptyDir, ['status', '--json'], join(emptyDir, '.xdg'));
      assert.equal(corruptConfig.status, 1);
      const corruptParsed = JSON.parse(corruptConfig.stdout);
      assert.equal(typeof corruptParsed.error, 'string');
      assert.ok(corruptParsed.error.length > 0);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
