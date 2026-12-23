import assert from 'node:assert/strict';
import { rasterEntry } from './helpers/raster-entry';
import { describe, test } from 'node:test';
import {
  type RasterToken,
  createRasterTokenSource,
  itemsFromRasterTokens,
  rasterTimingMime,
  rasterTokenName,
  rasterTokenStandard,
  rasterTokenToStandardToken,
} from '../src/utilities/token-source-raster';
import {
  RASTER_CANNOT_LIST_CONTRACT,
  TokenSourceCapabilityError,
  isFailed,
  isResolved,
} from '../src/utilities/token-source-contract';

import { convertToDP1Item } from '../src/utilities/token-item';

type FetchFn = typeof fetch;

const gateways = {
  feralFile: 'https://ipfs.feralfile.com/ipfs/',
  default: 'https://ipfs.filebase.io/ipfs/',
};

const FIDENZA_HASH = '40649125f58286b2227167bd860e25008669233e030b199bbf7b631493fdf040';

/** Fidenza #629 exactly as live Raster returned it on 2026-10-21. */
function fidenza(): RasterToken {
  return {
    chainId: 'eip155:1',
    contractAddress: '0xa7d8d9ef8d8ce8992df33d8b8cf4aebabd5bd270',
    tokenId: '78000629',
    tokenStandard: 'ERC721',
    name: '',
    description: '',
    media: {
      previewHash: FIDENZA_HASH,
      previewType: 'image/2.1',
      contentUrl:
        'https://generator.artblocks.io/1/0xa7d8d9ef8d8ce8992df33d8b8cf4aebabd5bd270/78000629',
      normalizedContentUrl: null,
      contentType: 'webapp',
    },
    artworks: [
      {
        id: '14958',
        slug: 'fidenza-by-tyler-hobbs',
        title: 'Fidenza',
        description: 'Fidenza is by far my most versatile algorithm to date.',
        platform: { id: 'artblocks', name: 'Art Blocks' },
        artists: [{ id: '639', name: 'Tyler Hobbs', slug: 'tyler-hobbs' }],
      },
    ],
    artists: [{ id: '639', name: 'Tyler Hobbs', slug: null }],
  };
}

/** MVP 1, a Feral File token whose Raster source is a bare ipfs:// CID. */
function mvp(): RasterToken {
  return {
    chainId: 'eip155:1',
    contractAddress: '0xd1b52bee57fb7e31ed50122cc1eeb6a4673d9eae',
    tokenId: '89044669002029477186972338752421022172322124260495889909097208995704462066240',
    tokenStandard: 'ERC721',
    name: 'MVP 1',
    description: 'MVP (Most Valuable Painting) consists of 512 digital paintings.',
    media: {
      previewHash: 'f99df0dc08a2475cd2544dc8e7a612d8e23b1dae784ba8948fbdd7b78e03d254',
      previewType: 'image/2',
      contentUrl: 'ipfs://bafkreihztxynycfci5onevcnzdt2mewy4i5r3ltyjoujjd55263y4a6skq',
      normalizedContentUrl: null,
      contentType: '',
    },
    artworks: [
      {
        id: '1',
        slug: null,
        title: 'Most Valuable Painting',
        description: '',
        platform: { id: 'feralfile', name: 'Feral File' },
        artists: [{ id: '2', name: 'Jonas Lund', slug: null }],
      },
    ],
    artists: [],
  };
}

/** ServiceCall is one request the mock service saw. */
interface ServiceCall {
  path: string;
  query: URLSearchParams;
  body: {
    refs?: Array<{ chain?: string; chainId?: string; contract: string; tokenId: string }>;
  } | null;
}

/** SERVICE_CHAINS is `GET /raster/chains` as the deployed service answers it. */
const SERVICE_CHAINS = [
  'eip155:1',
  'tezos:NetXdQprcVkpaWU',
  'eip155:8453',
  'eip155:42161',
  'eip155:10',
  'eip155:7777777',
  'eip155:360',
];

/**
 * withChains answers `GET /raster/chains` with SERVICE_CHAINS and every other
 * route from the handler, recording only the other routes' calls.
 */
function withChains(handler: (call: ServiceCall) => unknown): (call: ServiceCall) => unknown {
  return (call) => (call.path === '/raster/chains' ? { chainIds: SERVICE_CHAINS } : handler(call));
}

/** BASE_CONTRACT is a Base ERC-721 contract (Raster lowercases EVM addresses). */
const BASE_CONTRACT = '0x84c2e48bb829e17b0c0b8277db8ec223ab276b4c';

/** baseToken is a token on Base as Raster returns it. */
function baseToken(tokenId = '309'): RasterToken {
  return { ...mvp(), chainId: 'eip155:8453', contractAddress: BASE_CONTRACT, tokenId };
}

/**
 * mockService answers ff-source-resolver-service routes from a handler that
 * sees each request's path, query, and JSON body.
 */
function mockService(handler: (call: ServiceCall) => unknown): FetchFn {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    return new Response(
      JSON.stringify(handler({ path: url.pathname, query: url.searchParams, body })),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as FetchFn;
}

async function withMockedFetch<T>(mock: FetchFn, run: () => Promise<T>): Promise<T> {
  const original = global.fetch;
  global.fetch = mock;
  try {
    return await run();
  } finally {
    global.fetch = original;
  }
}

describe('Raster field mapping', () => {
  test('Art Blocks tokens with an empty name get "<series> #<mint>"', () => {
    assert.equal(rasterTokenName(fidenza()), 'Fidenza #629');
  });

  test('a named token keeps its name; an unnamed non-Art-Blocks token uses its series', () => {
    assert.equal(rasterTokenName(mvp()), 'MVP 1');
    assert.equal(rasterTokenName({ ...mvp(), name: '' }), 'Most Valuable Painting');
    assert.equal(
      rasterTokenName({ ...mvp(), name: null, artworks: [] }),
      `Token #${mvp().tokenId}`
    );
  });

  test('standards map to DP-1 names; ones DP-1 cannot name become other', () => {
    assert.equal(rasterTokenStandard('ERC1155', 'ethereum', '0xa'), 'erc1155');
    assert.equal(rasterTokenStandard('FA2', 'tezos', 'KT1a'), 'fa2');
    assert.equal(rasterTokenStandard('CRYPTOPUNKS', 'ethereum', '0xa'), 'other');
    assert.equal(rasterTokenStandard(null, 'ethereum', '0xa', 'erc1155'), 'erc1155');
    assert.equal(rasterTokenStandard(null, 'tezos', 'KT1a'), 'fa2');
  });

  test('media categories become timing hints; previewType only counts when it says video', () => {
    const media = fidenza().media!;
    assert.equal(rasterTimingMime({ ...media, contentType: 'webapp' }), 'text/html');
    assert.equal(rasterTimingMime({ ...media, contentType: 'video' }), 'video/*');
    assert.equal(rasterTimingMime({ ...media, contentType: 'image' }), 'image/*');
    assert.equal(
      rasterTimingMime({ ...media, contentType: '', previewType: 'video/1' }),
      'video/*'
    );
    assert.equal(rasterTimingMime({ ...media, contentType: '', previewType: 'image/2.1' }), '');
    assert.equal(rasterTimingMime(null), '');
  });

  test('Raster items carry no still, so no dead preview reaches a signed manifest', () => {
    const image = rasterTokenToStandardToken(fidenza(), gateways).token?.image as {
      thumbnail: string;
    };
    assert.equal(image.thumbnail, '');
  });

  test('EVM addresses are checksummed so item ids match published playlists', () => {
    const mapped = rasterTokenToStandardToken(fidenza(), gateways);
    assert.equal(mapped.token?.contractAddress, '0xa7d8d9ef8D8Ce8992Df33D8b8CF4Aebabd5bD270');
  });

  test('a Feral File ipfs source goes through the Feral File gateway', () => {
    const mapped = rasterTokenToStandardToken(mvp(), gateways);
    const image = mapped.token?.image as { url: string; mimeType: string };
    assert.equal(
      image.url,
      'https://ipfs.feralfile.com/ipfs/bafkreihztxynycfci5onevcnzdt2mewy4i5r3ltyjoujjd55263y4a6skq'
    );
    assert.equal(image.mimeType, '');
    assert.equal(mapped.token?.metadata?.artistName, 'Jonas Lund');
  });

  test('a token on a network ff-cli cannot build is a failure, not a guess', () => {
    for (const chainId of ['tezos:NetXnHfVqm9iesp', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp']) {
      const mapped = rasterTokenToStandardToken({ ...mvp(), chainId }, gateways);
      assert.equal(mapped.success, false);
      assert.match(mapped.error ?? '', new RegExp(`Unsupported chain ${chainId}`));
    }
  });

  test('a token on another EVM network keeps its network', () => {
    const mapped = rasterTokenToStandardToken(baseToken(), gateways);
    assert.ok(mapped.success);
    assert.equal(mapped.token?.chain, 'ethereum');
    assert.equal(mapped.token?.caip2Chain, 'eip155:8453');
  });

  test('a Base item states its chainId and does not share an id with mainnet', () => {
    const [onBase] = itemsFromRasterTokens([{ token: baseToken() }], gateways);
    const [onMainnet] = itemsFromRasterTokens(
      [{ token: { ...baseToken(), chainId: 'eip155:1' } }],
      gateways
    );
    assert.ok(isResolved(onBase) && isResolved(onMainnet));
    assert.equal(onBase.item.provenance?.contract?.chainId, 'eip155:8453');
    assert.notEqual(onBase.item.id, onMainnet.item.id);
  });
});

describe('item parity with playlists built from the retired indexer', () => {
  test('Fidenza #629 yields the same id, provenance, title, source, and timing', () => {
    // Golden fields captured from the Feral File indexer path (ff-indexer-v2)
    // for the same token before that client was removed. Playlists already
    // published carry these ids, so a Raster-built item must match them; a
    // change here breaks every consumer keying on item id.
    const fromIndexer: Record<string, unknown> = {
      id: '3a921893-34f0-cfdb-76de-5cd0d1a9f768',
      title: 'Fidenza #629',
      source:
        'https://generator.artblocks.io/1/0xa7d8d9ef8d8ce8992df33d8b8cf4aebabd5bd270/78000629',
      provenance: {
        type: 'onChain',
        contract: {
          chain: 'evm',
          standard: 'erc721',
          address: '0xa7d8d9ef8D8Ce8992Df33D8b8CF4Aebabd5bD270',
          tokenId: '78000629',
          chainId: 'eip155:1',
        },
      },
      duration: 60,
      display: { scaling: 'fit', margin: 0, background: '#111111' },
      license: 'open',
    };
    const fromRaster = convertToDP1Item(rasterTokenToStandardToken(fidenza(), gateways))
      .item as unknown as Record<string, unknown> & {
      inlineManifest: { metadata: { artists: Array<{ name: string }> } };
    };

    for (const key of Object.keys(fromIndexer)) {
      assert.deepEqual(fromRaster[key], fromIndexer[key], `field ${key} differs`);
    }
    assert.equal(fromRaster.inlineManifest.metadata.artists[0].name, 'Tyler Hobbs');
  });
});

describe('createRasterTokenSource', () => {
  test('resolves one result per input in order, reporting misses and unsupported chains', async () => {
    const source = createRasterTokenSource(gateways);
    const progress: Array<[number, number]> = [];
    const calls: ServiceCall[] = [];
    const mock = mockService((call) => {
      calls.push(call);
      return call.path === '/raster/chains'
        ? { chainIds: SERVICE_CHAINS }
        : { items: [fidenza(), null].map(rasterEntry) };
    });
    const results = await withMockedFetch(mock, () =>
      source.resolveTokens(
        [
          {
            chain: 'ethereum',
            contractAddress: '0xa7d8d9ef8D8Ce8992Df33D8b8CF4Aebabd5bD270',
            tokenId: '78000629',
          },
          {
            chain: 'ethereum',
            contractAddress: '0x0000000000000000000000000000000000000001',
            tokenId: '1',
          },
          {
            chain: 'polygon',
            contractAddress: '0x0000000000000000000000000000000000000002',
            tokenId: '2',
          },
        ],
        { onProgress: (done, total) => progress.push([done, total]) }
      )
    );
    assert.equal(results.length, 3);
    assert.ok(isResolved(results[0]));
    assert.equal(results[0].item.title, 'Fidenza #629');
    assert.ok(isFailed(results[1]));
    assert.match(results[1].error, /Raster has no record of this token/);
    assert.ok(isFailed(results[2]));
    // Polygon is not in the service's list, so it is refused by name.
    assert.match(results[2].error, /Unsupported chain "polygon" \(the source resolver looks up /);
    assert.deepEqual(progress, [[3, 3]]);
    // The unsupported chain never reaches /raster/tokens; the rest go in one POST.
    assert.deepEqual(
      calls.map((call) => call.path),
      ['/raster/chains', '/raster/tokens']
    );
    assert.deepEqual(calls[1].body?.refs, [
      {
        chain: 'ethereum',
        contract: '0xa7d8d9ef8D8Ce8992Df33D8b8CF4Aebabd5bD270',
        tokenId: '78000629',
      },
      { chain: 'ethereum', contract: '0x0000000000000000000000000000000000000001', tokenId: '1' },
    ]);
  });

  test('an `evm` coordinate names no network and is never looked up as mainnet', async () => {
    const source = createRasterTokenSource(gateways);
    const calls: ServiceCall[] = [];
    const mock = mockService(
      withChains((call) => {
        calls.push(call);
        return { items: [] };
      })
    );
    const [result] = await withMockedFetch(mock, () =>
      source.resolveTokens([
        {
          chain: 'evm',
          contractAddress: '0xa7d8d9ef8D8Ce8992Df33D8b8CF4Aebabd5bD270',
          tokenId: '78000629',
        },
      ])
    );
    assert.ok(isFailed(result));
    assert.match(result.error, /Chain "evm" names no network/);
    assert.deepEqual(calls, []);
  });

  test('a coordinate on a listed network is sent by chainId and keeps its network', async () => {
    const source = createRasterTokenSource(gateways);
    const calls: ServiceCall[] = [];
    const mock = mockService(
      withChains((call) => {
        calls.push(call);
        return { items: [baseToken(), baseToken('7')].map(rasterEntry) };
      })
    );
    const results = await withMockedFetch(mock, () =>
      source.resolveTokens([
        { chain: 'base', contractAddress: BASE_CONTRACT, tokenId: '309' },
        // A CAIP-2 chain id is a chain too, the way enrich hands one over.
        { chain: 'eip155:8453', contractAddress: BASE_CONTRACT, tokenId: '7' },
      ])
    );
    assert.deepEqual(calls[0].body?.refs, [
      { chainId: 'eip155:8453', contract: BASE_CONTRACT, tokenId: '309' },
      { chainId: 'eip155:8453', contract: BASE_CONTRACT, tokenId: '7' },
    ]);
    assert.ok(results.every(isResolved));
    assert.equal(
      results[0].success && results[0].item.provenance?.contract?.chainId,
      'eip155:8453'
    );
  });

  test('reads the chain list once, and never for a mainnet-only lookup', async () => {
    const source = createRasterTokenSource(gateways);
    const paths: string[] = [];
    const mock = mockService((call) => {
      paths.push(call.path);
      return call.path === '/raster/chains'
        ? { chainIds: SERVICE_CHAINS }
        : { items: (call.body?.refs ?? []).map(() => null) };
    });
    const onBase = { chain: 'base', contractAddress: BASE_CONTRACT, tokenId: '1' };
    const onMainnet = {
      chain: 'ethereum',
      contractAddress: '0x0000000000000000000000000000000000000001',
      tokenId: '1',
    };
    await withMockedFetch(mock, async () => {
      await source.resolveTokens([onMainnet]);
      await source.resolveTokens([onBase]);
      await source.resolveTokens([onBase, onMainnet]);
    });
    assert.deepEqual(paths, [
      '/raster/tokens',
      '/raster/chains',
      '/raster/tokens',
      '/raster/tokens',
    ]);
  });

  test('an unreadable chain list fails only the coordinates that need it', async () => {
    const source = createRasterTokenSource(gateways);
    const mock = mockService((call) =>
      call.path === '/raster/chains' ? { nope: true } : { items: [rasterEntry(fidenza())] }
    );
    const results = await withMockedFetch(mock, () =>
      source.resolveTokens([
        { chain: 'base', contractAddress: BASE_CONTRACT, tokenId: '1' },
        {
          chain: 'ethereum',
          contractAddress: '0xa7d8d9ef8D8Ce8992Df33D8b8CF4Aebabd5bD270',
          tokenId: '78000629',
        },
      ])
    );
    assert.ok(isFailed(results[0]));
    assert.match(results[0].error, /Could not read the networks the source resolver looks up/);
    assert.ok(isResolved(results[1]));
  });

  test('lookupNetworks answers the service list', async () => {
    const source = createRasterTokenSource(gateways);
    const networks = await withMockedFetch(mockService(withChains(() => ({}))), () =>
      source.lookupNetworks()
    );
    assert.deepEqual([...networks], SERVICE_CHAINS);
  });

  test('splits more than 40 coordinates into batches and reports progress per batch', async () => {
    const source = createRasterTokenSource(gateways);
    let requests = 0;
    const mock = mockService((call) => {
      requests += 1;
      return { items: (call.body?.refs ?? []).map(() => null) };
    });
    const progress: number[] = [];
    const coords = Array.from({ length: 41 }, (_, i) => ({
      chain: 'ethereum',
      contractAddress: '0x0000000000000000000000000000000000000001',
      tokenId: String(i),
    }));
    const results = await withMockedFetch(mock, () =>
      source.resolveTokens(coords, { onProgress: (done) => progress.push(done) })
    );
    assert.equal(requests, 2);
    assert.equal(results.length, 41);
    assert.deepEqual(progress, [40, 41]);
  });

  test('a non-decimal token id or malformed contract fails alone instead of poisoning its batch', async () => {
    const source = createRasterTokenSource(gateways);
    const sent: ServiceCall[] = [];
    const mock = mockService((call) => {
      sent.push(call);
      return { items: [rasterEntry(fidenza())] };
    });
    const results = await withMockedFetch(mock, () =>
      source.resolveTokens([
        {
          chain: 'ethereum',
          contractAddress: '0x0000000000000000000000000000000000000001',
          tokenId: '0x1f',
        },
        { chain: 'ethereum', contractAddress: '0xshort', tokenId: '1' },
        {
          chain: 'ethereum',
          contractAddress: '0x0000000000000000000000000000000000000001',
          // One past uint256: the service would reject the whole batch for it.
          tokenId: (2n ** 256n).toString(),
        },
        {
          chain: 'ethereum',
          contractAddress: '0xa7d8d9ef8D8Ce8992Df33D8b8CF4Aebabd5bD270',
          tokenId: '78000629',
        },
      ])
    );
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body?.refs?.length, 1);
    assert.ok(isFailed(results[0]));
    assert.match(results[0].error, /Invalid token id "0x1f"/);
    assert.ok(isFailed(results[1]));
    assert.match(results[1].error, /Invalid ethereum contract address or token id \(0xshort:1\)/);
    assert.ok(isFailed(results[2]));
    assert.ok(isResolved(results[3]));
  });

  test('a failed request fails every coordinate in its batch with the reason', async () => {
    const source = createRasterTokenSource(gateways);
    const failing = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as FetchFn;
    const results = await withMockedFetch(failing, () =>
      source.resolveTokens([
        {
          chain: 'ethereum',
          contractAddress: '0x0000000000000000000000000000000000000001',
          tokenId: '1',
        },
      ])
    );
    assert.ok(isFailed(results[0]));
    assert.match(results[0].error, /Feral File source resolver unreachable/);
  });

  test('the wallet walk asks the service to filter, keeps listed networks, and counts the rest', async () => {
    const source = createRasterTokenSource(gateways);
    const noChain = { ...mvp(), chainId: '' };
    const pages = [
      // The service dropped one Polygon row from this page.
      { tokens: [fidenza(), baseToken()], next: 'p2', skipped: 1 },
      // A filtered page can be empty and still say more follow.
      { tokens: [], next: 'p3', skipped: 2 },
      // A row with no chainId is kept by the service; ff-cli cannot build it.
      { tokens: [noChain, mvp(), fidenza()], next: '', skipped: 0 },
    ];
    const calls: ServiceCall[] = [];
    const mock = mockService((call) => {
      const page = pages[calls.length];
      calls.push(call);
      return {
        items: page.tokens.map(rasterEntry),
        next: page.next,
        skipped: page.skipped,
      };
    });
    const listing = await withMockedFetch(mock, () =>
      source.listTokensByOwner('0xOwner', { limit: 3 })
    );
    assert.equal(calls.length, 3);
    assert.equal(calls[0].path, '/raster/tokens-owned');
    assert.equal(calls[0].query.get('address'), '0xOwner');
    assert.equal(calls[0].query.get('chains'), 'allowed');
    assert.equal(calls[0].query.get('after'), null);
    assert.equal(calls[1].query.get('after'), 'p2');
    assert.equal(calls[2].query.get('after'), 'p3');
    assert.equal(listing.results.length, 3);
    assert.equal(listing.skippedUnsupported, 4);
    assert.ok(listing.results.every(isResolved));
    const onBase = listing.results[1];
    assert.ok(isResolved(onBase));
    assert.equal(onBase.item.provenance?.contract?.chainId, 'eip155:8453');
  });

  test('listing a contract is refused with the user-facing reason', async () => {
    const source = createRasterTokenSource(gateways);
    await assert.rejects(
      () => source.listTokensByContract('0xabc', { limit: 5 }),
      (error: unknown) =>
        error instanceof TokenSourceCapabilityError && error.message === RASTER_CANNOT_LIST_CONTRACT
    );
  });
});
