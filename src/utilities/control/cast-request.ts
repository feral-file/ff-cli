/**
 * Cast request planning for large playlists (feral-file/feral-file#3597).
 *
 * An FF1 advertises, in the `control` block of its status (ff1-control-v1
 * §11), the optional request forms it accepts (`features`) and the playlist
 * sizes it plays (`limits`). This module reads both from a VERIFIED status
 * reply and decides how one playlist travels to the device:
 *
 * - refused locally, when it is over the device's item or byte limit;
 * - inline and gzip-compressed (`dp1_call_gz`, §10), when the device lists
 *   the feature and the document is within `limits.inlineBytes`;
 * - inline and plain (`dp1_call`), when that fits the sealed envelope;
 * - by URL (`playlistUrl`), when the document came from an http(s) URL and
 *   neither inline form fits;
 * - otherwise refused locally as too large to send.
 *
 * Both members are unauthenticated hints in the device's eyes (it re-checks
 * everything), so a wrong value costs a refused cast, never a wrong one. An
 * absent `limits` (firmware before feral-file#3597 step 3) means no local
 * playlist check; an absent member means no check for that member.
 */

import { gzipSync } from 'node:zlib';
import type { Playlist } from '../../types';
import { MAX_ENVELOPE_COMPACT_BYTES } from './codec';

/** FEATURE_DP1_CALL_GZ: the device accepts `dp1_call_gz` in a sealed cast (§10). */
export const FEATURE_DP1_CALL_GZ = 'dp1_call_gz';

/** FEATURE_PLAYER_STATUS_SUMMARY: the device can answer checkStatus in the summary form (§9.1). */
export const FEATURE_PLAYER_STATUS_SUMMARY = 'player_status_summary';

/**
 * MAX_INFLATED_INLINE_BYTES is the inflate cap of firmware that lists
 * `dp1_call_gz` but advertises no `inlineBytes` (§10, ffos-user
 * `dp1.MaxInflatedInlineBytes` before feral-file#3597 step 3). An advertised
 * `inlineBytes` replaces it, larger or smaller: step 3 raises the device's
 * inflate cap to the player's byte cap (16 MiB) and advertises it there, so
 * capping at this value would send a 10,000-item playlist plain (or by URL)
 * when it fits the envelope compressed.
 */
export const MAX_INFLATED_INLINE_BYTES = 2_359_296;

/**
 * SEALED_OVERHEAD_BYTES covers what a sealed request adds beyond its `req`:
 * claims, protected headers and the encryption tag. The request is base64url
 * encoded twice (JWS, then JWE), so the compact is about 16/9 of the
 * plaintext (§10); this constant is the generous allowance on top.
 * sealRequest still refuses an oversize compact exactly; this estimate only
 * picks the form, so it errs toward "does not fit".
 */
const SEALED_OVERHEAD_BYTES = 4096;

/** INTENT_NOW_DISPLAY is the cast intent every display request carries. */
const INTENT_NOW_DISPLAY = { action: 'now_display' } as const;

/** DeviceLimits are the playlist sizes an FF1 advertises (§11 `control.limits`). */
export interface DeviceLimits {
  playlistItems?: number;
  playlistBytes?: number;
  inlineBytes?: number;
}

/** DeviceCapabilities are what one verified status says about the cast forms. */
export interface DeviceCapabilities {
  features: string[];
  limits?: DeviceLimits;
}

/** CastPlan is how one playlist is sent, or why it is not. */
export type CastPlan =
  | { kind: 'inline'; req: Record<string, unknown>; compressed: boolean; documentBytes: number }
  | { kind: 'url'; req: Record<string, unknown>; documentBytes: number }
  | { kind: 'too_large'; error: string; details: string };

/**
 * readCapabilities reads `control.features` and `control.limits` from a
 * getDeviceStatus body, bare or in the `{message:{…}}` wrapper the LAN reply
 * uses. It returns empty features and no limits for a status without a
 * control block (older firmware). Unknown feature names are kept and ignored
 * by callers; a limit member that is not a positive integer is dropped, so it
 * means "no check" rather than a refusal.
 *
 * Call it only on a VERIFIED reply: a plaintext status can be forged by
 * anyone on the LAN.
 *
 * @param res - The status body
 * @returns The advertised capabilities
 */
export function readCapabilities(res: unknown): DeviceCapabilities {
  const body = res as { control?: unknown; message?: { control?: unknown } } | undefined;
  const control = (body?.control ?? body?.message?.control) as
    | { features?: unknown; limits?: unknown }
    | undefined;
  if (!control || typeof control !== 'object') {
    return { features: [] };
  }
  const features = Array.isArray(control.features)
    ? control.features.filter((f): f is string => typeof f === 'string')
    : [];
  return { features, limits: readLimits(control.limits) };
}

/**
 * readLimits keeps the positive-integer members of an advertised limits
 * object; anything else is treated as absent.
 *
 * @param value - The `limits` member
 * @returns The limits, or undefined when none are usable
 */
function readLimits(value: unknown): DeviceLimits | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const source = value as Record<string, unknown>;
  const limits: DeviceLimits = {};
  for (const key of ['playlistItems', 'playlistBytes', 'inlineBytes'] as const) {
    const n = source[key];
    if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) {
      limits[key] = n;
    }
  }
  return Object.keys(limits).length > 0 ? limits : undefined;
}

/**
 * planCast decides how a playlist travels to the device; see the module doc
 * for the order. `capabilities` is undefined when no verified status was
 * read: the playlist then goes plain inline (or by URL when that does not
 * fit), exactly as before this module existed.
 *
 * @param playlist - The DP-1 document, as it will be sent
 * @param options - Device capabilities and the URL the document came from
 * @returns The plan
 */
export function planCast(
  playlist: Playlist,
  options: { capabilities?: DeviceCapabilities; sourceUrl?: string } = {}
): CastPlan {
  const text = JSON.stringify(playlist);
  const documentBytes = Buffer.byteLength(text, 'utf8');
  const limits = options.capabilities?.limits;
  const overLimit = checkLimits(playlist, documentBytes, limits);
  if (overLimit) {
    return overLimit;
  }
  if (options.capabilities?.features.includes(FEATURE_DP1_CALL_GZ)) {
    const compressed = compressedRequest(text, documentBytes, limits);
    if (compressed) {
      return { kind: 'inline', req: compressed, compressed: true, documentBytes };
    }
  }
  const plain = plainRequest(playlist);
  if (fitsSealed(plain)) {
    return { kind: 'inline', req: plain, compressed: false, documentBytes };
  }
  const url = httpUrl(options.sourceUrl);
  if (url) {
    return { kind: 'url', req: { playlistUrl: url, intent: INTENT_NOW_DISPLAY }, documentBytes };
  }
  return {
    kind: 'too_large',
    error: `The playlist is ${formatBytes(documentBytes)}, too large to send to the FF1 inline`,
    details:
      'Publish the playlist and display it by URL (ff-cli display <playlist URL>); the FF1 fetches a published playlist itself.',
  };
}

/**
 * plainRequest is the request every firmware accepts: the document inline as
 * `dp1_call`. It is also the one-time resend after a compressed request is
 * refused as an unknown payload type (§10 downgrade).
 *
 * @param playlist - The DP-1 document
 * @returns The displayPlaylist request
 */
export function plainRequest(playlist: Playlist): Record<string, unknown> {
  return { dp1_call: playlist, intent: INTENT_NOW_DISPLAY };
}

/**
 * fitsSealed estimates whether a request fits the sealed envelope once
 * encrypted (§10: about 16/9 of the plaintext, plus overhead).
 *
 * @param req - The plaintext request
 * @returns Whether it should fit
 */
export function fitsSealed(req: Record<string, unknown>): boolean {
  const plaintext = Buffer.byteLength(JSON.stringify(req), 'utf8');
  return Math.ceil((plaintext * 16) / 9) + SEALED_OVERHEAD_BYTES <= MAX_ENVELOPE_COMPACT_BYTES;
}

/**
 * checkLimits refuses a playlist over the device's advertised item or byte
 * limit, before anything is sent. The device measures bytes as its player
 * serializes the document, which can differ slightly from this count near
 * the edge (§11); the device's own refusal still covers that margin.
 *
 * @param playlist - The DP-1 document
 * @param documentBytes - Its compact JSON size
 * @param limits - Advertised limits, if any
 * @returns A too-large plan, or undefined when within the limits
 */
function checkLimits(
  playlist: Playlist,
  documentBytes: number,
  limits: DeviceLimits | undefined
): CastPlan | undefined {
  const items = Array.isArray(playlist.items) ? playlist.items.length : 0;
  if (limits?.playlistItems !== undefined && items > limits.playlistItems) {
    return {
      kind: 'too_large',
      error: `The playlist has ${items} works; this FF1 plays at most ${limits.playlistItems}`,
      details: 'Split the playlist, or update the FF1 if a newer FF1 OS is available.',
    };
  }
  if (limits?.playlistBytes !== undefined && documentBytes > limits.playlistBytes) {
    return {
      kind: 'too_large',
      error: `The playlist is ${formatBytes(documentBytes)}; this FF1 plays playlists up to ${formatBytes(limits.playlistBytes)}`,
      details: 'Split the playlist, or update the FF1 if a newer FF1 OS is available.',
    };
  }
  return undefined;
}

/**
 * compressedRequest builds the `dp1_call_gz` request when the document is
 * within the advertised `inlineBytes` (MAX_INFLATED_INLINE_BYTES when none
 * is advertised) and the sealed request fits. The device inflates the
 * exact bytes compressed here, so a signature over the document still
 * verifies (§10).
 *
 * @param text - The document's compact JSON
 * @param documentBytes - Its size
 * @param limits - Advertised limits, if any
 * @returns The request, or undefined when the compressed form does not apply
 */
function compressedRequest(
  text: string,
  documentBytes: number,
  limits: DeviceLimits | undefined
): Record<string, unknown> | undefined {
  const bound = limits?.inlineBytes ?? MAX_INFLATED_INLINE_BYTES;
  if (documentBytes > bound) {
    return undefined;
  }
  const req = {
    dp1_call_gz: gzipSync(Buffer.from(text, 'utf8')).toString('base64'),
    intent: INTENT_NOW_DISPLAY,
  };
  return fitsSealed(req) ? req : undefined;
}

/**
 * httpUrl returns the source when it is an http(s) URL the device could
 * fetch itself, else undefined (a local file has no URL to send).
 *
 * @param source - Where the document was loaded from
 * @returns The URL, or undefined
 */
function httpUrl(source: string | undefined): string | undefined {
  if (!source) {
    return undefined;
  }
  try {
    const url = new URL(source);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * isUnknownPayloadRefusal recognizes the §10 downgrade signal: a VERIFIED
 * `command_failed` whose handler message is the router's "unknown payload
 * type". Only firmware that does not understand `dp1_call_gz` answers that,
 * so the compressed request was not run and a plain resend is safe.
 *
 * @param result - The secure command result
 * @returns Whether to resend plain
 */
export function isUnknownPayloadRefusal(result: {
  success: boolean;
  code?: string;
  details?: string;
  handlerBody?: Record<string, unknown>;
}): boolean {
  if (result.success || result.code !== 'command_failed' || !result.handlerBody) {
    return false;
  }
  const message = result.handlerBody.message;
  return typeof message === 'string' && message.includes('unknown payload type');
}

/**
 * tooLargeRefusal recognizes the player refusing a playlist for its size
 * (`playlist_invalid: Playlist exceeds …` or `… At most N items are
 * allowed`), relayed by controld as a command_failed handler message, and
 * returns the CLI's "too large" copy. Other refusals return undefined.
 *
 * @param message - The handler message
 * @returns The user-facing error, or undefined
 */
export function tooLargeRefusal(message: string | undefined): string | undefined {
  if (!message || !message.includes('playlist_invalid')) {
    return undefined;
  }
  if (/exceeds|at most \d+ items/i.test(message)) {
    return `The playlist is too large for this FF1 (${message.replace(/^.*playlist_invalid:\s*/, '')})`;
  }
  return undefined;
}

/**
 * formatBytes renders a byte count for messages: KB or MB with one decimal.
 *
 * @param bytes - Byte count
 * @returns The label
 */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.ceil(bytes / 1024)} KB`;
}
