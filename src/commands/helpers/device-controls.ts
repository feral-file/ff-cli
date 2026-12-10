/**
 * Command actions for Slice 2 FF1 controller-tier device controls:
 * `device rotate`, `device volume`, `device panel`, `device settings`,
 * `device duration`, and `device reboot`.
 *
 * Every command uses the shared `runDeviceCommand` runner (LAN-first with
 * automatic relayer fallback) and follows the rule: 1 command = 1 RPC, no
 * positional values, and `--json` emits clean stdout JSON.
 */

import chalk from 'chalk';
import { RelaySession } from '../../utilities/control/relay-session';
import { type DeviceCommandDeps, runDeviceCommand } from '../../utilities/device-command';
import { CommandFailure } from './device-control';
import { formatRouteTag, throwOnFailure, withJsonSafeNotices } from './device-settings';

export const FRAMING_MODES = ['artwork', 'fit', 'fill'] as const;
export type FramingMode = (typeof FRAMING_MODES)[number];

export const SCALING_MODES = ['fit', 'fill', 'stretch', 'auto'] as const;
export type ScalingMode = (typeof SCALING_MODES)[number];

export const TOMBSTONE_MODES = ['timed', 'on', 'off'] as const;
export type TombstoneMode = (typeof TOMBSTONE_MODES)[number];

export const PANEL_MUTE_MODES = ['on', 'off'] as const;
export type PanelMuteMode = (typeof PANEL_MUTE_MODES)[number];

export const PANEL_POWER_MODES = ['on', 'standby', 'off'] as const;
export type PanelPowerMode = (typeof PANEL_POWER_MODES)[number];

export interface RotateOptions {
  counterclockwise?: boolean;
  json?: boolean;
}

export interface VolumeOptions {
  set?: string;
  mute?: boolean;
  unmute?: boolean;
  json?: boolean;
}

export interface PanelOptions {
  brightness?: string;
  contrast?: string;
  volume?: string;
  mute?: string;
  power?: string;
  json?: boolean;
}

export interface DisplaySettingsOptions {
  framing?: string;
  scaling?: string;
  tombstone?: string;
  json?: boolean;
}

export interface DurationOptions {
  set?: string;
  json?: boolean;
}

export interface RebootOptions {
  json?: boolean;
}

export interface AutoUpdateOptions {
  on?: boolean;
  off?: boolean;
  json?: boolean;
}

/**
 * parsePercent validates an integer percentage `0..100` (rejecting decimals,
 * trailing units, or out-of-range values).
 *
 * @param raw - User-supplied string
 * @param label - Field name for error messages
 * @returns Integer 0..100
 */
export function parsePercent(raw: string, label: string): number {
  const trimmed = raw.trim();
  if (!/^\d{1,3}$/.test(trimmed)) {
    throw new CommandFailure(`Invalid ${label} "${raw}"`, 'Provide a whole number from 0 to 100.');
  }
  const value = Number(trimmed);
  if (value > 100) {
    throw new CommandFailure(`Invalid ${label} "${raw}"`, 'Value must be between 0 and 100.');
  }
  return value;
}

/**
 * parseEnum validates a case-insensitive enum flag value.
 */
export function parseEnum<T extends string>(raw: string, allowed: readonly T[], label: string): T {
  const normalized = raw.trim().toLowerCase();
  const match = allowed.find((v) => v === normalized);
  if (!match) {
    throw new CommandFailure(`Invalid ${label} "${raw}"`, `Valid values: ${allowed.join(', ')}.`);
  }
  return match;
}

/**
 * parseDurationSetting parses `--set <seconds|auto>` for `updateDefaultDuration`.
 * Returns `null` for `auto` (clears the device override) or a positive number.
 */
export function parseDurationSetting(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'auto') {
    return null;
  }
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    throw new CommandFailure(
      `Invalid duration "${raw}"`,
      'Pass a positive number of seconds (for example 60) or "auto".'
    );
  }
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new CommandFailure(
      `Invalid duration "${raw}"`,
      'Duration must be a positive number of seconds, or "auto".'
    );
  }
  return seconds;
}

/**
 * runDeviceRotate advances screen orientation by one 90-degree step
 * (`rotate` with explicit `{ clockwise: boolean }`).
 */
export async function runDeviceRotate(
  name: string | undefined,
  options: RotateOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  const clockwise = !options.counterclockwise;
  const result = await runDeviceCommand(
    {
      deviceName: name,
      command: 'rotate',
      request: { clockwise },
      relayerFallback: true,
    },
    withJsonSafeNotices(deps, options.json)
  );
  throwOnFailure(result);

  const orientation =
    typeof result.data.orientation === 'string' && result.data.orientation
      ? result.data.orientation
      : null;

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          device: result.deviceName,
          deviceId: result.device.id ?? null,
          transport: result.transport,
          clockwise,
          orientation,
        },
        null,
        2
      )
    );
    return;
  }

  const direction = clockwise ? 'clockwise' : 'counterclockwise';
  const target = orientation ? ` → ${orientation}` : '';
  console.log(
    chalk.green(
      `\n✓ Rotated ${result.deviceName} ${direction}${target}` +
        chalk.dim(` (via ${formatRouteTag(result.transport)})`)
    )
  );
  console.log();
}

/**
 * runDeviceVolume reads or updates system volume (`setVolume`) and mute state
 * (`toggleMute`, converged via `getDeviceStatus.isMuted`).
 *
 * Note: FF1 maps 1–100 onto 25–100 with integer math, so read-back can differ
 * by 1%; the CLI does not assert exact read-back equality after `setVolume`.
 */
export async function runDeviceVolume(
  name: string | undefined,
  options: VolumeOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  if (options.mute && options.unmute) {
    throw new CommandFailure('Pass either --mute or --unmute, not both.');
  }

  const percent = options.set !== undefined ? parsePercent(options.set, 'volume') : undefined;
  const desiredMute = options.mute ? true : options.unmute ? false : undefined;
  const isMutation = percent !== undefined || desiredMute !== undefined;

  const ownsSession = !deps.relaySession;
  const relaySession = deps.relaySession ?? new RelaySession();
  const sessionDeps: DeviceCommandDeps = {
    ...withJsonSafeNotices(deps, options.json),
    relaySession,
  };

  try {
    if (!isMutation) {
      const status = await runDeviceCommand(
        {
          deviceName: name,
          command: 'getDeviceStatus',
          request: {},
          relayerFallback: true,
          retry: true,
        },
        sessionDeps
      );
      throwOnFailure(status);

      const volume = typeof status.data.volume === 'number' ? status.data.volume : null;
      const isMuted = typeof status.data.isMuted === 'boolean' ? status.data.isMuted : null;
      if (volume === null && isMuted === null) {
        throw new CommandFailure(
          `Device "${status.deviceName}" did not report audio state`,
          'Check that the FF1 audio stack is available.'
        );
      }

      if (options.json) {
        console.log(
          JSON.stringify(
            {
              device: status.deviceName,
              deviceId: status.device.id ?? null,
              transport: status.transport,
              volume,
              isMuted,
            },
            null,
            2
          )
        );
        return;
      }

      console.log(
        chalk.blue(
          `\nVolume — ${status.deviceName}` +
            chalk.dim(` (via ${formatRouteTag(status.transport)})`)
        )
      );
      if (volume !== null) {
        console.log(`  Volume:  ${volume}%`);
      }
      if (isMuted !== null) {
        console.log(`  Muted:   ${isMuted ? chalk.yellow('Yes') : chalk.green('No')}`);
      }
      console.log();
      return;
    }

    let resolvedDevice;
    let resolvedName = name ?? 'default';
    let lastTransport: 'lan' | 'relayer' = 'lan';

    if (percent !== undefined) {
      const setRes = await runDeviceCommand(
        {
          deviceName: name,
          command: 'setVolume',
          request: { percent },
          relayerFallback: true,
        },
        sessionDeps
      );
      throwOnFailure(setRes);
      resolvedDevice = setRes.device;
      resolvedName = setRes.deviceName;
      lastTransport = setRes.transport;
    }

    let muteToggled = false;
    if (desiredMute !== undefined) {
      const wrapPartialError = (err: unknown): never => {
        if (percent !== undefined && err instanceof CommandFailure) {
          const note = `Volume was already set to ${percent}%.`;
          throw new CommandFailure(err.message, err.details ? `${err.details} ${note}` : note);
        }
        throw err;
      };
      try {
        // Wire only exposes `toggleMute`; read `isMuted` first so `--mute` and
        // `--unmute` converge cleanly instead of blindly flipping state.
        const status = await runDeviceCommand(
          {
            device: resolvedDevice,
            deviceName: resolvedDevice ? undefined : name,
            command: 'getDeviceStatus',
            request: {},
            relayerFallback: true,
            retry: true,
          },
          sessionDeps
        );
        throwOnFailure(status);
        resolvedDevice = status.device;
        resolvedName = status.deviceName;
        lastTransport = status.transport;

        if (typeof status.data.isMuted !== 'boolean') {
          throw new CommandFailure(
            `Device "${status.deviceName}" did not report mute state`,
            'Refusing to toggle mute without knowing the current state.'
          );
        }

        if (status.data.isMuted !== desiredMute) {
          const toggleRes = await runDeviceCommand(
            {
              device: resolvedDevice,
              command: 'toggleMute',
              request: {},
              relayerFallback: true,
            },
            sessionDeps
          );
          throwOnFailure(toggleRes);
          lastTransport = toggleRes.transport;
          muteToggled = true;
        }
      } catch (err) {
        wrapPartialError(err);
      }
    }

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            device: resolvedName,
            deviceId: resolvedDevice?.id ?? null,
            transport: lastTransport,
            ...(percent !== undefined ? { volume: percent } : {}),
            ...(desiredMute !== undefined ? { isMuted: desiredMute, muteToggled } : {}),
          },
          null,
          2
        )
      );
      return;
    }

    const parts: string[] = [];
    if (percent !== undefined) {
      parts.push(`volume set to ${percent}%`);
    }
    if (desiredMute !== undefined) {
      parts.push(
        desiredMute
          ? muteToggled
            ? 'muted'
            : 'already muted'
          : muteToggled
            ? 'unmuted'
            : 'already unmuted'
      );
    }
    console.log(
      chalk.green(
        `\n✓ ${resolvedName}: ${parts.join(', ')}` +
          chalk.dim(` (via ${formatRouteTag(lastTransport)})`)
      )
    );
    console.log();
  } finally {
    if (ownsSession) {
      relaySession.close();
    }
  }
}

interface ParsedPanelAction {
  action: 'brightness' | 'contrast' | 'volume' | 'mute' | 'power';
  value: number | string;
}

/**
 * parsePanelAction validates that at most one DDC panel mutation flag was
 * supplied (matching `ddcPanelControl`'s single `{action, value}` RPC).
 */
export function parsePanelAction(options: PanelOptions): ParsedPanelAction | null {
  const chosen: ParsedPanelAction[] = [];
  if (options.brightness !== undefined) {
    chosen.push({ action: 'brightness', value: parsePercent(options.brightness, 'brightness') });
  }
  if (options.contrast !== undefined) {
    chosen.push({ action: 'contrast', value: parsePercent(options.contrast, 'contrast') });
  }
  if (options.volume !== undefined) {
    chosen.push({ action: 'volume', value: parsePercent(options.volume, 'panel volume') });
  }
  if (options.mute !== undefined) {
    chosen.push({
      action: 'mute',
      value: parseEnum(options.mute, PANEL_MUTE_MODES, 'panel mute'),
    });
  }
  if (options.power !== undefined) {
    chosen.push({
      action: 'power',
      value: parseEnum(options.power, PANEL_POWER_MODES, 'panel power'),
    });
  }
  if (chosen.length > 1) {
    throw new CommandFailure(
      'Pass only one panel setting per command (--brightness, --contrast, --volume, --mute, or --power).',
      'Each DDC panel change is a separate monitor command.'
    );
  }
  return chosen[0] ?? null;
}

/**
 * runDevicePanel reads attached monitor DDC/CI status (`ddcPanelStatus`) or
 * applies a single DDC panel control (`ddcPanelControl`).
 */
export async function runDevicePanel(
  name: string | undefined,
  options: PanelOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  const action = parsePanelAction(options);
  const safeDeps = withJsonSafeNotices(deps, options.json);

  if (!action) {
    const result = await runDeviceCommand(
      {
        deviceName: name,
        command: 'ddcPanelStatus',
        request: {},
        relayerFallback: true,
        retry: true,
      },
      safeDeps
    );
    throwOnFailure(result);

    const data = result.data;
    const brightness = typeof data.brightness === 'number' ? data.brightness : null;
    const contrast = typeof data.contrast === 'number' ? data.contrast : null;
    const volume = typeof data.volume === 'number' ? data.volume : null;
    const mute = typeof data.mute === 'string' ? data.mute : null;
    const power = typeof data.power === 'string' ? data.power : null;
    const monitor = typeof data.monitor === 'string' ? data.monitor : null;
    const errors =
      data.errors && typeof data.errors === 'object' && !Array.isArray(data.errors)
        ? (data.errors as Record<string, string>)
        : undefined;

    const hasAnyValue =
      brightness !== null ||
      contrast !== null ||
      volume !== null ||
      mute !== null ||
      power !== null ||
      monitor !== null;

    if (!hasAnyValue && errors && Object.keys(errors).length > 0) {
      const detail = Object.entries(errors)
        .map(([k, v]) => `${k}: ${v}`)
        .join('; ');
      throw new CommandFailure(`DDC panel status unavailable on ${result.deviceName}`, detail);
    }

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            device: result.deviceName,
            deviceId: result.device.id ?? null,
            transport: result.transport,
            panel: {
              ...(monitor !== null ? { monitor } : {}),
              ...(brightness !== null ? { brightness } : {}),
              ...(contrast !== null ? { contrast } : {}),
              ...(volume !== null ? { volume } : {}),
              ...(mute !== null ? { mute } : {}),
              ...(power !== null ? { power } : {}),
              ...(errors && Object.keys(errors).length > 0 ? { errors } : {}),
            },
          },
          null,
          2
        )
      );
      return;
    }

    console.log(
      chalk.blue(
        `\nPanel (DDC) — ${result.deviceName}` +
          chalk.dim(` (via ${formatRouteTag(result.transport)})`)
      )
    );
    if (monitor !== null) {
      console.log(`  Monitor:     ${monitor}`);
    }
    if (brightness !== null) {
      console.log(`  Brightness:  ${brightness}%`);
    }
    if (contrast !== null) {
      console.log(`  Contrast:    ${contrast}%`);
    }
    if (volume !== null) {
      console.log(`  Speaker:     ${volume}%`);
    }
    if (mute !== null) {
      console.log(`  Mute:        ${mute}`);
    }
    if (power !== null) {
      console.log(`  Power:       ${power}`);
    }
    if (errors && Object.keys(errors).length > 0) {
      for (const [field, msg] of Object.entries(errors)) {
        console.log(`  ${field}: ${chalk.dim(`unavailable (${msg})`)}`);
      }
    }
    console.log();
    return;
  }

  const result = await runDeviceCommand(
    {
      deviceName: name,
      command: 'ddcPanelControl',
      request: { action: action.action, value: action.value },
      relayerFallback: true,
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
          action: action.action,
          value: action.value,
        },
        null,
        2
      )
    );
    return;
  }

  const displayVal = typeof action.value === 'number' ? `${action.value}%` : action.value;
  console.log(
    chalk.green(
      `\n✓ Set panel ${action.action} to ${displayVal} on ${result.deviceName}` +
        chalk.dim(` (via ${formatRouteTag(result.transport)})`)
    )
  );
  console.log();
}

function readDeviceSettingsBlock(
  playerStatus: Record<string, unknown>
): Record<string, unknown> | null {
  const ds = playerStatus.deviceSettings;
  if (ds && typeof ds === 'object' && !Array.isArray(ds)) {
    return ds as Record<string, unknown>;
  }
  return null;
}

/**
 * runDeviceSettings reads or updates saved display preferences (`framing`,
 * `scaling`, `tombstone`) via `checkStatus` and `updateDisplaySettings`
 * (`isSaved: true`).
 */
export async function runDeviceSettings(
  name: string | undefined,
  options: DisplaySettingsOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  const framing =
    options.framing !== undefined
      ? parseEnum(options.framing, FRAMING_MODES, 'framing')
      : undefined;
  const scaling =
    options.scaling !== undefined
      ? parseEnum(options.scaling, SCALING_MODES, 'scaling')
      : undefined;
  const tombstone =
    options.tombstone !== undefined
      ? parseEnum(options.tombstone, TOMBSTONE_MODES, 'tombstone')
      : undefined;

  const isMutation = framing !== undefined || scaling !== undefined || tombstone !== undefined;
  const safeDeps = withJsonSafeNotices(deps, options.json);

  if (!isMutation) {
    const result = await runDeviceCommand(
      {
        deviceName: name,
        command: 'checkStatus',
        request: {},
        relayerFallback: true,
        retry: true,
      },
      safeDeps
    );
    throwOnFailure(result);

    const ds = readDeviceSettingsBlock(result.data);
    if (!ds) {
      throw new CommandFailure(
        `Device "${result.deviceName}" did not report display settings`,
        'Check that the FF1 player is running.'
      );
    }

    // `checkStatus.deviceSettings` reports saved `framing` and `tombstone`,
    // whereas `deviceSettings.scaling` is the effective scaling of the
    // currently presented work (the saved fallback scaling is not exposed).
    const saved = {
      framing: typeof ds.framing === 'string' ? ds.framing : null,
      tombstone: typeof ds.tombstone === 'string' ? ds.tombstone : null,
    };
    const effectiveScaling = typeof ds.scaling === 'string' ? ds.scaling : null;

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            device: result.deviceName,
            deviceId: result.device.id ?? null,
            transport: result.transport,
            settings: saved,
            effectiveScaling,
          },
          null,
          2
        )
      );
      return;
    }

    console.log(
      chalk.blue(
        `\nDisplay Settings — ${result.deviceName}` +
          chalk.dim(` (via ${formatRouteTag(result.transport)})`)
      )
    );
    if (saved.framing !== null) {
      console.log(`  Framing:            ${saved.framing}`);
    }
    if (saved.tombstone !== null) {
      console.log(`  Tombstone:          ${saved.tombstone}`);
    }
    if (effectiveScaling !== null) {
      console.log(`  Effective scaling:  ${effectiveScaling} ${chalk.dim('(current work)')}`);
    }
    console.log(chalk.dim('  Saved fallback scaling is not reported by FF OS status.'));
    console.log();
    return;
  }

  const req: Record<string, unknown> = { isSaved: true };
  if (framing !== undefined) {
    req.framing = framing;
  }
  if (scaling !== undefined) {
    req.scaling = scaling;
  }
  if (tombstone !== undefined) {
    req.tombstone = tombstone;
  }

  const result = await runDeviceCommand(
    {
      deviceName: name,
      command: 'updateDisplaySettings',
      request: req,
      relayerFallback: true,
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
          settings: {
            ...(framing !== undefined ? { framing } : {}),
            ...(scaling !== undefined ? { scaling } : {}),
            ...(tombstone !== undefined ? { tombstone } : {}),
          },
        },
        null,
        2
      )
    );
    return;
  }

  const changes = [
    framing !== undefined ? `framing=${framing}` : null,
    scaling !== undefined ? `scaling=${scaling}` : null,
    tombstone !== undefined ? `tombstone=${tombstone}` : null,
  ].filter(Boolean);
  console.log(
    chalk.green(
      `\n✓ Updated display settings on ${result.deviceName} (${changes.join(', ')})` +
        chalk.dim(` (via ${formatRouteTag(result.transport)})`)
    )
  );
  console.log();
}

/**
 * runDeviceDuration reads or sets the FF1's default item duration override
 * (`updateDefaultDuration` with `{ durationSeconds: number | null }`).
 */
export async function runDeviceDuration(
  name: string | undefined,
  options: DurationOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  const safeDeps = withJsonSafeNotices(deps, options.json);

  if (options.set === undefined) {
    const result = await runDeviceCommand(
      {
        deviceName: name,
        command: 'checkStatus',
        request: {},
        relayerFallback: true,
        retry: true,
      },
      safeDeps
    );
    throwOnFailure(result);

    const ds = readDeviceSettingsBlock(result.data);
    if (!ds) {
      throw new CommandFailure(
        `Device "${result.deviceName}" did not report duration settings`,
        'Check that the FF1 player is running.'
      );
    }

    const rawDuration = typeof ds.defaultDuration === 'number' ? ds.defaultDuration : null;

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            device: result.deviceName,
            deviceId: result.device.id ?? null,
            transport: result.transport,
            durationSeconds: rawDuration,
          },
          null,
          2
        )
      );
      return;
    }

    console.log(
      chalk.blue(
        `\nDefault Duration — ${result.deviceName}` +
          chalk.dim(` (via ${formatRouteTag(result.transport)})`)
      )
    );
    console.log(
      `  Duration:  ${rawDuration !== null ? `${rawDuration}s` : 'auto (follow playlist)'}`
    );
    console.log();
    return;
  }

  const durationSeconds = parseDurationSetting(options.set);
  const result = await runDeviceCommand(
    {
      deviceName: name,
      command: 'updateDefaultDuration',
      request: { durationSeconds },
      relayerFallback: true,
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
          durationSeconds,
        },
        null,
        2
      )
    );
    return;
  }

  const label = durationSeconds !== null ? `${durationSeconds}s` : 'auto (follow playlist)';
  console.log(
    chalk.green(
      `\n✓ Set default duration to ${label} on ${result.deviceName}` +
        chalk.dim(` (via ${formatRouteTag(result.transport)})`)
    )
  );
  console.log();
}

/**
 * runDeviceReboot sends `reboot` to a configured FF1 (`ff-cli device reboot [name]`).
 */
export async function runDeviceReboot(
  name: string | undefined,
  options: RebootOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  const result = await runDeviceCommand(
    {
      deviceName: name,
      command: 'reboot',
      request: {},
      relayerFallback: true,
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
          rebootRequested: true,
        },
        null,
        2
      )
    );
    return;
  }

  console.log(
    chalk.green(
      `\n✓ Reboot requested on ${result.deviceName}` +
        chalk.dim(` (via ${formatRouteTag(result.transport)})`)
    )
  );
  console.log();
}

/**
 * runDeviceAutoUpdate reads (`getAutoUpdate`) or updates (`setAutoUpdate`,
 * owner only) whether the FF1 installs scheduled OS updates automatically.
 *
 * Manual updates triggered by the owner still work when automatic updates are
 * turned off. The firmware persists this setting under `/home/feralfile/.state`
 * so full-image OTAs keep the owner's choice and factory reset restores the
 * default (`true`).
 *
 * @param name - Configured device name (default device when omitted)
 * @param options - Command flags (`--on`, `--off`, `--json`)
 * @param deps - Injectable transport/test dependencies
 */
export async function runDeviceAutoUpdate(
  name: string | undefined,
  options: AutoUpdateOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  if (options.on && options.off) {
    throw new CommandFailure('Pass either --on or --off, not both.');
  }

  const desired = options.on ? true : options.off ? false : undefined;
  const safeDeps = withJsonSafeNotices(deps, options.json);

  if (desired === undefined) {
    const result = await runDeviceCommand(
      {
        deviceName: name,
        command: 'getAutoUpdate',
        request: {},
        relayerFallback: true,
        retry: true,
      },
      safeDeps
    );
    throwOnFailure(result);

    const autoUpdate = typeof result.data.autoUpdate === 'boolean' ? result.data.autoUpdate : null;
    if (autoUpdate === null) {
      throw new CommandFailure(
        `Device "${result.deviceName}" did not report automatic update state`,
        'Update the FF1 firmware to a release that supports the automatic updates setting.'
      );
    }

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            device: result.deviceName,
            deviceId: result.device.id ?? null,
            transport: result.transport,
            autoUpdate,
          },
          null,
          2
        )
      );
      return;
    }

    console.log(
      chalk.blue(
        `\nAutomatic Updates — ${result.deviceName}` +
          chalk.dim(` (via ${formatRouteTag(result.transport)})`)
      )
    );
    console.log(`  Automatic updates:  ${autoUpdate ? chalk.green('On') : chalk.yellow('Off')}`);
    console.log();
    return;
  }

  const result = await runDeviceCommand(
    {
      deviceName: name,
      command: 'setAutoUpdate',
      request: { autoUpdate: desired },
      relayerFallback: true,
    },
    safeDeps
  );
  throwOnFailure(result);

  const confirmed = typeof result.data.autoUpdate === 'boolean' ? result.data.autoUpdate : desired;

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          device: result.deviceName,
          deviceId: result.device.id ?? null,
          transport: result.transport,
          autoUpdate: confirmed,
        },
        null,
        2
      )
    );
    return;
  }

  const stateLabel = confirmed ? 'on' : 'off';
  console.log(
    chalk.green(
      `\n✓ Automatic updates turned ${stateLabel} on ${result.deviceName}` +
        chalk.dim(` (via ${formatRouteTag(result.transport)})`)
    )
  );
  console.log();
}
