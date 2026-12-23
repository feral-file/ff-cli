/**
 * The ff-source-resolver-service routes ff-cli reads, typed as the service
 * answers them (openapi.yaml in feral-file/ff-source-resolver-service).
 *
 * Every lookup route that has a DP-1 answer is asked for it (`dp1=true`); the
 * service is dropping the other shape. ff-cli reads the source's own records
 * that answer carries beside each DP-1 `item` (`work`, `output`, `token`,
 * `artwork`) and not the item: items are built here, by token-item.ts, so ids,
 * timing and the deliberately empty Raster thumbnail stay as they were, where
 * the service's item would put a still ff-cli refuses into a signed playlist.
 *
 * This module is data only: it builds nothing. `find` turns these answers into
 * targets (commands/helpers/find-target.ts), and the Raster token source maps
 * the `/raster/*` records, which keep Raster's own field names, into items
 * (token-source-raster.ts).
 */

import { TOKENS_TIMEOUT_MS, serviceRequest, serviceResponse } from './source-resolver-client';
import * as logger from '../logger';
import { ETHEREUM_MAINNET, TEZOS_MAINNET } from './chain-id';
import type { RasterToken } from './token-source-raster';

/** The chains a service record can name. Only the first two are buildable. */
export type ServiceChain = 'ethereum' | 'tezos' | 'other';

/** WorkCard is one work as `GET /work` describes it. Only the fields ff-cli reads are typed. */
export interface WorkCard {
  title: string;
  /** The first credited artist's name, the display string. */
  artist: string;
  chain: ServiceChain;
  contract: string;
  /** '' when the link named a whole series (`show: 'all'`) or no token at all. */
  tokenId: string;
  /** The series a source mentions, by name. */
  series?: string;
  /** Present only for a series of more than one distinct output: a Raster slug or `ff:<slug>`. */
  seriesSlug?: string;
  seriesSize?: number;
  /** The link named the whole series rather than one of its works. */
  show?: 'all';
}

/** WorkResult is what ff-cli reads of the `GET /work` body. */
export interface WorkResult {
  /** Whether any source knew the work. */
  found: boolean;
  /** A line for the reader, when the service has one. */
  message?: string;
  work: WorkCard;
  /** Why a source did not answer (a Raster 401, an objkt timeout). Never an error by itself. */
  diag: string[];
}

/** SeriesOutput is one output of a series page. */
export interface SeriesOutput {
  tokenId: string;
  title: string;
  chain: ServiceChain;
  contract: string;
}

/** SeriesPage is one `GET /series` page: 100 outputs, mint order for Raster, index order for Feral File. */
export interface SeriesPage {
  title: string;
  total: number;
  outputs: SeriesOutput[];
  /** '' at the end. */
  next: string;
  /** Outputs on this page the service dropped for being on an unsupported chain. */
  skipped: number;
}

/** RasterArtistRecord is the part of a `/raster/artists` entry's Entity ff-cli reads. */
export interface RasterArtistRecord {
  /** Raster's artist id, which `/raster/artist-works` takes. */
  id: string;
  name: string;
}

/** RasterArtworkRecord is the part of an `/raster/artist-works` artwork ff-cli reads. */
export interface RasterArtworkRecord {
  slug: string | null;
  title: string;
}

/**
 * RasterEntry is what a `/raster/*` DP-1 answer carries beside each `item`:
 * Raster's token record without its artworks, and the work it belongs to.
 * openapi.yaml lets any field of either record be absent or null.
 */
interface RasterEntry {
  token?: Partial<RasterToken> | null;
  artwork?: (RasterToken['artworks'][number] & { slug?: string | null }) | null;
}

/** TokenRef is a coordinate in the service's request vocabulary. */
export interface TokenRef {
  chain: 'ethereum' | 'tezos';
  contract: string;
  tokenId: string;
}

/**
 * NetworkTokenRef is a `/raster/tokens` ref on a network other than Ethereum
 * or Tezos mainnet, named by its CAIP-2 `chainId` (e.g. `eip155:8453`). The
 * service accepts the networks `GET /raster/chains` lists; mainnet refs keep
 * the `chain` name (TokenRef).
 */
export interface NetworkTokenRef {
  chainId: string;
  contract: string;
  tokenId: string;
}

/** RasterTokenRef is one `/raster/tokens` ref, by chain name or by chainId. */
export type RasterTokenRef = TokenRef | NetworkTokenRef;

/**
 * RASTER_REFS_PER_REQUEST is the most refs `/raster/tokens` takes at once
 * (the size ff-app measured: each alias carries full media and credits).
 */
export const RASTER_REFS_PER_REQUEST = 40;

/** RASTER_ARTIST_WORKS_PAGE is the largest `/raster/artist-works` page the service serves. */
const RASTER_ARTIST_WORKS_PAGE = 40;

/**
 * lookupWork asks which work a link or `chain:contract:tokenId` names.
 *
 * @param input - The caller's link or coordinate, as typed
 * @returns The work card and the service's notes
 */
export async function lookupWork(input: string): Promise<WorkResult> {
  return serviceRequest<WorkResult>({ path: '/work', query: { url: input, dp1: 'true' } });
}

/**
 * lookupSeriesPage reads one page of a series.
 *
 * @param slug - A Raster artwork slug, or `ff:` and a Feral File series slug
 * @param after - The previous page's `next`; omit for the first page
 * @returns The page, or null when the service knows no such series
 */
export async function lookupSeriesPage(slug: string, after?: string): Promise<SeriesPage | null> {
  const body = await serviceRequest<
    Omit<SeriesPage, 'outputs'> & { items: { output: SeriesOutput }[] }
  >({ path: '/series', query: { slug, after, dp1: 'true' } }, { notFoundAsNull: true });
  if (!body) {
    return null;
  }
  const { items, ...page } = body;
  return { ...page, outputs: (items ?? []).map((entry) => entry.output) };
}

/**
 * lookupRasterArtists lists the Raster artists at a wallet address.
 *
 * @param address - An Ethereum or Tezos address
 * @returns The artists that have a Raster id; empty when Raster knows none
 */
export async function lookupRasterArtists(address: string): Promise<RasterArtistRecord[]> {
  const body = await serviceRequest<{ artists: { artist: { id?: string; name: string } }[] }>({
    path: '/raster/artists',
    query: { address: address.trim(), dp1: 'true' },
  });
  // DP-1 Entity.id is optional, and without it no catalog can be asked for.
  return (body?.artists ?? []).flatMap(({ artist: { id, name } }) => (id ? [{ id, name }] : []));
}

/**
 * lookupRasterArtistWorks walks an artist's whole catalog, page by page, so
 * the picker shows every work the way the single-response API once did.
 *
 * @param artistId - Raster artist id
 * @returns Every artwork, in Raster's order
 */
export async function lookupRasterArtistWorks(artistId: string): Promise<RasterArtworkRecord[]> {
  const works: RasterArtworkRecord[] = [];
  let after = '';
  do {
    const page = await serviceRequest<{ items: RasterEntry[]; next: string }>({
      path: '/raster/artist-works',
      query: { id: artistId, after, first: RASTER_ARTIST_WORKS_PAGE, dp1: 'true' },
    });
    for (const { artwork } of page?.items ?? []) {
      if (artwork) {
        const slug = artwork.slug ?? null;
        works.push({ slug, title: artwork.title || slug || '' });
      }
    }
    after = page?.next ?? '';
  } while (after);
  return works;
}

/**
 * lookupRasterTokens reads Raster's records for up to RASTER_REFS_PER_REQUEST
 * coordinates in one request. Batching across requests is the caller's, which
 * owns progress and per-batch failure.
 *
 * @param refs - The coordinates, at most RASTER_REFS_PER_REQUEST
 * @returns One record per ref in order; null where Raster does not cover it
 */
export async function lookupRasterTokens(refs: RasterTokenRef[]): Promise<(RasterToken | null)[]> {
  if (refs.length > RASTER_REFS_PER_REQUEST) {
    throw new Error(`lookupRasterTokens takes at most ${RASTER_REFS_PER_REQUEST} refs per call.`);
  }
  if (refs.length === 0) {
    return [];
  }
  const body = await serviceRequest<{ items: (RasterEntry | null)[] }>({
    path: '/raster/tokens',
    body: { refs, dp1: true },
  });
  return refs.map((_, i) => rasterTokenOf(body?.items?.[i]));
}

/**
 * rasterTokenOf puts an entry's two records back together as the one token
 * record the Raster token source maps. Lists and ids the service leaves out
 * come back empty, so the mapper reports the token instead of crashing on it.
 *
 * @param entry - A `/raster/*` DP-1 entry
 * @returns The token record, or null when the entry has none
 */
function rasterTokenOf(entry: RasterEntry | null | undefined): RasterToken | null {
  const token = entry?.token;
  if (!token) {
    return null;
  }
  return {
    ...token,
    chainId: token.chainId ?? '',
    contractAddress: token.contractAddress ?? null,
    tokenId: token.tokenId ?? '',
    tokenStandard: token.tokenStandard ?? null,
    name: token.name ?? null,
    media: token.media ?? null,
    artists: token.artists ?? [],
    artworks: entry.artwork ? [entry.artwork] : [],
  };
}

/**
 * lookupRasterChains reads the CAIP-2 chain ids `/raster/tokens` accepts
 * (`GET /raster/chains`): Ethereum and Tezos mainnet, then the EVM networks
 * the service is configured for. ff-cli asks the service instead of keeping
 * its own copy, because every client copying the list by hand is how the
 * clients came to disagree (feral-file/ff-source-resolver-service#38).
 *
 * @returns The chain ids, in the service's order
 * @throws Error when the service fails or answers without a list
 */
export async function lookupRasterChains(): Promise<string[]> {
  const body = await serviceRequest<{ chainIds?: unknown }>({ path: '/raster/chains' });
  const ids = body?.chainIds;
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || id === '')) {
    throw new Error('The source resolver answered /raster/chains without a chain list.');
  }
  return ids as string[];
}

/** OwnedTokensPage is one `/raster/tokens-owned?chains=allowed` page. */
export interface OwnedTokensPage {
  tokens: RasterToken[];
  /** The next page's cursor; '' at the end. A page can be empty and still have one. */
  next: string;
  /** Rows on this page with no token to read: dropped by the service, or without a record. */
  skipped: number;
}

/**
 * lookupRasterTokensOwned reads one page of what an address holds on Raster,
 * on the chains the service looks up (`chains=allowed`).
 *
 * The service filters, not ff-cli: Raster lists holdings on every chain it
 * covers, and the service drops the ones outside `GET /raster/chains` and
 * counts them in `skipped`, so the walk and the by-coordinate lookups always
 * agree on what is supported. A filtered page can be short, or empty with a
 * `next`: only an empty `next` ends the walk.
 *
 * @param address - An Ethereum or Tezos address
 * @param options - `first` (at most 250) and the previous page's `next`
 * @returns The page's records, the next cursor and the dropped-row count
 */
export async function lookupRasterTokensOwned(
  address: string,
  options: { first: number; after?: string }
): Promise<OwnedTokensPage> {
  const body = await serviceRequest<{ items: RasterEntry[]; next: string; skipped?: number }>({
    path: '/raster/tokens-owned',
    query: {
      address: address.trim(),
      first: options.first,
      after: options.after,
      chains: 'allowed',
      dp1: 'true',
    },
  });
  const entries = body?.items ?? [];
  const tokens = entries.flatMap((entry) => rasterTokenOf(entry) ?? []);
  const skipped = typeof body?.skipped === 'number' ? body.skipped : 0;
  return { tokens, next: body?.next ?? '', skipped: skipped + entries.length - tokens.length };
}

/**
 * PagePlaylist is what `GET /tokens` says a page holds: the parts of the DP-1
 * playlist that `find` carries into its own. Items are exactly as delivered.
 */
export interface PagePlaylist {
  title: string;
  /** The playlist's DP-1 `defaults`, which its items inherit; absent when it declares none. */
  defaults?: Record<string, unknown>;
  items: Record<string, unknown>[];
}

/** TokensBody is the part of a `/tokens` playlist this module reads. */
interface TokensBody {
  title?: string;
  defaults?: Record<string, unknown>;
  items?: Record<string, unknown>[];
}

/** PageAnswer is one `/tokens` answer: what it lists and what it still leaves out. */
interface PageAnswer {
  page: PagePlaylist;
  pending: number;
}

/**
 * MAX_PAGE_TOKENS_REQUESTS bounds the `/tokens` requests one page lookup
 * sends while the service still reports tokens pending.
 *
 * The service reads at most 120 tokens from Raster per request for a client
 * outside its `RATE_LIMIT_SERVER_CLIENTS` (`RASTER_TOKENS_MAX_BATCHES`, 3
 * batches of 40), so 10 requests cover a 1,200-work page. The cap keeps one
 * `find` from holding the service's shared Raster budget for an unbounded
 * page; each request is still bounded by TOKENS_TIMEOUT_MS.
 */
export const MAX_PAGE_TOKENS_REQUESTS = 10;

/**
 * lookupPagePlaylist asks the service which works a page shows, for the pages
 * `/work` cannot express as one work or one series: a collection, a Feral File
 * show, a fxhash or OpenSea project by its slug.
 *
 * `/tokens` answers with a DP-1 playlist, and `find` takes its items as
 * delivered. DP-1 requires only `source` of an item, so an item with no token
 * behind it (an off-chain work, a Bitmark work, a plain URL) is a work of the
 * page like any other: nothing here filters on `provenance` or rebuilds an
 * item from it (feral-file/ff-source-resolver#30).
 *
 * A long page may arrive in parts: the service says how many works are still
 * unread in `X-Tokens-Pending`, keeping its progress for the next request.
 * This asks again while that count falls, up to MAX_PAGE_TOKENS_REQUESTS
 * requests, and returns the longest answer read, because the service's
 * progress lives in a shared cache a concurrent request can overwrite, so a
 * later answer can be shorter. A follow-up that does not lower the count ends
 * the loop (the service waits out a failing token for 30 s, so an immediate
 * retry only spends its Raster budget), and so does a follow-up that fails:
 * the first answer was a usable page, and a later 429 must not cost it.
 *
 * @param input - The page URL
 * @returns The playlist title, defaults and items
 * @throws Error with the service's message when it cannot resolve the page
 */
export async function lookupPagePlaylist(input: string): Promise<PagePlaylist> {
  let latest = await requestPageTokens(input);
  let best = latest;
  let requests = 1;
  while (latest.pending > 0 && requests < MAX_PAGE_TOKENS_REQUESTS) {
    let next: PageAnswer;
    try {
      next = await requestPageTokens(input);
    } catch (error) {
      logger.debug(
        `[source-resolver] /tokens follow-up failed; keeping ${best.page.items.length} items: ${(error as Error).message}`
      );
      break;
    }
    requests++;
    const progressed = next.pending < latest.pending;
    latest = next;
    if (next.page.items.length >= best.page.items.length) {
      best = next;
    }
    if (!progressed) {
      break;
    }
  }
  if (best.pending > 0) {
    logger.debug(
      `[source-resolver] /tokens left ${best.pending} tokens pending after ${requests} request(s)`
    );
  }
  return best.page;
}

/**
 * requestPageTokens makes one `GET /tokens` call for a page.
 *
 * @param input - The page URL
 * @returns The playlist it lists and the works it says are still pending
 * @throws Error with the service's message when it cannot resolve the page
 */
async function requestPageTokens(input: string): Promise<PageAnswer> {
  const { body, headers } = await serviceResponse<TokensBody>({
    path: '/tokens',
    query: { url: input },
    timeoutMs: TOKENS_TIMEOUT_MS,
  });
  return {
    page: {
      title: body?.title ?? '',
      defaults: body?.defaults,
      items: body?.items ?? [],
    },
    pending: tokensPending(headers),
  };
}

/** ItemContract is the part of a DP-1 item that names its token, when it has one. */
interface ItemContract {
  provenance?: {
    contract?: { chain?: string; chainId?: string; address?: string; tokenId?: string };
  };
}

/**
 * itemCoords reads an item's `provenance.contract` as Ethereum or Tezos
 * coordinates, or null when it names none. DP-1 makes `provenance` and every
 * contract field optional, so null is an ordinary answer and says nothing
 * against the item; callers use this only to choose what else to look up.
 *
 * A declared `chainId` (DP-1 v1.2.0 §6) decides: Ethereum and Tezos mainnet
 * are read, any other network is not, because the lookups that follow can
 * only reach those two. An `evm` contract with no chainId names no network, so
 * it yields null: what these lookups find is written into new items with
 * `eip155:1`, and §6 forbids recording that guess as an item's network.
 *
 * @param item - A DP-1 playlist item
 * @returns The coordinates, or null
 */
export function itemCoords(item: Record<string, unknown>): TokenRef | null {
  const contract = (item as ItemContract).provenance?.contract;
  const declared = contract?.chainId;
  if (declared && declared !== ETHEREUM_MAINNET && declared !== TEZOS_MAINNET) {
    return null;
  }
  if (contract?.chain === 'evm' && !declared) {
    return null;
  }
  const chain = contract?.chain === 'evm' ? 'ethereum' : contract?.chain;
  if ((chain === 'ethereum' || chain === 'tezos') && contract?.address && contract?.tokenId) {
    return { chain, contract: contract.address, tokenId: contract.tokenId };
  }
  return null;
}

/**
 * tokensPending reads `X-Tokens-Pending`. A missing, negative or unreadable
 * header is 0: nothing is promised beyond what the playlist already lists.
 *
 * @param headers - The response headers
 * @returns How many tokens the playlist still leaves out
 */
function tokensPending(headers: Headers | null): number {
  const value = Number.parseInt(headers?.get('x-tokens-pending')?.trim() ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** FeralFileArtworkCoords is a Feral File artwork's token, in the token source's vocabulary. */
export interface FeralFileArtworkCoords {
  chain: 'ethereum' | 'tezos';
  contractAddress: string;
  tokenId: string;
}

/** FERAL_FILE_ARTWORK_PATH matches the artwork page paths the service reads. */
const FERAL_FILE_ARTWORK_PATH = /^\/(?:exhibitions\/artwork|artworks)\/([^/]+)\/?$/;

/**
 * feralFileArtworkLink turns a `feral_file_artwork` requirement's `artworkId`
 * into the artwork page link `/work` reads. A raw public artwork id is
 * accepted as well as a feralfile.com artwork URL, so structured build inputs
 * can pass the id directly.
 *
 * @param input - A public artwork id, or a feralfile.com artwork URL
 * @returns The artwork page URL
 * @throws Error for an empty input or a URL that is not a Feral File artwork page
 */
export function feralFileArtworkLink(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Feral File artwork id is required');
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return `https://feralfile.com/artworks/${encodeURIComponent(trimmed)}`;
  }
  const host = url.hostname.replace(/^www\./, '').toLowerCase();
  if (host !== 'feralfile.com') {
    throw new Error(`Unsupported Feral File artwork URL host: ${url.hostname}`);
  }
  const match = FERAL_FILE_ARTWORK_PATH.exec(url.pathname);
  if (!match) {
    throw new Error('Unsupported Feral File artwork URL path');
  }
  return `https://feralfile.com/artworks/${match[1]}`;
}

/**
 * lookupFeralFileArtwork resolves a Feral File artwork to its token through
 * `/work`, which reads Feral File's own artwork record. That record is the
 * source of truth for swapped ids, where the public artwork id differs from
 * the on-chain token id, so the coordinates are taken from the answer and
 * never rebuilt from the id.
 *
 * @param input - A public artwork id, or a feralfile.com artwork URL
 * @returns The artwork's token coordinates
 * @throws Error when the artwork has no Ethereum or Tezos token the service found
 */
export async function lookupFeralFileArtwork(input: string): Promise<FeralFileArtworkCoords> {
  const link = feralFileArtworkLink(input);
  const work = (await lookupWork(link))?.work;
  if (
    !work ||
    (work.chain !== 'ethereum' && work.chain !== 'tezos') ||
    !work.contract ||
    !work.tokenId
  ) {
    throw new Error(`Feral File artwork ${input.trim()} has no Ethereum or Tezos token on record.`);
  }
  return { chain: work.chain, contractAddress: work.contract, tokenId: work.tokenId };
}
