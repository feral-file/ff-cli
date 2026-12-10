/**
 * Unit & FakeFF1 tests for Slice 2 FF1 controller-tier device controls:
 * `device rotate`, `device volume`, `device panel`, `device settings`,
 * `device duration`, and `device reboot`.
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
  parseDurationSetting,
  parsePanelAction,
  parsePercent,
  runDeviceAutoUpdate,
  runDeviceDuration,
  runDevicePanel,
  runDeviceReboot,
  runDeviceRotate,
  runDeviceSettings,
  runDeviceVolume,
} from '../src/commands/helpers/device-controls';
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

function enrolledFF1(decide: (claims: Record<string, unknown>) => FakeAnswer) {
  createController({ profile, label: 'cli' }, store);
  markEnrolled(DEVICE_ID, { role: 'controller', nk: NK }, store);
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
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ff1-controls-'));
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

describe('Slice 2 parsers', () => {
  test('parsePercent accepts integers 0..100 and rejects decimals/units/out-of-range', () => {
    assert.equal(parsePercent('0', 'volume'), 0);
    assert.equal(parsePercent('50', 'volume'), 50);
    assert.equal(parsePercent('100', 'volume'), 100);
    for (const bad of ['-1', '101', '50.5', '50%', 'abc', '']) {
      assert.throws(() => parsePercent(bad, 'volume'), CommandFailure);
    }
  });

  test('parseDurationSetting accepts positive numbers and auto', () => {
    assert.equal(parseDurationSetting('auto'), null);
    assert.equal(parseDurationSetting(' AUTO '), null);
    assert.equal(parseDurationSetting('60'), 60);
    assert.equal(parseDurationSetting('12.5'), 12.5);
    for (const bad of ['0', '-5', '10s', 'abc', '']) {
      assert.throws(() => parseDurationSetting(bad), CommandFailure);
    }
  });

  test('parsePanelAction enforces at most one setting per invocation', () => {
    assert.equal(parsePanelAction({}), null);
    assert.deepEqual(parsePanelAction({ brightness: '70' }), { action: 'brightness', value: 70 });
    assert.deepEqual(parsePanelAction({ mute: 'ON' }), { action: 'mute', value: 'on' });
    assert.deepEqual(parsePanelAction({ power: 'Standby' }), { action: 'power', value: 'standby' });
    assert.throws(() => parsePanelAction({ brightness: '50', contrast: '60' }), CommandFailure);
  });
});

describe('device rotate', () => {
  test('sends explicit clockwise:true by default and clockwise:false with --counterclockwise', async () => {
    const { commands, deps } = enrolledFF1((claims) => ({
      ok: true,
      res: {
        orientation: (claims.req as { clockwise: boolean }).clockwise ? 'portrait' : 'landscape',
      },
    }));

    const out = await captureLog(() => runDeviceRotate('Office', {}, deps));
    assert.deepEqual(commands[0], { cmd: 'rotate', req: { clockwise: true } });
    assert.match(out, /Rotated Office clockwise → portrait/);

    const jsonOut = await captureLog(() =>
      runDeviceRotate('Office', { counterclockwise: true, json: true }, deps)
    );
    assert.deepEqual(commands[1], { cmd: 'rotate', req: { clockwise: false } });
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.clockwise, false);
    assert.equal(parsed.orientation, 'landscape');
  });
});

describe('device volume', () => {
  test('reads current volume and mute state when no flags are given', async () => {
    const { commands, deps } = enrolledFF1(() => ({
      ok: true,
      res: { contract: '2', volume: 45, isMuted: false },
    }));

    const out = await captureLog(() => runDeviceVolume('Office', {}, deps));
    assert.equal(commands[0].cmd, 'getDeviceStatus');
    assert.match(out, /Volume:\s+45%/);
    assert.match(out, /Muted:\s+No/);
  });

  test('sets volume via setVolume and converges --mute via getDeviceStatus + toggleMute', async () => {
    const { commands, deps } = enrolledFF1((claims) => {
      if (claims.cmd === 'getDeviceStatus') {
        return { ok: true, res: { contract: '2', volume: 50, isMuted: false } };
      }
      return { ok: true, res: { ok: true } };
    });

    const out = await captureLog(() => runDeviceVolume('Office', { set: '60', mute: true }, deps));
    assert.deepEqual(
      commands.map((c) => c.cmd),
      ['setVolume', 'getDeviceStatus', 'toggleMute']
    );
    assert.deepEqual(commands[0].req, { percent: 60 });
    assert.match(out, /volume set to 60%, muted/);
  });

  test('skips toggleMute when already in the desired mute state', async () => {
    const { commands, deps } = enrolledFF1(() => ({
      ok: true,
      res: { contract: '2', volume: 50, isMuted: true },
    }));

    const out = await captureLog(() => runDeviceVolume('Office', { mute: true }, deps));
    assert.deepEqual(
      commands.map((c) => c.cmd),
      ['getDeviceStatus']
    );
    assert.match(out, /already muted/);
  });

  test('refuses --mute when device does not report isMuted and rejects --mute + --unmute', async () => {
    const { commands, deps } = enrolledFF1(() => ({
      ok: true,
      res: { contract: '2', volume: 50 },
    }));

    await assert.rejects(
      () => runDeviceVolume('Office', { mute: true, unmute: true }, deps),
      CommandFailure
    );
    assert.equal(commands.length, 0);

    await assert.rejects(
      () => runDeviceVolume('Office', { mute: true }, deps),
      (err: unknown) =>
        err instanceof CommandFailure && /did not report mute state/i.test(err.message)
    );
    assert.equal(commands.length, 1);
  });
});

describe('device panel', () => {
  test('reads ddcPanelStatus and preserves per-field errors', async () => {
    const { commands, deps } = enrolledFF1(() => ({
      ok: true,
      res: {
        monitor: 'FFP-27',
        brightness: 75,
        contrast: 50,
        power: 'on',
        errors: { volume: 'unsupported VCP' },
      },
    }));

    const out = await captureLog(() => runDevicePanel('Office', {}, deps));
    assert.equal(commands[0].cmd, 'ddcPanelStatus');
    assert.match(out, /Monitor:\s+FFP-27/);
    assert.match(out, /Brightness:\s+75%/);
    assert.match(out, /volume:.*unavailable \(unsupported VCP\)/);
  });

  test('fails non-zero when ddcPanelStatus returns only errors and no readable fields', async () => {
    const { deps } = enrolledFF1(() => ({
      ok: true,
      res: { errors: { brightness: 'no display', contrast: 'no display' } },
    }));

    await assert.rejects(
      () => runDevicePanel('Office', {}, deps),
      (err: unknown) =>
        err instanceof CommandFailure && /DDC panel status unavailable/i.test(err.message)
    );
  });

  test('sends single ddcPanelControl action for brightness/power', async () => {
    const { commands, deps } = enrolledFF1(() => ({ ok: true, res: { ok: true } }));

    const out = await captureLog(() => runDevicePanel('Office', { brightness: '40' }, deps));
    assert.deepEqual(commands[0], {
      cmd: 'ddcPanelControl',
      req: { action: 'brightness', value: 40 },
    });
    assert.match(out, /Set panel brightness to 40%/);

    const jsonOut = await captureLog(() =>
      runDevicePanel('Office', { power: 'standby', json: true }, deps)
    );
    assert.deepEqual(commands[1], {
      cmd: 'ddcPanelControl',
      req: { action: 'power', value: 'standby' },
    });
    assert.equal(JSON.parse(jsonOut).value, 'standby');
  });
});

describe('device settings & duration', () => {
  test('reads saved display settings from checkStatus and updates via isSaved:true', async () => {
    const { commands, deps } = enrolledFF1((claims) => {
      if (claims.cmd === 'checkStatus') {
        return {
          ok: true,
          res: {
            message: {
              ok: true,
              deviceSettings: { framing: 'artwork', scaling: 'fit', tombstone: 'timed' },
            },
          },
        };
      }
      return { ok: true, res: { message: { ok: true } } };
    });

    const readOut = await captureLog(() => runDeviceSettings('Office', {}, deps));
    assert.equal(commands[0].cmd, 'checkStatus');
    assert.match(readOut, /Framing:\s+artwork/);
    assert.match(readOut, /Tombstone:\s+timed/);
    assert.match(readOut, /Effective scaling:\s+fit \(current work\)/);

    const readJson = await captureLog(() => runDeviceSettings('Office', { json: true }, deps));
    const parsedRead = JSON.parse(readJson);
    assert.deepEqual(parsedRead.settings, { framing: 'artwork', tombstone: 'timed' });
    assert.equal(parsedRead.effectiveScaling, 'fit');

    const writeOut = await captureLog(() =>
      runDeviceSettings('Office', { framing: 'fill', tombstone: 'off' }, deps)
    );
    assert.deepEqual(commands[2], {
      cmd: 'updateDisplaySettings',
      req: { isSaved: true, framing: 'fill', tombstone: 'off' },
    });
    assert.match(writeOut, /framing=fill, tombstone=off/);
  });

  test('reads and sets default duration (including auto -> null)', async () => {
    const { commands, deps } = enrolledFF1((claims) => {
      if (claims.cmd === 'checkStatus') {
        return {
          ok: true,
          res: { message: { ok: true, deviceSettings: { defaultDuration: 120 } } },
        };
      }
      return { ok: true, res: { message: { ok: true } } };
    });

    const readOut = await captureLog(() => runDeviceDuration('Office', {}, deps));
    assert.match(readOut, /Duration:\s+120s/);

    await captureLog(() => runDeviceDuration('Office', { set: '30' }, deps));
    assert.deepEqual(commands[1], {
      cmd: 'updateDefaultDuration',
      req: { durationSeconds: 30 },
    });

    const autoJson = await captureLog(() =>
      runDeviceDuration('Office', { set: 'auto', json: true }, deps)
    );
    assert.deepEqual(commands[2], {
      cmd: 'updateDefaultDuration',
      req: { durationSeconds: null },
    });
    assert.equal(JSON.parse(autoJson).durationSeconds, null);
  });
});

describe('device reboot', () => {
  test('sends reboot and reports reboot requested', async () => {
    const { commands, deps } = enrolledFF1(() => ({ ok: true, res: { ok: true } }));

    const out = await captureLog(() => runDeviceReboot('Office', {}, deps));
    assert.deepEqual(commands[0], { cmd: 'reboot', req: {} });
    assert.match(out, /Reboot requested on Office/);

    const jsonOut = await captureLog(() => runDeviceReboot('Office', { json: true }, deps));
    assert.equal(JSON.parse(jsonOut).rebootRequested, true);
  });
});

describe('device auto-update', () => {
  test('reads current automatic update setting via getAutoUpdate', async () => {
    const { commands, deps } = enrolledFF1(() => ({
      ok: true,
      res: { ok: true, autoUpdate: true },
    }));

    const out = await captureLog(() => runDeviceAutoUpdate('Office', {}, deps));
    assert.deepEqual(commands[0], { cmd: 'getAutoUpdate', req: {} });
    assert.match(out, /Automatic updates:\s+.*On/);

    const jsonOut = await captureLog(() => runDeviceAutoUpdate('Office', { json: true }, deps));
    assert.equal(JSON.parse(jsonOut).autoUpdate, true);
  });

  test('sets automatic updates via setAutoUpdate (--off and --on)', async () => {
    const { commands, deps } = enrolledFF1((claims) => ({
      ok: true,
      res: { ok: true, autoUpdate: (claims.req as { autoUpdate: boolean }).autoUpdate },
    }));

    const offOut = await captureLog(() => runDeviceAutoUpdate('Office', { off: true }, deps));
    assert.deepEqual(commands[0], { cmd: 'setAutoUpdate', req: { autoUpdate: false } });
    assert.match(offOut, /Automatic updates turned off on Office/);

    const onJson = await captureLog(() =>
      runDeviceAutoUpdate('Office', { on: true, json: true }, deps)
    );
    assert.deepEqual(commands[1], { cmd: 'setAutoUpdate', req: { autoUpdate: true } });
    const parsed = JSON.parse(onJson);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.autoUpdate, true);
  });

  test('rejects passing both --on and --off and fails cleanly when firmware omits autoUpdate', async () => {
    const { commands, deps } = enrolledFF1(() => ({ ok: true, res: { ok: true } }));

    await assert.rejects(
      () => runDeviceAutoUpdate('Office', { on: true, off: true }, deps),
      CommandFailure
    );
    assert.equal(commands.length, 0);

    await assert.rejects(
      () => runDeviceAutoUpdate('Office', {}, deps),
      (err: unknown) =>
        err instanceof CommandFailure && /did not report automatic update state/i.test(err.message)
    );
    assert.equal(commands.length, 1);
  });
});
