/**
 * Command actions for Slice 3 FF1 owner-tier device lifecycle & policy controls:
 * `device shutdown`, `device update`, `device factory-reset`, `device wifi-setup`,
 * `device content-policy`, `device series-playback`, `device analytics`,
 * `device beta`, and `device gamepad`.
 *
 * Destructive or network-severing commands (`shutdown`, `factory-reset`,
 * `wifi-setup`) require an explicit `<name>` (never acting silently on the
 * default device) and interactive confirmation or an explicit non-interactive
 * guard flag (`--yes` / `--confirm <name-or-id>`).
 */

import chalk from 'chalk';
import {
  deleteController,
  deletePairingKeys,
  stagingStore,
} from '../../utilities/control/controller-store';
import { RelaySession } from '../../utilities/control/relay-session';
import {
  type DeviceCommandDeps,
  type DeviceCommandResult,
  runDeviceCommand,
} from '../../utilities/device-command';
import { resolveConfiguredDevice } from '../../utilities/ff1-compatibility';
import { deleteTopicId, getTopicId } from '../../utilities/topic-store';
import { CommandFailure } from './device-control';
import { parseEnum } from './device-controls';
import { formatRouteTag, throwOnFailure, withJsonSafeNotices } from './device-settings';
import { createPrompt, promptYesNo } from './prompt';

export const ON_OFF_VALUES = ['on', 'off'] as const;
export type OnOffValue = (typeof ON_OFF_VALUES)[number];

export const SERIES_PLAYBACK_MODES = ['auto', 'first', 'full', 'random'] as const;
export type SeriesPlaybackMode = (typeof SERIES_PLAYBACK_MODES)[number];

export interface OwnerCommandDeps extends DeviceCommandDeps {
  /** Interactive yes/no confirmation seam (tests). */
  confirmYesNoFn?: (question: string) => Promise<boolean>;
  /** Interactive typed confirmation seam (tests). */
  promptTextFn?: (question: string) => Promise<string>;
  /** Keyring topic deletion seam (tests). */
  deleteTopicIdFn?: (deviceId: string) => boolean;
}

export interface ShutdownOptions {
  yes?: boolean;
  json?: boolean;
}

export interface UpdateOptions {
  check?: boolean;
  json?: boolean;
}

export interface FactoryResetOptions {
  confirm?: string;
  json?: boolean;
}

export interface WifiSetupOptions {
  yes?: boolean;
  json?: boolean;
}

export interface ContentPolicyOptions {
  mature?: string;
  strictPersonal?: string;
  json?: boolean;
}

export interface SeriesPlaybackOptions {
  set?: string;
  json?: boolean;
}

export interface ToggleFeatureOptions {
  enable?: boolean;
  disable?: boolean;
  json?: boolean;
}

/**
 * parseOnOff parses `on`/`off` flags into a boolean.
 */
export function parseOnOff(raw: string, label: string): boolean {
  return parseEnum(raw, ON_OFF_VALUES, label) === 'on';
}

async function withInteractivePrompt<T>(
  flagHint: string,
  fn: (ask: (question: string) => Promise<string>) => Promise<T>
): Promise<T> {
  if (!process.stdin.isTTY) {
    throw new CommandFailure('Confirmation requires an interactive terminal.', flagHint);
  }
  const prompt = createPrompt(flagHint);
  try {
    return await fn(prompt.ask);
  } finally {
    prompt.close();
  }
}

function isNewerVersion(latest: string, installed: string): boolean {
  const parse = (v: string) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
  };
  const a = parse(latest);
  const b = parse(installed);
  if (!a || !b) {
    return latest !== installed;
  }
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) {
      return a[i] > b[i];
    }
  }
  return false;
}

function extractContentPolicy(data: Record<string, unknown>): Record<string, unknown> | null {
  return data.contentPolicy &&
    typeof data.contentPolicy === 'object' &&
    !Array.isArray(data.contentPolicy)
    ? (data.contentPolicy as Record<string, unknown>)
    : null;
}

function resolveNamedDevice(name: string) {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new CommandFailure('Specify a configured device name.');
  }
  const resolved = resolveConfiguredDevice(trimmed);
  if (!resolved.success || !resolved.device) {
    throw new CommandFailure(resolved.error || `Device "${name}" not found`);
  }
  return resolved.device;
}

function matchesDeviceTarget(
  input: string,
  device: { name?: string; id?: string; host: string }
): boolean {
  const needle = input.trim().toLowerCase();
  if (!needle) {
    return false;
  }
  if (device.name && device.name.trim().toLowerCase() === needle) {
    return true;
  }
  if (device.id && device.id.trim().toLowerCase() === needle) {
    return true;
  }
  return !device.name && !device.id && device.host.trim().toLowerCase() === needle;
}

/**
 * runDeviceShutdown requests safe shutdown (`shutdown`, owner tier). Requires
 * an explicit `<name>` and confirmation (`--yes` non-interactively) because
 * power-off cannot be undone over the network.
 */
export async function runDeviceShutdown(
  name: string,
  options: ShutdownOptions = {},
  deps: OwnerCommandDeps = {}
): Promise<void> {
  const device = resolveNamedDevice(name);
  const label = device.name || device.id || device.host;

  if (!options.yes) {
    const confirm =
      deps.confirmYesNoFn ??
      ((q) =>
        withInteractivePrompt(`Pass --yes to shut down "${label}" without prompting.`, (ask) =>
          promptYesNo(ask, q, false)
        ));
    const ok = await confirm(
      `Shut down ${label}? It will stay off until someone presses its power button.`
    );
    if (!ok) {
      throw new CommandFailure('Shutdown cancelled.');
    }
  }

  const result = await runDeviceCommand(
    {
      device,
      command: 'shutdown',
      request: {},
      relayerFallback: true,
      requireOwner: true,
    },
    withJsonSafeNotices(deps, options.json)
  );
  throwOnFailure(result);

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          device: result.deviceName,
          deviceId: result.device.id ?? null,
          transport: result.transport,
          shutdownRequested: true,
        },
        null,
        2
      )
    );
    return;
  }

  console.log(
    chalk.green(
      `\n✓ Shutdown requested on ${result.deviceName}` +
        chalk.dim(` (via ${formatRouteTag(result.transport)})`)
    )
  );
  console.log();
}

/**
 * runDeviceUpdate checks FF OS version status (`--check`) or requests an
 * asynchronous update (`updateToLatestVersion`, owner tier).
 */
export async function runDeviceUpdate(
  name: string | undefined,
  options: UpdateOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  const safeDeps = withJsonSafeNotices(deps, options.json);

  if (options.check) {
    const status = await runDeviceCommand(
      {
        deviceName: name,
        command: 'getDeviceStatus',
        request: {},
        relayerFallback: true,
        retry: true,
      },
      safeDeps
    );
    throwOnFailure(status);

    const installed =
      typeof status.data.installedVersion === 'string' ? status.data.installedVersion : null;
    const latest = typeof status.data.latestVersion === 'string' ? status.data.latestVersion : null;
    const updateAvailable = Boolean(installed && latest && isNewerVersion(latest, installed));

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            device: status.deviceName,
            deviceId: status.device.id ?? null,
            transport: status.transport,
            installedVersion: installed,
            latestVersion: latest,
            updateAvailable,
          },
          null,
          2
        )
      );
      return;
    }

    console.log(
      chalk.blue(
        `\nFF OS Version — ${status.deviceName}` +
          chalk.dim(` (via ${formatRouteTag(status.transport)})`)
      )
    );
    console.log(`  Installed:  ${installed ?? 'unknown'}`);
    if (latest) {
      console.log(`  Latest:     ${latest}`);
    }
    if (updateAvailable) {
      console.log(chalk.yellow(`  Update available (${installed} → ${latest}).`));
    } else if (installed && latest) {
      console.log(chalk.green('  Up to date.'));
    }
    console.log();
    return;
  }

  const result = await runDeviceCommand(
    {
      deviceName: name,
      command: 'updateToLatestVersion',
      request: {},
      relayerFallback: true,
      requireOwner: true,
    },
    safeDeps
  );
  throwOnFailure(result);

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          device: result.deviceName,
          deviceId: result.device.id ?? null,
          transport: result.transport,
          updateRequested: true,
        },
        null,
        2
      )
    );
    return;
  }

  console.log(
    chalk.green(
      `\n✓ Update requested on ${result.deviceName}` +
        chalk.dim(` (via ${formatRouteTag(result.transport)})`)
    )
  );
  console.log(
    chalk.dim(
      '  Updates download and install asynchronously; check progress with `ff-cli device update --check`.'
    )
  );
  console.log();
}

/**
 * runDeviceFactoryReset sends `factoryReset` (owner tier) after explicit
 * target confirmation, and deletes local controller keys ONLY after a
 * confirmed positive reply (never after a timeout or ambiguous delivery).
 */
export async function runDeviceFactoryReset(
  name: string,
  options: FactoryResetOptions = {},
  deps: OwnerCommandDeps = {}
): Promise<void> {
  const device = resolveNamedDevice(name);
  const label = device.name || device.id || device.host;
  const expectedHint =
    device.name && device.id ? `"${device.name}" or "${device.id}"` : `"${label}"`;

  if (options.confirm !== undefined) {
    if (!matchesDeviceTarget(options.confirm, device)) {
      throw new CommandFailure(
        `Confirmation "${options.confirm}" does not match target device ${expectedHint}.`,
        `Pass --confirm ${device.name || device.id || device.host} to factory-reset this FF1.`
      );
    }
  } else {
    const ask =
      deps.promptTextFn ??
      ((q) =>
        withInteractivePrompt(
          `Pass --confirm ${device.name || device.id || device.host} to factory-reset without a terminal.`,
          (askFn) => askFn(q)
        ));
    const typed = await ask(
      `Factory reset wipes ${label} and revokes all controllers. Type ${expectedHint} to continue: `
    );
    if (!matchesDeviceTarget(typed, device)) {
      throw new CommandFailure('Factory reset cancelled; confirmation did not match.');
    }
  }

  const result = await runDeviceCommand(
    {
      device,
      command: 'factoryReset',
      request: {},
      relayerFallback: true,
      requireOwner: true,
    },
    withJsonSafeNotices(deps, options.json)
  );
  throwOnFailure(result);

  // Only remove local controller keys and stale relayer topic after a
  // confirmed reset acknowledgment.
  let localKeysDeleted = false;
  let localCleanupError: string | undefined;
  if (device.id) {
    const store = deps.controllerStore ?? {};
    try {
      const removedMain = deleteController(device.id, store);
      const removedStaged = deleteController(device.id, stagingStore(store));
      const removedPairing = deletePairingKeys(device.id, store);
      localKeysDeleted = removedMain || removedStaged || removedPairing;
    } catch (error) {
      localCleanupError = (error as Error).message;
    }
    try {
      const readTopic = deps.getTopicIdFn ?? getTopicId;
      const removeTopic = deps.deleteTopicIdFn ?? deleteTopicId;
      if (readTopic(device.id)) {
        removeTopic(device.id);
      }
    } catch {
      // Keyring may be unavailable (e.g. headless Linux); keep the reset success.
    }
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          device: result.deviceName,
          deviceId: device.id ?? null,
          transport: result.transport,
          factoryResetRequested: true,
          localKeysDeleted,
          ...(localCleanupError ? { localCleanupError } : {}),
        },
        null,
        2
      )
    );
    return;
  }

  console.log(
    chalk.green(
      `\n✓ Factory reset requested on ${result.deviceName}` +
        chalk.dim(` (via ${formatRouteTag(result.transport)})`)
    )
  );
  if (localKeysDeleted) {
    console.log(chalk.dim('  Deleted local controller keys for this FF1.'));
  } else if (localCleanupError) {
    console.log(
      chalk.yellow(
        `  Warning: reset was accepted, but local controller keys could not be removed: ${localCleanupError}`
      )
    );
  }
  console.log();
}

/**
 * runDeviceWifiSetup puts an FF1 into SoftAP Wi-Fi setup mode
 * (`startWifiSetup`, owner tier, requires status contract `"2"`).
 */
export async function runDeviceWifiSetup(
  name: string,
  options: WifiSetupOptions = {},
  deps: OwnerCommandDeps = {}
): Promise<void> {
  const device = resolveNamedDevice(name);
  const label = device.name || device.id || device.host;

  if (!options.yes) {
    const confirm =
      deps.confirmYesNoFn ??
      ((q) =>
        withInteractivePrompt(
          `Pass --yes to start Wi-Fi setup mode on "${label}" without prompting.`,
          (ask) => promptYesNo(ask, q, false)
        ));
    const ok = await confirm(
      `Start Wi-Fi setup mode on ${label}? This disconnects it from its current Wi-Fi network and raises its setup access point.`
    );
    if (!ok) {
      throw new CommandFailure('Wi-Fi setup cancelled.');
    }
  }

  const ownsSession = !deps.relaySession;
  const relaySession = deps.relaySession ?? new RelaySession();
  const sessionDeps: DeviceCommandDeps = {
    ...withJsonSafeNotices(deps, options.json),
    relaySession,
  };

  try {
    // Capability gate: `startWifiSetup` ships with FF OS contract "2"+.
    const status = await runDeviceCommand(
      {
        device,
        command: 'getDeviceStatus',
        request: {},
        relayerFallback: true,
        retry: true,
      },
      sessionDeps
    );
    throwOnFailure(status);
    const contractNum =
      typeof status.data.contract === 'string' ? Number(status.data.contract) : NaN;
    if (!Number.isFinite(contractNum) || contractNum < 2) {
      throw new CommandFailure(
        `Device "${label}" does not advertise FF OS contract "2" or newer required for Wi-Fi setup`,
        'Update FF OS on this Art Computer first.'
      );
    }

    const result = await runDeviceCommand(
      {
        device,
        command: 'startWifiSetup',
        request: {},
        relayerFallback: true,
        requireOwner: true,
        retry: false,
      },
      sessionDeps
    );

    if ('error' in result) {
      // Raising the SoftAP severs the station link carrying the reply, so an
      // ambiguous post-send disconnect means setup mode may already be starting.
      if (result.ambiguous === true) {
        if (options.json) {
          console.log(
            JSON.stringify(
              {
                ok: false,
                outcome: 'unknown',
                device: label,
                deviceId: device.id ?? null,
                transport: result.transport ?? null,
                error: result.error,
                details:
                  'Raising the setup access point can disconnect the FF1 before its reply arrives. Check the screen and look for its FF1-… Wi-Fi network before retrying.',
              },
              null,
              2
            )
          );
          process.exitCode = 1;
          return;
        }
        throw new CommandFailure(
          `Wi-Fi setup outcome unknown on ${label}: ${result.error}`,
          'Raising the setup access point can drop the connection before the reply arrives. Check the screen and look for the FF1-… Wi-Fi network before retrying; controller keys were kept.'
        );
      }
      throw new CommandFailure(result.error, result.details);
    }

    const ssid = typeof result.data.ssid === 'string' && result.data.ssid ? result.data.ssid : null;

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            outcome: 'accepted',
            device: result.deviceName,
            deviceId: device.id ?? null,
            transport: result.transport,
            ssid,
          },
          null,
          2
        )
      );
      return;
    }

    console.log(
      chalk.green(
        `\n✓ Wi-Fi setup mode started on ${result.deviceName}` +
          chalk.dim(` (via ${formatRouteTag(result.transport)})`)
      )
    );
    if (ssid) {
      console.log(chalk.dim(`  Join Wi-Fi network "${ssid}" to configure Wi-Fi.`));
    } else {
      console.log(chalk.dim('  Join the FF1-… Wi-Fi network shown on screen to configure Wi-Fi.'));
    }
    console.log();
  } finally {
    if (ownsSession) {
      relaySession.close();
    }
  }
}

/**
 * runDeviceContentPolicy reads (`getContentPolicy`) or updates
 * (`setContentPolicy`, owner tier) the device's durable audience policy.
 *
 * `setContentPolicy` requires exactly `{ showMatureContent, strictPersonal }`:
 * partial CLI flags read current policy first and merge without sending back
 * read-only `version` or operator-owned `blockUnratedCurated`.
 */
export async function runDeviceContentPolicy(
  name: string | undefined,
  options: ContentPolicyOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  const mature = options.mature !== undefined ? parseOnOff(options.mature, '--mature') : undefined;
  const strictPersonal =
    options.strictPersonal !== undefined
      ? parseOnOff(options.strictPersonal, '--strict-personal')
      : undefined;
  const isMutation = mature !== undefined || strictPersonal !== undefined;

  const ownsSession = !deps.relaySession;
  const relaySession = deps.relaySession ?? new RelaySession();
  const sessionDeps: DeviceCommandDeps = {
    ...withJsonSafeNotices(deps, options.json),
    relaySession,
  };

  try {
    if (!isMutation) {
      const result = await runDeviceCommand(
        {
          deviceName: name,
          command: 'getContentPolicy',
          request: {},
          relayerFallback: true,
          retry: true,
        },
        sessionDeps
      );
      throwOnFailure(result);

      const cp = extractContentPolicy(result.data);
      if (!cp) {
        throw new CommandFailure(
          `Device "${result.deviceName}" did not report a content policy`,
          'Update FF OS to a release that supports content policy.'
        );
      }

      const active = result.data.active === true;
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              device: result.deviceName,
              deviceId: result.device.id ?? null,
              transport: result.transport,
              active,
              contentPolicy: cp,
            },
            null,
            2
          )
        );
        return;
      }

      console.log(
        chalk.blue(
          `\nContent Policy — ${result.deviceName}` +
            chalk.dim(` (via ${formatRouteTag(result.transport)})`)
        )
      );
      console.log(`  Show mature content:  ${cp.showMatureContent ? 'on' : 'off'}`);
      console.log(`  Strict personal:      ${cp.strictPersonal ? 'on' : 'off'}`);
      if (typeof cp.blockUnratedCurated === 'boolean') {
        console.log(
          `  Block unrated:        ${cp.blockUnratedCurated ? 'on' : 'off'} ${chalk.dim('(operator-managed)')}`
        );
      }
      console.log(`  Active:               ${active ? chalk.green('yes') : chalk.yellow('no')}`);
      console.log();
      return;
    }

    let nextMature = mature;
    let nextStrict = strictPersonal;
    let resolvedDevice;

    if (nextMature === undefined || nextStrict === undefined) {
      const current = await runDeviceCommand(
        {
          deviceName: name,
          command: 'getContentPolicy',
          request: {},
          relayerFallback: true,
          retry: true,
        },
        sessionDeps
      );
      throwOnFailure(current);
      resolvedDevice = current.device;

      const cp = extractContentPolicy(current.data);
      if (
        !cp ||
        typeof cp.showMatureContent !== 'boolean' ||
        typeof cp.strictPersonal !== 'boolean'
      ) {
        throw new CommandFailure(
          `Device "${current.deviceName}" did not report current content policy values`,
          'Pass both --mature <on|off> and --strict-personal <on|off> explicitly.'
        );
      }
      nextMature ??= cp.showMatureContent;
      nextStrict ??= cp.strictPersonal;
    }

    const updated = await runDeviceCommand(
      {
        device: resolvedDevice,
        deviceName: resolvedDevice ? undefined : name,
        command: 'setContentPolicy',
        request: {
          showMatureContent: nextMature,
          strictPersonal: nextStrict,
        },
        relayerFallback: true,
        requireOwner: true,
      },
      sessionDeps
    );
    throwOnFailure(updated);

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            device: updated.deviceName,
            deviceId: updated.device.id ?? null,
            transport: updated.transport,
            contentPolicy: updated.data.contentPolicy ?? {
              showMatureContent: nextMature,
              strictPersonal: nextStrict,
            },
          },
          null,
          2
        )
      );
      return;
    }

    console.log(
      chalk.green(
        `\n✓ Updated content policy on ${updated.deviceName} (mature=${nextMature ? 'on' : 'off'}, strict-personal=${nextStrict ? 'on' : 'off'})` +
          chalk.dim(` (via ${formatRouteTag(updated.transport)})`)
      )
    );
    console.log();
  } finally {
    if (ownsSession) {
      relaySession.close();
    }
  }
}

/**
 * runDeviceSeriesPlayback reads (`getSeriesPlayback`) or updates
 * (`setSeriesPlayback`, owner tier) the device-level series-playback override.
 * `auto` maps to `null` (follow each playlist document).
 */
export async function runDeviceSeriesPlayback(
  name: string | undefined,
  options: SeriesPlaybackOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  const safeDeps = withJsonSafeNotices(deps, options.json);

  if (options.set === undefined) {
    const result = await runDeviceCommand(
      {
        deviceName: name,
        command: 'getSeriesPlayback',
        request: {},
        relayerFallback: true,
        retry: true,
      },
      safeDeps
    );
    throwOnFailure(result);

    const mode = typeof result.data.seriesPlayback === 'string' ? result.data.seriesPlayback : null;
    const active = result.data.active === true;

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            device: result.deviceName,
            deviceId: result.device.id ?? null,
            transport: result.transport,
            active,
            seriesPlayback: mode,
          },
          null,
          2
        )
      );
      return;
    }

    console.log(
      chalk.blue(
        `\nSeries Playback — ${result.deviceName}` +
          chalk.dim(` (via ${formatRouteTag(result.transport)})`)
      )
    );
    console.log(`  Mode:    ${mode ?? 'auto (follow playlist)'}`);
    console.log(`  Active:  ${active ? chalk.green('yes') : chalk.yellow('no')}`);
    console.log();
    return;
  }

  const parsed = parseEnum(options.set, SERIES_PLAYBACK_MODES, 'series playback mode');
  const wireValue = parsed === 'auto' ? null : parsed;

  const result = await runDeviceCommand(
    {
      deviceName: name,
      command: 'setSeriesPlayback',
      request: { seriesPlayback: wireValue },
      relayerFallback: true,
      requireOwner: true,
    },
    safeDeps
  );
  throwOnFailure(result);

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          device: result.deviceName,
          deviceId: result.device.id ?? null,
          transport: result.transport,
          seriesPlayback: wireValue,
        },
        null,
        2
      )
    );
    return;
  }

  const label = wireValue ?? 'auto (follow playlist)';
  console.log(
    chalk.green(
      `\n✓ Set series playback to ${label} on ${result.deviceName}` +
        chalk.dim(` (via ${formatRouteTag(result.transport)})`)
    )
  );
  console.log();
}

interface BooleanFeatureSpec {
  command: string;
  /** Owner-tier read command; `getDeviceStatus` (any role) when omitted. */
  ownerReadCommand?: string;
  /** Request that sets the feature; `{ enabled }` when omitted. */
  writeRequest?: (enabled: boolean) => Record<string, unknown>;
  /** Whether a reply proves the write ran; every reply does when omitted. */
  confirmsWrite?: (data: Record<string, unknown>) => boolean;
  heading: string;
  fieldLabel: string;
  jsonKey: string;
  /** Next step to show when the FF1 itself refuses the command. */
  refusalHint?: string;
  /** Reads the state from the reply; null when the FF1 did not report one. */
  readEnabled: (data: Record<string, unknown>) => boolean | null;
}

function unsupportedFeature(spec: BooleanFeatureSpec, deviceName: string): CommandFailure {
  return new CommandFailure(
    `Device "${deviceName}" does not support the ${spec.heading.toLowerCase()} setting`,
    'Update FF OS to a release that supports it.'
  );
}

/**
 * throwOnFeatureFailure adds the feature's hint to a refusal by the FF1. Such a
 * refusal is the only failure with neither a code nor details: transport,
 * pairing and role failures carry their own guidance.
 */
function throwOnFeatureFailure(
  spec: BooleanFeatureSpec,
  result: DeviceCommandResult
): asserts result is Extract<DeviceCommandResult, { success: true }> {
  if (result.success === false && spec.refusalHint && !result.code && !result.details) {
    throw new CommandFailure(result.error, spec.refusalHint);
  }
  throwOnFailure(result);
}

/**
 * runBooleanFeatureToggle reads an on/off feature, or sets it (owner tier)
 * when `--enable` or `--disable` is passed.
 */
async function runBooleanFeatureToggle(
  spec: BooleanFeatureSpec,
  name: string | undefined,
  options: ToggleFeatureOptions,
  deps: DeviceCommandDeps
): Promise<void> {
  if (options.enable && options.disable) {
    throw new CommandFailure('Pass either --enable or --disable, not both.');
  }
  const safeDeps = withJsonSafeNotices(deps, options.json);

  if (!options.enable && !options.disable) {
    const status = await runDeviceCommand(
      {
        deviceName: name,
        command: spec.ownerReadCommand ?? 'getDeviceStatus',
        request: {},
        relayerFallback: true,
        retry: true,
        requireOwner: spec.ownerReadCommand !== undefined,
      },
      safeDeps
    );
    throwOnFeatureFailure(spec, status);

    const enabled = spec.readEnabled(status.data);
    if (enabled === null) {
      throw unsupportedFeature(spec, status.deviceName);
    }
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            device: status.deviceName,
            deviceId: status.device.id ?? null,
            transport: status.transport,
            [spec.jsonKey]: enabled,
          },
          null,
          2
        )
      );
      return;
    }

    console.log(
      chalk.blue(
        `\n${spec.heading} — ${status.deviceName}` +
          chalk.dim(` (via ${formatRouteTag(status.transport)})`)
      )
    );
    console.log(
      `  ${spec.fieldLabel}  ${enabled ? chalk.green('Enabled') : chalk.dim('Disabled')}`
    );
    console.log();
    return;
  }

  const enabled = Boolean(options.enable);
  const result = await runDeviceCommand(
    {
      deviceName: name,
      command: spec.command,
      request: spec.writeRequest?.(enabled) ?? { enabled },
      relayerFallback: true,
      requireOwner: true,
    },
    safeDeps
  );
  throwOnFeatureFailure(spec, result);
  if (spec.confirmsWrite && !spec.confirmsWrite(result.data)) {
    throw unsupportedFeature(spec, result.deviceName);
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          device: result.deviceName,
          deviceId: result.device.id ?? null,
          transport: result.transport,
          [spec.jsonKey]: enabled,
        },
        null,
        2
      )
    );
    return;
  }

  console.log(
    chalk.green(
      `\n✓ ${spec.heading} ${enabled ? 'enabled' : 'disabled'} on ${result.deviceName}` +
        chalk.dim(` (via ${formatRouteTag(result.transport)})`)
    )
  );
  console.log();
}

/**
 * runDeviceAnalytics reads (`getDeviceStatus.analyticsDisabled`) or toggles
 * (`analyticsToggle`, owner tier) anonymous analytics on an FF1.
 */
export function runDeviceAnalytics(
  name: string | undefined,
  options: ToggleFeatureOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  return runBooleanFeatureToggle(
    {
      command: 'analyticsToggle',
      heading: 'Analytics',
      fieldLabel: 'Analytics:',
      jsonKey: 'analyticsEnabled',
      readEnabled: (data) => data.analyticsDisabled !== true,
    },
    name,
    options,
    deps
  );
}

/**
 * runDeviceBeta reads (`getDeviceStatus.betaFeaturesEnabled`) or toggles
 * (`betaFeaturesToggle`, owner tier) beta features on an FF1.
 */
export function runDeviceBeta(
  name: string | undefined,
  options: ToggleFeatureOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  return runBooleanFeatureToggle(
    {
      command: 'betaFeaturesToggle',
      heading: 'Beta features',
      fieldLabel: 'Beta features:',
      jsonKey: 'betaFeaturesEnabled',
      readEnabled: (data) => data.betaFeaturesEnabled === true,
    },
    name,
    options,
    deps
  );
}

/**
 * runDeviceGamepad reads (`getArtworkPermissions`) or sets
 * (`setArtworkPermissions`) whether web works on an FF1 can read gamepads.
 * Both are owner tier.
 *
 * FF OS releases without these commands refuse them in wording that depends on
 * the release, so every refusal by the FF1 names an FF OS update as a cause. A
 * reply counts only when it reports the setting or `ok: true`.
 */
export function runDeviceGamepad(
  name: string | undefined,
  options: ToggleFeatureOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  return runBooleanFeatureToggle(
    {
      command: 'setArtworkPermissions',
      ownerReadCommand: 'getArtworkPermissions',
      writeRequest: (enabled) => ({ gamepad: enabled }),
      confirmsWrite: (data) => data.ok === true,
      refusalHint: 'If this FF1 runs an FF OS release without gamepad support, update FF OS.',
      heading: 'Gamepad access',
      fieldLabel: 'Gamepad access:',
      jsonKey: 'gamepadEnabled',
      readEnabled: (data) => {
        const gamepad = (data.artworkPermissions as { gamepad?: unknown } | undefined)?.gamepad;
        return typeof gamepad === 'boolean' ? gamepad : null;
      },
    },
    name,
    options,
    deps
  );
}
