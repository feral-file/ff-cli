/**
 * Supported DP-1 playlist signing roles.
 *
 * Keep this list aligned with the published dp1-js role constants so guided
 * setup, config validation, and signing all agree on the same contract.
 */
const DP1_PLAYLIST_SIGNING_ROLES = Object.freeze([
  'agent',
  'feed',
  'curator',
  'institution',
  'licensor',
]);

/**
 * The role used when none is given. DP-1 §7.1.1 has a player accept a document on a `feed` or
 * `curator` signature, and an FF1 that checks signatures refuses one signed only in another role.
 */
const DEFAULT_DP1_PLAYLIST_SIGNING_ROLE = 'curator';

function isDp1PlaylistSigningRole(role) {
  return typeof role === 'string' && DP1_PLAYLIST_SIGNING_ROLES.includes(role);
}

function formatUnsupportedPlaylistSigningRoleError(role) {
  return `Unsupported DP-1 playlist signing role "${role}". Expected one of: ${DP1_PLAYLIST_SIGNING_ROLES.join(', ')}`;
}

function normalizeDp1PlaylistSigningRole(value, defaultRole = DEFAULT_DP1_PLAYLIST_SIGNING_ROLE) {
  const trimmedValue = typeof value === 'string' ? value.trim() : '';
  if (trimmedValue) {
    return trimmedValue;
  }

  const trimmedDefault = typeof defaultRole === 'string' ? defaultRole.trim() : '';
  return trimmedDefault || DEFAULT_DP1_PLAYLIST_SIGNING_ROLE;
}

function resolveDp1PlaylistSigningRole(role, fallbackRole = DEFAULT_DP1_PLAYLIST_SIGNING_ROLE) {
  const candidate = normalizeDp1PlaylistSigningRole(role, fallbackRole);

  if (!isDp1PlaylistSigningRole(candidate)) {
    throw new Error(formatUnsupportedPlaylistSigningRoleError(candidate));
  }

  return candidate;
}

module.exports = {
  DP1_PLAYLIST_SIGNING_ROLES,
  DEFAULT_DP1_PLAYLIST_SIGNING_ROLE,
  isDp1PlaylistSigningRole,
  formatUnsupportedPlaylistSigningRoleError,
  normalizeDp1PlaylistSigningRole,
  resolveDp1PlaylistSigningRole,
};
