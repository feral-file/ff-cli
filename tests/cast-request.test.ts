/**
 * Cast request planning for large playlists (feral-file/feral-file#3597):
 * reading the FF1's advertised features and limits, and choosing between the
 * compressed, plain and by-URL forms or a local "too large" refusal.
 */

import assert from 'node:assert/strict';
import net from 'node:net';
import { gunzipSync } from 'node:zlib';
import { describe, test } from 'node:test';
import {
  MAX_INFLATED_INLINE_BYTES,
  fitsSealed,
  isUnknownPayloadRefusal,
  planCast,
  readCapabilities,
  tooLargeRefusal,
} from '../src/utilities/control/cast-request';
import { EventEmitter } from 'node:events';
import {
  connectWithin,
  probeLanReachable,
  resetLanProbeCache,
} from '../src/utilities/control/lan-probe';
import type { Playlist } from '../src/types';

/** playlistOf builds a playlist of `count` items, each about `itemBytes` long. */
function playlistOf(count: number, itemBytes = 100): Playlist {
  const items = Array.from({ length: count }, (_, i) => ({
    id: `item-${i}`,
    source: `https://example.org/${i}/${'x'.repeat(Math.max(0, itemBytes - 60))}`,
    duration: 10,
  }));
  return { dpVersion: '1.1.0', id: 'p', title: 'probe', items } as unknown as Playlist;
}

const gz = { features: ['dp1_call_gz'] };
const today = { playlistItems: 4096, playlistBytes: 1_048_576, inlineBytes: 1_048_576 };

describe('readCapabilities', () => {
  test('reads features and limits, bare or in the LAN message wrapper', () => {
    const control = { features: ['dp1_call_gz', 'player_status_summary'], limits: today };
    for (const body of [{ control }, { message: { control } }]) {
      assert.deepEqual(readCapabilities(body), {
        features: ['dp1_call_gz', 'player_status_summary'],
        limits: today,
      });
    }
  });

  test('a status without a control block advertises nothing', () => {
    assert.deepEqual(readCapabilities({ installedVersion: '3.1.0' }), { features: [] });
  });

  test('drops limit members that are not positive integers, and non-string features', () => {
    const caps = readCapabilities({
      control: {
        features: ['dp1_call_gz', 7, null],
        limits: { playlistItems: 0, playlistBytes: 1.5, inlineBytes: 1024, future: 9 },
      },
    });
    assert.deepEqual(caps, { features: ['dp1_call_gz'], limits: { inlineBytes: 1024 } });
    assert.deepEqual(readCapabilities({ control: { limits: 'big' } }), {
      features: [],
      limits: undefined,
    });
  });
});

describe('planCast', () => {
  test('compresses when the FF1 lists dp1_call_gz; the device inflates the exact document', () => {
    const playlist = playlistOf(50);
    const plan = planCast(playlist, { capabilities: { ...gz, limits: today } });
    assert.equal(plan.kind, 'inline');
    assert.equal(plan.kind === 'inline' && plan.compressed, true);
    const req = (plan as { req: Record<string, unknown> }).req;
    assert.deepEqual(Object.keys(req).sort(), ['dp1_call_gz', 'intent']);
    const inflated = gunzipSync(Buffer.from(String(req.dp1_call_gz), 'base64')).toString('utf8');
    assert.equal(inflated, JSON.stringify(playlist));
    assert.deepEqual(req.intent, { action: 'now_display' });
  });

  test('sends plain without the feature, and when no status was read', () => {
    const playlist = playlistOf(5);
    for (const capabilities of [{ features: [] }, undefined]) {
      const plan = planCast(playlist, { capabilities });
      assert.equal(plan.kind, 'inline');
      assert.deepEqual((plan as { req: unknown }).req, {
        dp1_call: playlist,
        intent: { action: 'now_display' },
      });
    }
  });

  test('refuses locally over the advertised item or byte limit', () => {
    const items = planCast(playlistOf(5), {
      capabilities: { ...gz, limits: { playlistItems: 4 } },
    });
    assert.equal(items.kind, 'too_large');
    assert.match((items as { error: string }).error, /5 works; this FF1 plays at most 4/);
    const bytes = planCast(playlistOf(20, 200), {
      capabilities: { ...gz, limits: { playlistBytes: 2048 } },
    });
    assert.equal(bytes.kind, 'too_large');
    assert.match((bytes as { error: string }).error, /this FF1 plays playlists up to 2 KB/);
  });

  test('without limits nothing is checked locally', () => {
    assert.equal(planCast(playlistOf(5000), { capabilities: gz }).kind, 'inline');
  });

  test('compresses only up to inlineBytes; above it the plain form is used when it fits', () => {
    const playlist = playlistOf(40, 200);
    const plan = planCast(playlist, {
      capabilities: { ...gz, limits: { inlineBytes: 1024 } },
    });
    assert.equal(plan.kind, 'inline');
    assert.equal((plan as { compressed: boolean }).compressed, false);
  });

  test('a playlist too large for the plain envelope goes by URL when it came from one', () => {
    // About 3 MB: over the ~2.25 MiB a sealed plain request carries.
    const playlist = playlistOf(3000, 1000);
    assert.equal(fitsSealed({ dp1_call: playlist }), false);
    const plan = planCast(playlist, { sourceUrl: 'https://feed.example/p.json' });
    assert.deepEqual(plan, {
      kind: 'url',
      req: { playlistUrl: 'https://feed.example/p.json', intent: { action: 'now_display' } },
      documentBytes: Buffer.byteLength(JSON.stringify(playlist)),
    });
  });

  test('the same playlist from a file is refused as too large to send', () => {
    const plan = planCast(playlistOf(3000, 1000), { sourceUrl: '/tmp/p.json' });
    assert.equal(plan.kind, 'too_large');
    assert.match((plan as { details: string }).details, /display it by URL/);
  });

  test('without advertised inlineBytes, compression stops at the 2.25 MiB inflate cap', () => {
    const playlist = playlistOf(2600, 1000);
    assert.ok(Buffer.byteLength(JSON.stringify(playlist)) > MAX_INFLATED_INLINE_BYTES);
    const plan = planCast(playlist, { capabilities: gz, sourceUrl: 'https://feed.example/p.json' });
    assert.equal(plan.kind, 'url');
  });

  test('an advertised inlineBytes above 2.25 MiB is trusted: 10,000 items go compressed', () => {
    // feral-file#3597 step 3 limits. About 9 MB, like 10,000 real feed items.
    const playlist = playlistOf(10_000, 900);
    const bytes = Buffer.byteLength(JSON.stringify(playlist));
    assert.ok(bytes > 8 * 1024 * 1024 && bytes < 16 * 1024 * 1024);
    const plan = planCast(playlist, {
      capabilities: {
        ...gz,
        limits: { playlistItems: 10_000, playlistBytes: 16_777_216, inlineBytes: 16_777_216 },
      },
    });
    assert.equal(plan.kind, 'inline');
    assert.equal((plan as { compressed: boolean }).compressed, true);
    const req = (plan as { req: Record<string, unknown> }).req;
    const inflated = gunzipSync(Buffer.from(String(req.dp1_call_gz), 'base64')).toString('utf8');
    assert.equal(inflated, JSON.stringify(playlist));
  });
});

describe('device refusals', () => {
  test('unknown payload type is recognized only as a command_failed handler body', () => {
    const refusal = {
      success: false,
      code: 'command_failed',
      handlerBody: { ok: false, error: 'command_failed', message: 'unknown payload type' },
    };
    assert.equal(isUnknownPayloadRefusal(refusal), true);
    assert.equal(isUnknownPayloadRefusal({ ...refusal, code: 'permission_denied' }), false);
    assert.equal(isUnknownPayloadRefusal({ success: false, code: 'command_failed' }), false);
    assert.equal(isUnknownPayloadRefusal({ ...refusal, success: true }), false);
  });

  test('the player size refusals map to the too-large copy', () => {
    assert.match(
      tooLargeRefusal('playlist_invalid: Playlist exceeds 1 MiB') ?? '',
      /too large for this FF1 \(Playlist exceeds 1 MiB\)/
    );
    assert.match(
      tooLargeRefusal('playlist_invalid: At most 4096 items are allowed') ?? '',
      /too large/
    );
    assert.equal(tooLargeRefusal('playlist_invalid: Unsupported artwork URL scheme'), undefined);
    assert.equal(tooLargeRefusal(undefined), undefined);
  });
});

describe('probeLanReachable', () => {
  test('a listening address is reachable, and the verdict is reused', async () => {
    resetLanProbeCache();
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    const host = `http://127.0.0.1:${port}`;
    assert.equal(await probeLanReachable(host), true);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    assert.equal(await probeLanReachable(host), true, 'cached for the length of a command');
    resetLanProbeCache();
  });

  test('a refused connection is unreachable: nothing was sent, so the relay may go at once', async () => {
    resetLanProbeCache();
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    assert.equal(await probeLanReachable(`http://127.0.0.1:${port}`), false);
    resetLanProbeCache();
  });

  /**
   * silentSocket never connects; it emits `lookup` when `resolveAfterMs` is
   * set, then `error` when `connectError` is set.
   */
  function silentSocket(resolveAfterMs?: number, lookupError?: Error, connectError?: Error) {
    return () => {
      const socket = Object.assign(new EventEmitter(), { destroy: () => undefined });
      if (resolveAfterMs !== undefined) {
        setTimeout(() => {
          socket.emit('lookup', lookupError ?? null);
          // Node emits the lookup failure as an `error` too; a connect
          // failure follows a lookup that succeeded.
          const error = lookupError ?? connectError;
          if (error) {
            socket.emit('error', error);
          }
        }, resolveAfterMs);
      }
      return socket;
    };
  }

  test('a resolved name whose connect fails fast (EHOSTUNREACH) is unreachable', async () => {
    const started = Date.now();
    const unreachable = Object.assign(new Error('connect EHOSTUNREACH'), { code: 'EHOSTUNREACH' });
    assert.equal(
      await connectWithin(
        'http://ff1-abc.local:1111',
        1000,
        silentSocket(5, undefined, unreachable),
        2000
      ),
      false
    );
    assert.ok(Date.now() - started < 500, 'decided on the error, not the connect bound');
  });

  test('an IP address that does not answer within the bound is unreachable', async () => {
    assert.equal(await connectWithin('http://10.0.0.9:1111', 20, silentSocket()), false);
  });

  test('the bound starts after a slow name lookup (macOS .local), not before it', async () => {
    // The lookup takes 60 ms, longer than the 20 ms connect bound; then the
    // connect does not answer, so the verdict is unreachable only after both.
    const started = Date.now();
    assert.equal(
      await connectWithin('http://ff1-abc.local:1111', 20, silentSocket(60), 1000),
      false
    );
    assert.ok(Date.now() - started >= 75, 'the connect bound ran after the lookup');
  });

  test('a lookup that fails, or never finishes, is left to the real request', async () => {
    assert.equal(
      await connectWithin('http://ff1-abc.local:1111', 20, silentSocket(5, new Error('ENOTFOUND'))),
      true
    );
    assert.equal(await connectWithin('http://ff1-abc.local:1111', 20, silentSocket(), 40), true);
  });
});
