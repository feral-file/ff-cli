/**
 * Reads a DP-1 document from the bytes it arrived as.
 *
 * `JSON.parse` keeps the last of two members with the same name, and decoding
 * bytes as UTF-8 replaces what is malformed. Both turn a document DP-1 refuses
 * into one it accepts before dp1-js ever sees it, so a playlist read from a
 * file, or loaded from a playlist URL, is held to dp1-js's own reading of the
 * raw bytes here, while those bytes still exist.
 *
 * Not covered: a document read back from a feed server (`fetchStoredPlaylist`,
 * behind `fetch`, `publish --replace` and `unpublish`). That response is
 * decoded by the HTTP client, so its bytes never reach this check.
 */

import { JcsTransform } from 'dp1-js';

/**
 * assertDp1Json throws when dp1-js refuses the bytes as a JSON document: a
 * repeated member name, malformed UTF-8, a number outside the JSON range.
 *
 * @param {Uint8Array} raw - The document's bytes, exactly as read
 * @throws {Error} Naming what dp1-js refused
 */
export function assertDp1Json(raw: Uint8Array): void {
  try {
    JcsTransform(raw);
  } catch (error) {
    throw new Error(`DP-1 does not accept this JSON: ${(error as Error).message}`);
  }
}

/**
 * parseDp1Json parses a DP-1 document from its bytes, refusing what dp1-js
 * refuses.
 *
 * @param {Uint8Array} raw - The document's bytes, exactly as read
 * @returns {unknown} The parsed value
 * @throws {SyntaxError} When the bytes are not JSON
 * @throws {Error} When they are JSON that DP-1 does not accept (see assertDp1Json)
 */
export function parseDp1Json(raw: Uint8Array): unknown {
  const value: unknown = JSON.parse(Buffer.from(raw).toString('utf-8'));
  assertDp1Json(raw);
  return value;
}
