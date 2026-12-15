import fs from 'fs';
import path from 'path';
import os from 'os';
import type {
  Config,
  BrowserConfig,
  PlaylistConfig,
  FeedConfig,
  FF1DeviceConfig,
  TokenSourceConfig,
  TokenSourceName,
  ValidationResult,
} from './types';
import {
  DP1_PLAYLIST_SIGNING_ROLES,
  resolveDp1PlaylistSigningRole,
} from './utilities/playlist-signing-role';
import { configuredFF1Devices, isMissingConfigValue } from './utilities/config-placeholders';

/**
 * The feed server used when neither config.json nor FEED_BASE_URLS names one. It replaced
 * dp1-feed-operator-api-prod.autonomy-system.workers.dev, a deleted worker whose zone belongs to
 * an account being retired: a default must never name a host someone else could register.
 * DEFAULT_FF1_RELAYER_URL below is in the same zone but still live; the ff-cli release after
 * the legacy relayer shutdown turns it off (ffos-user docs/ff1-control-v1.md §15.4).
 */
const DEFAULT_FEED_BASE_URL = 'https://feed.feralfile.com/api/v1';

/**
 * The deleted worker ff-cli 3.0.0 named. Its `setup` and `config init` copied it into every
 * config.json they wrote, and an explicit feed wins over the default, so a configured URL on
 * this host is read as feed.feralfile.com (path kept) instead: same operator, same API.
 */
const RETIRED_FEED_HOST = 'dp1-feed-operator-api-prod.autonomy-system.workers.dev';
const RETIRED_FEED_REPLACEMENT_ORIGIN = 'https://feed.feralfile.com';

let retiredFeedNoted = false;

/**
 * replaceRetiredFeedUrl maps a feed URL on RETIRED_FEED_HOST to feed.feralfile.com, keeping its
 * path, and notes it once per run on stderr (stdout may be a script's JSON). Any other URL,
 * including an unparseable one, is returned unchanged.
 */
function replaceRetiredFeedUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.hostname.toLowerCase() !== RETIRED_FEED_HOST) {
    return url;
  }
  const replaced = `${RETIRED_FEED_REPLACEMENT_ORIGIN}${parsed.pathname.replace(/\/$/, '')}${parsed.search}`;
  if (!retiredFeedNoted) {
    retiredFeedNoted = true;
    console.error(
      `Note: ${url} is a retired feed server; using ${replaced}. Update the feed in config.json or FEED_BASE_URLS to stop this note.`
    );
  }
  return replaced;
}

/**
 * DEFAULT_REMOTE_CONFIG_URL is the base of the remote config document
 * (`<base>/ff-app.json`) that the Feral File app reads for its forced update.
 * ff-cli reads one key of it, `cli_update.required_version`
 * (utilities/required-version.ts).
 */
const DEFAULT_REMOTE_CONFIG_URL = 'https://ff-app-docs.pages.dev';

/**
 * getRemoteConfigUrl returns the remote config base URL: REMOTE_CONFIG_URL
 * (the app's name for the same setting) when set, otherwise the default. The
 * override exists so tests and a staging document never touch production; it
 * is deliberately not a config.json key.
 */
export function getRemoteConfigUrl(): string {
  return process.env.REMOTE_CONFIG_URL || DEFAULT_REMOTE_CONFIG_URL;
}

export function getConfigPaths(): { localPath: string; userPath: string } {
  const localPath = path.join(process.cwd(), 'config.json');
  const configBase = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const userPath = path.join(configBase, 'ff-cli', 'config.json');
  return { localPath, userPath };
}

/**
 * Load configuration from config.json or environment variables
 * Priority: config.json > .env > defaults
 *
 * @returns {Object} Configuration object
 * @returns {number} returns.defaultDuration - Default duration per item in seconds
 */
function loadConfig(): Config {
  const { localPath, userPath } = getConfigPaths();

  const defaultConfig: Config = {
    defaultDuration: parseInt(process.env.DEFAULT_DURATION || '10', 10),
    generativeDuration: parseInt(process.env.DEFAULT_GENERATIVE_DURATION || '60', 10),
    browser: {
      timeout: parseInt(process.env.BROWSER_TIMEOUT || '90000', 10),
      sanitizationLevel: process.env.SANITIZATION_LEVEL || 'medium',
    },
    feed: {
      baseURLs: process.env.FEED_BASE_URLS
        ? process.env.FEED_BASE_URLS.split(',')
        : [DEFAULT_FEED_BASE_URL],
    },
  };

  // Try to load config.json if it exists
  const configPath = fs.existsSync(localPath) ? localPath : userPath;
  if (fs.existsSync(configPath)) {
    try {
      const fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as Partial<Config>;

      // Merge with defaults, file config takes precedence
      return {
        ...defaultConfig,
        ...fileConfig,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`Warning: Failed to parse config at ${configPath}. ${message}. Using defaults.`);
      return defaultConfig;
    }
  }

  // Return default config if no file exists
  return defaultConfig;
}

/**
 * Get current configuration
 *
 * @returns {Object} Current configuration
 */
export function getConfig(): Config {
  return loadConfig();
}

/**
 * Convert sanitization level string to numeric value
 *
 * @param {string|number} level - Sanitization level ('none', 'low', 'medium', 'high') or number (0-3)
 * @returns {number} Numeric level (0 = none, 1 = low, 2 = medium, 3 = high)
 */
export function sanitizationLevelToNumber(level: string | number): number {
  if (typeof level === 'number') {
    return level;
  }

  const levelMap: Record<string, number> = {
    none: 0,
    low: 1,
    medium: 2,
    high: 3,
  };

  return levelMap[level] !== undefined ? levelMap[level] : 2; // Default to medium (2)
}

/**
 * Get browser configuration
 *
 * @returns {Object} Browser configuration
 * @returns {number} returns.timeout - Browser timeout in milliseconds
 * @returns {number} returns.sanitizationLevel - Numeric sanitization level (0-3)
 */
export function getBrowserConfig(): { timeout: number; sanitizationLevel: number } {
  const config = getConfig();
  const browserConfig: BrowserConfig = config.browser || {
    timeout: 90000,
    sanitizationLevel: 'medium',
  };

  return {
    timeout: browserConfig.timeout,
    sanitizationLevel: sanitizationLevelToNumber(browserConfig.sanitizationLevel),
  };
}

/**
 * Get playlist configuration including signing private key and role.
 *
 * @returns {Object} Playlist configuration
 * @returns {string|null} returns.privateKey - Ed25519 private key in base64 or hex format (null if not configured)
 * @returns {string|null} returns.role - DP-1 signing role (null if not configured)
 */
export function getPlaylistConfig(): PlaylistConfig {
  const config = getConfig();
  const playlistConfig: Partial<PlaylistConfig> = config.playlist || {};

  return {
    // `config init` writes the sample file through verbatim, so an untouched config carries the
    // YOUR_ED25519_PRIVATE_KEY... literal. It is truthy, so without this it would beat a perfectly good
    // PLAYLIST_PRIVATE_KEY and every signing path would fail on a key the user never chose.
    privateKey: isMissingConfigValue(playlistConfig.privateKey)
      ? process.env.PLAYLIST_PRIVATE_KEY || null
      : playlistConfig.privateKey || null,
    role: playlistConfig.role || process.env.PLAYLIST_ROLE || null,
    curatorName: resolveCuratorName(playlistConfig.curatorName),
  };
}

/** The literal shipped in config.json.example, and the only curator name treated as unset. */
const CURATOR_NAME_TEMPLATE = 'YOUR_CURATOR_NAME';

/**
 * Resolve the curator name recorded in a built playlist's signed `curators[]`.
 *
 * Two hazards meet here, and they pull in opposite directions. The sample value must not win over the
 * environment, or a freshly initialized config publishes under a placeholder. But the generic
 * YOUR_/your_ placeholder test is too broad for a human name — a real studio called "YOUR_STUDIO" would
 * be silently replaced, and the wrong attribution would then be sealed inside a signature. So only the
 * exact template literal counts as unset.
 *
 * A non-string value is treated as unset rather than passed through: config.json is arbitrary runtime
 * JSON, and this value is assigned into the document *after* the builder has validated it, so a number
 * here would be signed into a malformed playlist instead of being rejected.
 */
function resolveCuratorName(configured: unknown): string | null {
  const fromConfig = typeof configured === 'string' ? configured.trim() : '';
  if (fromConfig && fromConfig !== CURATOR_NAME_TEMPLATE) {
    return fromConfig;
  }
  return process.env.PLAYLIST_CURATOR_NAME?.trim() || null;
}

/**
 * Resolve the effective playlist signing role used by runtime paths.
 *
 * Validation must inspect the same value that setup and signing use so
 * preflight checks do not accept combinations that will fail later, or reject
 * whitespace-padded values that runtime trims before validation.
 *
 * @param {Config} config - Loaded configuration object.
 * @returns {string|null} Effective role after config/env fallback and trimming.
 */
function resolveEffectivePlaylistRole(config: Config): string | null {
  const playlistConfig: Partial<PlaylistConfig> = config.playlist || {};
  const configuredRole = playlistConfig.role || process.env.PLAYLIST_ROLE || null;

  if (configuredRole === null) {
    return null;
  }

  return resolveDp1PlaylistSigningRole(configuredRole);
}

/**
 * Get feed configuration for DP1 feed API
 *
 * Supports both legacy (feed.baseURLs) and new (feedServers array) formats.
 *
 * No API key is returned. The feed authorizes writes from the signatures inside the document, so a key
 * is neither sent nor accepted; an `apiKey` left in an existing config file is simply ignored rather
 * than being an error, so old configs keep working.
 *
 * @returns {Object} Feed configuration
 * @returns {string[]} returns.baseURLs - Array of base URLs for feed APIs
 * @returns {Array<Object>} [returns.servers] - Array of configured feed servers (new format)
 */
export function getFeedConfig(): {
  baseURLs: string[];
  servers?: Array<{ baseUrl: string }>;
} {
  const config = getConfig();

  // Check for new feedServers format first
  if (config.feedServers && Array.isArray(config.feedServers) && config.feedServers.length > 0) {
    const servers = config.feedServers.map((server) => ({
      ...server,
      baseUrl: replaceRetiredFeedUrl(server.baseUrl),
    }));
    return {
      baseURLs: servers.map((server) => server.baseUrl),
      servers,
    };
  }

  // Fall back to legacy feed format
  const feedConfig: FeedConfig = config.feed || {};

  // Support both legacy baseURL and new baseURLs
  let urls: string[] = [];
  if (feedConfig.baseURLs && Array.isArray(feedConfig.baseURLs)) {
    urls = feedConfig.baseURLs;
  } else if (feedConfig.baseURL) {
    urls = [feedConfig.baseURL];
  } else {
    // Default feed URL
    urls = [DEFAULT_FEED_BASE_URL];
  }

  return {
    baseURLs: urls.map(replaceRetiredFeedUrl),
  };
}

/**
 * Get FF1 device configuration for casting playlists
 *
 * @returns {Object} FF1 device configuration
 * @returns {Array<Object>} returns.devices - Array of configured FF1 devices
 * @returns {string} returns.devices[].host - Device host URL
 * @returns {string} [returns.devices[].apiKey] - Optional device API key
 * @returns {string} [returns.devices[].id] - Optional stable physical device ID
 * @returns {string} [returns.devices[].name] - Optional device name
 */
export function getFF1DeviceConfig(): FF1DeviceConfig {
  const config = getConfig();
  const ff1Devices = config.ff1Devices || { devices: [] };

  return {
    devices: configuredFF1Devices(ff1Devices.devices || []),
  };
}

const DEFAULT_FF1_RELAYER_URL = 'https://tv-cast-coordination.autonomy-system.workers.dev';

/**
 * The production relay v2 origin. Relay v2 runs on its own Worker, not on the
 * legacy relayer's origin, and must keep working after the legacy host is
 * retired (ffos-user docs/ff1-control-v1.md §15.3, §15.4).
 */
const DEFAULT_FF1_RELAY_V2_ENDPOINT = 'wss://relayer.feralfile.io';

/**
 * Get the FF1 relayer endpoint using repository config priority.
 *
 * `config.json` wins over environment variables, which win over the production
 * default. The API key remains optional because the signed topic is the
 * per-device credential; it exists only for deployments that retain a separate
 * cloud-edge compatibility gate.
 */
export function getFF1RelayerConfig(): FF1RelayerSettings {
  return resolveFF1RelayerConfig(getConfig());
}

/**
 * FF1RelayerSettings is the resolved relayer configuration. `v2Explicit` is
 * set only when the v2 endpoint was configured rather than derived: commands
 * use a derived endpoint only for an FF1 whose verified status advertises
 * relay v2, while pairing always may (see resolveV2Endpoint).
 */
export interface FF1RelayerSettings {
  baseUrl: string;
  apiKey?: string;
  v2Endpoint?: string;
  v2Explicit?: boolean;
}

/** Resolve and validate the effective FF1 relayer configuration. */
function resolveFF1RelayerConfig(config: Config): FF1RelayerSettings {
  const configured = config.ff1Relayer as unknown;
  if (
    configured !== undefined &&
    (configured === null || typeof configured !== 'object' || Array.isArray(configured))
  ) {
    throw new Error('ff1Relayer must be an object');
  }
  const fields = (configured || {}) as Record<string, unknown>;
  if (fields.baseUrl !== undefined && typeof fields.baseUrl !== 'string') {
    throw new Error('ff1Relayer.baseUrl must be a string');
  }
  if (fields.apiKey !== undefined && typeof fields.apiKey !== 'string') {
    throw new Error('ff1Relayer.apiKey must be a string');
  }
  const baseUrl = (
    (fields.baseUrl as string | undefined) ||
    process.env.FF1_RELAYER_URL ||
    DEFAULT_FF1_RELAYER_URL
  )
    .trim()
    .replace(/\/$/, '');
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error('ff1Relayer.baseUrl must be a valid HTTP(S) URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('ff1Relayer.baseUrl must be a valid HTTP(S) URL');
  }
  const v2 = resolveV2Endpoint(fields.v2Endpoint, parsed);
  const apiKey = ((fields.apiKey as string | undefined) || process.env.FF1_RELAYER_API_KEY)?.trim();
  return {
    baseUrl,
    apiKey: apiKey || undefined,
    ...(v2.endpoint ? { v2Endpoint: v2.endpoint } : {}),
    ...(v2.endpoint && v2.explicit ? { v2Explicit: true } : {}),
  };
}

const DEFAULT_SUPPORT_LOGS_URL = 'https://support-logs.feralfile.com';

/**
 * getSupportLogsConfig returns the support-logs origin `ff-cli report` posts to.
 *
 * `config.json` (`supportLogs.baseUrl`) wins over FF_SUPPORT_LOGS_URL, which
 * wins over the production default, the same order as `ff1Relayer.baseUrl`.
 * The override is for tests and staging. It does not move the Art Computer's
 * log upload: FF OS posts its logs to the support-logs its firmware names.
 */
export function getSupportLogsConfig(): { baseUrl: string } {
  return resolveSupportLogsConfig(getConfig());
}

/** Resolve and validate the effective support-logs configuration. */
function resolveSupportLogsConfig(config: Config): { baseUrl: string } {
  const configured = config.supportLogs as unknown;
  if (
    configured !== undefined &&
    (configured === null || typeof configured !== 'object' || Array.isArray(configured))
  ) {
    throw new Error('supportLogs must be an object');
  }
  const baseUrl = (configured as { baseUrl?: unknown } | undefined)?.baseUrl;
  if (baseUrl !== undefined && typeof baseUrl !== 'string') {
    throw new Error('supportLogs.baseUrl must be a string');
  }
  const value = (
    (baseUrl as string | undefined) ||
    process.env.FF_SUPPORT_LOGS_URL ||
    DEFAULT_SUPPORT_LOGS_URL
  )
    .trim()
    .replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('supportLogs.baseUrl must be a valid HTTP(S) URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('supportLogs.baseUrl must be a valid HTTP(S) URL');
  }
  return { baseUrl: value };
}

const TOKEN_SOURCES: readonly TokenSourceName[] = ['raster'];
const DEFAULT_TOKEN_SOURCE: TokenSourceName = 'raster';
const DEFAULT_IPFS_GATEWAY_FERAL_FILE = 'https://ipfs.feralfile.com/ipfs/';
const DEFAULT_IPFS_GATEWAY = 'https://ipfs.filebase.io/ipfs/';

/**
 * RETIRED_INDEXER_MESSAGE answers a config that still selects the Feral File
 * indexer. The indexer (ff-indexer-v2) was turned off and its client removed
 * (owner decision, 2026-12-15). The value is rejected, not mapped to Raster:
 * a silent remap would hide that the run now reads a different vendor's data,
 * and the fix on the user's side is a one-line config edit.
 */
const RETIRED_INDEXER_MESSAGE =
  'tokenSource "indexer" is no longer supported: the Feral File indexer has been shut down. ' +
  'Remove tokenSource from config.json (and FF_TOKEN_SOURCE from the environment) to use Raster, the default.';

/**
 * Get the token source selection using repository config priority.
 *
 * `config.json` wins over environment variables, which win over the defaults.
 * Raster is the default and only vendor. `tokenSource` stays a validated key
 * so a future provider can be selected the same way.
 */
export function getTokenSourceConfig(): TokenSourceConfig {
  return resolveTokenSourceConfig(getConfig());
}

/** Resolve and validate the effective token source configuration. */
function resolveTokenSourceConfig(config: Config): TokenSourceConfig {
  const source = resolveTokenSourceName(config);
  const gateways = resolveIpfsGatewayFields(config);
  return {
    source,
    ipfsGateways: {
      feralFile: normalizeIpfsGateway(
        gateways.feralFile ||
          process.env.IPFS_GATEWAY_FERAL_FILE ||
          DEFAULT_IPFS_GATEWAY_FERAL_FILE,
        'ipfsGateways.feralFile'
      ),
      default: normalizeIpfsGateway(
        gateways.default || process.env.IPFS_GATEWAY_DEFAULT || DEFAULT_IPFS_GATEWAY,
        'ipfsGateways.default'
      ),
    },
  };
}

/**
 * resolveTokenSourceName picks the vendor name, rejecting anything outside
 * TOKEN_SOURCES. The retired `indexer` gets its own message, since a config
 * written for an earlier release is the likely way to hit it.
 */
function resolveTokenSourceName(config: Config): TokenSourceName {
  const configured = config.tokenSource as unknown;
  if (configured !== undefined && typeof configured !== 'string') {
    throw new Error(`tokenSource must be one of: ${TOKEN_SOURCES.join(', ')}`);
  }
  const candidate = ((configured as string | undefined) || process.env.FF_TOKEN_SOURCE || '')
    .trim()
    .toLowerCase();
  if (!candidate) {
    return DEFAULT_TOKEN_SOURCE;
  }
  if (candidate === 'indexer') {
    throw new Error(RETIRED_INDEXER_MESSAGE);
  }
  if (!TOKEN_SOURCES.includes(candidate as TokenSourceName)) {
    throw new Error(`tokenSource must be one of: ${TOKEN_SOURCES.join(', ')}`);
  }
  return candidate as TokenSourceName;
}

/** resolveIpfsGatewayFields type-checks the `ipfsGateways` block without resolving defaults. */
function resolveIpfsGatewayFields(config: Config): { feralFile?: string; default?: string } {
  const configured = config.ipfsGateways as unknown;
  if (configured === undefined) {
    return {};
  }
  if (configured === null || typeof configured !== 'object' || Array.isArray(configured)) {
    throw new Error('ipfsGateways must be an object');
  }
  const fields = configured as Record<string, unknown>;
  for (const key of ['feralFile', 'default']) {
    if (fields[key] !== undefined && typeof fields[key] !== 'string') {
      throw new Error(`ipfsGateways.${key} must be a string`);
    }
  }
  return { feralFile: fields.feralFile as string, default: fields.default as string };
}

/**
 * normalizeIpfsGateway validates a gateway and returns it in `https://host/ipfs/` form.
 *
 * A bare origin is accepted because that is how gateways are usually quoted;
 * the `/ipfs/` path is what a CID is appended to, so it is added when absent
 * and a trailing slash is guaranteed so callers can concatenate.
 */
function normalizeIpfsGateway(value: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error(`${label} must be a valid HTTP(S) URL`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`${label} must be a valid HTTP(S) URL`);
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = path.endsWith('/ipfs') ? `${path}/` : `${path}/ipfs/`;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

/**
 * resolveV2Endpoint picks the relay v2 origin (ffos-user docs/ff1-control-v1.md
 * §10). An explicit `ff1Relayer.v2Endpoint` or FF1_RELAY_V2_ENDPOINT wins; an
 * empty string turns v2 off. Otherwise the production legacy relayer maps to
 * the production relay v2 Worker (DEFAULT_FF1_RELAY_V2_ENDPOINT), which lives
 * on its own origin. A custom HTTPS legacy relayer (a development Worker that
 * serves both `/api` and `/v2/channels/…`) still uses its own origin. A
 * custom plain-HTTP or path-bearing legacy relayer gets no v2 unless one is
 * configured.
 *
 * The derived default is only a pairing default for commands: during the
 * rollout most FF1s are not on v2, and a stranger's ACK on the FF1's v2 channel
 * would turn a command that the legacy topic could have delivered into an
 * ambiguous one. secure-transport therefore sends commands on a derived
 * endpoint only to an FF1 that advertised `relayV2` in a verified status.
 *
 * @param configured - The `ff1Relayer.v2Endpoint` value, if any
 * @param baseUrl - The validated legacy relayer URL
 * @returns The v2 origin (undefined when v2 is off) and whether it was configured
 * @throws {Error} When a configured endpoint is not an acceptable origin
 */
function resolveV2Endpoint(
  configured: unknown,
  baseUrl: URL
): { endpoint?: string; explicit: boolean } {
  const value = configured ?? process.env.FF1_RELAY_V2_ENDPOINT;
  if (value === undefined) {
    if (baseUrl.origin === new URL(DEFAULT_FF1_RELAYER_URL).origin) {
      return { endpoint: DEFAULT_FF1_RELAY_V2_ENDPOINT, explicit: false };
    }
    const bare = !baseUrl.username && !baseUrl.password && !baseUrl.search && !baseUrl.hash;
    const derived = baseUrl.protocol === 'https:' && bare && ['', '/'].includes(baseUrl.pathname);
    return { endpoint: derived ? baseUrl.origin : undefined, explicit: false };
  }
  if (typeof value !== 'string') {
    throw new Error('ff1Relayer.v2Endpoint must be a string');
  }
  if (value.trim() === '') {
    return { explicit: true };
  }
  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch {
    throw new Error('Invalid ff1Relayer.v2Endpoint');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  if (
    !['https:', 'wss:'].includes(endpoint.protocol) &&
    !(['http:', 'ws:'].includes(endpoint.protocol) && loopback)
  ) {
    throw new Error('ff1Relayer.v2Endpoint requires WSS/HTTPS outside loopback');
  }
  if (
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !['', '/'].includes(endpoint.pathname)
  ) {
    throw new Error('Invalid ff1Relayer.v2Endpoint');
  }
  return { endpoint: value, explicit: true };
}

/**
 * Validate configuration
 *
 * @returns {Object} Validation result
 * @returns {boolean} returns.valid - Whether the configuration is valid
 * @returns {Array<string>} returns.errors - List of validation errors
 */
export function validateConfig(): ValidationResult {
  const errors: string[] = [];

  try {
    const config = getConfig();

    // Validate browser configuration
    if (config.browser) {
      if (config.browser.timeout && typeof config.browser.timeout !== 'number') {
        errors.push('Browser timeout must be a number');
      }

      const validLevels = ['none', 'low', 'medium', 'high'];
      if (
        config.browser.sanitizationLevel &&
        !validLevels.includes(config.browser.sanitizationLevel as string) &&
        typeof config.browser.sanitizationLevel !== 'number'
      ) {
        errors.push(
          `Invalid browser.sanitizationLevel: "${config.browser.sanitizationLevel}". Must be one of: ${validLevels.join(', ')} or 0-3`
        );
      }
    }

    // Validate playlist configuration (optional, but warn if configured incorrectly)
    if (config.playlist && config.playlist.privateKey) {
      const key = config.playlist.privateKey;
      const placeholderPattern = /your_ed25519_private_key/i;
      if (!placeholderPattern.test(key) && typeof key === 'string' && key.length > 0) {
        const base64Regex = /^[A-Za-z0-9+/]+=*$/;
        const hexRegex = /^(0x)?[0-9a-fA-F]+$/;
        if (!base64Regex.test(key) && !hexRegex.test(key)) {
          errors.push(
            'playlist.privateKey must be a valid base64- or hex-encoded ed25519 private key'
          );
        }
      }
    }

    // curatorName is signed into curators[] as a public name, and it is written into the document after
    // the builder has validated it — so a malformed value is not caught anywhere downstream. Reporting a
    // clean config while `build` emits an invalid signed playlist is the failure worth preventing here.
    const curatorNameValue = (config.playlist as { curatorName?: unknown } | undefined)
      ?.curatorName;
    if (curatorNameValue !== undefined && curatorNameValue !== null) {
      if (typeof curatorNameValue !== 'string' || curatorNameValue.trim().length === 0) {
        errors.push('playlist.curatorName must be a non-empty string');
      }
    }

    if (config.playlist?.role !== undefined || process.env.PLAYLIST_ROLE !== undefined) {
      try {
        resolveEffectivePlaylistRole(config);
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.startsWith('Unsupported DP-1 playlist signing role')
        ) {
          errors.push(`playlist.role must be one of: ${DP1_PLAYLIST_SIGNING_ROLES.join(', ')}`);
        } else {
          errors.push((error as Error).message);
        }
      }
    }

    try {
      resolveFF1RelayerConfig(config);
    } catch (error) {
      errors.push((error as Error).message);
    }

    try {
      resolveTokenSourceConfig(config);
    } catch (error) {
      errors.push((error as Error).message);
    }

    try {
      resolveSupportLogsConfig(config);
    } catch (error) {
      errors.push((error as Error).message);
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  } catch (error) {
    errors.push((error as Error).message);
    return { valid: false, errors };
  }
}

/**
 * Create a sample config.json file from config.json.example
 *
 * Loads the bundled config.json.example template from the package directory
 * and writes it to the user's current working directory.
 *
 * @returns {Promise<string>} Path to the created config file
 * @throws {Error} If config.json already exists or example file is missing
 */
export async function createSampleConfig(targetPath?: string): Promise<string> {
  const { userPath } = getConfigPaths();
  const configPath = targetPath || userPath;

  // Check if config.json already exists in user's directory
  if (fs.existsSync(configPath)) {
    throw new Error('config.json already exists');
  }

  // Look for config.json.example across the layouts we ship in:
  //  - cwd: running from a source checkout
  //  - __dirname/../..: npm install (this file is dist/src/config.js, template
  //    sits at the package root)
  //  - __dirname/..: single-file release bundle (this file is bundled into
  //    lib/ff-cli.js, template sits one level up at the package root)
  const exampleCandidates = [
    path.join(process.cwd(), 'config.json.example'),
    path.join(__dirname, '../..', 'config.json.example'),
    path.join(__dirname, '..', 'config.json.example'),
  ];
  const examplePath = exampleCandidates.find((candidate) => fs.existsSync(candidate));

  if (!examplePath) {
    throw new Error(
      'config.json.example not found (likely an incomplete install). ' +
        'Reinstall with: npm i -g @feralfile/cli'
    );
  }

  const exampleConfig = fs.readFileSync(examplePath, 'utf-8');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, exampleConfig, 'utf-8');

  return configPath;
}
