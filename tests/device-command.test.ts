/**
 * Tests for the shared FF1 device command runner (`src/utilities/device-command.ts`).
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
import { runDeviceCommand, unwrapCommandPayload } from '../src/utilities/device-command';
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

function enroll(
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
  const fetchFn: typeof fetch = async (_input, init) => {
    const answer = fake.handle(JSON.parse(String(init?.body)));
    return json(answer.status, answer.json);
  };
  return { fake, seen: fake.seen, fetchFn };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ff1-devcmd-'));
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ ff1Devices: { devices: [device] } })
  );
  process.chdir(home);
  store = { dir: path.join(home, 'controllers') };
});

afterEach(() => {
  process.chdir(originalCwd);
  fs.rmSync(home, { recursive: true, force: true });
});

describe('unwrapCommandPayload', () => {
  test('unwraps nested message objects up to two levels', () => {
    assert.deepEqual(unwrapCommandPayload({ ok: true, a: 1 }), { ok: true, a: 1 });
    assert.deepEqual(unwrapCommandPayload({ message: { ok: true, index: 2 } }), {
      ok: true,
      index: 2,
    });
    assert.deepEqual(unwrapCommandPayload({ message: { message: { ok: true, index: 3 } } }), {
      ok: true,
      index: 3,
    });
    // String message values stay untouched
    assert.deepEqual(unwrapCommandPayload({ ok: false, message: 'bad' }), {
      ok: false,
      message: 'bad',
    });
  });
});

describe('runDeviceCommand — secure path', () => {
  test('sends a controller-tier command over a sealed envelope and returns unwrapped data', async () => {
    const { seen, fetchFn } = enroll('controller', (claims) => ({
      ok: true,
      res:
        claims.cmd === 'checkStatus'
          ? { message: { ok: true, index: 1, playlist: { title: 'Demo' } } }
          : { ok: true, sleepSchedule: { enabled: true, currentState: 'sleeping' } },
    }));

    const sleepRes = await runDeviceCommand(
      { deviceName: 'Office', command: 'sleepNow' },
      { fetchFn, controllerStore: store, getTopicIdFn: () => null }
    );
    assert.equal(sleepRes.success, true);
    assert.equal(sleepRes.transport, 'lan');
    assert.deepEqual(sleepRes.data, {
      ok: true,
      sleepSchedule: { enabled: true, currentState: 'sleeping' },
    });
    assert.equal(seen[0].cmd, 'sleepNow');

    const statusRes = await runDeviceCommand(
      { deviceName: 'Office', command: 'checkStatus' },
      { fetchFn, controllerStore: store, getTopicIdFn: () => null }
    );
    assert.equal(statusRes.success, true);
    assert.deepEqual(statusRes.data, { ok: true, index: 1, playlist: { title: 'Demo' } });
  });

  test('lets the FF1 enforce requireOwner even when cached record.role is controller (in-place promotion)', async () => {
    const { seen, fetchFn } = enroll('controller', () => ({
      ok: true,
      res: { ok: true, deviceName: 'Gallery' },
    }));

    const res = await runDeviceCommand(
      {
        deviceName: 'Office',
        command: 'setDeviceName',
        request: { name: 'Gallery' },
        requireOwner: true,
      },
      { fetchFn, controllerStore: store, getTopicIdFn: () => null }
    );
    assert.equal(res.success, true);
    assert.equal(res.data.deviceName, 'Gallery');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].cmd, 'setDeviceName');
  });

  test('maps FF1 permission_denied reply cleanly for requireOwner commands', async () => {
    const { seen, fetchFn } = enroll('controller', () => ({
      ok: false,
      code: 'permission_denied',
    }));

    const res = await runDeviceCommand(
      {
        deviceName: 'Office',
        command: 'setDeviceName',
        request: { name: 'Gallery' },
        requireOwner: true,
      },
      { fetchFn, controllerStore: store, getTopicIdFn: () => null }
    );
    assert.equal(res.success, false);
    assert.equal(res.code, 'permission_denied');
    assert.match(res.error, /owner/i);
    assert.equal(seen.length, 1);
  });

  test('allows requireOwner for an owner-role grant', async () => {
    const { seen, fetchFn } = enroll('owner', () => ({
      ok: true,
      res: { ok: true, deviceName: 'Gallery' },
    }));

    const res = await runDeviceCommand(
      {
        deviceName: 'Office',
        command: 'setDeviceName',
        request: { name: 'Gallery' },
        requireOwner: true,
      },
      { fetchFn, controllerStore: store, getTopicIdFn: () => null }
    );
    assert.equal(res.success, true);
    assert.equal(res.data.deviceName, 'Gallery');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].cmd, 'setDeviceName');
  });

  test('surfaces handler ok:false replies as failures', async () => {
    const { fetchFn } = enroll('controller', () => ({
      ok: true,
      res: { ok: false, error: 'player unavailable' },
    }));

    const res = await runDeviceCommand(
      { deviceName: 'Office', command: 'sleepNow' },
      { fetchFn, controllerStore: store, getTopicIdFn: () => null }
    );
    assert.equal(res.success, false);
    assert.match(res.error, /player unavailable/);
  });
});

describe('runDeviceCommand — plaintext / legacy path', () => {
  test('sends plaintext POST /api/cast when no controller record exists', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return json(200, { ok: true, sleepSchedule: { enabled: false, currentState: 'awake' } });
    };

    const res = await runDeviceCommand(
      { deviceName: 'Office', command: 'wakeNow' },
      { fetchFn, controllerStore: store, getTopicIdFn: () => null }
    );
    assert.equal(res.success, true);
    assert.equal(res.transport, 'lan');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://ff1-fixture1.local:1111/api/cast');
    assert.deepEqual(calls[0].body, { command: 'wakeNow', request: {} });
  });

  test('refuses requireOwner locally when unpaired', async () => {
    let called = false;
    const fetchFn: typeof fetch = async () => {
      called = true;
      return json(200, { ok: true });
    };

    const res = await runDeviceCommand(
      {
        deviceName: 'Office',
        command: 'setDeviceName',
        request: { name: 'Gallery' },
        requireOwner: true,
      },
      { fetchFn, controllerStore: store, getTopicIdFn: () => null }
    );
    assert.equal(res.success, false);
    assert.equal(res.code, 'permission_denied');
    assert.equal(called, false);
  });

  test('maps 403 enrollment_required on plaintext LAN to pairing guidance', async () => {
    const fetchFn: typeof fetch = async () => json(403, { error: { code: 'enrollment_required' } });

    const res = await runDeviceCommand(
      { deviceName: 'Office', command: 'sleepNow' },
      { fetchFn, controllerStore: store, getTopicIdFn: () => null }
    );
    assert.equal(res.success, false);
    assert.equal(res.code, 'enrollment_required');
    assert.match(res.details ?? '', /ff-cli device pair/);
  });

  test('maps 429 Too Many Requests on plaintext LAN to rate-limit guidance', async () => {
    const fetchFn: typeof fetch = async () =>
      new Response('Too many commands, slow down', {
        status: 429,
        statusText: 'Too Many Requests',
      });

    const res = await runDeviceCommand(
      { deviceName: 'Office', command: 'setSleepSchedule', request: { enabled: true } },
      { fetchFn, controllerStore: store, getTopicIdFn: () => null }
    );
    assert.equal(res.success, false);
    assert.equal(res.code, 'rate_limited');
    assert.match(res.error, /rate-limited/);
    assert.match(res.details ?? '', /Wait a few seconds/);
  });

  test('returns a structured failure without falling back when reading the LAN response body throws', async () => {
    let calls = 0;
    const fetchFn: typeof fetch = async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => {
          throw new Error('terminated');
        },
      } as unknown as Response;
    };

    const res = await runDeviceCommand(
      { deviceName: 'Office', command: 'checkStatus' },
      {
        fetchFn,
        controllerStore: store,
        getTopicIdFn: () => 'topic-123',
        getRelayerConfigFn: () => ({ baseUrl: 'https://relay.example.com' }),
      }
    );
    assert.equal(res.success, false);
    assert.equal(calls, 1, 'must not fall back or resend after an ambiguous body disconnect');
    assert.match(res.error, /broke while reading the response/);
    assert.match(res.details ?? '', /terminated/);
  });

  test('does not fall back to relayer for a plaintext mutation after an ambiguous ECONNRESET', async () => {
    let calls = 0;
    const fetchFn: typeof fetch = async () => {
      calls += 1;
      const err = new Error('fetch failed') as Error & { cause?: { code?: string } };
      err.cause = { code: 'ECONNRESET' };
      throw err;
    };

    const res = await runDeviceCommand(
      { deviceName: 'Office', command: 'sleepNow', retry: false },
      {
        fetchFn,
        controllerStore: store,
        getTopicIdFn: () => 'topic-123',
        getRelayerConfigFn: () => ({ baseUrl: 'https://relay.example.com' }),
      }
    );
    assert.equal(res.success, false);
    assert.equal(calls, 1, 'must not resend a mutation after ambiguous delivery');
    assert.match(res.error, /Outcome unknown/);
  });

  test('falls back to relayer for a plaintext mutation on proven connect-phase ECONNREFUSED', async () => {
    const urls: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      urls.push(String(input));
      if (urls.length === 1) {
        const err = new Error('fetch failed') as Error & { cause?: { code?: string } };
        err.cause = { code: 'ECONNREFUSED' };
        throw err;
      }
      return json(200, {
        message: { ok: true, sleepSchedule: { enabled: false, currentState: 'sleeping' } },
      });
    };

    const res = await runDeviceCommand(
      { deviceName: 'Office', command: 'sleepNow', retry: false },
      {
        fetchFn,
        controllerStore: store,
        getTopicIdFn: () => 'topic-123',
        getRelayerConfigFn: () => ({ baseUrl: 'https://relay.example.com' }),
        noticeFn: () => {},
      }
    );
    assert.equal(res.success, true);
    assert.equal(res.transport, 'relayer');
    assert.equal(urls.length, 2);
  });

  test('returns a structured failure when reading the legacy relayer response body throws', async () => {
    let calls = 0;
    const fetchFn: typeof fetch = async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => {
          throw new Error('terminated');
        },
      } as unknown as Response;
    };

    const res = await runDeviceCommand(
      { deviceName: 'Office', command: 'checkStatus', retry: true },
      {
        fetchFn,
        controllerStore: store,
        lanProbeFn: async () => false,
        getTopicIdFn: () => 'topic-123',
        getRelayerConfigFn: () => ({ baseUrl: 'https://relay.example.com' }),
        noticeFn: () => {},
      }
    );
    assert.equal(res.success, false);
    assert.equal(res.transport, 'relayer');
    assert.equal(calls, 1);
    assert.match(res.error, /relayer broke while reading the response/);
    assert.match(res.details ?? '', /terminated/);
  });

  test('falls back to legacy relayer when LAN probe reports unreachable and a topic exists', async () => {
    const urls: string[] = [];
    const notices: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      urls.push(String(input));
      return json(200, {
        message: { ok: true, sleepSchedule: { enabled: true, currentState: 'sleeping' } },
      });
    };

    const res = await runDeviceCommand(
      { deviceName: 'Office', command: 'sleepNow' },
      {
        fetchFn,
        controllerStore: store,
        lanProbeFn: async () => false,
        getTopicIdFn: () => 'topic-123',
        getRelayerConfigFn: () => ({ baseUrl: 'https://relay.example.com' }),
        noticeFn: (msg) => notices.push(msg),
      }
    );
    assert.equal(res.success, true);
    assert.equal(res.transport, 'relayer');
    assert.equal(urls.length, 1);
    assert.match(urls[0], /relay\.example\.com\/api\/cast\?topicID=topic-123/);
    assert.equal(notices.length, 1);
  });
});
