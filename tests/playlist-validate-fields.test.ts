/**
 * Pins which DP-1 schema the structure-only `validate` path applies. dp1-js
 * 2.8.0 picks it from the fields a playlist carries, and ff-cli relies on that:
 * `validate`, `sign`, `verify`, `display` and `publish` all parse through it.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { signPlaylistFile } from '../src/utilities/playlist-signer';
import { validatePlaylist } from '../src/utilities/playlist-verifier';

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
