/**
 * Unit & integration tests for FF1 device sleep, wake, schedule, status, and
 * synced rename actions (`src/commands/helpers/device-settings.ts`).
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
  formatScheduleDays,
  parseClockTime,
  parseScheduleDays,
  runDeviceRename,
  runDeviceSchedule,
  runDeviceSleep,
  runDeviceStatus,
  runDeviceWake,
  sanitizeDeviceName,
} from '../src/commands/helpers/device-settings';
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
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ff1-settings-'));
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify(
      {
        defaultDuration: 10,
        ff1Devices: {
          devices: [
            { ...device, apiKey: 'KEY-1' },
            { name: 'Studio', id: 'FF1-OTHER', host: 'http://192.168.1.99:1111' },
          ],
        },
      },
      null,
      2
    )
  );
  process.chdir(home);
  store = { dir: path.join(home, 'controllers') };
});

afterEach(() => {
  process.chdir(originalCwd);
  fs.rmSync(home, { recursive: true, force: true });
});

describe('schedule parsers and formatters', () => {
  test('parseClockTime normalizes valid 24-hour times and rejects invalid values', () => {
    assert.equal(parseClockTime('7:30'), '07:30');
    assert.equal(parseClockTime('22:00'), '22:00');
    assert.equal(parseClockTime('00:00'), '00:00');
    assert.equal(parseClockTime('23:59'), '23:59');
    for (const bad of ['24:00', '12:60', '7:5', 'abc', '']) {
      assert.throws(() => parseClockTime(bad), CommandFailure);
    }
  });

  test('parseScheduleDays canonicalizes tokens and aliases', () => {
    assert.deepEqual(parseScheduleDays('fri, mon, wed, mon'), ['mon', 'wed', 'fri']);
    assert.deepEqual(parseScheduleDays('weekdays'), ['mon', 'tue', 'wed', 'thu', 'fri']);
    assert.deepEqual(parseScheduleDays('weekends'), ['sun', 'sat']);
    assert.deepEqual(parseScheduleDays('all'), ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']);
    assert.deepEqual(parseScheduleDays('everyday'), [
      'sun',
      'mon',
      'tue',
      'wed',
      'thu',
      'fri',
      'sat',
    ]);
    for (const bad of ['', ' , ', 'monday', 'mon,foo']) {
      assert.throws(() => parseScheduleDays(bad), CommandFailure);
    }
  });

  test('formatScheduleDays renders friendly labels', () => {
    assert.equal(formatScheduleDays(undefined), 'Every day');
    assert.equal(formatScheduleDays([]), 'Every day');
    assert.equal(
      formatScheduleDays(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']),
      'Every day'
    );
    assert.equal(formatScheduleDays(['mon', 'tue', 'wed', 'thu', 'fri']), 'Weekdays (Mon–Fri)');
    assert.equal(formatScheduleDays(['sat', 'sun']), 'Weekends (Sat, Sun)');
    assert.equal(formatScheduleDays(['wed', 'mon']), 'Mon, Wed');
  });
});

describe('device sleep & wake', () => {
  test('device sleep works with a controller grant and prints scheduled wake', async () => {
    const { commands, deps } = enrolledFF1('controller', () => ({
      ok: true,
      res: {
        ok: true,
        sleepSchedule: {
          enabled: true,
          sleepTime: '22:00',
          wakeTime: '07:30',
          currentState: 'sleeping',
          overrideState: 'sleeping',
          overrideUntil: '2026-12-11T07:30:00-08:00',
        },
      },
    }));

    const out = await captureLog(() => runDeviceSleep('Office', {}, deps));
    assert.equal(commands.length, 1);
    assert.equal(commands[0].cmd, 'sleepNow');
    assert.match(out, /Office is now sleeping/);
    assert.match(out, /Scheduled wake at 2026-12-11T07:30:00-08:00/);
  });

  test('device wake supports --json output', async () => {
    const { commands, deps } = enrolledFF1('controller', () => ({
      ok: true,
      res: {
        ok: true,
        sleepSchedule: {
          enabled: true,
          sleepTime: '22:00',
          wakeTime: '07:30',
          currentState: 'awake',
          overrideState: 'awake',
          overrideUntil: '2026-12-10T22:00:00-08:00',
        },
      },
    }));

    const out = await captureLog(() => runDeviceWake(undefined, { json: true }, deps));
    assert.equal(commands[0].cmd, 'wakeNow');
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.device, 'Office');
    assert.equal(parsed.sleepSchedule.currentState, 'awake');
  });

  test('device wake --json keeps stdout valid JSON when falling back to legacy relayer', async () => {
    const originalErr = console.error;
    const stderrLines: string[] = [];
    console.error = (...args: unknown[]) => {
      stderrLines.push(args.map(String).join(' '));
    };
    try {
      const fetchFn: typeof fetch = async () =>
        json(200, {
          message: {
            ok: true,
            sleepSchedule: { enabled: false, currentState: 'awake' },
          },
        });
      const out = await captureLog(() =>
        runDeviceWake(
          'Office',
          { json: true },
          {
            fetchFn,
            controllerStore: store,
            lanProbeFn: async () => false,
            getTopicIdFn: () => 'topic-xyz',
            getRelayerConfigFn: () => ({ baseUrl: 'https://relay.example.com' }),
          }
        )
      );
      const parsed = JSON.parse(out);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.transport, 'relayer');
      assert.equal(stderrLines.length, 1);
      assert.match(stderrLines[0], /falling back to the FF1 relayer/);
    } finally {
      console.error = originalErr;
    }
  });
});

describe('device schedule', () => {
  test('reads current schedule when no mutation flags are given', async () => {
    const { commands, deps } = enrolledFF1('controller', () => ({
      ok: true,
      res: {
        contract: '2',
        deviceName: 'Office',
        sleepSchedule: {
          enabled: true,
          sleepTime: '22:00',
          wakeTime: '07:30',
          days: ['mon', 'tue', 'wed', 'thu', 'fri'],
          currentState: 'awake',
          nextTransitionAt: '2026-12-10T22:00:00-08:00',
        },
      },
    }));

    const out = await captureLog(() => runDeviceSchedule('Office', {}, deps));
    assert.equal(commands.length, 1);
    assert.equal(commands[0].cmd, 'getDeviceStatus');
    assert.match(out, /Sleep Schedule — Office/);
    assert.match(out, /22:00 → 07:30/);
    assert.match(out, /Weekdays \(Mon–Fri\)/);
  });

  test('explicit --enable with times/days sends a single setSleepSchedule', async () => {
    const { commands, deps } = enrolledFF1('controller', (claims) => ({
      ok: true,
      res: {
        ok: true,
        sleepSchedule: {
          ...(claims.req as Record<string, unknown>),
          currentState: 'awake',
        },
      },
    }));

    const out = await captureLog(() =>
      runDeviceSchedule(
        'Office',
        { enable: true, sleep: '23:00', wake: '8:00', days: 'weekdays' },
        deps
      )
    );
    assert.equal(commands.length, 1);
    assert.equal(commands[0].cmd, 'setSleepSchedule');
    assert.deepEqual(commands[0].req, {
      enabled: true,
      sleepTime: '23:00',
      wakeTime: '08:00',
      days: ['mon', 'tue', 'wed', 'thu', 'fri'],
    });
    assert.match(out, /Updated sleep schedule on Office/);
  });

  test('partial update without --enable/--disable reads current status to preserve enabled=true', async () => {
    const { commands, deps } = enrolledFF1('controller', (claims) => {
      if (claims.cmd === 'getDeviceStatus') {
        return {
          kind: 'reply',
          ok: true,
          res: {
            contract: '2',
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
          ok: true,
          sleepSchedule: {
            enabled: true,
            sleepTime: '22:00',
            wakeTime: '08:30',
            currentState: 'awake',
          },
        },
      };
    });

    await captureLog(() => runDeviceSchedule('Office', { wake: '08:30' }, deps));
    assert.deepEqual(
      commands.map((c) => c.cmd),
      ['getDeviceStatus', 'setSleepSchedule']
    );
    assert.deepEqual(commands[1].req, {
      enabled: true,
      wakeTime: '08:30',
    });
  });

  test('partial update fails instead of disabling when getDeviceStatus omits sleepSchedule', async () => {
    const { commands, deps } = enrolledFF1('controller', () => ({
      ok: true,
      res: { contract: '2', deviceName: 'Office' },
    }));
    await assert.rejects(
      () => runDeviceSchedule('Office', { wake: '08:30' }, deps),
      (err: unknown) =>
        err instanceof CommandFailure && /did not report a sleep schedule/i.test(err.message)
    );
    assert.deepEqual(
      commands.map((c) => c.cmd),
      ['getDeviceStatus']
    );
  });

  test('rejects --enable and --disable together before touching the network', async () => {
    const { commands, deps } = enrolledFF1('controller', () => ({
      ok: true,
      res: { ok: true },
    }));
    await assert.rejects(
      () => runDeviceSchedule('Office', { enable: true, disable: true }, deps),
      CommandFailure
    );
    assert.equal(commands.length, 0);
  });
});

describe('device status', () => {
  test('combines getDeviceStatus and checkStatus in human and JSON output', async () => {
    const { commands, deps } = enrolledFF1('controller', (claims) => {
      if (claims.cmd === 'getDeviceStatus') {
        return {
          ok: true,
          res: {
            contract: '2',
            deviceName: 'Office Frame',
            installedVersion: '3.2.0',
            latestVersion: '3.3.0',
            screenRotation: 'landscape',
            volume: 65,
            isMuted: false,
            connectedWifi: 'StudioNet',
            lanHost: '192.168.1.50',
            control: { lan: 'closed' },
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
            index: 1,
            isPaused: false,
            shuffle: true,
            loopMode: 'none',
            playlist: {
              title: 'Season 01',
              items: [{ title: 'First Work' }, { title: 'Second Work' }],
            },
          },
        },
      };
    });

    const out = await captureLog(() => runDeviceStatus('Office', {}, deps));
    assert.deepEqual(
      commands.map((c) => c.cmd),
      ['getDeviceStatus', 'checkStatus']
    );
    assert.match(out, /FF1 Status — Office Frame/);
    assert.match(out, /3\.2\.0.*update available: 3\.3\.0/);
    assert.match(out, /Awake/);
    assert.match(out, /Season 01 — item 2\/2 \(shuffle\)/);
    assert.doesNotMatch(out, /loop: none/);
    assert.match(out, /Work: Second Work/);
    assert.match(out, /Orientation:\s+landscape/);
    assert.match(out, /Volume:\s+65%/);
    assert.match(out, /Wi-Fi:\s+StudioNet/);
    assert.match(out, /LAN control:\s+closed/);

    const jsonOut = await captureLog(() => runDeviceStatus('Office', { json: true }, deps));
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.deviceStatus.installedVersion, '3.2.0');
    assert.equal(parsed.playerStatus.playlist.title, 'Season 01');
  });

  test('renders summary-form checkStatus (playlistSummary.itemCount and currentItem)', async () => {
    const { deps } = enrolledFF1('controller', (claims) => {
      if (claims.cmd === 'getDeviceStatus') {
        return {
          ok: true,
          res: { contract: '2', deviceName: 'Office', installedVersion: '3.2.0' },
        };
      }
      return {
        ok: true,
        res: {
          message: {
            ok: true,
            index: 4,
            loopMode: 'one',
            playlistSummary: { title: 'Big Exhibition', itemCount: 250 },
            currentItem: { title: 'Piece Five' },
          },
        },
      };
    });

    const out = await captureLog(() => runDeviceStatus('Office', {}, deps));
    assert.match(out, /Big Exhibition — item 5\/250 \(loop: one\)/);
    assert.match(out, /Work: Piece Five/);
  });

  test('selects current work from playback order (currentItem / items) when shuffled', async () => {
    const { deps } = enrolledFF1('controller', (claims) => {
      if (claims.cmd === 'getDeviceStatus') {
        return {
          ok: true,
          res: { contract: '2', deviceName: 'Office', installedVersion: '3.2.4' },
        };
      }
      return {
        ok: true,
        res: {
          message: {
            ok: true,
            index: 0,
            shuffle: true,
            playlist: {
              title: 'Shuffled Show',
              items: [{ title: 'First' }, { title: 'Second' }],
            },
            items: [{ title: 'Second' }, { title: 'First' }],
          },
        },
      };
    });

    const out = await captureLog(() => runDeviceStatus('Office', {}, deps));
    assert.match(out, /Shuffled Show — item 1\/2 \(shuffle\)/);
    assert.match(out, /Work: Second/);
    assert.doesNotMatch(out, /Work: First/);
  });

  test('does not borrow another shuffled item title when current playback item is untitled', async () => {
    const { deps } = enrolledFF1('controller', (claims) => {
      if (claims.cmd === 'getDeviceStatus') {
        return {
          ok: true,
          res: { contract: '2', deviceName: 'Office', installedVersion: '3.2.4' },
        };
      }
      return {
        ok: true,
        res: {
          message: {
            ok: true,
            index: 0,
            shuffle: true,
            playlist: {
              title: 'Shuffled Show',
              items: [{ title: 'First' }, {}],
            },
            items: [{}, { title: 'First' }],
          },
        },
      };
    });

    const out = await captureLog(() => runDeviceStatus('Office', {}, deps));
    assert.match(out, /Shuffled Show — item 1\/2 \(shuffle\)/);
    assert.doesNotMatch(out, /Work: First/);
  });

  test('preserves device status when paired legacy-relayer checkStatus body stream fails', async () => {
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
      () => ({
        ok: true,
        res: { contract: '2', deviceName: 'Office', installedVersion: '3.2.4' },
      })
    );
    let relayerCalls = 0;
    const fetchFn: typeof fetch = async (_input, init) => {
      relayerCalls += 1;
      if (relayerCalls === 1) {
        const answer = fake.handle(JSON.parse(String(init?.body)));
        return json(answer.status, { message: answer.json });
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

    const jsonOut = await captureLog(() =>
      runDeviceStatus(
        'Office',
        { json: true },
        {
          fetchFn,
          controllerStore: store,
          lanProbeFn: async () => false,
          getTopicIdFn: () => 'topic-123',
          getRelayerConfigFn: () => ({ baseUrl: 'https://relay.example.com' }),
          noticeFn: () => {},
        }
      )
    );
    const parsed = JSON.parse(jsonOut);
    assert.equal(relayerCalls, 2, 'checkStatus must not be resent after body disconnect');
    assert.equal(parsed.transport, 'relayer');
    assert.equal(parsed.deviceStatus.installedVersion, '3.2.4');
    assert.equal(parsed.playerStatus, null);
  });

  test('still prints device status when checkStatus fails', async () => {
    const { deps } = enrolledFF1('controller', (claims) => {
      if (claims.cmd === 'getDeviceStatus') {
        return {
          ok: true,
          res: {
            contract: '2',
            deviceName: 'Office',
            installedVersion: '3.2.0',
          },
        };
      }
      return {
        ok: false,
        code: 'command_failed',
        res: { error: 'player restarting' },
      };
    });

    const out = await captureLog(() => runDeviceStatus('Office', {}, deps));
    assert.match(out, /FF1 Status — Office/);
    assert.match(out, /Displaying:\s+unavailable/);
  });
});

describe('device rename (synced)', () => {
  test('sanitizeDeviceName matches feral-controld devicename.Sanitize rules', () => {
    assert.equal(sanitizeDeviceName('  Gallery\t\nWall  '), 'Gallery Wall');
    assert.equal(sanitizeDeviceName('Room\u200B\u2060\u202E 1'), 'Room 1');
    assert.equal(sanitizeDeviceName('Living\u00A0Room'), 'Living\u00A0Room');
    assert.equal(sanitizeDeviceName('\u200B\uFEFF'), '');
    assert.equal(sanitizeDeviceName('a'.repeat(40)), 'a'.repeat(32));
    assert.equal(sanitizeDeviceName(`${'a'.repeat(31)} b`), 'a'.repeat(31));
  });

  test('syncs setDeviceName on the FF1 and persists its canonical returned name to config.json', async () => {
    const { commands, deps } = enrolledFF1('owner', () => ({
      ok: true,
      res: { ok: true, deviceName: 'Gallery Wall' },
    }));

    const out = await captureLog(() =>
      runDeviceRename(
        'Office',
        '  Gallery\tWall  ',
        { configPath: path.join(home, 'config.json') },
        deps
      )
    );
    assert.equal(commands.length, 1);
    assert.equal(commands[0].cmd, 'setDeviceName');
    assert.deepEqual(commands[0].req, { name: 'Gallery Wall' });
    assert.match(out, /Renamed device: Office → Gallery Wall/);

    const written = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.equal(written.ff1Devices.devices[0].name, 'Gallery Wall');
    assert.equal(written.ff1Devices.devices[0].apiKey, 'KEY-1');
    assert.equal(written.ff1Devices.devices[0].id, DEVICE_ID);
    assert.equal(written.defaultDuration, 10);
  });

  test('surfaces FF1 permission_denied and leaves config.json untouched', async () => {
    const configPath = path.join(home, 'config.json');
    const before = fs.readFileSync(configPath, 'utf8');
    const { commands, deps } = enrolledFF1('controller', () => ({
      ok: false,
      code: 'permission_denied',
    }));

    await assert.rejects(
      () => runDeviceRename('Office', 'Gallery', { configPath }, deps),
      (err: unknown) => err instanceof CommandFailure && /owner/i.test(err.message)
    );
    assert.equal(commands.length, 1);
    assert.equal(fs.readFileSync(configPath, 'utf8'), before);
  });

  test('rejects invisible-only names and sanitized conflicts before touching the FF1', async () => {
    const configPath = path.join(home, 'config.json');
    const before = fs.readFileSync(configPath, 'utf8');
    const { commands, deps } = enrolledFF1('owner', () => ({
      ok: true,
      res: { ok: true },
    }));

    await assert.rejects(
      () => runDeviceRename('Office', '\u200B\u2060', { configPath }, deps),
      (err: unknown) => err instanceof CommandFailure && /must not be empty/i.test(err.message)
    );
    await assert.rejects(
      () => runDeviceRename('Office', '  Studio\u200B  ', { configPath }, deps),
      (err: unknown) => err instanceof CommandFailure && /already used/i.test(err.message)
    );
    assert.equal(commands.length, 0);
    assert.equal(fs.readFileSync(configPath, 'utf8'), before);
  });

  test('refuses to overwrite config.json with requested name if FF1 returns empty deviceName', async () => {
    const configPath = path.join(home, 'config.json');
    const before = fs.readFileSync(configPath, 'utf8');
    const { deps } = enrolledFF1('owner', () => ({
      ok: true,
      res: { ok: true, deviceName: '' },
    }));

    await assert.rejects(
      () => runDeviceRename('Office', 'Gallery', { configPath }, deps),
      (err: unknown) =>
        err instanceof CommandFailure && /cleared its device name/i.test(err.message)
    );
    assert.equal(fs.readFileSync(configPath, 'utf8'), before);
  });

  test('clears on-device name via --clear and resets local handle to lowercase device ID', async () => {
    const configPath = path.join(home, 'config.json');
    const { commands, deps } = enrolledFF1('owner', () => ({
      ok: true,
      res: { ok: true, deviceName: '' },
    }));

    const out = await captureLog(() =>
      runDeviceRename('Office', undefined, { clear: true, configPath }, deps)
    );
    assert.equal(commands.length, 1);
    assert.equal(commands[0].cmd, 'setDeviceName');
    assert.deepEqual(commands[0].req, { name: '' });
    assert.match(out, /Cleared device name on Office/);

    const written = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(written.ff1Devices.devices[0].name, DEVICE_ID.toLowerCase());
  });

  test('rejects passing both <new-name> and --clear, or neither', async () => {
    const configPath = path.join(home, 'config.json');
    const { commands, deps } = enrolledFF1('owner', () => ({
      ok: true,
      res: { ok: true },
    }));
    await assert.rejects(
      () => runDeviceRename('Office', 'Gallery', { clear: true, configPath }, deps),
      CommandFailure
    );
    await assert.rejects(
      () => runDeviceRename('Office', undefined, { configPath }, deps),
      CommandFailure
    );
    assert.equal(commands.length, 0);
  });

  test('fails locally on name conflict without contacting the FF1', async () => {
    const configPath = path.join(home, 'config.json');
    const before = fs.readFileSync(configPath, 'utf8');
    const { commands, deps } = enrolledFF1('owner', () => ({
      ok: true,
      res: { ok: true },
    }));

    await assert.rejects(
      () => runDeviceRename('Office', 'Studio', { configPath }, deps),
      (err: unknown) => err instanceof CommandFailure && /already used/i.test(err.message)
    );
    assert.equal(commands.length, 0);
    assert.equal(fs.readFileSync(configPath, 'utf8'), before);
  });
});
