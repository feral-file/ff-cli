import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { createRequire } from 'node:module';
import {
  RASTER_CANNOT_LIST_CONTRACT,
  TokenSourceCapabilityError,
  type ListOptions,
  type ResolvedToken,
  type TokenCoordinate,
  type TokenSource,
} from '../src/utilities/token-source-contract';

const require = createRequire(import.meta.url);
const utilities = require('../src/utilities');

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** resolved builds a successful result whose item id names the token. */
function resolved(coordinate: TokenCoordinate): ResolvedToken {
  return {
    success: true,
    coordinate,
    item: { id: `item-${coordinate.tokenId}`, source: `https://example.com/${coordinate.tokenId}` },
    still: '',
  };
}

interface FakeCalls {
  owner: Array<{ address: string; opts: ListOptions }>;
  contract: Array<{ address: string; opts: ListOptions }>;
  resolve: TokenCoordinate[][];
}

/**
 * fakeSource records every call. `ownerTokens` are what the owner listing
 * returns; `canListContracts` false makes it behave like Raster.
 */
function fakeSource(
  name: 'raster' | 'indexer',
  options: { ownerTokens?: string[]; canListContracts: boolean }
): { source: TokenSource; calls: FakeCalls } {
  const calls: FakeCalls = { owner: [], contract: [], resolve: [] };
  const toResult = (address: string) => (tokenId: string) =>
    resolved({ chain: 'ethereum', contractAddress: address, tokenId });
  const source: TokenSource = {
    name,
    async lookupNetworks() {
      return new Set(['eip155:1', 'tezos:NetXdQprcVkpaWU']);
    },
    async resolveTokens(coords) {
      calls.resolve.push(coords);
      return coords.map(resolved);
    },
    async listTokensByOwner(address, opts) {
      calls.owner.push({ address, opts });
      return { results: (options.ownerTokens ?? []).map(toResult(address)), skippedUnsupported: 0 };
    },
    async listTokensByContract(address, opts) {
      calls.contract.push({ address, opts });
      if (!options.canListContracts) {
        throw new TokenSourceCapabilityError(RASTER_CANNOT_LIST_CONTRACT);
      }
      return { results: [toResult(address)('101')], skippedUnsupported: 0 };
    },
  };
  return { source, calls };
}

const EVM_ADDRESS = '0xaeE022552B539dB18297D7481b6D547C622488B3';

describe('queryRequirement owner-to-contract fallback', () => {
  test('filters owned tokens by contract before applying quantity', async () => {
    const { source } = fakeSource('indexer', { canListContracts: true });
    source.listTokensByOwner = async (_address, opts) => {
      assert.equal(opts.limit, 'all');
      return {
        results: ['1', '2', '3'].map((tokenId) =>
          resolved({
            chain: 'ethereum',
            contractAddress: tokenId === '1' ? '0xother' : EVM_ADDRESS,
            tokenId,
          })
        ),
        skippedUnsupported: 0,
      };
    };
    const items = await utilities.queryRequirement(
      {
        type: 'query_address',
        ownerAddress: EVM_ADDRESS,
        quantity: 1,
        includeContracts: [EVM_ADDRESS.toLowerCase()],
      },
      undefined,
      source
    );
    assert.deepEqual(
      items.map((item: { id: string }) => item.id),
      ['item-2']
    );
  });

  test('a contract allowlist with no matches never lists unowned tokens', async () => {
    const { source, calls } = fakeSource('indexer', { canListContracts: true });
    const items = await utilities.queryRequirement(
      { type: 'query_address', ownerAddress: EVM_ADDRESS, includeContracts: [EVM_ADDRESS] },
      undefined,
      source
    );
    assert.deepEqual(items, []);
    assert.deepEqual(calls.contract, []);
  });

  test('a failed owner listing never falls back to listing unowned tokens', async () => {
    const { source, calls } = fakeSource('indexer', { canListContracts: true });
    source.listTokensByOwner = async () => {
      throw new Error('Owner listing unavailable');
    };
    await assert.rejects(
      utilities.queryRequirement(
        { type: 'query_address', ownerAddress: EVM_ADDRESS },
        undefined,
        source
      ),
      /Owner listing unavailable/
    );
    assert.deepEqual(calls.contract, []);
  });

  test('falls back to a contract listing for EVM addresses with no owned tokens', async () => {
    const { source, calls } = fakeSource('indexer', { canListContracts: true });
    const items = await utilities.queryRequirement(
      { type: 'query_address', ownerAddress: EVM_ADDRESS, quantity: 10 },
      10,
      source
    );
    assert.equal(calls.owner.length, 1);
    assert.deepEqual(calls.owner[0].opts, { limit: 10, duration: 10 });
    assert.equal(calls.contract.length, 1);
    assert.equal(calls.contract[0].address, EVM_ADDRESS);
    assert.deepEqual(
      items.map((item: { id: string }) => item.id),
      ['item-101']
    );
  });

  test('does not run the contract fallback for non-EVM addresses', async () => {
    const { source, calls } = fakeSource('indexer', { canListContracts: true });
    const items = await utilities.queryRequirement(
      { type: 'query_address', ownerAddress: 'tz1VSUr8wwNhLAzempoch5d6hLRiTh8Cjcjb', quantity: 10 },
      10,
      source
    );
    assert.equal(calls.owner.length, 1);
    assert.equal(calls.contract.length, 0);
    assert.deepEqual(items, []);
  });

  test('on a source that cannot list contracts, the fallback ends empty instead of failing', async () => {
    const { source, calls } = fakeSource('raster', { canListContracts: false });
    const items = await utilities.queryRequirement(
      { type: 'query_address', ownerAddress: EVM_ADDRESS, quantity: 10 },
      10,
      source
    );
    assert.equal(calls.contract.length, 1);
    assert.deepEqual(items, []);
  });

  test('quantity "all" walks the whole wallet', async () => {
    const { source, calls } = fakeSource('raster', {
      ownerTokens: ['1', '2'],
      canListContracts: false,
    });
    const items = await utilities.queryRequirement(
      { type: 'query_address', ownerAddress: EVM_ADDRESS, quantity: 'all' },
      undefined,
      source
    );
    assert.equal(calls.owner[0].opts.limit, 'all');
    assert.equal(items.length, 2);
    assert.equal(calls.contract.length, 0);
  });
});

describe('queryRequirement build_playlist', () => {
  test('contract-only input fails with the reason on a source that cannot list contracts', async () => {
    const { source, calls } = fakeSource('raster', { canListContracts: false });
    await assert.rejects(
      () =>
        utilities.queryRequirement(
          { type: 'build_playlist', blockchain: 'ethereum', contractAddress: EVM_ADDRESS },
          10,
          source
        ),
      (error: unknown) =>
        error instanceof TokenSourceCapabilityError && error.message === RASTER_CANNOT_LIST_CONTRACT
    );
    assert.equal(calls.owner.length, 0);
  });

  test('token ids are resolved as coordinates in one call', async () => {
    const { source, calls } = fakeSource('raster', { canListContracts: false });
    const items = await utilities.queryRequirement(
      {
        type: 'build_playlist',
        blockchain: 'ethereum',
        contractAddress: EVM_ADDRESS,
        tokenIds: ['7', '8'],
      },
      undefined,
      source
    );
    assert.equal(calls.resolve.length, 1);
    assert.deepEqual(
      calls.resolve[0].map((coord) => coord.tokenId),
      ['7', '8']
    );
    assert.equal(items.length, 2);
  });
});

describe('queryRequirement build_playlist networks', () => {
  for (const blockchain of ['base', 'arbitrum', 'eip155:8453']) {
    test(`"${blockchain}" reaches the token source as the coordinate chain`, async () => {
      const { source, calls } = fakeSource('raster', { canListContracts: false });
      const items = await utilities.queryRequirement(
        {
          type: 'build_playlist',
          blockchain,
          contractAddress: '0x84c2e48bb829e17b0c0b8277db8ec223ab276b4c',
          tokenIds: ['309'],
        },
        undefined,
        source
      );
      assert.equal(calls.resolve.length, 1);
      assert.equal(calls.resolve[0][0].chain, blockchain);
      assert.equal(items.length, 1);
    });
  }

  test('"eth" is spelled out for the indexer and a name is lowercased', async () => {
    const { source, calls } = fakeSource('indexer', { canListContracts: true });
    for (const blockchain of ['eth', 'Base']) {
      await utilities.queryRequirement(
        { type: 'build_playlist', blockchain, contractAddress: EVM_ADDRESS, tokenIds: ['1'] },
        undefined,
        source
      );
    }
    assert.deepEqual(
      calls.resolve.map((coords) => coords[0].chain),
      ['ethereum', 'base']
    );
  });

  test('a network the source refuses is missing from the build, with its reason', async () => {
    const { source } = fakeSource('indexer', { canListContracts: true });
    source.resolveTokens = async (coords) =>
      coords.map((coordinate) => ({
        success: false as const,
        coordinate,
        error: `Unsupported chain: ${coordinate.chain}. Only ethereum and tezos are supported.`,
      }));
    const report: { missing?: number; wanted?: number } = {};
    const items = await utilities.queryRequirement(
      { type: 'build_playlist', blockchain: 'base', contractAddress: EVM_ADDRESS, tokenIds: ['1'] },
      undefined,
      source,
      report
    );
    assert.equal(items.length, 0);
    assert.deepEqual(report, { missing: 1, wanted: 1 });
  });
});

describe('queryRequirement Feral File artwork', () => {
  test('resolves artwork identity through the source resolver and fetches the returned token id', async () => {
    const calls: string[] = [];
    globalThis.fetch = async (input: RequestInfo | URL): Promise<Response> => {
      calls.push(String(input));
      // The service reads Feral File's own record, which carries swapped ids:
      // the token id differs from the public artwork id.
      return new Response(
        JSON.stringify({
          found: true,
          work: {
            title: 'Artwork',
            artist: 'Artist',
            chain: 'ethereum',
            contract: '0xDB5f1aDCFFA1869B9711cBFBe3Bf46cc5d5319E5',
            tokenId:
              '92419109143972345096969611651362597777388673613154609693448331487805624917924',
          },
          diag: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };
    const { source } = fakeSource('raster', { canListContracts: false });

    const items = await utilities.queryRequirement(
      { type: 'feral_file_artwork', artworkId: 'public-artwork-id' },
      10,
      source
    );

    assert.equal(calls.length, 1);
    const asked = new URL(calls[0]);
    assert.equal(asked.pathname, '/work');
    assert.equal(asked.searchParams.get('url'), 'https://feralfile.com/artworks/public-artwork-id');
    assert.equal(items.length, 1);
    assert.equal(
      items[0].id,
      'item-92419109143972345096969611651362597777388673613154609693448331487805624917924'
    );
  });
});

describe('queryRequirement named token ids', () => {
  test('reports how many named tokens did not resolve', async () => {
    // A source that resolves only token 1 of the two named.
    const source = {
      name: 'indexer',
      async resolveTokens(coords: TokenCoordinate[]) {
        return coords.map((coordinate) =>
          coordinate.tokenId === '1'
            ? resolved(coordinate)
            : { success: false, coordinate, error: 'not found' }
        );
      },
    } as unknown as TokenSource;
    const report: { missing?: number; wanted?: number } = {};
    const items = await utilities.queryRequirement(
      {
        type: 'build_playlist',
        blockchain: 'ethereum',
        contractAddress: '0x1111111111111111111111111111111111111111',
        tokenIds: ['1', '2'],
      },
      undefined,
      source,
      report
    );
    assert.equal(items.length, 1);
    assert.deepEqual(report, { missing: 1, wanted: 2 });
  });

  test('a quantity cap does not hide a named token that failed', async () => {
    const source = {
      name: 'indexer',
      async resolveTokens(coords: TokenCoordinate[]) {
        return coords.map((coordinate) =>
          coordinate.tokenId === '3'
            ? { success: false, coordinate, error: 'not found' }
            : resolved(coordinate)
        );
      },
    } as unknown as TokenSource;
    const report: { missing?: number; wanted?: number } = {};
    const items = await utilities.queryRequirement(
      {
        type: 'build_playlist',
        blockchain: 'ethereum',
        contractAddress: '0x1111111111111111111111111111111111111111',
        tokenIds: ['1', '2', '3'],
        quantity: 2,
      },
      undefined,
      source,
      report
    );
    assert.equal(items.length, 2);
    assert.deepEqual(report, { missing: 1, wanted: 3 });
  });
});
