/**
 * Raster token source: the default and only provider (feral-file#3576; the
 * Feral File indexer it was evaluated against was removed when it was shut down).
 *
 * Reads Raster's token records through ff-source-resolver-service, which
 * holds Raster's API key and is the only thing that talks to Raster
 * (`POST /raster/tokens`, `GET /raster/tokens-owned`; Raster's own field
 * names). Each record is mapped to the vendor-neutral StandardToken, which
 * token-item.ts turns into a DP-1 item. Item ids, provenance, inline manifests
 * and timing come out identical in shape to the items the retired indexer
 * built, so playlists built before and after the switch agree.
 *
 * Networks: Ethereum and Tezos mainnet, and every other network the service
 * lists at `GET /raster/chains` (Base, Arbitrum One, …). The list is read from
 * the service, never copied here, and the wallet walk asks the service to
 * filter by the same list (`chains=allowed`), so a lookup and a walk always
 * agree on what is supported. A token keeps its own network (`caip2Chain`),
 * which token-item.ts writes as `provenance.contract.chainId` and folds into
 * the item id.
 *
 * What Raster cannot do, and how this provider answers instead of guessing:
 *   - no contract listing query: listTokensByContract throws a capability
 *     error rather than inventing a probe;
 *   - a token it does not cover, or a burned one, comes back null: reported
 *     as a failure, never filled from another vendor (one vendor per run);
 *   - Feral File metadata is a snapshot: bare ipfs:// and a retired CDN host
 *     are fixed up in media-url.ts;
 *   - `media.contentType` is a category, not a MIME type: rasterTimingMime
 *     turns it into a timing hint that never reaches the document.
 */

import { getAddress } from 'viem';
import { normalizeTokenCoords } from '@feralfile/source-resolver';
import * as logger from '../logger';
import {
  RASTER_REFS_PER_REQUEST,
  lookupRasterChains,
  lookupRasterTokens,
  lookupRasterTokensOwned,
  type RasterTokenRef,
} from './source-resolver-lookups';
import { ETHEREUM_MAINNET, TEZOS_MAINNET, networkOfToken } from './chain-id';
import { fixUpMediaUrl, type IpfsGateways } from './media-url';
import { convertToDP1Item, resolveTokenStandard, type TokenData } from './token-item';
import {
  RASTER_CANNOT_LIST_CONTRACT,
  TokenSourceCapabilityError,
  type ListOptions,
  type ResolveOptions,
  type ResolvedToken,
  type TokenCoordinate,
  type TokenListing,
  type TokenSource,
} from './token-source-contract';

/**
 * TokenChain is a token's chain family in the client vocabulary. Every EVM
 * network is `ethereum`, as it always was in ff-cli items; the network
 * itself travels in StandardToken.caip2Chain.
 */
export type TokenChain = 'ethereum' | 'tezos';

/** RasterArtist is an artist as embedded on a Raster token or artwork. */
export interface RasterArtist {
  id: string;
  name: string | null;
  slug: string | null;
}

/** RasterMedia is Raster's media block. `contentType` and `previewType` are not MIME types. */
export interface RasterMedia {
  previewHash: string | null;
  previewType: string | null;
  contentUrl: string | null;
  normalizedContentUrl: string | null;
  contentType: string | null;
}

/** RasterArtworkRef is the artwork (series) a token belongs to, as embedded on a token. */
export interface RasterArtworkRef {
  id: string;
  slug: string | null;
  title: string;
  description: string | null;
  platform: { id: string; name: string } | null;
  artists: RasterArtist[];
}

/**
 * RasterToken is one Raster token record, as the service passes it through.
 * Only the fields this mapper reads are typed; the service sends more.
 *
 * Raster lowercases EVM contract addresses and keeps Tezos addresses as
 * written (verified 2026-10-21). `name` is empty for Art Blocks tokens, a
 * known Raster bug the token source works around. A token on the tokens-owned
 * walk carries no `description`.
 */
export interface RasterToken {
  chainId: string;
  contractAddress: string | null;
  tokenId: string;
  tokenStandard: string | null;
  name: string | null;
  description?: string | null;
  media: RasterMedia | null;
  artworks: RasterArtworkRef[];
  artists: RasterArtist[];
}

/** EVM_NETWORK is the shape of an EIP-155 CAIP-2 chain id. */
const EVM_NETWORK = /^eip155:[1-9][0-9]*$/;

/**
 * chainOfNetwork names a network's family, or null when ff-cli cannot build
 * items on it: Tezos test networks and non-EVM namespaces. Which EVM networks
 * are looked up at all is the service's call (`GET /raster/chains`), not this
 * function's: a row on an EVM network only ever arrives because the service
 * looked it up or listed it.
 */
function chainOfNetwork(chainId: string): TokenChain | null {
  if (chainId === TEZOS_MAINNET) {
    return 'tezos';
  }
  return EVM_NETWORK.test(chainId) ? 'ethereum' : null;
}

/** isMainnet reports whether every service version looks a network up. */
function isMainnet(network: string): boolean {
  return network === ETHEREUM_MAINNET || network === TEZOS_MAINNET;
}

/** NO_NETWORKS answers a batch that needs no service chain list. */
const NO_NETWORKS: ReadonlySet<string> = new Set();

/** Raster standards DP-1 can name; others become `other` (see rasterTokenStandard). */
const RASTER_STANDARDS: Record<string, string> = {
  ERC721: 'erc721',
  ERC1155: 'erc1155',
  FA2: 'fa2',
};

/** Page size for the wallet walk. The service allows up to 250; 100 keeps each answer quick. */
const OWNED_PAGE_SIZE = 100;

/** NOT_ON_RASTER explains a null `tokenByRef` in the user's terms. */
const NOT_ON_RASTER = 'Raster has no record of this token (not indexed, burned, or nonexistent)';

/**
 * rasterTokenStandard maps Raster's standard enum to a DP-1 standard.
 *
 * CRYPTOPUNKS and ORDINAL_INSCRIPTION have no DP-1 name, so they are `other`;
 * falling through to detection would call a punk `erc721`, which it is not.
 * A missing standard uses the caller's assertion, then detection.
 */
export function rasterTokenStandard(
  raw: string | null,
  chain: string,
  contractAddress: string,
  asserted?: string
): string {
  if (raw) {
    return RASTER_STANDARDS[raw.toUpperCase()] ?? 'other';
  }
  return resolveTokenStandard(chain, contractAddress, asserted);
}

/**
 * rasterTokenName picks the display title.
 *
 * Raster's GraphQL `Token.name` is empty for Art Blocks tokens (a known Raster
 * bug, feral-file#3546). Art Blocks token ids are project * 1,000,000 + mint,
 * so "<series> #<mint>" reproduces the title Art Blocks itself publishes,
 * e.g. "Fidenza #629".
 */
export function rasterTokenName(token: RasterToken): string {
  const name = (token.name ?? '').trim();
  if (name) {
    return name;
  }
  const artwork = token.artworks[0];
  if (artwork?.platform?.id === 'artblocks' && artwork.title && /^\d+$/.test(token.tokenId)) {
    return `${artwork.title} #${BigInt(token.tokenId) % 1_000_000n}`;
  }
  return artwork?.title || `Token #${token.tokenId}`;
}

/**
 * rasterTimingMime turns Raster's media category into a timing hint.
 *
 * The value only steers DP-1 §4.1 timing (video plays its length, web works
 * get the generative duration, the rest the static duration); it is never
 * written into the playlist. `previewType` describes how Raster encoded the
 * preview, not the work (a web app's preview is an image), so it is consulted
 * only when it says video. Empty means unknown, and the URL extension decides,
 * as for any extensionless URL.
 */
export function rasterTimingMime(media: RasterMedia | null): string {
  switch ((media?.contentType ?? '').toLowerCase()) {
    case 'video':
      return 'video/*';
    case 'webapp':
      return 'text/html';
    case 'gif':
      return 'image/gif';
    case 'svg':
      return 'image/svg+xml';
    case 'image':
      return 'image/*';
  }
  return (media?.previewType ?? '').toLowerCase().startsWith('video/') ? 'video/*' : '';
}

/**
 * RASTER_STILL is deliberately empty: Raster items carry no still image.
 *
 * Raster's preview renditions (`bits.raster.art/.../7200.avif`) load for a
 * browser user agent but answer 403 to curl and to the Feral File app's
 * default `dart:io` client (verified 2026-10-21), and AVIF decoding outside
 * browsers is not guaranteed. A still lands in `thumbnails.default` of a
 * manifest the curator signs, so a URL that is dead for some readers is worse
 * than none. Set a real rendition here only once Raster confirms access that
 * does not depend on the user agent, and record that evidence here.
 */
const RASTER_STILL = '';

/**
 * canonicalContract returns the address in the form item ids were built from.
 *
 * Raster lowercases EVM addresses; the retired indexer returned them
 * checksummed, and the DP-1 item id is sha256 of the address, so every
 * published id was built from that form. Checksumming keeps ids and
 * provenance identical across vendors. Tezos addresses are case-sensitive
 * Base58 and Raster keeps them as written.
 */
function canonicalContract(chain: TokenChain, address: string): string {
  if (chain !== 'ethereum') {
    return address;
  }
  try {
    return getAddress(address);
  } catch {
    return address;
  }
}

/**
 * rasterTokenToStandardToken maps one Raster row to the vendor-neutral token.
 *
 * @param token - Raster record from the service
 * @param gateways - IPFS gateways for bare ipfs:// sources
 * @param requested - The coordinate asked for, when there was one
 * @returns TokenData ready for convertToDP1Item
 */
export function rasterTokenToStandardToken(
  token: RasterToken,
  gateways: IpfsGateways,
  requested?: TokenCoordinate
): TokenData {
  const chain = chainOfNetwork(token.chainId);
  const rawAddress = token.contractAddress ?? requested?.contractAddress;
  if (!chain || !rawAddress) {
    return { success: false, error: `Unsupported chain ${token.chainId}` };
  }
  const tokenId = token.tokenId || String(requested?.tokenId ?? '').trim();
  if (!tokenId) {
    return { success: false, error: 'Raster gave this token no id' };
  }
  const contractAddress = canonicalContract(chain, rawAddress);
  const artwork = token.artworks[0];
  const platformId = artwork?.platform?.id ?? null;
  const name = rasterTokenName({ ...token, tokenId });
  const description = (token.description || artwork?.description || '').trim();
  const artistName = (token.artists[0] ?? artwork?.artists?.[0])?.name ?? '';
  const sourceUrl = fixUpMediaUrl(
    token.media?.contentUrl || token.media?.normalizedContentUrl,
    platformId,
    gateways
  );
  return {
    success: true,
    token: {
      chain,
      caip2Chain: token.chainId,
      contractAddress,
      tokenId,
      standard: rasterTokenStandard(
        token.tokenStandard,
        chain,
        contractAddress,
        requested?.standard
      ),
      name,
      description,
      image: {
        url: sourceUrl,
        mimeType: rasterTimingMime(token.media),
        thumbnail: RASTER_STILL,
      },
      metadata: { attributes: [], artistName },
      collection: { name: artwork?.title || name, description },
      burned: false,
    },
  };
}

/** RasterTokenEntry pairs a fetched row with the coordinate it answers. */
export interface RasterTokenEntry {
  token: RasterToken;
  requested?: TokenCoordinate;
}

/**
 * itemsFromRasterTokens builds results from rows already in hand.
 *
 * Used by the wallet walk, whose pages already carry every field, so it pays
 * no second round trip, and by resolveOne for each looked-up record.
 */
export function itemsFromRasterTokens(
  entries: RasterTokenEntry[],
  gateways: IpfsGateways,
  duration?: number
): ResolvedToken[] {
  return entries.map(({ token, requested }) => {
    const tokenData = rasterTokenToStandardToken(token, gateways, requested);
    const coordinate = requested ?? coordinateOf(tokenData, token);
    if (!tokenData.success) {
      return { success: false, coordinate, error: tokenData.error ?? 'Unmappable token' };
    }
    const converted = convertToDP1Item(tokenData, duration);
    if (!converted.success || !converted.item) {
      return { success: false, coordinate, error: converted.error ?? 'Item build failed' };
    }
    return { success: true, coordinate, item: converted.item, still: converted.still ?? '' };
  });
}

/** coordinateOf names the coordinate a row describes when nobody asked for it. */
function coordinateOf(tokenData: TokenData, token: RasterToken): TokenCoordinate {
  return {
    chain: tokenData.token?.chain ?? token.chainId,
    contractAddress: tokenData.token?.contractAddress ?? token.contractAddress ?? '',
    tokenId: token.tokenId,
  };
}

/**
 * networkOfCoordinate names the network a coordinate is on, or null.
 *
 * The address prefix outranks the caller's chain name: `KT…` is Tezos
 * mainnet whatever the caller said, mirroring the auto-correction ff-cli has
 * always applied. A `0x…` address is on the EVM network the chain names: a
 * client name (`ethereum`, `base`, `arbitrum`, … see chain-id.ts) or a CAIP-2
 * id (`eip155:8453`). `eth` and `evm` read as Ethereum mainnet, as they always
 * have here. Whether the service looks that network up is checked separately
 * (rejectionFor), against `GET /raster/chains`.
 */
function networkOfCoordinate(coord: TokenCoordinate): string | null {
  if (coord.contractAddress.startsWith('KT')) {
    return TEZOS_MAINNET;
  }
  if (!coord.contractAddress.startsWith('0x')) {
    return null;
  }
  const name = coord.chain.trim().toLowerCase();
  if (name === 'eth') {
    return ETHEREUM_MAINNET;
  }
  const network = networkOfToken({ caip2Chain: coord.chain, chain: coord.chain });
  return network && EVM_NETWORK.test(network) ? network : null;
}

/** reportProgress calls a progress callback, which must never break a run. */
function reportProgress(opts: ResolveOptions, done: number, total: number): void {
  try {
    opts.onProgress?.(done, total);
  } catch {
    /* progress display is best-effort */
  }
}

/** DECIMAL_TOKEN_ID is the only token id shape Raster's BigInt scalar accepts. */
const DECIMAL_TOKEN_ID = /^\d+$/;

/**
 * rejectionFor explains why a coordinate cannot be sent to Raster, or ''.
 *
 * Checked before batching because the service validates every ref of a
 * request together (and Raster every variable of a query): one non-decimal
 * token id (`0x1f`, `#12`, a typo), malformed contract or network the service
 * does not take rejects the whole request, which would fail up to 39 valid
 * neighbours with an unrelated error.
 *
 * @param coord - The coordinate
 * @param networks - The service's chain list for a batch with a non-mainnet
 *   network (see networksForBatch), or the error reading it
 */
function rejectionFor(coord: TokenCoordinate, networks: ReadonlySet<string> | Error): string {
  // `evm` is a DP-1 family, not a network (core §6). Reading it as Ethereum
  // mainnet would write `eip155:1` as the built item's network, which DP-1
  // forbids for a token nobody placed on a network.
  if (coord.chain.trim().toLowerCase() === 'evm' && coord.contractAddress.startsWith('0x')) {
    return 'Chain "evm" names no network; write ethereum, base, or a CAIP-2 id such as eip155:1';
  }
  const network = networkOfCoordinate(coord);
  const chain = network === null ? null : chainOfNetwork(network);
  if (network === null || chain === null) {
    return `Unsupported chain "${coord.chain}"`;
  }
  if (!isMainnet(network)) {
    if (networks instanceof Error) {
      return `Could not read the networks the source resolver looks up: ${networks.message}`;
    }
    if (!networks.has(network)) {
      return `Unsupported chain "${coord.chain}" (the source resolver looks up ${[...networks].join(', ')})`;
    }
  }
  if (!DECIMAL_TOKEN_ID.test(String(coord.tokenId ?? '').trim())) {
    return `Invalid token id "${coord.tokenId}" (expected a decimal integer)`;
  }
  // The service validates each ref with this same shared-library check
  // (checksums, uint256 bounds, KT1 form); running it here first is what
  // keeps one bad ref from failing its 39 neighbours.
  const tuple = {
    chain,
    contract: coord.contractAddress.trim(),
    tokenId: String(coord.tokenId).trim(),
  };
  if (normalizeTokenCoords(tuple) === null) {
    return `Invalid ${chain} contract address or token id (${coord.contractAddress}:${coord.tokenId})`;
  }
  return '';
}

/**
 * refFor writes a sendable coordinate as a `/raster/tokens` ref: mainnet by
 * the `chain` name every service version reads, any other network by its
 * CAIP-2 `chainId`.
 */
function refFor(coord: TokenCoordinate): RasterTokenRef {
  const network = networkOfCoordinate(coord) as string;
  const contract = coord.contractAddress.trim();
  const tokenId = String(coord.tokenId).trim();
  if (isMainnet(network)) {
    return { chain: chainOfNetwork(network) as TokenChain, contract, tokenId };
  }
  return { chainId: network, contract, tokenId };
}

/** ServiceNetworks reads the service's chain list, once per token source. */
type ServiceNetworks = () => Promise<ReadonlySet<string>>;

/**
 * networksForBatch reads the service's chain list only when the batch needs
 * it: a batch on Ethereum and Tezos mainnet alone never waits on it, nor fails
 * when it cannot be read. A failure is returned, not thrown, so it fails only
 * the coordinates on other networks.
 */
async function networksForBatch(
  batch: TokenCoordinate[],
  serviceNetworks: ServiceNetworks
): Promise<ReadonlySet<string> | Error> {
  const needsList = batch.some((coord) => {
    const network = networkOfCoordinate(coord);
    return network !== null && !isMainnet(network);
  });
  if (!needsList) {
    return NO_NETWORKS;
  }
  try {
    return await serviceNetworks();
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

/**
 * resolveBatch looks up one batch and turns each answer into a result.
 * Coordinates that cannot be sent fail on their own; a failed request fails
 * every coordinate it carried with the same reason.
 */
async function resolveBatch(
  batch: TokenCoordinate[],
  serviceNetworks: ServiceNetworks,
  gateways: IpfsGateways,
  duration?: number
): Promise<ResolvedToken[]> {
  const networks = await networksForBatch(batch, serviceNetworks);
  const lookups = batch.filter((coord) => rejectionFor(coord, networks) === '');
  let rows: (RasterToken | null)[];
  try {
    rows = await lookupRasterTokens(lookups.map(refFor));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return batch.map((coordinate) => {
      const rejection = rejectionFor(coordinate, networks);
      return { success: false, coordinate, error: rejection || message };
    });
  }
  const byCoord = new Map(lookups.map((coord, i) => [coord, rows[i]]));
  return batch.map((coordinate) => resolveOne(coordinate, networks, byCoord, gateways, duration));
}

/** resolveOne turns one coordinate's row (or its absence) into a result. */
function resolveOne(
  coordinate: TokenCoordinate,
  networks: ReadonlySet<string> | Error,
  rows: Map<TokenCoordinate, RasterToken | null>,
  gateways: IpfsGateways,
  duration?: number
): ResolvedToken {
  const rejection = rejectionFor(coordinate, networks);
  if (rejection) {
    return { success: false, coordinate, error: rejection };
  }
  const row = rows.get(coordinate);
  if (!row) {
    return { success: false, coordinate, error: NOT_ON_RASTER };
  }
  return itemsFromRasterTokens([{ token: row, requested: coordinate }], gateways, duration)[0];
}

/**
 * walkOwnedTokens pages through an address's holdings until `limit` supported
 * tokens are collected or the walk ends. Any page failure throws: a silently
 * truncated wallet would look like a complete one.
 *
 * The service drops rows on networks it does not look up and counts them
 * (`skipped`); a row it keeps that ff-cli still cannot build (no chainId, no
 * contract) is counted here, so the total is every holding left out.
 */
async function walkOwnedTokens(
  address: string,
  limit: number | 'all'
): Promise<{ tokens: RasterToken[]; skippedUnsupported: number }> {
  const tokens: RasterToken[] = [];
  let skippedUnsupported = 0;
  let after: string | undefined;
  do {
    const page = await lookupRasterTokensOwned(address, { first: OWNED_PAGE_SIZE, after });
    skippedUnsupported += page.skipped;
    for (const token of page.tokens) {
      if (!chainOfNetwork(token.chainId) || !token.contractAddress || !token.tokenId) {
        skippedUnsupported += 1;
      } else if (limit === 'all' || tokens.length < limit) {
        tokens.push(token);
      }
    }
    after = page.next || undefined;
  } while (after && (limit === 'all' || tokens.length < limit));
  return { tokens, skippedUnsupported };
}

/**
 * memoizedServiceNetworks reads `GET /raster/chains` at most once per token
 * source, sharing the read among batches. A failed read is forgotten, so a
 * later batch asks again rather than inheriting a transient failure.
 */
function memoizedServiceNetworks(): ServiceNetworks {
  let read: Promise<ReadonlySet<string>> | undefined;
  return () => {
    read ??= lookupRasterChains().then(
      (ids) => new Set(ids),
      (error: unknown) => {
        read = undefined;
        throw error;
      }
    );
    return read;
  };
}

/**
 * createRasterTokenSource builds the Raster provider.
 *
 * Batches run one after another: 40 tokens per request already turns the
 * ff-cli#132 case (43 tokens, ~10 minutes on the retired indexer) into two requests,
 * and sequential batches keep load on the service and on Raster predictable.
 *
 * @param gateways - Resolved IPFS gateways from config
 */
export function createRasterTokenSource(gateways: IpfsGateways): TokenSource {
  const serviceNetworks = memoizedServiceNetworks();
  return {
    name: 'raster',
    lookupNetworks: serviceNetworks,
    async resolveTokens(coords, opts: ResolveOptions = {}) {
      const results: ResolvedToken[] = [];
      for (let i = 0; i < coords.length; i += RASTER_REFS_PER_REQUEST) {
        const batch = coords.slice(i, i + RASTER_REFS_PER_REQUEST);
        results.push(...(await resolveBatch(batch, serviceNetworks, gateways, opts.duration)));
        reportProgress(opts, results.length, coords.length);
      }
      logger.debug(`[Raster] Resolved ${results.filter((r) => r.success).length}/${coords.length}`);
      return results;
    },
    async listTokensByOwner(address, opts: ListOptions): Promise<TokenListing> {
      const walked = await walkOwnedTokens(address, opts.limit);
      const entries = walked.tokens.map((token) => ({ token }));
      return {
        results: itemsFromRasterTokens(entries, gateways, opts.duration),
        skippedUnsupported: walked.skippedUnsupported,
      };
    },
    async listTokensByContract(): Promise<TokenListing> {
      throw new TokenSourceCapabilityError(RASTER_CANNOT_LIST_CONTRACT);
    },
  };
}
