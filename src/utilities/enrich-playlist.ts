/**
 * Fills in missing inline Ref Manifests on an existing DP-1 playlist.
 *
 * `find` and `build` attach an `inlineManifest` to every item they create, so
 * playlists this CLI authors end to end are already labelled. Playlists that
 * arrive any other way are not: items copied out of another playlist, items
 * hand-written against a known contract, items inherited from a document
 * predating §3.6. Those carry a `source` and a `provenance` block and nothing
 * else, and there was no way to repair them short of editing JSON by hand.
 *
 * What the gap costs is visible on a device. The FF1 tombstone resolves its
 * label through `ref` -> `inlineManifest` -> `item.metadata` and falls back to
 * the item title, so an unlabelled item shows a title with no artist line. The
 * app's grid is worse: it can rasterize a thumbnail from a direct image, video,
 * or SVG source, but not from a live HTML work, so every generative item in an
 * unlabelled playlist renders as an empty tile. A playlist of computational art
 * is mostly live HTML, which is exactly the case that looks broken.
 *
 * Enrichment is additive and narrow on purpose. It writes `inlineManifest` and
 * nothing else: `source`, `duration`, `id`, and `display` are the curator's
 * decisions and are left exactly as found, even when the token source disagrees. An
 * item the token source cannot resolve is reported, never guessed at — a fabricated
 * artist line in a signed document is worse than a missing one.
 */

import { createHash } from 'node:crypto';
import { TokenKey } from 'dp1-js';

import * as logger from '../logger';
import { ETHEREUM_MAINNET, TEZOS_MAINNET } from './chain-id';
import type { TokenCoordinate } from './token-source-contract';

/**
 * Dp1Provenance is the on-chain coordinate block DP-1 items carry. Enrichment
 * is keyed on it because it is the only field that identifies *which* artwork
 * an item is; a `source` URL is a rendition, and many renditions share one.
 */
export interface Dp1Provenance {
  type?: string;
  contract?: {
    chain?: string;
    /** DP-1 v1.2.0: the CAIP-2 network the contract is on (core §6). */
    chainId?: string;
    standard?: string;
    address?: string;
    tokenId?: string | number;
  };
}

export interface Dp1Manifest {
  metadata?: { title?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface Dp1Item {
  id?: string;
  title?: string;
  source?: string;
  duration?: number;
  provenance?: Dp1Provenance;
  inlineManifest?: Dp1Manifest;
  /** URI of an externally hosted Ref Manifest. Outranks inlineManifest. */
  ref?: string;
  refHash?: string;
  [key: string]: unknown;
}

export interface Dp1Playlist {
  items?: Dp1Item[];
  /** DP-1 v1.1.0 multi-signature envelope. */
  signatures?: unknown;
  /** Legacy flat signature, still read by verify and sign in this repo. */
  signature?: unknown;
  [key: string]: unknown;
}

/**
 * TokenCoordinate is the lookup key shape every token source accepts. It is
 * defined by the token source contract and re-exported here so existing
 * imports keep working; this module stays free of any vendor import.
 */
export type { TokenCoordinate };

/**
 * LookupItem is one resolved entry of a lookup: a DP-1 item carrying
 * `provenance` and, when the token source had enough to build one, an
 * `inlineManifest`, plus the still the token source names for the token.
 *
 * Critically, the returned array is NOT positionally aligned with the input.
 * The token source drops a token it cannot resolve rather than representing
 * it. Two tokens in, one item out, and nothing in the payload says which
 * request it answers except its own provenance. Correlating by array position
 * would attach one artwork's artist and thumbnail to a different artwork —
 * silently, inside a document that then gets signed. Everything below
 * correlates by coordinate instead.
 */
export interface LookupItem {
  provenance?: Dp1Provenance;
  inlineManifest?: Dp1Manifest;
  /** The title the token source resolved, when the item is asked for one. */
  title?: string;
  /** The source the token source chose, which need not be the curator's. */
  source?: string;
  /**
   * The token's still image as the token source identifies it (`display.image_url`),
   * carried beside the item by the lookup adapter. Absent from the DP-1 item
   * itself whenever it equals the token source's chosen source; see stillFor.
   */
  still?: string;
  [key: string]: unknown;
}

/**
 * TokenLookup resolves coordinates to token source items. The result may be shorter
 * than the input and in any order. Injected rather than imported so tests
 * exercise the mapping without a network call; the CLI passes an adapter over
 * the configured token source (token-source.ts).
 */
export type TokenLookup = (
  tokens: TokenCoordinate[],
  onProgress?: (done: number, total: number) => void
) => Promise<LookupItem[]>;

/** SkipReason explains, per item, why enrichment did not write a manifest. */
export type SkipReason =
  | 'already-labelled'
  | 'external-ref'
  | 'no-provenance'
  | 'ambiguous-chain'
  | 'unsupported-network'
  | 'not-indexed'
  | 'no-metadata';

export interface SkippedItem {
  index: number;
  title: string;
  reason: SkipReason;
}

export interface EnrichOutcome {
  playlist: Dp1Playlist;
  enriched: number;
  skipped: SkippedItem[];
  /** True when the document changed and any prior signature is now void. */
  signatureInvalidated: boolean;
  /**
   * How many `evm` contracts had no `chainId` and were given the one
   * `--chain-id` asserted. Reported so the operator sees the document gained
   * a network claim they made, before they sign it.
   */
  stampedChainId: number;
}

export interface EnrichOptions {
  /** Rewrite manifests that already exist. Off by default: a hand-authored
   *  manifest may carry curator intent the token source does not know about. */
  force?: boolean;
  /**
   * The operator's statement of the network of every `evm` contract in this
   * playlist that names none, as a CAIP-2 `eip155:<id>` chain id. It is
   * written into those contracts (DP-1 v1.2.0 `provenance.contract.chainId`),
   * not just used for the lookup. Without it those items are skipped rather
   * than guessed at; see networkOf.
   */
  chainId?: string;
  /**
   * The CAIP-2 networks the token source looks up (TokenSource.lookupNetworks).
   * An item on any other network is skipped as `unsupported-network`. Ethereum
   * and Tezos mainnet when omitted.
   */
  networks?: ReadonlySet<string>;
  onProgress?: (done: number, total: number) => void;
}

/**
 * MAINNET_CHAIN_NAMES are the client chain names Ethereum and Tezos mainnet
 * are queried under, the names every token source reads. Any other network
 * is queried under its CAIP-2 id, which only a source that lists it in
 * lookupNetworks is ever handed (see classifyItem).
 */
const MAINNET_CHAIN_NAMES: Record<string, string> = {
  [ETHEREUM_MAINNET]: 'ethereum',
  [TEZOS_MAINNET]: 'tezos',
};

/**
 * DEFAULT_NETWORKS are looked up when the caller names none: Ethereum and
 * Tezos mainnet, which every token source covers.
 */
const DEFAULT_NETWORKS: ReadonlySet<string> = new Set(Object.keys(MAINNET_CHAIN_NAMES));

/**
 * One CLI invocation stamps one manifest timestamp, matching ref-manifest.ts:
 * a run that synthesizes several manifests should not write several clocks.
 */
const MANIFEST_CREATED = new Date().toISOString();

/**
 * familyOf collapses both chain vocabularies onto the DP-1 family, so a
 * playlist's `evm` and a token source's `ethereum` compare equal.
 */
function familyOf(chain: string): string {
  const lower = chain.trim().toLowerCase();
  return lower === 'ethereum' ? 'evm' : lower;
}

/**
 * networkOf names the network a contract block is on, or undefined when it
 * cannot be told.
 *
 * A declared `chainId` (DP-1 v1.2.0 §6) is the answer. Without one:
 *   - `tezos` reads as Tezos mainnet, as enrichment always has: the family has
 *     one production network and DP-1's unspecified-network rule is about `evm`;
 *   - `evm` names a family, not a network, and DP-1 forbids reading it as
 *     Ethereum mainnet, so it is undefined and the item is skipped. The
 *     operator states the network with --chain-id, which stamps it into the
 *     contract before this is asked;
 *   - anything else has no network either.
 *
 * The same function reads a lookup's response, where one more case applies:
 * an `evm` response with no chainId can only be answering an Ethereum
 * mainnet request, because an item on any other network carries its chainId
 * (token-item.ts writes it whenever the network is not Ethereum or Tezos
 * mainnet). `responseEvm` carries that.
 *
 * @param contract - The provenance contract block
 * @param responseEvm - The network an `evm` response without chainId answers
 * @returns The CAIP-2 chain id, or undefined
 */
function networkOf(
  contract: NonNullable<Dp1Provenance['contract']>,
  responseEvm?: string
): string | undefined {
  if (typeof contract.chainId === 'string' && contract.chainId.trim() !== '') {
    return contract.chainId.trim();
  }
  const family = familyOf(contract.chain ?? '');
  if (family === 'tezos') {
    return TEZOS_MAINNET;
  }
  return family === 'evm' ? responseEvm : undefined;
}

/**
 * coordinateKeyOf builds the correlation key for a provenance block, or null
 * when the block cannot identify a single work on a known network.
 *
 * The key leads with the network, not the family: a token is identified by
 * (chainId, address, tokenId) (DP-1 v1.2.0 §6), and two networks can hold the
 * same address and token id. The address is lowercased because the token source
 * echoes it checksummed while callers typically write it lowercase.
 *
 * @param provenance - The provenance block of a request or a response
 * @param responseEvm - See networkOf; set only when reading a response
 */
function coordinateKeyOf(
  provenance: Dp1Provenance | undefined,
  responseEvm?: string
): string | null {
  const contract = provenance?.contract;
  if (!contract) {
    return null;
  }
  const { chain, address, tokenId } = contract;
  if (!chain || !address || tokenId === undefined || tokenId === null) {
    return null;
  }
  const token = String(tokenId).trim();
  const network = networkOf(contract, responseEvm);
  if (token.length === 0 || !network) {
    return null;
  }
  const standard = effectiveStandard(familyOf(chain), address, contract.standard);
  // The token's identity is dp1-js's (chainId, address, tokenId); the standard
  // is added because the token source answers each standard separately.
  const identity = TokenKey({ chainId: network, address: address.trim(), tokenId: token });
  return identity ? `${identity}:${standard}` : null;
}

/**
 * Standards a token CID is keyed on. Mirrors CID_STANDARDS in token-item.ts.
 */
const CID_STANDARDS = new Set(['erc721', 'erc1155', 'fa2']);

/**
 * effectiveStandard names the standard a coordinate is looked up under, so the
 * correlation key separates what the token source separates.
 *
 * The token source keys ERC-721 and ERC-1155 tokens at one address under different
 * CIDs, so a hybrid contract can hold both standards at one token id. Two
 * playlist items asserting different standards for one coordinate are two
 * lookups, and each answer must reach only the item that asked for it.
 *
 * When the playlist asserts nothing the client detects, and this mirrors that
 * detection (resolveTokenStandard in token-item.ts) so the request key and
 * the key read off the response agree. The mirror is deliberate rather than
 * an import: this module takes its lookup by injection and stays free of the
 * token source client. If the two ever drift, correlation fails closed — the item
 * reports not-indexed — rather than attributing one token's metadata to
 * another.
 */
function effectiveStandard(family: string, address: string, asserted: string | undefined): string {
  const normalized = typeof asserted === 'string' ? asserted.trim().toLowerCase() : '';
  if (CID_STANDARDS.has(normalized)) {
    return normalized;
  }
  if (family === 'tezos' || address.trim().startsWith('KT')) {
    return 'fa2';
  }
  if (family === 'evm') {
    return 'erc721';
  }
  return 'other';
}

/**
 * describeItem names an item for operator output, preferring its title.
 */
function describeItem(item: Dp1Item, index: number): string {
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  return title.length > 0 ? title : `item ${index + 1}`;
}

/**
 * coordinateFor turns an item's contract into a lookup on the network it is
 * on. The caller has already established that network and that it is
 * queryable; see classifyItem.
 *
 * @param contract - The item's provenance contract, with address and token id
 * @param network - The contract's network, one the token source looks up
 */
function coordinateFor(
  contract: NonNullable<Dp1Provenance['contract']>,
  network: string
): TokenCoordinate {
  const coordinate: TokenCoordinate = {
    chain: MAINNET_CHAIN_NAMES[network] ?? network,
    contractAddress: String(contract.address),
    tokenId: String(contract.tokenId).trim(),
  };
  // Carried as written. The token source accepts the standards its CIDs
  // are keyed on and falls back to detection for anything else, so an
  // unexpected value costs nothing beyond the lookup it would have lost anyway.
  const standard = contract.standard;
  if (typeof standard === 'string' && standard.trim().length > 0) {
    coordinate.standard = standard.trim().toLowerCase();
  }
  return coordinate;
}

/**
 * stillFor recovers a thumbnail the manifest builder suppressed.
 *
 * `resolveStillUri` blanks a still that equals the source it was given, on the
 * reasonable ground that pointing a thumbnail at the artwork itself adds
 * payload and no information. But the source it was given is the one the
 * TOKEN SOURCE chose, not the one the curator kept. For a static work the token source
 * commonly selects the still as the source, so the thumbnail is dropped —
 * and when the curator's item points at a live HTML generator instead, the
 * item ends up with no still at all. That is precisely the case this command
 * exists to repair: a live work the app cannot rasterize, whose grid tile
 * stays empty.
 *
 * Recovery is the same rule applied against the curator's source instead of
 * the token source's: the still the token source names for the token (`resolved.still`,
 * its `display.image_url`) is used whenever it differs from the item's own
 * source. It is the same field `find` and `build` write into
 * `thumbnails.default`, and it is taken on the token source's word, as they take
 * it. No guess is made from a URL's shape — the token source's source is often a
 * live rendition and its stills are often extensionless CDN URLs, so a
 * suffix check gets both cases wrong — and a lookup that names no still
 * leaves the item without one.
 */
function stillFor(item: Dp1Item, resolved: LookupItem): string {
  const still = typeof resolved.still === 'string' ? resolved.still.trim() : '';
  const itemSource = typeof item.source === 'string' ? item.source.trim() : '';
  if (!still || still === itemSource) {
    return '';
  }
  if (!still.startsWith('http://') && !still.startsWith('https://')) {
    return '';
  }
  return still;
}

/**
 * hasThumbnail reports whether a manifest already carries a default still.
 */
function hasThumbnail(manifest: Dp1Manifest): boolean {
  const thumbnails = (manifest.metadata as { thumbnails?: { default?: { uri?: unknown } } })
    ?.thumbnails;
  return typeof thumbnails?.default?.uri === 'string' && thumbnails.default.uri.length > 0;
}

/**
 * manifestFor returns the manifest to write onto an item, or undefined when
 * the token source resolved the token without building one.
 *
 * The curator's own title wins. `item.title` survives enrichment untouched,
 * but the tombstone reads the manifest first, so attaching a token source title
 * that disagrees would change the displayed label while appearing to preserve
 * it — the token source writes "Pre-Process #0" where a curator wrote
 * "Pre-Process". Everything else in the manifest (artist, description,
 * thumbnails) is what enrichment exists to fetch and is taken as given.
 */
function manifestFor(item: Dp1Item, resolved: LookupItem): Dp1Manifest | undefined {
  const still = stillFor(item, resolved);
  const curatorTitle = typeof item.title === 'string' ? item.title.trim() : '';
  const resolvedTitle = typeof resolved.title === 'string' ? resolved.title.trim() : '';
  let manifest = resolved.inlineManifest;

  if (manifest && still && !hasThumbnail(manifest)) {
    manifest = {
      ...manifest,
      metadata: {
        ...(manifest.metadata ?? {}),
        thumbnails: { default: { uri: still } },
      },
    };
  } else if (!manifest) {
    // Nothing was emitted because the token had only a title, or only a still
    // that was suppressed against the token source's source. Either can still be
    // worth a manifest here, for a reason `find` and `build` never meet: their
    // items always carry the token's title, so a title-only manifest would
    // repeat what the item already says. A curator's item may carry no title
    // at all, and the tombstone then shows nothing — so a substantiated title
    // is written when the item lacks one, and a still is written whenever
    // there is one, because it is the difference between a grid tile and an
    // empty square.
    const synthesizedTitle = curatorTitle || resolvedTitle;
    const titleWorthCarrying = !curatorTitle && resolvedTitle.length > 0;
    if (still || titleWorthCarrying) {
      manifest = {
        refVersion: '1.1.0',
        id: derivedManifestId('', `${synthesizedTitle}\n${still}`),
        created: MANIFEST_CREATED,
        locale: 'en',
        metadata: {
          ...(synthesizedTitle ? { title: synthesizedTitle } : {}),
          ...(still ? { thumbnails: { default: { uri: still } } } : {}),
        },
      };
    }
  }

  if (!manifest) {
    return undefined;
  }

  const metadata = manifest.metadata ?? {};
  const overrideTitle = curatorTitle.length > 0 && metadata.title !== curatorTitle;

  // The id is derived from the finished payload every time, not only when this
  // command changed something. The token source keys its id on the token
  // coordinate, so every rendition of one artwork carries the same id whatever
  // its content — and under --force the token source may itself return a different
  // artist or description under that unchanged id. Deriving from the payload
  // is the only rule that holds in every case: identical content keeps one
  // identity, differing content never shares one.
  //
  // The original id is folded in, so the result stays anchored to the token
  // rather than floating free of it, and stays deterministic across runs.
  const finalMetadata = overrideTitle ? { ...metadata, title: curatorTitle } : metadata;
  return {
    ...manifest,
    id: derivedManifestId(
      typeof manifest.id === 'string' ? manifest.id : '',
      stableStringify(finalMetadata)
    ),
    metadata: finalMetadata,
  };
}

/**
 * stableStringify serializes a value with object keys in sorted order, so the
 * same content hashes the same however it was assembled.
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${stableStringify(entryValue)}`);
  return `{${entries.join(',')}}`;
}

/**
 * derivedManifestId produces a stable id for a manifest whose title this
 * command replaced, shaped as a UUID so it reads like every other manifest id.
 */
function derivedManifestId(originalId: string, title: string): string {
  const digest = createHash('sha256').update(`${originalId}\n${title}`).digest('hex');
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    digest.slice(12, 16),
    digest.slice(16, 20),
    digest.slice(20, 32),
  ].join('-');
}

/**
 * stampChainId writes the operator's --chain-id into every `evm` contract that
 * names no network, and returns how many it wrote.
 *
 * This is a document change in its own right, not a lookup hint: the network
 * is part of the token's identity (DP-1 v1.2.0 §6), and the signer is the one
 * who may state it, so the operator who will re-sign states it here. It runs
 * on every such contract, including items enrichment then skips, so one pass
 * migrates the whole playlist. Contracts that already name a network, and
 * other families, are left alone.
 */
function stampChainId(items: Dp1Item[], chainId: string | undefined): number {
  if (!chainId) {
    return 0;
  }
  let stamped = 0;
  for (const item of items) {
    const contract = item.provenance?.contract;
    if (!contract || familyOf(contract.chain ?? '') !== 'evm') {
      continue;
    }
    if (typeof contract.chainId === 'string' && contract.chainId.trim() !== '') {
      continue;
    }
    contract.chainId = chainId;
    stamped += 1;
  }
  return stamped;
}

/**
 * classifyItem decides whether an item is looked up, and why not when it is
 * not. The order matters: a reason the operator can act on wins.
 */
function classifyItem(
  item: Dp1Item,
  force: boolean,
  networks: ReadonlySet<string>
): { reason: SkipReason } | { key: string; coordinate: TokenCoordinate } {
  // An item with a `ref` is already labelled, by a manifest this command
  // cannot see. Ref outranks inlineManifest in the resolution order, so
  // enriching one writes a manifest the device will ignore while still
  // invalidating the signature: damage with no visible change.
  //
  // --force does not override this. Making the inline manifest win would
  // mean deleting the curator's `ref` and `refHash`, which is a different
  // and larger decision than filling in missing metadata — and one that
  // silently discards the integrity hash the remote manifest is checked
  // against. If that conversion is ever wanted it should be its own flag,
  // named for what it does.
  if (typeof item.ref === 'string' && item.ref.trim().length > 0) {
    return { reason: 'external-ref' };
  }
  if (item.inlineManifest && !force) {
    return { reason: 'already-labelled' };
  }
  const contract = item.provenance?.contract;
  const tokenId = contract?.tokenId;
  if (
    !contract?.chain ||
    !contract.address ||
    tokenId === undefined ||
    tokenId === null ||
    String(tokenId).trim().length === 0
  ) {
    // A contract with no token id identifies a collection rather than a work,
    // and resolving that would attach some other item's manifest to this one.
    return { reason: 'no-provenance' };
  }
  const network = networkOf(contract);
  if (!network) {
    // `evm` with no chainId: the family names no network, and DP-1 v1.2.0
    // forbids reading it as Ethereum mainnet. Enriching on that guess can
    // attach a different artwork's artist and still to a document the curator
    // then signs, so the operator states the network with --chain-id.
    return {
      reason: familyOf(contract.chain) === 'evm' ? 'ambiguous-chain' : 'unsupported-network',
    };
  }
  if (!networks.has(network)) {
    return { reason: 'unsupported-network' };
  }
  const key = coordinateKeyOf(item.provenance);
  if (!key) {
    return { reason: 'no-provenance' };
  }
  return { key, coordinate: coordinateFor(contract, network) };
}

/**
 * enrichPlaylistManifests attaches an inline Ref Manifest to every item that
 * lacks one and can be resolved on chain, after writing the operator's
 * --chain-id into every `evm` contract that names no network.
 *
 * The playlist is mutated in place and returned; callers that need the
 * original should read it twice. Items are looked up in one batch so the
 * token source sees a single burst rather than a request per item; the
 * Raster source sends 40 coordinates per request.
 *
 * Signatures are dropped when anything changed, in both the DP-1 v1.1.0
 * `signatures[]` form and the legacy flat `signature` this repo still verifies.
 * A signature covers the document bytes, and an enriched or stamped document
 * is a different document; leaving a stale envelope in place would produce a
 * file that fails verification at the device with no explanation of why.
 */
export async function enrichPlaylistManifests(
  playlist: Dp1Playlist,
  lookup: TokenLookup,
  options: EnrichOptions = {}
): Promise<EnrichOutcome> {
  const items = Array.isArray(playlist.items) ? playlist.items : [];
  const stampedChainId = stampChainId(items, options.chainId);
  const skipped: SkippedItem[] = [];
  const pending: { index: number; key: string }[] = [];
  // One lookup per distinct artwork, not per item. A playlist that
  // deliberately repeats a work — the same piece at two points in a loop —
  // would otherwise ask the token source for it once per appearance.
  const coordinates = new Map<string, TokenCoordinate>();

  items.forEach((item, index) => {
    const outcome = classifyItem(
      item,
      options.force === true,
      options.networks ?? DEFAULT_NETWORKS
    );
    if ('reason' in outcome) {
      skipped.push({ index, title: describeItem(item, index), reason: outcome.reason });
      return;
    }
    pending.push({ index, key: outcome.key });
    if (!coordinates.has(outcome.key)) {
      coordinates.set(outcome.key, outcome.coordinate);
    }
  });

  let enriched = 0;
  if (pending.length > 0) {
    enriched = await attachManifests(items, pending, coordinates, lookup, skipped, options);
  }

  const hadSignature = playlist.signatures !== undefined || playlist.signature !== undefined;
  const signatureInvalidated = (enriched > 0 || stampedChainId > 0) && hadSignature;
  if (signatureInvalidated) {
    delete playlist.signatures;
    delete playlist.signature;
    logger.debug('[Enrich] Dropped signatures: the changed document must be re-signed.');
  }

  skipped.sort((a, b) => a.index - b.index);
  return { playlist, enriched, skipped, signatureInvalidated, stampedChainId };
}

/**
 * attachManifests looks the pending coordinates up and writes each answer to
 * the items that asked for it, returning how many items were enriched. Items
 * that get no usable answer are added to skipped.
 */
async function attachManifests(
  items: Dp1Item[],
  pending: { index: number; key: string }[],
  coordinates: Map<string, TokenCoordinate>,
  lookup: TokenLookup,
  skipped: SkippedItem[],
  options: EnrichOptions
): Promise<number> {
  const resolved = await lookup([...coordinates.values()], options.onProgress);

  // Index what came back by its own coordinate. A response carrying no usable
  // provenance cannot be attributed to any request, so it is dropped rather
  // than guessed at; the affected item then reports as not-indexed, which is
  // exactly what happened. An `evm` response without chainId is read as
  // Ethereum mainnet, the only EVM network requested (see networkOf).
  const byCoordinate = new Map<string, LookupItem>();
  for (const entry of resolved) {
    const key = coordinateKeyOf(entry.provenance, ETHEREUM_MAINNET);
    if (key && !byCoordinate.has(key)) {
      byCoordinate.set(key, entry);
    }
  }

  let enriched = 0;
  for (const entry of pending) {
    const item = items[entry.index];
    const match = byCoordinate.get(entry.key);
    const manifest = match ? manifestFor(item, match) : undefined;
    if (!manifest) {
      // The token source resolving a token and the token source having anything worth
      // attaching are different outcomes. buildInlineManifestForToken returns
      // undefined when it has only a title, because a title-only manifest adds
      // payload to every transfer without adding information. Reporting that
      // as "the token source returned nothing" would be false.
      skipped.push({
        index: entry.index,
        title: describeItem(item, entry.index),
        reason: match ? 'no-metadata' : 'not-indexed',
      });
      continue;
    }
    item.inlineManifest = manifest;
    enriched += 1;
  }
  return enriched;
}
