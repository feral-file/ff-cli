/**
 * Pins which DP-1 schema the structure-only `validate` path applies. dp1-js
 * 2.8.0 picks it from the fields a playlist carries, and ff-cli relies on that:
 * `validate`, `sign`, `verify`, `display` and `publish` all parse through it.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { publishPlaylist } from '../src/utilities/playlist-publisher';
import { signPlaylistFile } from '../src/utilities/playlist-signer';
import { loadPlaylistSource, resolvePlaySource } from '../src/utilities/playlist-source';
import { validatePlaylist, verifyPlaylistFile } from '../src/utilities/playlist-verifier';

const base = {
  dpVersion: '1.1.0',
  id: '385f79b6-a45f-4c1c-8080-e93a192adccc',
  title: 'Fields',
  created: '2026-01-01T00:00:00Z',
  items: [
    {
      id: '385f79b6-a45f-4c1c-8080-e93a192adccd',
      source: 'https://example.com/a',
      duration: 10,
    },
  ],
};

describe('validatePlaylist schema selection', () => {
  test('accepts a dynamic playlist with no static items', async () => {
    const result = await validatePlaylist({
      ...base,
      items: [],
      dynamicQuery: {
        profile: 'https-json-v1',
        endpoint: 'https://example.com/q',
        responseMapping: { itemsPath: 'data.items', itemSchema: 'dp1/1.1' },
      },
    });
    assert.equal(result.valid, true, JSON.stringify(result.details));
  });

  test('rejects an empty items list without dynamicQuery', async () => {
    const result = await validatePlaylist({ ...base, items: [] });
    assert.equal(result.valid, false);
  });

  test('rejects a malformed playlists extension field', async () => {
    const result = await validatePlaylist({ ...base, note: 5 });
    assert.equal(result.valid, false);
    assert.ok(result.details?.some((detail) => detail.path === '/note'));
  });
});

// Mutations from the DP-1 spec's `items/rejected` examples that dp1-js 2.9.0 let through.
describe('item members the DP-1 spec refuses', () => {
  const artist = (members: object) => ({
    inlineManifest: {
      refVersion: '1.5.0',
      id: 'ref-probe',
      created: '2026-11-30T00:00:00Z',
      locale: 'en',
      metadata: { title: 'Probe', artists: [{ name: 'A', ...members }] },
    },
  });
  const refused: Record<string, object> = {
    'an empty entity alias': artist({ alias: '' }),
    'an entity ref without an id': artist({ ref: 'https://example.com/a' }),
    'an invalid entity slug': artist({ slug: 'Not_A_Slug' }),
    'a rendition without a uri': { renditions: [{ mediaType: 'video/mp4' }] },
  };

  for (const [name, members] of Object.entries(refused)) {
    test(`validate and sign refuse ${name}`, async () => {
      const playlist = { ...base, dpVersion: '1.2.0', items: [{ ...base.items[0], ...members }] };
      assert.equal((await validatePlaylist(playlist)).valid, false);

      const dir = mkdtempSync(join(tmpdir(), 'ff-cli-refused-'));
      const file = join(dir, 'playlist.json');
      writeFileSync(file, JSON.stringify(playlist));
      const { privateKey } = generateKeyPairSync('ed25519');
      const key = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
      const signed = await signPlaylistFile(file, key, undefined, 'curator');
      rmSync(dir, { recursive: true, force: true });
      assert.equal(signed.success, false);
      assert.match(signed.error, /Playlist validation failed/);
    });
  }
});

// JSON.parse keeps the last of two members with one name, and decoding replaces malformed UTF-8, so
// these documents are only refused while their bytes are still in hand: every loader below.
describe('JSON that DP-1 refuses before it is parsed', () => {
  const valid = Buffer.from(JSON.stringify(base));
  const refused: Record<string, Buffer> = {
    'a repeated member name': Buffer.from(
      JSON.stringify(base).replace('"title":"Fields"', '"title":"First","title":"Fields"')
    ),
    'malformed UTF-8': Buffer.concat([
      valid.subarray(0, valid.indexOf('Fields')),
      Buffer.from([0xff]),
      valid.subarray(valid.indexOf('Fields')),
    ]),
  };
  const what = /duplicate member name|not valid/i;

  const withFile = async (bytes: Buffer, run: (file: string) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), 'ff-cli-raw-json-'));
    try {
      const file = join(dir, 'playlist.json');
      writeFileSync(file, bytes);
      await run(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const withHosted = async (bytes: Buffer, run: () => Promise<void>) => {
    const original = global.fetch;
    global.fetch = async () => new Response(bytes, { status: 200 });
    try {
      await run();
    } finally {
      global.fetch = original;
    }
  };

  test('the same document without the fault loads', async () => {
    await withFile(valid, async (file) => {
      assert.equal((await loadPlaylistSource(file)).playlist.title, 'Fields');
    });
    await withHosted(valid, async () => {
      const loaded = await resolvePlaySource('https://example.com/feed/playlist', 10);
      assert.equal(loaded.kind, 'playlist');
    });
  });

  // A file read never dropped the mark, so a file with one was always "not JSON". A hosted
  // document used to have it dropped by `response.text()`, and must not turn into a page instead.
  test('a hosted playlist that starts with a byte-order mark is refused, not sent as a page', async () => {
    const marked = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), valid]);
    await withHosted(marked, async () => {
      await assert.rejects(() => loadPlaylistSource('https://example.com/feed/playlist'), what);
      await assert.rejects(
        () => resolvePlaySource('https://example.com/feed/playlist', 10),
        /Nothing was sent to the device/
      );
    });
    await withFile(marked, async (file) => {
      await assert.rejects(() => loadPlaylistSource(file), what);
    });
  });

  test('a hosted page that starts with a byte-order mark is still a page', async () => {
    const page = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<html></html>')]);
    await withHosted(page, async () => {
      const loaded = await resolvePlaySource('https://example.com/work', 10);
      assert.equal(loaded.kind, 'media');
    });
  });

  for (const [name, bytes] of Object.entries(refused)) {
    test(`a playlist file with ${name} is refused by validate, sign, verify and publish`, async () => {
      await withFile(bytes, async (file) => {
        await assert.rejects(() => loadPlaylistSource(file), what);

        const { privateKey } = generateKeyPairSync('ed25519');
        const key = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
        const signed = await signPlaylistFile(file, key, undefined, 'curator');
        assert.equal(signed.success, false);
        assert.match(signed.error, what);

        const verified = await verifyPlaylistFile(file);
        assert.equal(verified.valid, false);
        assert.match(verified.error ?? '', what);

        // Port 1 refuses connections: reaching it would mean the document got through.
        const published = await publishPlaylist(file, 'http://127.0.0.1:1/api/v1');
        assert.equal(published.success, false);
        assert.match(String(published.error), what);
      });
    });

    test(`enrich refuses a playlist file with ${name} and leaves it as it was`, async () => {
      await withFile(bytes, async (file) => {
        const root = resolve(__dirname, '..');
        const run = spawnSync(
          process.execPath,
          [
            resolve(root, 'node_modules/tsx/dist/cli.mjs'),
            resolve(root, 'index.ts'),
            'enrich',
            file,
          ],
          { cwd: join(file, '..'), encoding: 'utf-8' }
        );
        assert.notEqual(run.status, 0);
        assert.match(run.stdout + run.stderr, what);
        assert.deepEqual(readFileSync(file), bytes);
      });
    });

    test(`a hosted playlist with ${name} is refused, not sent as a page`, async () => {
      await withHosted(bytes, async () => {
        await assert.rejects(() => loadPlaylistSource('https://example.com/feed/playlist'), what);
        await assert.rejects(
          () => resolvePlaySource('https://example.com/feed/playlist', 10),
          /Nothing was sent to the device/
        );
      });
    });
  }
});
