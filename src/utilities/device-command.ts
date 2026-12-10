/**
 * Shared FF1 device command runner.
 *
 * Sends any discrete command (`getDeviceStatus`, `checkStatus`, `sleepNow`,
 * `wakeNow`, `setSleepSchedule`, `setDeviceName`, …) to a configured FF1 over
 * its active route:
 *
 * - Paired (enrolled controller record): sealed `ff1-control-v1` envelope over
 *   LAN-first with optional relayer fallback (relay v2 or legacy topic),
 *   matching `ff-cli display`.
 * - Unpaired (legacy / LAN-open): plaintext `POST /api/cast` over the LAN,
 *   with optional legacy topic relayer fallback when a keyring topic exists.
 * - `requireOwner: true`: enforced locally before any round trip so non-owner
 *   or unpaired callers get clear pairing guidance instead of a raw refusal.
 *
 * Multi-command operations (such as `device status` calling `getDeviceStatus`
 * and `checkStatus`, or `device schedule` reading before updating) can pass a
 * shared `RelaySession` via `deps.relaySession` so off-LAN relay v2 calls
 * reuse one connection.
 */

import { type FF1RelayerSettings, getFF1RelayerConfig } from '../config';
import * as logger from '../logger';
import type { FF1Device } from '../types';
import { describeControlCode, pairCommand } from './control/control-errors';
import type { ControllerRecord, ControllerStoreOptions } from './control/controller-store';
import { type LanProbe, probeLanReachable } from './control/lan-probe';
import { RelaySession, type V2ClientFactory } from './control/relay-session';
import {
  type SecureTransportDeps,
  type Transport,
  findSecureController,
  runSecureCommand,
} from './control/secure-transport';
import { isConnectPhaseNetworkError, isTransientDeviceNetworkError } from './device-network';
import { resolveConfiguredDevice } from './ff1-compatibility';
import { plaintextRefusalCode, publicControlCode } from './ff1-device';
import { sendCastViaRelayer } from './ff1-relayer';
import { defaultDeadlineFetch } from './http';
import { getTopicId } from './topic-store';

export interface DeviceCommandParams {
  /** Target configured device name (ignored when `device` is supplied). */
  deviceName?: string;
  /** Already-resolved configured device. */
  device?: FF1Device;
  /** Wire command name (`sleepNow`, `getDeviceStatus`, `setDeviceName`, …). */
  command: string;
  /** Command request payload (defaults to `{}`). */
  request?: Record<string, unknown>;
  /** Fall back to the relayer when the LAN is unreachable (default: true). */
  relayerFallback?: boolean;
  /** Allow transport retries for idempotent reads (default: false). */
  retry?: boolean;
  /** Require an enrolled owner grant before sending (default: false). */
  requireOwner?: boolean;
}

export interface DeviceCommandDeps {
  fetchFn?: typeof fetch;
  getTopicIdFn?: (deviceId: string) => string | null;
  getRelayerConfigFn?: () => FF1RelayerSettings;
  waitFn?: (delayMs: number) => Promise<void>;
  noticeFn?: (message: string) => void;
  controllerStore?: ControllerStoreOptions;
  nowFn?: () => number;
  lanProbeFn?: LanProbe;
  relayClientFn?: V2ClientFactory;
  relaySession?: RelaySession;
  v2TimeoutMs?: number;
}

export type DeviceCommandResult =
  | {
      success: true;
      device: FF1Device;
      deviceName: string;
      data: Record<string, unknown>;
      rawResponse: Record<string, unknown>;
      transport: Transport;
    }
  | {
      success: false;
      device?: FF1Device;
      deviceName?: string;
      error: string;
      details?: string;
      code?: string;
      transport?: Transport;
      ambiguous?: boolean;
    };

/**
 * unwrapCommandPayload unwraps up to two `{ message: { ... } }` envelopes
 * added by the relayer or player-forwarded commands (such as `checkStatus`),
 * returning the innermost JSON object.
 *
 * @param body - Parsed JSON object returned by the device or relayer
 * @returns The unwrapped payload object
 */
export function unwrapCommandPayload(body: Record<string, unknown>): Record<string, unknown> {
  let current: Record<string, unknown> = body;
  for (let depth = 0; depth < 2; depth += 1) {
    const inner = current.message;
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      current = inner as Record<string, unknown>;
    } else {
      break;
    }
  }
  return current;
}

function nestedOk(value: unknown): boolean | undefined {
  let current: unknown = value;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth += 1) {
    const record = current as Record<string, unknown>;
    if (typeof record.ok === 'boolean') {
      return record.ok;
    }
    current = record.message;
  }
  return undefined;
}

function extractErrorMessage(body: Record<string, unknown>): string | undefined {
  const unwrapped = unwrapCommandPayload(body);
  for (const candidate of [unwrapped.error, body.error, unwrapped.message, body.message]) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
    if (candidate && typeof candidate === 'object') {
      const msg = (candidate as { message?: unknown; code?: unknown }).message;
      const code = (candidate as { message?: unknown; code?: unknown }).code;
      if (typeof msg === 'string' && msg.trim()) {
        return msg.trim();
      }
      if (typeof code === 'string' && code.trim()) {
        return code.trim();
      }
    }
  }
  return undefined;
}

function deviceLabel(device: FF1Device): string {
  return device.name || device.id || device.host;
}

/**
 * runDeviceCommand executes a single command against a configured FF1 device.
 *
 * @param params - Target device, command name, request body, and routing flags
 * @param deps - Optional transport and store overrides (tests)
 * @returns Structured result; never throws for network or protocol failures
 */
export async function runDeviceCommand(
  params: DeviceCommandParams,
  deps: DeviceCommandDeps = {}
): Promise<DeviceCommandResult> {
  const ownsSession = !deps.relaySession;
  const relaySession = deps.relaySession ?? new RelaySession();
  try {
    return await executeDeviceCommand(params, deps, relaySession);
  } finally {
    if (ownsSession) {
      relaySession.close();
    }
  }
}

async function executeDeviceCommand(
  params: DeviceCommandParams,
  deps: DeviceCommandDeps,
  relaySession: RelaySession
): Promise<DeviceCommandResult> {
  let device = params.device;
  if (!device) {
    const resolved = resolveConfiguredDevice(params.deviceName);
    if (!resolved.success || !resolved.device) {
      return {
        success: false,
        error: resolved.error || 'FF1 device is not configured correctly',
      };
    }
    device = resolved.device;
  }

  const label = deviceLabel(device);
  const fetchFn = deps.fetchFn ?? defaultDeadlineFetch;
  const getTopicIdFn = deps.getTopicIdFn ?? getTopicId;
  const getRelayerConfigFn = deps.getRelayerConfigFn ?? getFF1RelayerConfig;
  const noticeFn = deps.noticeFn ?? logger.always;
  const lanProbeFn = deps.lanProbeFn ?? (deps.fetchFn ? undefined : probeLanReachable);
  const relayerFallback = params.relayerFallback ?? true;
  const reqBody = params.request ?? {};

  const secure = findSecureController(device, deps.controllerStore);
  if (secure.failure) {
    return {
      success: false,
      device,
      deviceName: label,
      error: secure.failure.error,
      details: secure.failure.details,
      code: secure.failure.code,
    };
  }

  if (secure.record) {
    return runOverSecurePath(
      device as FF1Device & { id: string },
      label,
      secure.record,
      params,
      reqBody,
      {
        fetchFn,
        getTopicIdFn,
        getRelayerConfigFn,
        waitFn: deps.waitFn,
        noticeFn,
        controllerStore: deps.controllerStore,
        nowFn: deps.nowFn,
        lanProbeFn,
        relayClientFn: deps.relayClientFn,
        relaySession,
        v2TimeoutMs: deps.v2TimeoutMs,
      }
    );
  }

  if (params.requireOwner) {
    return {
      success: false,
      device,
      deviceName: label,
      error: `Device "${label}" needs an owner grant for \`${params.command}\`.`,
      details: `Pair ff-cli with an owner grant first: \`${pairCommand(label)}\`.`,
      code: 'permission_denied',
    };
  }

  return runOverPlaintextPath(device, label, params.command, reqBody, {
    fetchFn,
    getTopicIdFn,
    getRelayerConfigFn,
    noticeFn,
    lanProbeFn,
    relayerFallback,
    retry: params.retry ?? false,
  });
}

async function runOverSecurePath(
  device: FF1Device & { id: string },
  label: string,
  record: ControllerRecord,
  params: DeviceCommandParams,
  reqBody: Record<string, unknown>,
  secureDeps: SecureTransportDeps
): Promise<DeviceCommandResult> {
  // Do not refuse `requireOwner` locally on `record.role`: an owner can
  // promote a controller grant to owner in place in the Feral File app
  // (§5.5) without ff-cli re-pairing, so the stored role can be stale.
  // The FF1 itself enforces owner tier and answers `permission_denied`,
  // which `runSecureCommand` maps to actionable guidance.
  const result = await runSecureCommand(
    {
      device,
      record,
      cmd: params.command,
      req: reqBody,
      relayerFallback: params.relayerFallback ?? true,
      retry: params.retry ?? false,
    },
    secureDeps
  );

  if (!result.success) {
    return {
      success: false,
      device,
      deviceName: label,
      error: result.error ?? `Command "${params.command}" failed`,
      details: result.details,
      code: result.code,
      transport: result.transport,
      ...(result.ambiguous ? { ambiguous: true } : {}),
    };
  }

  const rawResponse = result.response ?? {};
  if (nestedOk(rawResponse) === false) {
    return {
      success: false,
      device,
      deviceName: label,
      error: extractErrorMessage(rawResponse) ?? `FF1 rejected "${params.command}"`,
      transport: result.transport,
    };
  }

  return {
    success: true,
    device,
    deviceName: label,
    data: unwrapCommandPayload(rawResponse),
    rawResponse,
    transport: result.transport ?? 'lan',
  };
}

async function runOverPlaintextPath(
  device: FF1Device,
  label: string,
  command: string,
  reqBody: Record<string, unknown>,
  deps: {
    fetchFn: typeof fetch;
    getTopicIdFn: (deviceId: string) => string | null;
    getRelayerConfigFn: () => FF1RelayerSettings;
    noticeFn: (message: string) => void;
    lanProbeFn?: LanProbe;
    relayerFallback: boolean;
    retry: boolean;
  }
): Promise<DeviceCommandResult> {
  const tryRelayer = async (lanError: string): Promise<DeviceCommandResult> => {
    const lanFailure: DeviceCommandResult = {
      success: false,
      device,
      deviceName: label,
      error: `Could not reach device "${label}" at ${device.host}`,
      details: lanError,
      transport: 'lan',
    };
    if (!deps.relayerFallback || !device.id) {
      return lanFailure;
    }
    let topicId: string | null;
    try {
      topicId = deps.getTopicIdFn(device.id);
    } catch (error) {
      return {
        ...lanFailure,
        details: `${lanError} Secure topic storage is unavailable: ${(error as Error).message}`,
      };
    }
    if (!topicId) {
      return {
        ...lanFailure,
        details: `${lanError} Pair this device for remote access with: \`${pairCommand(label)}\`.`,
      };
    }

    deps.noticeFn(
      `Notice: LAN device is unreachable; falling back to the FF1 relayer for ${label}.`
    );
    let relayer: FF1RelayerSettings;
    try {
      relayer = deps.getRelayerConfigFn();
    } catch (error) {
      return {
        success: false,
        device,
        deviceName: label,
        error: 'Invalid FF1 relayer configuration',
        details: (error as Error).message,
        transport: 'relayer',
      };
    }

    let viaRelayer: Awaited<ReturnType<typeof sendCastViaRelayer>>;
    try {
      viaRelayer = await sendCastViaRelayer({
        baseUrl: relayer.baseUrl,
        apiKey: relayer.apiKey,
        topicId,
        body: { command, request: reqBody },
        deviceLabel: label,
        fetchFn: deps.fetchFn,
      });
    } catch (error) {
      return {
        success: false,
        device,
        deviceName: label,
        error: `Connection to the FF1 relayer broke while reading the response for "${command}"`,
        details: (error as Error).message,
        transport: 'relayer',
      };
    }
    const refusal = plaintextRefusalCode(viaRelayer.response);
    if (refusal) {
      const failure = describeControlCode(refusal, label);
      return {
        success: false,
        device,
        deviceName: label,
        error: failure.error,
        details: failure.details,
        code: refusal,
        transport: 'relayer',
      };
    }
    if (!viaRelayer.success) {
      return {
        success: false,
        device,
        deviceName: label,
        error: viaRelayer.error ?? `Relayer command "${command}" failed`,
        details: viaRelayer.details,
        transport: 'relayer',
      };
    }
    const rawResponse = viaRelayer.response ?? {};
    if (nestedOk(rawResponse) === false) {
      return {
        success: false,
        device,
        deviceName: label,
        error: extractErrorMessage(rawResponse) ?? `FF1 rejected "${command}"`,
        transport: 'relayer',
      };
    }
    return {
      success: true,
      device,
      deviceName: label,
      data: unwrapCommandPayload(rawResponse),
      rawResponse,
      transport: 'relayer',
    };
  };

  if (deps.lanProbeFn && !(await deps.lanProbeFn(device.host))) {
    return tryRelayer('The LAN address refused a connection or did not respond in time.');
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (device.apiKey) {
    headers['API-KEY'] = device.apiKey;
  }

  let response: Response;
  try {
    response = await deps.fetchFn(`${device.host}/api/cast`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ command, request: reqBody }),
    });
  } catch (error) {
    // Mutations (`retry: false`) may only fall back to the relayer when the
    // failure is proven connect-phase (the request never reached the FF1).
    // Ambiguous post-connect errors (ECONNRESET, bare `fetch failed`) must
    // not be resent over another route.
    const canFallback = deps.retry
      ? isTransientDeviceNetworkError(error)
      : isConnectPhaseNetworkError(error);
    if (canFallback) {
      return tryRelayer((error as Error).message);
    }
    const ambiguous = !deps.retry && isTransientDeviceNetworkError(error);
    return {
      success: false,
      device,
      deviceName: label,
      error: ambiguous
        ? `Outcome unknown: connection to "${label}" broke after sending "${command}"`
        : `Failed to send "${command}" to "${label}"`,
      details: ambiguous
        ? `${(error as Error).message}. Check the FF1 before running the command again.`
        : (error as Error).message,
      transport: 'lan',
    };
  }

  let bodyText: string;
  try {
    bodyText = (await response.text()).trim();
  } catch (error) {
    // Never fall back or resend after the HTTP headers arrived: the FF1 may
    // already have executed a mutating command before the body stream dropped.
    return {
      success: false,
      device,
      deviceName: label,
      error: `Connection to "${label}" broke while reading the response for "${command}"`,
      details: (error as Error).message,
      transport: 'lan',
    };
  }
  if (!response.ok) {
    if (response.status === 429) {
      return {
        success: false,
        device,
        deviceName: label,
        error: `Device "${label}" is busy and rate-limited the command`,
        details: 'Wait a few seconds and try again.',
        code: 'rate_limited',
        transport: 'lan',
      };
    }
    const code = publicControlCode(response.status, bodyText);
    if (code) {
      const failure = describeControlCode(code, label);
      return {
        success: false,
        device,
        deviceName: label,
        error: failure.error,
        details: failure.details,
        code,
        transport: 'lan',
      };
    }
    return {
      success: false,
      device,
      deviceName: label,
      error: `Device returned HTTP ${response.status}: ${response.statusText}`,
      details: bodyText.slice(0, 500) || undefined,
      transport: 'lan',
    };
  }

  let parsed: Record<string, unknown> = {};
  if (bodyText) {
    try {
      const raw = JSON.parse(bodyText);
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      }
    } catch {
      return {
        success: false,
        device,
        deviceName: label,
        error: `Device "${label}" returned invalid JSON`,
        details: bodyText.slice(0, 200),
        transport: 'lan',
      };
    }
  }

  if (nestedOk(parsed) === false) {
    return {
      success: false,
      device,
      deviceName: label,
      error: extractErrorMessage(parsed) ?? `FF1 rejected "${command}"`,
      transport: 'lan',
    };
  }

  return {
    success: true,
    device,
    deviceName: label,
    data: unwrapCommandPayload(parsed),
    rawResponse: parsed,
    transport: 'lan',
  };
}
