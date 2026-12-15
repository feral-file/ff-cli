/**
 * chain-id names the network a token lives on, as DP-1 v1.2.0 writes it.
 *
 * DP-1 `provenance.contract.chain` is a family (`evm`, `tezos`, `bitmark`,
 * `other`) and never names a network; v1.2.0 adds `chainId`, a CAIP-2 chain id
 * (core spec §6 "Network", display-protocol/dp1#69). This module is the one
 * place ff-cli turns what a provider or a caller knows about a token into that
 * id, so item building, item ids, manifest ids and enrichment all agree.
 *
 * Invariants:
 *   - nothing here defaults a network. A token with no recorded network and no
 *     network-specific chain name gets no chainId, which DP-1 reads as
 *     "unspecified", never as Ethereum mainnet;
 *   - a chainId is only ever written when its namespace agrees with the DP-1
 *     family (`eip155` with `evm`, `tezos` with `tezos`, anything else with
 *     `other`, nothing with `bitmark`), because the DP-1 schema refuses a
 *     disagreeing pair and a refused item costs the whole playlist.
 */

import { ParseChainID } from 'dp1-js';

/** ETHEREUM_MAINNET is the CAIP-2 chain id of Ethereum mainnet. */
export const ETHEREUM_MAINNET = 'eip155:1';

/**
 * TEZOS_MAINNET is the CAIP-2 chain id of Tezos mainnet: `tezos:` and the
 * network's own chain id. The retired ff-indexer-v2 wrote `tezos:mainnet`, an
 * alias CAIP-2 does not define and the DP-1 schema refuses, and playlists
 * built from it may still carry it; see normalizeChainId.
 */
export const TEZOS_MAINNET = 'tezos:NetXdQprcVkpaWU';

/**
 * CHAIN_NAME_TO_CHAIN_ID maps the client chain names ff-cli accepts on a
 * caller-supplied coordinate to their networks. Each name names one network,
 * unlike DP-1's `evm`, so mapping it is a translation and not an assumption.
 */
const CHAIN_NAME_TO_CHAIN_ID: Record<string, string> = {
  ethereum: ETHEREUM_MAINNET,
  optimism: 'eip155:10',
  polygon: 'eip155:137',
  base: 'eip155:8453',
  arbitrum: 'eip155:42161',
  zora: 'eip155:7777777',
  shape: 'eip155:360',
  tezos: TEZOS_MAINNET,
};

/**
 * CHAIN_ID_ALIASES rewrites network aliases providers use into CAIP-2 ids.
 * Only aliases with one unambiguous meaning belong here.
 */
const CHAIN_ID_ALIASES: Record<string, string> = {
  'tezos:mainnet': TEZOS_MAINNET,
};

/**
 * DP1_FAMILY_OF_NAMESPACE is the DP-1 family each CAIP-2 namespace must sit
 * under. A namespace not listed belongs under `other`.
 */
const DP1_FAMILY_OF_NAMESPACE: Record<string, string> = {
  eip155: 'evm',
  tezos: 'tezos',
};

/**
 * normalizeChainId turns a provider's network value into a CAIP-2 chain id.
 *
 * The namespace is lowercased (CAIP-2 namespaces are lowercase), known aliases
 * are rewritten, and anything that is still not CAIP-2 is dropped rather than
 * written: an unparseable chainId would make the item schema-invalid.
 *
 * @param value - A provider's network value, e.g. `eip155:8453` or `tezos:mainnet`
 * @returns The CAIP-2 chain id, or undefined when value is absent or not one
 */
export function normalizeChainId(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') {
    return undefined;
  }
  const trimmed = value.trim();
  const colon = trimmed.indexOf(':');
  const lowered =
    colon > 0 ? `${trimmed.slice(0, colon).toLowerCase()}${trimmed.slice(colon)}` : trimmed;
  const candidate = CHAIN_ID_ALIASES[lowered] ?? lowered;
  try {
    ParseChainID(candidate);
  } catch {
    return undefined;
  }
  return candidate;
}

/**
 * agreesWithFamily reports whether a chainId may sit under a DP-1 family.
 *
 * @param chainId - A CAIP-2 chain id
 * @param dp1Chain - The DP-1 family (`evm`, `tezos`, `bitmark`, `other`)
 * @returns True when the DP-1 schema accepts the pair
 */
export function agreesWithFamily(chainId: string, dp1Chain: string): boolean {
  if (dp1Chain === 'bitmark') {
    return false;
  }
  const namespace = chainId.slice(0, chainId.indexOf(':'));
  return (DP1_FAMILY_OF_NAMESPACE[namespace] ?? 'other') === dp1Chain;
}

/**
 * networkOfToken names a token's network, with no regard to the DP-1 family.
 *
 * The provider's recorded network wins: it is what the provider looked the
 * token up on. A caller-supplied coordinate has only a chain name, which
 * still names one network (`ethereum`, `base`, …).
 *
 * @param token - The provider's network (`caip2Chain`) and the caller's chain name
 * @returns The CAIP-2 chain id, or undefined when the network is unknown
 */
export function networkOfToken(token: {
  caip2Chain?: unknown;
  chain?: unknown;
}): string | undefined {
  const recorded = normalizeChainId(token.caip2Chain);
  if (recorded) {
    return recorded;
  }
  return typeof token.chain === 'string'
    ? CHAIN_NAME_TO_CHAIN_ID[token.chain.trim().toLowerCase()]
    : undefined;
}

/**
 * chainIdForToken picks the `provenance.contract.chainId` for a token.
 *
 * The network comes from networkOfToken, and must agree with the DP-1 family
 * the item will carry, or it is left out.
 *
 * @param token - The provider's network (`caip2Chain`) and the caller's chain name
 * @param dp1Chain - The DP-1 family the item's contract will carry
 * @returns The CAIP-2 chain id, or undefined when the network is unknown
 */
export function chainIdForToken(
  token: { caip2Chain?: unknown; chain?: unknown },
  dp1Chain: string
): string | undefined {
  const chainId = networkOfToken(token);
  return chainId && agreesWithFamily(chainId, dp1Chain) ? chainId : undefined;
}

/**
 * isPreChainIdNetwork reports whether ids derived for this network keep the
 * formula ff-cli used before DP-1 v1.2.0.
 *
 * Before v1.2.0 ff-cli only ever built items on Ethereum and Tezos mainnet,
 * and derived item and manifest ids from the address and token id alone.
 * Those ids are already in published playlists, so those two networks (and a
 * token with no known network) keep the old formula; every other network
 * prefixes its chainId, so the same address and token id on two networks can
 * never share an id.
 *
 * @param chainId - The token's chain id, if known
 * @returns True when the pre-v1.2.0 id formula applies
 */
export function isPreChainIdNetwork(chainId: string | undefined): boolean {
  return chainId === undefined || chainId === ETHEREUM_MAINNET || chainId === TEZOS_MAINNET;
}
