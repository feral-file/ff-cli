/**
 * Unit & FakeFF1 tests for Slice 3 FF1 owner-tier device lifecycle & policy controls:
 * `device shutdown`, `device update`, `device factory-reset`, `device wifi-setup`,
 * `device content-policy`, `device series-playback`, `device analytics`, and
 * `device beta`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { controllerIdOf, parseProfile } from '../src/utilities/control/codec';
import {
  createController,
  loadController,
  markEnrolled,
} from '../src/utilities/control/controller-store';
import { CommandFailure } from '../src/commands/helpers/device-control';
import {
  runDeviceAnalytics,
  runDeviceBeta,
  runDeviceContentPolicy,
  runDeviceGamepad,
  runDeviceFactoryReset,
  runDeviceSeriesPlayback,
  runDeviceShutdown,
  runDeviceUpdate,
  runDeviceWifiSetup,
} from '../src/commands/helpers/device-owner';
import { FakeFF1, type FakeAnswer } from './helpers/control-device';

const FIXTURES = path.join(__dirname, 'fixtures', 'ff1-control-v1');
const keys = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'keys.json'), 'utf8'));
const DEVICE_ID = keys.device.dev as string;
const NK = keys.controllers.controller.nk as string;
const device = { name: 'Office', id: DEVICE_ID, host: 'http://ff1-fixture1.local:1111' };
const profile = parseProfile(keys.device.profile);

const originalCwd = process.cwd();
let home: string;
let store: { dir: string };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function captureLog(fn: () => Promise<unknown>): Promise<string> {
  const original = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines.join('\n');
}

function enrolledFF1(
  role: 'owner' | 'controller',
  decide: (claims: Record<string, unknown>) => FakeAnswer
) {
  createController({ profile, label: 'cli' }, store);
  markEnrolled(DEVICE_ID, { role, nk: NK }, store);
  const record = loadController(DEVICE_ID, store)!;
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
  const commands: Array<{ cmd: string; req: Record<string, unknown> }> = [];
  const fetchFn: typeof fetch = async (_input, init) => {
    const answer = fake.handle(JSON.parse(String(init?.body)));
    if (fake.seen.length > commands.length) {
      const c = fake.seen[fake.seen.length - 1];
      commands.push({
        cmd: String(c.cmd),
        req: (c.req as Record<string, unknown>) ?? {},
      });
    }
    return json(answer.status, answer.json);
  };
  return {
    commands,
    deps: { fetchFn, getTopicIdFn: () => null, waitFn: async () => {}, controllerStore: store },
  };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ff1-owner-'));
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ ff1Devices: { devices: [device] } }, null, 2)
  );
  process.chdir(home);
  store = { dir: path.join(home, 'controllers') };
});

afterEach(() => {
  process.chdir(originalCwd);
  fs.rmSync(home, { recursive: true, force: true });
});

describe('device shutdown', () => {
  test('aborts before network when confirmation is declined', async () => {
    const { commands, deps } = enrolledFF1('owner', () => ({ ok: true, res: { ok: true } }));
    await assert.rejects(
      () => runDeviceShutdown('Office', {}, { ...deps, confirmYesNoFn: async () => false }),
      (err: unknown) => err instanceof CommandFailure && /cancelled/i.test(err.message)
    );
    assert.equal(commands.length, 0);
  });

  test('sends shutdown with --yes and prints shutdown requested', async () => {
    const { commands, deps } = enrolledFF1('owner', () => ({ ok: true, res: { ok: true } }));
    const out = await captureLog(() => runDeviceShutdown('Office', { yes: true }, deps));
    assert.deepEqual(commands, [{ cmd: 'shutdown', req: {} }]);
    assert.match(out, /Shutdown requested on Office/);
  });
});

describe('device update', () => {
  test('--check reads installedVersion vs latestVersion without triggering update', async () => {
    const { commands, deps } = enrolledFF1('controller', () => ({
      ok: true,
      res: { contract: '2', installedVersion: '3.2.4', latestVersion: '3.3.0' },
    }));
    const out = await captureLog(() => runDeviceUpdate('Office', { check: true }, deps));
    assert.deepEqual(
      commands.map((c) => c.cmd),
      ['getDeviceStatus']
    );
    assert.match(out, /Update available \(3\.2\.4 → 3\.3\.0\)/);
  });

  test('--check does not report an update when installed version is ahead of latest', async () => {
    const { deps } = enrolledFF1('controller', () => ({
      ok: true,
      res: { contract: '2', installedVersion: '3.3.0', latestVersion: '3.2.4' },
    }));
    const out = await captureLog(() =>
      runDeviceUpdate('Office', { check: true, json: true }, deps)
    );
    assert.equal(JSON.parse(out).updateAvailable, false);
  });

  test('without --check sends updateToLatestVersion and reports update requested', async () => {
    const { commands, deps } = enrolledFF1('owner', () => ({ ok: true, res: { ok: true } }));
    const jsonOut = await captureLog(() => runDeviceUpdate('Office', { json: true }, deps));
    assert.deepEqual(commands, [{ cmd: 'updateToLatestVersion', req: {} }]);
    assert.equal(JSON.parse(jsonOut).updateRequested, true);
  });
});

describe('device factory-reset', () => {
  test('refuses mismatched --confirm without touching the FF1 or local keys', async () => {
    const { commands, deps } = enrolledFF1('owner', () => ({ ok: true, res: { ok: true } }));
    await assert.rejects(
      () => runDeviceFactoryReset('Office', { confirm: 'WrongName' }, deps),
      (err: unknown) => err instanceof CommandFailure && /does not match/i.test(err.message)
    );
    assert.equal(commands.length, 0);
    assert.notEqual(loadController(DEVICE_ID, store), null);
  });

  test('sends factoryReset and deletes local controller keys and relayer topic only on confirmed OK', async () => {
    const { commands, deps } = enrolledFF1('owner', () => ({ ok: true, res: { ok: true } }));
    const deletedTopics: string[] = [];
    const out = await captureLog(() =>
      runDeviceFactoryReset(
        'Office',
        { confirm: DEVICE_ID },
        {
          ...deps,
          getTopicIdFn: () => 'legacy-topic-1',
          deleteTopicIdFn: (id) => {
            deletedTopics.push(id);
            return true;
          },
        }
      )
    );
    assert.deepEqual(commands, [{ cmd: 'factoryReset', req: {} }]);
    assert.match(out, /Factory reset requested on Office/);
    assert.match(out, /Deleted local controller keys/);
    assert.equal(loadController(DEVICE_ID, store), null);
    assert.deepEqual(deletedTopics, [DEVICE_ID]);
  });

  test('keeps local controller keys when factoryReset fails or times out', async () => {
    createController({ profile, label: 'cli' }, store);
    markEnrolled(DEVICE_ID, { role: 'owner', nk: NK }, store);
    const fetchFn: typeof fetch = async () => {
      throw Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' });
    };
    await assert.rejects(
      () =>
        runDeviceFactoryReset(
          'Office',
          { confirm: 'Office' },
          { fetchFn, getTopicIdFn: () => null, controllerStore: store }
        ),
      CommandFailure
    );
    assert.notEqual(loadController(DEVICE_ID, store), null, 'keys must survive a timeout');
  });
});

describe('device wifi-setup', () => {
  test('checks contract "2"+ and starts SoftAP, printing SSID', async () => {
    const { commands, deps } = enrolledFF1('owner', (claims) => {
      if (claims.cmd === 'getDeviceStatus') {
        return { ok: true, res: { contract: '3' } };
      }
      return { ok: true, res: { ok: true, ssid: 'FF1-8EVTK3RE' } };
    });

    const out = await captureLog(() => runDeviceWifiSetup('Office', { yes: true }, deps));
    assert.deepEqual(
      commands.map((c) => c.cmd),
      ['getDeviceStatus', 'startWifiSetup']
    );
    assert.match(out, /Wi-Fi setup mode started on Office/);
    assert.match(out, /FF1-8EVTK3RE/);
  });

  test('refuses firmware without contract "2" before sending startWifiSetup', async () => {
    const { commands, deps } = enrolledFF1('owner', () => ({
      ok: true,
      res: { installedVersion: '2.0.0' },
    }));
    await assert.rejects(
      () => runDeviceWifiSetup('Office', { yes: true }, deps),
      (err: unknown) => err instanceof CommandFailure && /contract "2"/i.test(err.message)
    );
    assert.deepEqual(
      commands.map((c) => c.cmd),
      ['getDeviceStatus']
    );
  });

  test('surfaces wired_link_active rejection cleanly', async () => {
    const { deps } = enrolledFF1('owner', (claims) => {
      if (claims.cmd === 'getDeviceStatus') {
        return { ok: true, res: { contract: '2' } };
      }
      return {
        ok: true,
        res: { ok: false, code: 'wired_link_active', message: 'Ethernet is connected' },
      };
    });
    await assert.rejects(
      () => runDeviceWifiSetup('Office', { yes: true }, deps),
      (err: unknown) => err instanceof CommandFailure && /Ethernet is connected/i.test(err.message)
    );
  });

  test('reports ambiguous post-send timeout as outcome unknown without resending', async () => {
    const { deps } = enrolledFF1('owner', () => ({ ok: true, res: { contract: '2' } }));
    let calls = 0;
    const baseFetch = deps.fetchFn!;
    const fetchFn: typeof fetch = async (input, init) => {
      calls += 1;
      if (calls === 1) {
        return baseFetch(input, init);
      }
      throw Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' });
    };

    const prevExitCode = process.exitCode;
    try {
      const jsonOut = await captureLog(() =>
        runDeviceWifiSetup('Office', { yes: true, json: true }, { ...deps, fetchFn })
      );
      const parsed = JSON.parse(jsonOut);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.outcome, 'unknown');
      assert.equal(process.exitCode, 1);
      assert.equal(calls, 2);
      assert.notEqual(loadController(DEVICE_ID, store), null);
    } finally {
      process.exitCode = prevExitCode;
    }
  });

  test('preserves outcome unknown when legacy relayer disconnects while reading reply body', async () => {
    const { deps } = enrolledFF1('owner', () => ({ ok: true, res: { contract: '2' } }));
    let relayerCalls = 0;
    const baseFetch = deps.fetchFn!;
    const fetchFn: typeof fetch = async (input, init) => {
      relayerCalls += 1;
      if (relayerCalls === 1) {
        return baseFetch(input, init);
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => {
          throw new Error('terminated');
        },
      } as unknown as Response;
    };

    const prevExitCode = process.exitCode;
    try {
      const jsonOut = await captureLog(() =>
        runDeviceWifiSetup(
          'Office',
          { yes: true, json: true },
          {
            ...deps,
            fetchFn,
            lanProbeFn: async () => false,
            getTopicIdFn: () => 'legacy-topic-1',
            getRelayerConfigFn: () => ({ baseUrl: 'https://relayer.example.com' }),
          }
        )
      );
      const parsed = JSON.parse(jsonOut);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.outcome, 'unknown');
      assert.equal(parsed.transport, 'relayer');
      assert.equal(process.exitCode, 1);
      assert.equal(relayerCalls, 2);
    } finally {
      process.exitCode = prevExitCode;
    }
  });

  test('preserves outcome unknown when LAN disconnects while reading reply body', async () => {
    const { deps } = enrolledFF1('owner', () => ({ ok: true, res: { contract: '2' } }));
    let calls = 0;
    const baseFetch = deps.fetchFn!;
    const fetchFn: typeof fetch = async (input, init) => {
      calls += 1;
      if (calls === 1) {
        return baseFetch(input, init);
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => {
          throw new TypeError('terminated');
        },
      } as unknown as Response;
    };

    const prevExitCode = process.exitCode;
    try {
      const jsonOut = await captureLog(() =>
        runDeviceWifiSetup('Office', { yes: true, json: true }, { ...deps, fetchFn })
      );
      const parsed = JSON.parse(jsonOut);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.outcome, 'unknown');
      assert.equal(process.exitCode, 1);
      assert.equal(calls, 2);
      assert.notEqual(loadController(DEVICE_ID, store), null);
    } finally {
      process.exitCode = prevExitCode;
    }
  });
});

describe('device content-policy', () => {
  test('reads current content policy and merges partial flag without echoing read-only fields', async () => {
    const { commands, deps } = enrolledFF1('owner', (claims) => {
      if (claims.cmd === 'getContentPolicy') {
        return {
          ok: true,
          res: {
            ok: true,
            active: true,
            contentPolicy: {
              version: 1,
              showMatureContent: false,
              strictPersonal: true,
              blockUnratedCurated: false,
            },
          },
        };
      }
      return {
        ok: true,
        res: {
          ok: true,
          contentPolicy: {
            version: 1,
            showMatureContent: true,
            strictPersonal: true,
            blockUnratedCurated: false,
          },
        },
      };
    });

    const readOut = await captureLog(() => runDeviceContentPolicy('Office', {}, deps));
    assert.match(readOut, /Show mature content:\s+off/);
    assert.match(readOut, /Strict personal:\s+on/);

    await captureLog(() => runDeviceContentPolicy('Office', { mature: 'on' }, deps));
    assert.deepEqual(commands[2], {
      cmd: 'setContentPolicy',
      req: { showMatureContent: true, strictPersonal: true },
    });
  });
});

describe('device series-playback, analytics, and beta', () => {
  test('reads and updates series-playback including auto -> null', async () => {
    const { commands, deps } = enrolledFF1('owner', (claims) => {
      if (claims.cmd === 'getSeriesPlayback') {
        return { ok: true, res: { ok: true, active: true, seriesPlayback: 'first' } };
      }
      return { ok: true, res: { ok: true } };
    });

    const readOut = await captureLog(() => runDeviceSeriesPlayback('Office', {}, deps));
    assert.match(readOut, /Mode:\s+first/);

    await captureLog(() => runDeviceSeriesPlayback('Office', { set: 'random' }, deps));
    assert.deepEqual(commands[1], { cmd: 'setSeriesPlayback', req: { seriesPlayback: 'random' } });

    const autoJson = await captureLog(() =>
      runDeviceSeriesPlayback('Office', { set: 'auto', json: true }, deps)
    );
    assert.deepEqual(commands[2], { cmd: 'setSeriesPlayback', req: { seriesPlayback: null } });
    assert.equal(JSON.parse(autoJson).seriesPlayback, null);
  });

  test('reads and toggles analytics and beta features', async () => {
    const { commands, deps } = enrolledFF1('owner', (claims) => {
      if (claims.cmd === 'getDeviceStatus') {
        return {
          ok: true,
          res: { contract: '2', analyticsDisabled: true, betaFeaturesEnabled: false },
        };
      }
      return { ok: true, res: { ok: true } };
    });

    const aRead = await captureLog(() => runDeviceAnalytics('Office', {}, deps));
    assert.match(aRead, /Analytics:\s+Disabled/);
    await captureLog(() => runDeviceAnalytics('Office', { enable: true }, deps));
    assert.deepEqual(commands[1], { cmd: 'analyticsToggle', req: { enabled: true } });

    const bRead = await captureLog(() => runDeviceBeta('Office', {}, deps));
    assert.match(bRead, /Beta features:\s+Disabled/);
    await captureLog(() => runDeviceBeta('Office', { enable: true }, deps));
    assert.deepEqual(commands[3], { cmd: 'betaFeaturesToggle', req: { enabled: true } });
  });
});

describe('device gamepad', () => {
  test('reads and sets the gamepad permission', async () => {
    const { commands, deps } = enrolledFF1('owner', (claims) =>
      claims.cmd === 'getArtworkPermissions'
        ? {
            ok: true,
            res: { message: { ok: true, artworkPermissions: { gamepad: false } } },
          }
        : { ok: true, res: { message: { ok: true, outcome: 'accepted' } } }
    );

    const read = await captureLog(() => runDeviceGamepad('Office', {}, deps));
    assert.match(read, /Gamepad access:\s+Disabled/);
    await captureLog(() => runDeviceGamepad('Office', { enable: true }, deps));
    const off = await captureLog(() =>
      runDeviceGamepad('Office', { disable: true, json: true }, deps)
    );
    assert.equal(JSON.parse(off).gamepadEnabled, false);
    assert.deepEqual(commands, [
      { cmd: 'getArtworkPermissions', req: {} },
      { cmd: 'setArtworkPermissions', req: { gamepad: true } },
      { cmd: 'setArtworkPermissions', req: { gamepad: false } },
    ]);
  });

  test('names an FF OS update when the FF1 refuses the command', async () => {
    // What FF OS answers: 3.2.6, then a new controld with an older player.
    for (const message of [
      { ok: false, code: 'invalid_params', error: 'unsupported player command "x"' },
      { ok: false, code: 'unsupported', error: 'This player has no gamepad permission' },
    ]) {
      const { deps } = enrolledFF1('owner', () => ({ ok: true, res: { message } }));
      for (const options of [{}, { enable: true }]) {
        await assert.rejects(
          () => runDeviceGamepad('Office', options, deps),
          (error: CommandFailure) =>
            error.message === message.error && /update FF OS/.test(error.details ?? '')
        );
      }
      fs.rmSync(store.dir, { recursive: true, force: true });
    }
  });

  test('never reports success on a reply that does not confirm the setting', async () => {
    const { deps } = enrolledFF1('owner', () => ({ ok: true, res: {} }));
    for (const options of [{}, { enable: true }, { disable: true }]) {
      await assert.rejects(
        () => runDeviceGamepad('Office', options, deps),
        /does not support the gamepad access setting/
      );
    }
  });
});
