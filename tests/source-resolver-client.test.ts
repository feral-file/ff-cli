/**
 * Tests for the ff-source-resolver-service transport and route wrappers.
 *
 * The error split is the contract `find` degrades on: anything that means the
 * service cannot serve this run (unreachable, a body that dies mid-stream, a
 * 5xx, the service refusing ff-cli's key) is SourceResolverUnavailableError,
 * and an input the service rejects stays a plain Error with its message.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  DEFAULT_SOURCE_RESOLVER_URL,
  SourceResolverUnavailableError,
  isSourceResolverUnavailable,
  serviceRequest,
  sourceResolverKey,
  sourceResolverUrl,
} from '../src/utilities/source-resolver-client';
import {
  MAX_PAGE_TOKENS_REQUESTS,
  feralFileArtworkLink,
  lookupFeralFileArtwork,
  itemCoords,
  lookupPagePlaylist,
  lookupRasterArtistWorks,
  lookupRasterArtists,
  lookupRasterTokens,
  lookupRasterTokensOwned,
  lookupSeriesPage,
  lookupWork,
} from '../src/utilities/source-resolver-lookups';

type FetchFn = typeof fetch;

/** Seen is one request the mock fetch received. */
interface Seen {
  url: URL;
  init: RequestInit | undefined;
}

let seen: Seen[] = [];
const originalFetch = global.fetch;
const originalEnv = {
  url: process.env.SOURCE_RESOLVER_URL,
  key: process.env.FF_SOURCE_RESOLVER_API_KEY,
};

/** respondWith installs a fetch that records each request and answers from `answer`. */
function respondWith(answer: (url: URL) => Response | Promise<Response>): void {
  global.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push({ url, init });
    return answer(url);
  }) as FetchFn;
}

/** json builds a JSON response. */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  seen = [];
  process.env.SOURCE_RESOLVER_URL = 'http://resolver.test/';
  delete process.env.FF_SOURCE_RESOLVER_API_KEY;
});

afterEach(() => {
  global.fetch = originalFetch;
  for (const [name, value] of [
    ['SOURCE_RESOLVER_URL', originalEnv.url],
    ['FF_SOURCE_RESOLVER_API_KEY', originalEnv.key],
  ] as const) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

describe('service location and key', () => {
  test('SOURCE_RESOLVER_URL overrides the production service, without a trailing slash', () => {
    assert.equal(sourceResolverUrl(), 'http://resolver.test');
    delete process.env.SOURCE_RESOLVER_URL;
    assert.equal(sourceResolverUrl(), DEFAULT_SOURCE_RESOLVER_URL);
  });

  test('FF_SOURCE_RESOLVER_API_KEY is sent as the API-KEY header with the CLI user agent', async () => {
    process.env.FF_SOURCE_RESOLVER_API_KEY = 'test-client-key';
    respondWith(() => json({ ok: true }));
    await serviceRequest({ path: '/work', query: { url: 'x', empty: '' } });
    const headers = seen[0].init?.headers as Record<string, string>;
    assert.equal(headers['API-KEY'], 'test-client-key');
    assert.match(headers['User-Agent'], /^ff-cli\//);
    // Unset and empty query values are not sent.
    assert.equal(seen[0].url.toString(), 'http://resolver.test/work?url=x');
  });
});

describe('serviceRequest error split', () => {
  test('a connect failure is unavailability naming the URL and the cause', async () => {
    global.fetch = (async () => {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: { message: 'connect ECONNREFUSED' },
      });
    }) as unknown as FetchFn;
    await assert.rejects(
      () => serviceRequest({ path: '/work', query: { url: 'x' } }),
      (error: unknown) =>
        error instanceof SourceResolverUnavailableError &&
        /unreachable \(http:\/\/resolver\.test\/work\?url=x\): connect ECONNREFUSED/.test(
          (error as Error).message
        )
    );
  });

  test('a body that ends mid-stream is unavailability, not a parse error', async () => {
    respondWith(
      () => new Response('{"found": tr', { headers: { 'Content-Type': 'application/json' } })
    );
    await assert.rejects(
      () => serviceRequest({ path: '/work' }),
      (error: unknown) =>
        isSourceResolverUnavailable(error) && /response body failed/.test((error as Error).message)
    );
  });

  test('an error response whose body dies mid-stream is unavailability, whatever its status', async () => {
    // A 400 "Unauthorized." envelope cut off in transit: the status alone
    // would classify it as an input error and skip the degrade.
    respondWith(() => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"kind":"error","code":"INVA'));
          controller.error(new TypeError('terminated'));
        },
      });
      return new Response(body, { status: 400, headers: { 'Content-Type': 'application/json' } });
    });
    await assert.rejects(
      () => serviceRequest({ path: '/work' }),
      (error: unknown) =>
        isSourceResolverUnavailable(error) && /response body failed/.test((error as Error).message)
    );
  });

  test('an error response whose body is complete but not JSON keeps its status', async () => {
    respondWith(() => new Response('<html>bad request</html>', { status: 400 }));
    await assert.rejects(
      () => serviceRequest({ path: '/work' }),
      (error: unknown) =>
        !isSourceResolverUnavailable(error) &&
        /^Feral File source resolver 400$/.test((error as Error).message)
    );
  });

  test('the service refusing the key (400 "Unauthorized.") is unavailability', async () => {
    process.env.FF_SOURCE_RESOLVER_API_KEY = 'revoked-key';
    respondWith(() =>
      json({ kind: 'error', code: 'INVALID_INPUT', message: 'Unauthorized.' }, 400)
    );
    await assert.rejects(
      () => serviceRequest({ path: '/work' }),
      (error: unknown) =>
        isSourceResolverUnavailable(error) &&
        /400 INVALID_INPUT: Unauthorized\. \(it refused this ff-cli's key\)/.test(
          (error as Error).message
        )
    );
  });

  // Every token lookup goes through the service, so a build from source,
  // which carries no key, must be told how to supply one. A release build has
  // the key baked in (scripts/write-source-resolver-key.js runs before
  // `npm publish`, whose prepublishOnly runs these tests), so it can never
  // send none and this case does not exist there.
  test('a refusal with no key sent says how to supply one', async (t) => {
    if (sourceResolverKey()) {
      t.skip('this build carries a baked client key');
      return;
    }
    respondWith(() =>
      json({ kind: 'error', code: 'INVALID_INPUT', message: 'Unauthorized.' }, 400)
    );
    await assert.rejects(
      () => serviceRequest({ path: '/raster/tokens', body: { refs: [] } }),
      (error: unknown) =>
        isSourceResolverUnavailable(error) &&
        /Unauthorized\. \(no client key was sent: .*Set FF_SOURCE_RESOLVER_API_KEY/.test(
          (error as Error).message
        )
    );
  });

  for (const status of [401, 403, 429]) {
    test(`a gateway refusing with ${status} is unavailability`, async () => {
      respondWith(() => new Response('denied', { status }));
      await assert.rejects(() => serviceRequest({ path: '/work' }), isSourceResolverUnavailable);
    });
  }

  test('502 UPSTREAM_UNAVAILABLE is unavailability carrying the upstream', async () => {
    respondWith(() =>
      json({ kind: 'error', code: 'UPSTREAM_UNAVAILABLE', message: 'api.raster.art 429' }, 502)
    );
    await assert.rejects(
      () => serviceRequest({ path: '/series' }),
      (error: unknown) =>
        isSourceResolverUnavailable(error) &&
        /502 UPSTREAM_UNAVAILABLE: api\.raster\.art 429/.test((error as Error).message)
    );
  });

  test('any other 400 is an input error with the service message, never a degrade', async () => {
    respondWith(() =>
      json({ kind: 'error', code: 'INVALID_INPUT', message: 'address must be an address.' }, 400)
    );
    await assert.rejects(
      () => serviceRequest({ path: '/raster/artists' }),
      (error: unknown) =>
        !isSourceResolverUnavailable(error) &&
        /400 INVALID_INPUT: address must be an address\./.test((error as Error).message)
    );
  });

  test('an unknown series is null, not an error', async () => {
    respondWith(() => json({ kind: 'error', code: 'SERIES_NOT_FOUND', message: 'not found' }, 404));
    assert.equal(await lookupSeriesPage('missing'), null);
    assert.equal(seen[0].url.searchParams.get('slug'), 'missing');
  });
});

describe('route wrappers', () => {
  test('lookupRasterTokens refuses more than 40 refs and sends nothing for none', async () => {
    respondWith(() => json({ items: [] }));
    const ref = { chain: 'ethereum' as const, contract: '0x1', tokenId: '1' };
    await assert.rejects(() => lookupRasterTokens(Array(41).fill(ref)), /at most 40 refs/);
    assert.deepEqual(await lookupRasterTokens([]), []);
    assert.equal(seen.length, 0);
  });

  test('lookupRasterTokens posts the refs and aligns answers, null for a miss', async () => {
    respondWith(() => json({ items: [null] }));
    const ref = { chain: 'tezos' as const, contract: 'KT1', tokenId: '7' };
    assert.deepEqual(await lookupRasterTokens([ref, ref]), [null, null]);
    assert.equal(seen[0].url.pathname, '/raster/tokens');
    assert.equal(seen[0].init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(seen[0].init?.body)), { refs: [ref, ref], dp1: true });
  });

  test('lookupRasterArtistWorks walks every page of an artist catalog', async () => {
    const pages: Record<string, unknown> = {
      '': { items: [{ item: null, token: null, artwork: { slug: 'a', title: 'A' } }], next: 'c1' },
      c1: { items: [{ item: null, token: null, artwork: { slug: 'b', title: 'B' } }], next: '' },
    };
    respondWith((url) => json(pages[url.searchParams.get('after') ?? '']));
    const works = await lookupRasterArtistWorks('7');
    assert.deepEqual(
      works.map((w) => w.slug),
      ['a', 'b']
    );
    assert.equal(seen[0].url.searchParams.get('first'), '40');
    assert.equal(seen[1].url.searchParams.get('after'), 'c1');
    assert.equal(seen[1].url.searchParams.get('dp1'), 'true');
  });

  test('every lookup route asks for dp1 and reads the records beside the items', async () => {
    const output = { tokenId: '1', title: 'T #1', chain: 'ethereum', contract: '0xA' };
    const token = { chainId: 'eip155:1', contractAddress: '0xA', tokenId: '1' };
    const artwork = { id: 'w', title: 'T', platform: null, description: null };
    const bodies: Record<string, unknown> = {
      '/work': { found: true, work: { title: 'T' }, item: null, diag: [] },
      '/series': { title: 'T', total: 1, items: [{ item: null, output }], next: '', skipped: 2 },
      '/raster/artists': {
        artists: [
          { artist: { name: 'no id' }, addresses: [] },
          { artist: { id: '7', name: 'A' }, addresses: ['0xA'] },
        ],
      },
      '/raster/tokens': { items: [{ item: null, token, artwork, owners: [] }] },
      // The second holding has no token record, so it is counted, not built.
      '/raster/tokens-owned': {
        items: [
          { item: null, token, artwork: null, lastAcquiredAt: null },
          { item: null, token: null, artwork: null, lastAcquiredAt: null },
        ],
        next: '',
        skipped: 1,
      },
    };
    respondWith((url) => json(bodies[url.pathname]));
    const record = {
      ...token,
      tokenStandard: null,
      name: null,
      media: null,
      artists: [],
      artworks: [artwork],
    };

    assert.equal((await lookupWork('x')).work.title, 'T');
    assert.deepEqual(await lookupSeriesPage('s'), {
      title: 'T',
      total: 1,
      outputs: [output],
      next: '',
      skipped: 2,
    });
    assert.deepEqual(await lookupRasterArtists('0xA'), [{ id: '7', name: 'A' }]);
    assert.deepEqual(
      await lookupRasterTokens([{ chain: 'ethereum', contract: '0xA', tokenId: '1' }]),
      [record]
    );
    assert.deepEqual(await lookupRasterTokensOwned('0xA', { first: 10 }), {
      tokens: [{ ...record, artworks: [] }],
      next: '',
      skipped: 2,
    });
    for (const { url, init } of seen) {
      if (init?.method === 'GET') {
        assert.equal(url.searchParams.get('dp1'), 'true', url.pathname);
      }
    }
  });

  test('a refusal of an outdated request reaches the caller with the service message', async () => {
    const message = 'This version of ff-cli is out of date. Update it and try again.';
    respondWith(() => json({ kind: 'error', code: 'INVALID_INPUT', message }, 400));
    const ref = { chain: 'ethereum' as const, contract: '0xA', tokenId: '1' };
    for (const call of [
      () => lookupWork('x'),
      () => lookupSeriesPage('s'),
      () => lookupRasterArtists('0xA'),
      () => lookupRasterArtistWorks('7'),
      () => lookupRasterTokens([ref]),
      () => lookupRasterTokensOwned('0xA', { first: 10 }),
    ]) {
      await assert.rejects(
        call,
        (error: unknown) =>
          !isSourceResolverUnavailable(error) && (error as Error).message.endsWith(message)
      );
    }
  });

  test('lookupPagePlaylist returns every item of a /tokens playlist as delivered', async () => {
    const items = [
      { provenance: { contract: { chain: 'evm', address: '0xAbc', tokenId: '1' } }, source: 'a' },
      { provenance: { contract: { chain: 'bitmark', tokenId: 'b1' } }, source: 'b' },
      { source: 'https://example.com/no-provenance.png' },
    ];
    respondWith(() => json({ title: 'A Show', defaults: { license: 'open' }, items }));
    assert.deepEqual(await lookupPagePlaylist('https://feralfile.com/exhibitions/x'), {
      title: 'A Show',
      defaults: { license: 'open' },
      items,
    });
    assert.equal(seen[0].url.pathname, '/tokens');
  });

  test('itemCoords names only Ethereum and Tezos mainnet tokens', () => {
    const at = (contract: object) => itemCoords({ source: 's', provenance: { contract } });
    assert.deepEqual(at({ chain: 'evm', chainId: 'eip155:1', address: '0xA', tokenId: '1' }), {
      chain: 'ethereum',
      contract: '0xA',
      tokenId: '1',
    });
    // `evm` with no chainId names no network (DP-1 §6), so it is not Ethereum.
    assert.equal(at({ chain: 'evm', address: '0xA', tokenId: '1' }), null);
    assert.deepEqual(at({ chain: 'tezos', address: 'KT1x', tokenId: '1' }), {
      chain: 'tezos',
      contract: 'KT1x',
      tokenId: '1',
    });
    assert.equal(at({ chain: 'evm', chainId: 'eip155:8453', address: '0xA', tokenId: '1' }), null);
    assert.equal(at({ chain: 'bitmark', tokenId: 'b' }), null);
    assert.equal(itemCoords({ source: 's' }), null);
  });
});

describe('lookupPagePlaylist follows X-Tokens-Pending', () => {
  /** page builds a /tokens playlist of `count` Tezos tokens with a pending header. */
  function page(count: number, pending?: string, status = 200): Response {
    if (status !== 200) {
      return json({ code: 'RATE_LIMITED', message: 'Try later' }, status);
    }
    const items = Array.from({ length: count }, (_, i) => ({
      provenance: { contract: { chain: 'tezos', address: 'KT1x', tokenId: String(i) } },
    }));
    return new Response(JSON.stringify({ title: 'Long', items }), {
      status,
      headers: {
        'Content-Type': 'application/json',
        ...(pending === undefined ? {} : { 'X-Tokens-Pending': pending }),
      },
    });
  }

  /** answers replies with one scripted response per request, in order. */
  function answers(...responses: Array<() => Response>): void {
    respondWith(() => responses[seen.length - 1]());
  }

  const URL_ = 'https://objkt.com/collections/KT1x';

  test('asks again until the header is gone', async () => {
    answers(
      () => page(120, '240'),
      () => page(240, '120'),
      () => page(360)
    );
    assert.equal((await lookupPagePlaylist(URL_)).items.length, 360);
    assert.equal(seen.length, 3);
  });

  test('sends one request when nothing is pending', async () => {
    answers(() => page(5));
    assert.equal((await lookupPagePlaylist(URL_)).items.length, 5);
    assert.equal(seen.length, 1);
  });

  test('stops when a follow-up does not lower the count', async () => {
    answers(
      () => page(120, '40'),
      () => page(120, '40'),
      () => page(999)
    );
    assert.equal((await lookupPagePlaylist(URL_)).items.length, 120);
    assert.equal(seen.length, 2);
  });

  test('keeps the longest answer when a follow-up is shorter', async () => {
    answers(
      () => page(240, '120'),
      () => page(120, '240')
    );
    assert.equal((await lookupPagePlaylist(URL_)).items.length, 240);
    assert.equal(seen.length, 2);
  });

  test('keeps the partial page when a follow-up fails', async () => {
    answers(
      () => page(120, '40'),
      () => page(0, undefined, 429)
    );
    assert.equal((await lookupPagePlaylist(URL_)).items.length, 120);
    assert.equal(seen.length, 2);
  });

  test('sends at most MAX_PAGE_TOKENS_REQUESTS requests', async () => {
    let n = 0;
    respondWith(() => {
      n++;
      return page(n * 10, String(1000 - n));
    });
    assert.equal((await lookupPagePlaylist(URL_)).items.length, MAX_PAGE_TOKENS_REQUESTS * 10);
    assert.equal(seen.length, MAX_PAGE_TOKENS_REQUESTS);
  });

  test('treats an unreadable header as nothing pending', async () => {
    answers(() => page(7, 'soon'));
    assert.equal((await lookupPagePlaylist(URL_)).items.length, 7);
    assert.equal(seen.length, 1);
  });
});

describe('Feral File artworks for `build`', () => {
  test('raw ids and both artwork URL forms become the artwork page link', () => {
    assert.equal(feralFileArtworkLink('abc12345'), 'https://feralfile.com/artworks/abc12345');
    assert.equal(
      feralFileArtworkLink('https://feralfile.com/exhibitions/artwork/abc12345/'),
      'https://feralfile.com/artworks/abc12345'
    );
    assert.equal(
      feralFileArtworkLink('https://www.feralfile.com/artworks/abc12345'),
      'https://feralfile.com/artworks/abc12345'
    );
    assert.throws(() => feralFileArtworkLink(' '), /artwork id is required/);
    assert.throws(() => feralFileArtworkLink('https://example.com/x'), /Unsupported .* host/);
    assert.throws(
      () => feralFileArtworkLink('https://feralfile.com/exhibitions/shows/x'),
      /Unsupported Feral File artwork URL path/
    );
  });

  test('the token comes from the service answer, which carries swapped ids', async () => {
    respondWith(() =>
      json({
        found: true,
        work: { chain: 'ethereum', contract: '0xC0ffee', tokenId: '42', title: 'T', artist: 'A' },
        diag: [],
      })
    );
    assert.deepEqual(await lookupFeralFileArtwork('abc12345'), {
      chain: 'ethereum',
      contractAddress: '0xC0ffee',
      tokenId: '42',
    });
    assert.equal(seen[0].url.searchParams.get('url'), 'https://feralfile.com/artworks/abc12345');
  });

  test('an artwork with no on-chain token is an error, never a guess', async () => {
    respondWith(() =>
      json({
        found: true,
        work: { chain: 'other', contract: '', tokenId: '', title: 'T', artist: 'A' },
        diag: [],
      })
    );
    await assert.rejects(() => lookupFeralFileArtwork('abc12345'), /no Ethereum or Tezos token/);
  });
});
