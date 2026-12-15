/**
 * Tests for DP-1 v1.2.0 `provenance.contract.chainId`: how ff-cli names a
 * token's network, writes it into items, and keeps item and manifest ids
 * stable for the networks published before v1.2.0 (core §6, dp1#69).
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  ETHEREUM_MAINNET,
  TEZOS_MAINNET,
  agreesWithFamily,
  chainIdForToken,
  isPreChainIdNetwork,
  networkOfToken,
  normalizeChainId,
} from '../src/utilities/chain-id';
import { convertToDP1Item, itemIdFor, type StandardToken } from '../src/utilities/token-item';
import { buildInlineManifestForToken } from '../src/utilities/ref-manifest';
import { parseChainIdOption } from '../src/commands/enrich';

const ADDRESS = '0x47a91457a3a1f700097199fd63c039c4784384ab';

function token(overrides: Partial<StandardToken> = {}): StandardToken {
  return {
    chain: 'ethereum',
    contractAddress: ADDRESS,
    tokenId: '0',
    standard: 'erc721',
    name: 'Work',
    description: 'A work',
    image: { url: 'https://cdn.example.com/work.png', thumbnail: 'https://cdn.example.com/t.png' },
    metadata: { artistName: 'Artist' },
    ...overrides,
  };
}

function contractOf(t: StandardToken): Record<string, unknown> {
  const result = convertToDP1Item({ success: true, token: t }, 10);
  assert.equal(result.success, true, result.error);
  return (result.item?.provenance as { contract: Record<string, unknown> }).contract;
}

describe('normalizeChainId', () => {
  test('keeps CAIP-2 ids and lowercases the namespace', () => {
    assert.equal(normalizeChainId('eip155:8453'), 'eip155:8453');
    assert.equal(normalizeChainId(' EIP155:1 '), 'eip155:1');
  });
  test("rewrites the retired indexer's tezos:mainnet alias to the network's chain id", () => {
    assert.equal(normalizeChainId('tezos:mainnet'), TEZOS_MAINNET);
  });
  test('drops anything that is not CAIP-2 rather than writing it', () => {
    for (const bad of ['', '1', 'ethereum', 'eip155:', 42, null, undefined]) {
      assert.equal(normalizeChainId(bad), undefined, String(bad));
    }
  });
});

describe('chainIdForToken', () => {
  test("prefers the provider's recorded network over the chain name", () => {
    assert.equal(
      chainIdForToken({ caip2Chain: 'eip155:8453', chain: 'ethereum' }, 'evm'),
      'eip155:8453'
    );
  });
  test('translates network-specific chain names', () => {
    assert.equal(chainIdForToken({ chain: 'ethereum' }, 'evm'), ETHEREUM_MAINNET);
    assert.equal(chainIdForToken({ chain: 'base' }, 'evm'), 'eip155:8453');
    assert.equal(chainIdForToken({ chain: 'tezos' }, 'tezos'), TEZOS_MAINNET);
  });
  test('never invents a network', () => {
    assert.equal(chainIdForToken({ chain: 'evm' }, 'evm'), undefined, 'evm names a family');
    assert.equal(chainIdForToken({}, 'evm'), undefined);
    assert.equal(chainIdForToken({ chain: 'bitmark' }, 'bitmark'), undefined);
  });
  test('leaves out a network that disagrees with the family', () => {
    assert.equal(chainIdForToken({ caip2Chain: 'eip155:1' }, 'tezos'), undefined);
    assert.equal(
      chainIdForToken({ caip2Chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }, 'other'),
      'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
    );
    assert.equal(agreesWithFamily('eip155:1', 'other'), false);
    assert.equal(agreesWithFamily('tezos:NetXdQprcVkpaWU', 'bitmark'), false);
  });
});

describe('convertToDP1Item writes chainId', () => {
  test('from the row network', () => {
    assert.equal(contractOf(token({ caip2Chain: 'eip155:1' })).chainId, ETHEREUM_MAINNET);
  });
  test('as the Tezos chain id when the row says tezos:mainnet', () => {
    const contract = contractOf(
      token({
        chain: 'tezos',
        caip2Chain: 'tezos:mainnet',
        contractAddress: 'KT1RJ6PbjHpwc3M5rw5s2Nbmefwbuwbdxton',
        standard: 'fa2',
      })
    );
    assert.equal(contract.chain, 'tezos');
    assert.equal(contract.chainId, TEZOS_MAINNET);
  });
  test('not at all when the network is unknown', () => {
    assert.equal('chainId' in contractOf(token({ chain: 'evm' })), false);
  });
});

describe('item and manifest ids', () => {
  test('Ethereum and Tezos mainnet keep the pre-v1.2.0 item id', () => {
    const bare = itemIdFor({ contractAddress: ADDRESS, tokenId: '0' });
    assert.equal(itemIdFor(token({ caip2Chain: 'eip155:1' })), bare);
    assert.equal(itemIdFor(token({ chain: 'ethereum' })), bare);
    assert.ok(isPreChainIdNetwork(TEZOS_MAINNET));
  });
  test('the same address and token id on another network get a different item id', () => {
    const mainnet = itemIdFor(token({ caip2Chain: 'eip155:1' }));
    const base = itemIdFor(token({ caip2Chain: 'eip155:8453' }));
    assert.notEqual(base, mainnet);
    assert.equal(
      base,
      itemIdFor(token({ chain: 'base' })),
      'one network, one id, however it is named'
    );
  });
  test('manifest ids follow the same rule', () => {
    const id = (t: StandardToken) => buildInlineManifestForToken(t)?.id;
    assert.equal(
      id(token({ caip2Chain: 'eip155:1' })),
      id(token()),
      'mainnet keeps its manifest id'
    );
    assert.notEqual(id(token({ caip2Chain: 'eip155:8453' })), id(token()));
    assert.equal(networkOfToken({ chain: 'ethereum', caip2Chain: 'eip155:8453' }), 'eip155:8453');
  });
});

describe('enrich --chain-id', () => {
  test('accepts EVM CAIP-2 chain ids', () => {
    assert.equal(parseChainIdOption(' eip155:8453 '), 'eip155:8453');
  });
  test('refuses anything else before the playlist is touched', () => {
    for (const bad of [
      '1',
      'eip155:',
      'eip155:base',
      'tezos:NetXdQprcVkpaWU',
      'ethereum',
      'eip155:01',
    ]) {
      assert.throws(() => parseChainIdOption(bad), /--chain-id/, bad);
    }
  });
});
