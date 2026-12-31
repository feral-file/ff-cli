/**
 * SSH access control for FF1 devices.
 *
 * The sshAccess command is LAN-only: it is POSTed straight to the device's
 * `/api/cast` endpoint and never falls back to the relayer.
 *
 * Topic proof (feral-file#3551 phase 0): on a claimed FF1, newer FF OS rejects
 * a LAN `sshAccess` (and `connect`) cast unless it carries the relayer topic in
 * the `X-FF1-Topic` header, answering HTTP 401 `{"error":{"code":"topic_required"}}`.
 * The topic is the secret that `ff-cli device pair` stores in the OS keyring;
 * holding it proves the CLI was paired by the owner through the mobile app.
 * Older firmware and unclaimed devices ignore the header, so the request is
 * still sent without it when no topic is stored. The topic value must never be
 * logged or placed in an error message.
 *
 * Secure control (feral-file#3551 M6): when ff-cli holds a controller file for
 * the device, `sshAccess` is sent as an ff1-control-v1 envelope instead, still
 * LAN-only. `sshAccess` is owner tier, so a controller-role grant gets
 * `permission_denied`, mapped to "needs an owner grant". No topic header is
 * sent on that path: the signed envelope is the proof.
 *
 * Phone confirmation (ffos docs/ff1-control-v1.md §5.8): ff-cli's keys are a
 * file any program of its user can copy, so the FF1 opens SSH for ff-cli only
 * after a phone owner said yes to exactly that request. It answers
 * `confirmation_required` and keeps the question for 5 minutes; ff-cli sends
 * the identical command again every few seconds until it runs, a phone says
 * no (`confirmation_denied`), or the question has run out. On an FF1 with no
 * phone owner the answer is `permission_denied`. Closing SSH asks nobody, and
 * only a `req` of exactly `{"enabled":false}` is closing.
 *
 * LAN control (feral-file#3551): `sshAccess` is owner tier on every route, so
 * FF OS with LAN control refuses a plaintext one with 403
 * `enrollment_required`, also before the FF1 has an owner (`legacy`). Only
 * then is the status read, to tell "set it up as owner first" (legacy) from
 * "pair with an owner grant" (owned). Reading it only after a refusal keeps
 * the plaintext path one request for FF OS that still accepts it.
 */

import { fetchWithTimeout } from './http';
import * as logger from '../logger';
import { assertFF1CommandCompatibility, resolveConfiguredDevice } from './ff1-compatibility';
import { getTopicId } from './topic-store';
import type { FF1Device, FF1DeviceConfig } from '../types';
import type { ControllerRecord, ControllerStoreOptions } from './control/controller-store';
import { describeControlCode, ownerSetupGuidance } from './control/control-errors';
import { probeControlSupport } from './control/pairing';
import { publicControlCode } from './ff1-device';
import {
  type SecureTransportDeps,
  findSecureController,
  runSecureCommand,
} from './control/secure-transport';

/** FF1_TOPIC_HEADER is the LAN cast header that carries the relayer topic proof. */
export const FF1_TOPIC_HEADER = 'X-FF1-Topic';

/** SSH_MAX_TTL_SECONDS is the longest an FF1 keeps SSH open (§5.8), sent when no `--ttl` is given. */
const SSH_MAX_TTL_SECONDS = 7 * 86400;
/** SSH_CONFIRM_POLL_MS is the pause before the same command is sent again (§5.8). */
const SSH_CONFIRM_POLL_MS = 3_000;
/** SSH_CONFIRM_TIMEOUT_MS is how long a phone has to answer: the life of the FF1's question. */
const SSH_CONFIRM_TIMEOUT_MS = 5 * 60_000;

/** TOPIC_REQUIRED_CODE is the device error code for a missing or wrong topic proof. */
const TOPIC_REQUIRED_CODE = 'topic_required';

type FetchFunction = (input: string, init?: RequestInit) => Promise<Response>;

interface SshAccessParams {
  enabled: boolean;
  deviceName?: string;
  publicKey?: string;
  ttlSeconds?: number;
}

interface SshAccessResult {
  success: boolean;
  device?: string;
  deviceName?: string;
  response?: Record<string, unknown>;
  error?: string;
  details?: string;
}

/** SshAccessDependencies are optional test seams; production uses the defaults. */
export interface SshAccessDependencies {
  fetchFn?: FetchFunction;
  getTopicIdFn?: (deviceId: string) => string | null;
  getFF1DeviceConfigFn?: () => FF1DeviceConfig;
  /** Controller key store location (tests); defaults to the user config dir. */
  controllerStore?: ControllerStoreOptions;
  /** Unix-seconds clock for secure requests (tests). */
  nowFn?: () => number;
  /** Pause between asks while a phone decides (tests). */
  waitFn?: (ms: number) => Promise<void>;
  /** Where "waiting for a phone" is printed (tests); defaults to the terminal. */
  noticeFn?: (message: string) => void;
}

/**
 * sendSshAccessCommand sends an SSH access command to an FF1 device over the LAN.
 *
 * @param {Object} params - Function parameters
 * @param {boolean} params.enabled - Whether to enable SSH access
 * @param {string} [params.deviceName] - Device name to target (defaults to first configured)
 * @param {string} [params.publicKey] - SSH public key to authorize (required for enable)
 * @param {number} [params.ttlSeconds] - Time-to-live in seconds for auto-disable
 * @param {SshAccessDependencies} [overrides] - Optional fetch, topic-store, and config seams
 * @returns {Promise<SshAccessResult>} Result object; never throws. A device that
 *   demands topic proof yields `success: false` with an actionable pairing error.
 * @example
 * // Enable SSH for 30 minutes
 * const result = await sendSshAccessCommand({
 *   enabled: true,
 *   publicKey: 'ssh-ed25519 AAAAC3... user@host',
 *   ttlSeconds: 1800,
 * });
 */
export async function sendSshAccessCommand(
  { enabled, deviceName, publicKey, ttlSeconds }: SshAccessParams,
  overrides: SshAccessDependencies = {}
): Promise<SshAccessResult> {
  const fetchFn: FetchFunction =
    overrides.fetchFn ?? ((input, init) => fetchWithTimeout(input, init ?? {}));
  try {
    if (enabled && (!publicKey || !publicKey.trim())) {
      return { success: false, error: 'Public key is required to enable SSH access' };
    }

    const resolved = resolveConfiguredDevice(deviceName, {
      getFF1DeviceConfigFn: overrides.getFF1DeviceConfigFn,
    });
    if (!resolved.success || !resolved.device) {
      return {
        success: false,
        error: resolved.error || 'FF1 device is not configured correctly',
      };
    }
    const device = resolved.device;

    const secure = findSecureController(device, overrides.controllerStore);
    if (secure.failure) {
      return { success: false, error: secure.failure.error, details: secure.failure.details };
    }
    const secureDeps: SecureTransportDeps = {
      fetchFn: overrides.fetchFn as typeof fetch | undefined,
      getTopicIdFn: overrides.getTopicIdFn,
      controllerStore: overrides.controllerStore,
      nowFn: overrides.nowFn,
      waitFn: overrides.waitFn,
      noticeFn: overrides.noticeFn,
    };

    const compatibility = await assertFF1CommandCompatibility(device, 'sshAccess', {
      fetchFn: overrides.fetchFn,
      controller: secure.record ? { record: secure.record, deps: secureDeps } : undefined,
    });
    if (!compatibility.compatible) {
      return {
        success: false,
        error: compatibility.error || 'FF1 OS does not support SSH access command',
        details:
          compatibility.details ??
          (compatibility.version ? `Detected version ${compatibility.version}` : undefined),
      };
    }

    const body = buildSshAccessBody(enabled, publicKey, ttlSeconds);
    if (secure.record) {
      return await sendSshAccessSecurely(device, secure.record, body.request, secureDeps);
    }

    const topicId = lookupTopicId(device, overrides.getTopicIdFn ?? getTopicId);
    const response = await fetchFn(`${device.host}/api/cast`, {
      method: 'POST',
      headers: buildSshAccessHeaders(device, topicId),
      body: JSON.stringify(body),
    });
    return await interpretSshAccessResponse(device, response, overrides.fetchFn);
  } catch (error) {
    logger.error(`Error sending SSH access command: ${(error as Error).message}`);
    return { success: false, error: (error as Error).message };
  }
}

/**
 * sendSshAccessSecurely sends `sshAccess` as a secure envelope over the LAN
 * (no retry and no relayer fallback, matching the plaintext path). While the
 * FF1 answers `confirmation_required` it sends the same command again (same
 * `req`, a new counter) until a phone answered or the question ran out (§5.8).
 *
 * @param device - Device with a controller record
 * @param record - Enrolled controller record
 * @param request - The unchanged sshAccess request object
 * @param deps - Transport seams
 * @returns SSH access result
 */
async function sendSshAccessSecurely(
  device: FF1Device,
  record: ControllerRecord,
  request: Record<string, unknown>,
  deps: SecureTransportDeps
): Promise<SshAccessResult> {
  const label = device.name || device.id || device.host;
  const wait = deps.waitFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const send = () =>
    runSecureCommand(
      {
        device: device as FF1Device & { id: string },
        record,
        cmd: 'sshAccess',
        req: request,
        relayerFallback: false,
        retry: false,
      },
      deps
    );
  let result = await send();
  // Only a verified reply is the FF1's question; a public error is anyone's.
  const asked = () => result.verified === true && result.code === 'confirmation_required';
  if (asked()) {
    (deps.noticeFn ?? logger.always)(
      `Waiting for a phone: open the Feral File app on a phone that owns ${label} and allow SSH there. Keep this command running.`
    );
    for (const end = Date.now() + SSH_CONFIRM_TIMEOUT_MS; asked(); result = await send()) {
      if (Date.now() >= end) {
        return {
          success: false,
          error: 'No phone answered within 5 minutes. SSH was not opened.',
          details: 'Run the command again to ask once more.',
        };
      }
      await wait(SSH_CONFIRM_POLL_MS);
    }
  }
  if (!result.success) {
    logger.error(`SSH access request failed: ${result.error}`);
    if (result.verified && result.code === 'confirmation_denied') {
      return {
        success: false,
        error: 'A phone said no. SSH was not opened.',
        details: 'You can ask again in a minute.',
      };
    }
    // §5.8: an owner ff-cli is refused where no phone could be asked. The
    // saved role may be stale (an owner made it a controller since), and
    // the answer does not say which.
    if (
      result.verified &&
      result.code === 'permission_denied' &&
      request.enabled === true &&
      record.role === 'owner'
    ) {
      return {
        success: false,
        error: `ff-cli may not open SSH on ${label}.`,
        details:
          'Either no phone owns this FF1, so nobody can allow it, or ff-cli no longer has owner access here. In the Feral File app on a phone that owns it, open Phones and computers: give ff-cli full control again, or set the FF1 up from the phone first.',
      };
    }
    return { success: false, error: result.error, details: result.details };
  }
  logger.info('SSH access command succeeded');
  return {
    success: true,
    device: device.host,
    deviceName: device.name || device.host,
    response: result.response,
  };
}

/**
 * lookupTopicId reads the stored relayer topic for a device, or null.
 *
 * A missing device ID, a missing topic, or an unavailable keyring all degrade
 * to "send without the header": unclaimed devices and older firmware accept
 * that, and a device that does require proof answers 401 topic_required, which
 * is mapped to the pairing guidance. Failing hard here would break SSH on every
 * device the header is irrelevant to.
 */
function lookupTopicId(
  device: FF1Device,
  getTopicIdFn: (deviceId: string) => string | null
): string | null {
  if (!device.id) {
    return null;
  }
  try {
    return getTopicIdFn(device.id);
  } catch (error) {
    logger.debug(`Secure topic storage unavailable: ${(error as Error).message}`);
    return null;
  }
}

/** buildSshAccessHeaders returns the cast headers, adding topic proof only when known. */
function buildSshAccessHeaders(device: FF1Device, topicId: string | null): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (device.apiKey) {
    headers['API-KEY'] = device.apiKey;
  }
  if (topicId) {
    headers[FF1_TOPIC_HEADER] = topicId;
  }
  return headers;
}

/**
 * buildSshAccessBody returns the `sshAccess` cast body. Closing is exactly
 * `{"enabled":false}`: for ff-cli the FF1 treats every other request as
 * opening, which needs a phone's yes (§5.8).
 */
function buildSshAccessBody(
  enabled: boolean,
  publicKey: string | undefined,
  ttlSeconds: number | undefined
): { command: 'sshAccess'; request: Record<string, unknown> } {
  const request: Record<string, unknown> = { enabled };
  if (!enabled) {
    return { command: 'sshAccess', request };
  }
  if (publicKey && publicKey.trim()) {
    request.publicKey = publicKey.trim();
  }
  // Always a duration: FF OS from before the 7-day bound leaves SSH open
  // with no end when none is given, and cuts a longer one to its own limit.
  request.ttlSeconds = typeof ttlSeconds === 'number' ? ttlSeconds : SSH_MAX_TTL_SECONDS;
  return { command: 'sshAccess', request };
}

/**
 * interpretSshAccessResponse maps the device HTTP response onto an SshAccessResult.
 *
 * @param device - Target device
 * @param response - Plaintext cast response
 * @param fetchFn - Fetch for the status read after an enrollment_required (tests)
 * @returns SSH access result
 */
async function interpretSshAccessResponse(
  device: FF1Device,
  response: Response,
  fetchFn?: FetchFunction
): Promise<SshAccessResult> {
  if (!response.ok) {
    const errorText = await response.text();
    logger.error(`SSH access request failed: ${response.status} ${response.statusText}`);
    logger.debug(`Error details: ${errorText}`);
    if (isTopicRequired(response.status, errorText)) {
      return { success: false, error: topicRequiredMessage(device), details: errorText };
    }
    const publicCode = publicControlCode(response.status, errorText);
    if (publicCode) {
      return await publicCodeFailure(device, publicCode, fetchFn);
    }
    return {
      success: false,
      error: `Device returned error ${response.status}: ${response.statusText}`,
      details: errorText,
    };
  }

  const responseData = (await response.json()) as Record<string, unknown>;
  logger.info('SSH access command succeeded');
  logger.debug(`Device response: ${JSON.stringify(responseData)}`);
  return {
    success: true,
    device: device.host,
    deviceName: device.name || device.host,
    response: responseData,
  };
}

/**
 * publicCodeFailure maps a control-protocol public error on the plaintext
 * path. An `enrollment_required` from an FF1 whose status says it has no
 * owner yet gets the owner-setup guidance, since pairing cannot work before
 * an owner exists; every other answer uses the shared table.
 *
 * @param device - Target device
 * @param code - Public error code
 * @param fetchFn - Fetch for the status read (tests)
 * @returns SSH access failure
 */
async function publicCodeFailure(
  device: FF1Device,
  code: string,
  fetchFn?: FetchFunction
): Promise<SshAccessResult> {
  const label = device.name || device.id || device.host;
  if (
    code === 'enrollment_required' &&
    (await probeControlSupport(device, fetchFn as typeof fetch | undefined)) === 'unowned'
  ) {
    return {
      success: false,
      error: `${label} has no owner yet, and SSH access needs one.`,
      details: ownerSetupGuidance(label),
    };
  }
  const failure = describeControlCode(code, label);
  return { success: false, error: failure.error, details: failure.details };
}

/** isTopicRequired reports whether a device rejection is the topic-proof 401. */
function isTopicRequired(status: number, body: string): boolean {
  if (status !== 401) {
    return false;
  }
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown } };
    return parsed?.error?.code === TOPIC_REQUIRED_CODE;
  } catch {
    return false;
  }
}

/**
 * topicRequiredMessage tells the user how to pair the CLI for this device.
 *
 * The same guidance covers "never paired" and "stored topic is stale" (the
 * device rotated its topic): pairing again replaces the keyring entry. A device
 * without a stable ID cannot be paired, so it is told to re-add first.
 */
function topicRequiredMessage(device: FF1Device): string {
  const label = device.name || device.host;
  const pairCommand = `ff-cli device pair ${quoteArg(label)}`;
  const base = `This FF1 requires ff-cli to be paired before SSH access can be changed.`;
  // Securing first makes the pairing an owner grant, which keeps working once
  // the FF1 no longer has a relayer topic (feral-file#3551 relay v2).
  const secure = `In the Feral File app, choose "Secure this FF1" for this device if it is offered`;
  if (!device.id) {
    return `${base} Re-add the device with its ID (ff-cli device add --id <FF1 device ID>). ${secure}, then run \`${pairCommand}\` and choose "Pair with ff-cli".`;
  }
  return `${base} ${secure}, then run \`${pairCommand}\` and choose "Pair with ff-cli", then retry.`;
}

/** quoteArg double-quotes a shell argument that contains whitespace or quotes. */
function quoteArg(value: string): string {
  return /[\s"'$`\\]/.test(value) ? JSON.stringify(value) : value;
}
