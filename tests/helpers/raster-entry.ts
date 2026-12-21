/**
 * rasterEntry writes a Raster token record the way a `/raster/*` `dp1=true`
 * answer carries it: the token without its artworks, the first artwork beside
 * it, and an `item` ff-cli does not read.
 */
export function rasterEntry(record: object | null): object | null {
  if (!record) {
    return null;
  }
  const { artworks, ...token } = record as { artworks?: unknown[] };
  return { item: null, token, artwork: artworks?.[0] ?? null };
}
