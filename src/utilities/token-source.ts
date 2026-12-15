/**
 * Token source factory: the one place that decides which vendor answers.
 *
 * Commands call getTokenSource() and see only the TokenSource contract.
 * Raster, read through ff-source-resolver-service, is the only provider.
 * The Feral File indexer (ff-indexer-v2) was removed when Feral File turned
 * it off (owner decision, 2026-12-15): Raster became the default and nothing
 * in ff-cli talks to indexer.feralfile.com any more. Do not add a fallback to
 * another vendor here: one vendor answers a whole run (feral-file#3576), and a
 * future provider (an art-catalog-service adapter, say) would be selected by
 * `tokenSource`, not tried after Raster fails.
 */

import { getTokenSourceConfig } from '../config';
import type { TokenSourceConfig } from '../types';
import { createRasterTokenSource } from './token-source-raster';
import type { TokenSource } from './token-source-contract';

export * from './token-source-contract';

/**
 * createTokenSource builds the provider a configuration selects.
 *
 * @param config - Resolved token source configuration
 * @returns The Raster provider, the only one there is
 */
export function createTokenSource(config: TokenSourceConfig): TokenSource {
  return createRasterTokenSource(config.ipfsGateways);
}

/** getTokenSource builds the provider from the current configuration. */
export function getTokenSource(): TokenSource {
  return createTokenSource(getTokenSourceConfig());
}
