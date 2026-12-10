/**
 * Command actions for FF1 device status, sleep/wake/schedule, and synced rename.
 *
 * Uses the shared `runDeviceCommand` runner so every command works over LAN
 * first with automatic relayer fallback (both secure `ff1-control-v1` and
 * legacy topic fallback), and shares one `RelaySession` across multi-request
 * flows (`device status` and partial `device schedule` updates).
 */

import chalk from 'chalk';
import { promises as fs } from 'node:fs';
import { RelaySession } from '../../utilities/control/relay-session';
import {
  type DeviceCommandDeps,
  type DeviceCommandResult,
  runDeviceCommand,
} from '../../utilities/device-command';
import { findConfiguredDeviceIndex } from '../../utilities/device-lookup';
import { renameDevice } from '../../utilities/device-rename';
import { readConfigFile, resolveExistingConfigPath } from './config-files';
import { CommandFailure } from './device-control';

/** Canonical weekday tokens matching `feral-controld/sleepschedule`. */
export const SCHEDULE_DAY_TOKENS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type ScheduleDayToken = (typeof SCHEDULE_DAY_TOKENS)[number];

/** Maximum on-device name length in Unicode code points (`devicename.MaxLength`). */
export const MAX_DEVICE_NAME_LENGTH = 32;

// Matches `feral-controld/devicename` (`controlCharacters` and `formattingCharacters`)
// so pre-RPC validation agrees with what the FF1 stores.
const DEVICE_NAME_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
const DEVICE_NAME_FORMATTING_CHARS =
  /[\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\u2028\u2029\ufeff]/g;

/**
 * sanitizeDeviceName mirrors `feral-controld/devicename.Sanitize`: replaces
 * control characters with spaces, strips invisible/bidi formatting characters,
 * collapses whitespace, and hard-truncates to 32 Unicode code points.
 *
 * @param raw - Caller-supplied device name
 * @returns Sanitized name matching what the FF1 stores (may be empty)
 */
export function sanitizeDeviceName(raw: string): string {
  // Go RE2's `\s` is ASCII-only (`[\t\n\f\r ]`), while `strings.TrimSpace`
  // trims Unicode whitespace at the ends. Mirror both so pre-RPC validation
  // matches `feral-controld/devicename.Sanitize`.
  const cleaned = raw
    .replace(DEVICE_NAME_CONTROL_CHARS, ' ')
    .replace(DEVICE_NAME_FORMATTING_CHARS, '')
    .replace(/[\t\n\f\r ]+/g, ' ')
    .trim();
  const runes = Array.from(cleaned);
  if (runes.length <= MAX_DEVICE_NAME_LENGTH) {
    return cleaned;
  }
  return runes.slice(0, MAX_DEVICE_NAME_LENGTH).join('').replace(/ +$/, '');
}

const DAY_LABELS: Record<ScheduleDayToken, string> = {
  sun: 'Sun',
  mon: 'Mon',
  tue: 'Tue',
  wed: 'Wed',
  thu: 'Thu',
  fri: 'Fri',
  sat: 'Sat',
};

const DAY_ALIASES: Record<string, readonly ScheduleDayToken[]> = {
  all: SCHEDULE_DAY_TOKENS,
  everyday: SCHEDULE_DAY_TOKENS,
  daily: SCHEDULE_DAY_TOKENS,
  weekdays: ['mon', 'tue', 'wed', 'thu', 'fri'],
  weekends: ['sun', 'sat'],
};

/** Wire shape of `sleepSchedule` in `getDeviceStatus`, `sleepNow`, `wakeNow`, `setSleepSchedule`. */
export interface SleepScheduleStatus {
  enabled: boolean;
  sleepTime?: string;
  wakeTime?: string;
  days?: string[];
  currentState?: string;
  overrideState?: string | null;
  overrideUntil?: string | null;
  nextTransitionAt?: string | null;
}

export interface SleepToggleOptions {
  json?: boolean;
}

export interface ScheduleCommandOptions {
  enable?: boolean;
  disable?: boolean;
  sleep?: string;
  wake?: string;
  days?: string;
  json?: boolean;
}

export interface DeviceStatusOptions {
  json?: boolean;
}

export interface DeviceRenameOptions {
  clear?: boolean;
  json?: boolean;
  /** Config path override (tests). */
  configPath?: string;
}

/**
 * parseClockTime validates and normalizes a 24-hour `HH:MM` clock string.
 *
 * @param raw - User-supplied clock string (e.g. `22:00` or `7:30`)
 * @returns Zero-padded `HH:MM`
 * @throws {CommandFailure} When the string is not a valid 24-hour time
 */
export function parseClockTime(raw: string): string {
  const trimmed = raw.trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (!match) {
    throw new CommandFailure(
      `Invalid time "${raw}"`,
      'Use 24-hour HH:MM format (for example 22:00 or 07:30).'
    );
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new CommandFailure(
      `Invalid time "${raw}"`,
      'Hour must be 00–23 and minute must be 00–59.'
    );
  }
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * parseScheduleDays validates and canonicalizes a comma-separated weekday list
 * (or alias: `all`, `everyday`, `daily`, `weekdays`, `weekends`) into unique
 * Sun..Sat tokens matching `feral-controld/sleepschedule`.
 *
 * @param raw - User-supplied days specification
 * @returns Canonical sorted weekday token array (1..7 items)
 * @throws {CommandFailure} When empty or containing unknown day names
 */
export function parseScheduleDays(raw: string): ScheduleDayToken[] {
  const parts = raw
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length > 0);
  if (parts.length === 0) {
    throw new CommandFailure(
      'Active days cannot be empty',
      'Pass comma-separated days (sun,mon,tue,wed,thu,fri,sat) or all, weekdays, weekends.'
    );
  }

  const selected = new Set<ScheduleDayToken>();
  for (const token of parts) {
    const alias = DAY_ALIASES[token];
    if (alias) {
      for (const day of alias) {
        selected.add(day);
      }
      continue;
    }
    if ((SCHEDULE_DAY_TOKENS as readonly string[]).includes(token)) {
      selected.add(token as ScheduleDayToken);
      continue;
    }
    throw new CommandFailure(
      `Invalid day "${token}"`,
      'Use sun, mon, tue, wed, thu, fri, sat (comma-separated), or all, weekdays, weekends.'
    );
  }

  return SCHEDULE_DAY_TOKENS.filter((day) => selected.has(day));
}

/**
 * formatScheduleDays turns a wire `days` array (where absent/empty or all 7
 * days means every day) into a readable label.
 *
 * @param days - Optional wire weekday list
 * @returns Human-readable days label
 */
export function formatScheduleDays(days?: string[]): string {
  if (!days || days.length === 0 || days.length === SCHEDULE_DAY_TOKENS.length) {
    return 'Every day';
  }
  const normalized = SCHEDULE_DAY_TOKENS.filter((d) => days.some((raw) => raw.toLowerCase() === d));
  if (normalized.length === 0 || normalized.length === SCHEDULE_DAY_TOKENS.length) {
    return 'Every day';
  }
  if (normalized.length === 5 && normalized.join(',') === 'mon,tue,wed,thu,fri') {
    return 'Weekdays (Mon–Fri)';
  }
  if (normalized.length === 2 && normalized.join(',') === 'sun,sat') {
    return 'Weekends (Sat, Sun)';
  }
  return normalized.map((d) => DAY_LABELS[d]).join(', ');
}

/**
 * extractSleepSchedule reads a `sleepSchedule` status object from a device
 * reply (`getDeviceStatus`, `sleepNow`, `wakeNow`, `setSleepSchedule`).
 *
 * @param data - Unwrapped device command payload
 * @returns Parsed SleepScheduleStatus, or null when absent
 */
export function extractSleepSchedule(data: Record<string, unknown>): SleepScheduleStatus | null {
  const raw = data.sleepSchedule;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  return {
    enabled: Boolean(record.enabled),
    sleepTime: typeof record.sleepTime === 'string' ? record.sleepTime : undefined,
    wakeTime: typeof record.wakeTime === 'string' ? record.wakeTime : undefined,
    days: Array.isArray(record.days)
      ? record.days.filter((d): d is string => typeof d === 'string')
      : undefined,
    currentState: typeof record.currentState === 'string' ? record.currentState : undefined,
    overrideState: typeof record.overrideState === 'string' ? record.overrideState : null,
    overrideUntil: typeof record.overrideUntil === 'string' ? record.overrideUntil : null,
    nextTransitionAt: typeof record.nextTransitionAt === 'string' ? record.nextTransitionAt : null,
  };
}

function throwOnFailure(
  result: DeviceCommandResult
): asserts result is Extract<DeviceCommandResult, { success: true }> {
  if (result.success === false) {
    throw new CommandFailure(result.error, result.details);
  }
}

function formatStateBadge(state?: string): string {
  if (state === 'sleeping') {
    return chalk.yellow('Sleeping');
  }
  if (state === 'awake') {
    return chalk.green('Awake');
  }
  return state ? state : chalk.dim('Unknown');
}

function formatRouteTag(transport: 'lan' | 'relayer'): string {
  return transport === 'relayer' ? 'relayer' : 'LAN';
}

/**
 * withJsonSafeNotices routes transport notices to stderr when `--json` is
 * requested so relayer fallback notices never corrupt stdout JSON.
 */
function withJsonSafeNotices(
  deps: DeviceCommandDeps,
  jsonOutput: boolean | undefined
): DeviceCommandDeps {
  if (!jsonOutput || deps.noticeFn) {
    return deps;
  }
  return {
    ...deps,
    noticeFn: (message) => console.error(message),
  };
}

/**
 * formatSleepScheduleLines formats a sleep schedule status block for terminal
 * display.
 *
 * @param schedule - Device sleep schedule status
 * @returns Formatted output lines
 */
export function formatSleepScheduleLines(schedule: SleepScheduleStatus): string[] {
  const lines: string[] = [];
  const stateLabel = formatStateBadge(schedule.currentState);
  const overrideSuffix = schedule.overrideState
    ? schedule.overrideUntil
      ? chalk.dim(` (manual override until ${schedule.overrideUntil})`)
      : chalk.dim(' (manual override)')
    : '';
  lines.push(`  Power state:  ${stateLabel}${overrideSuffix}`);

  const window =
    schedule.sleepTime && schedule.wakeTime
      ? `${schedule.sleepTime} → ${schedule.wakeTime}`
      : 'not set';
  const days = formatScheduleDays(schedule.days);
  if (schedule.enabled) {
    lines.push(`  Schedule:     ${chalk.green('Enabled')} (${window}, ${days})`);
    if (schedule.nextTransitionAt) {
      lines.push(`  Next change:  ${schedule.nextTransitionAt}`);
    }
  } else {
    lines.push(`  Schedule:     ${chalk.dim('Disabled')} (${window}, ${days})`);
  }
  return lines;
}

/**
 * runDeviceSleep sends `sleepNow` to a configured FF1 (`ff-cli device sleep [name]`).
 *
 * @param name - Optional configured device name (defaults to default device)
 * @param options - Command flags (`--json`)
 * @param deps - Transport overrides (tests)
 */
export async function runDeviceSleep(
  name: string | undefined,
  options: SleepToggleOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  const result = await runDeviceCommand(
    {
      deviceName: name,
      command: 'sleepNow',
      request: {},
      relayerFallback: true,
    },
    withJsonSafeNotices(deps, options.json)
  );
  throwOnFailure(result);

  const schedule = extractSleepSchedule(result.data);
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          device: result.deviceName,
          deviceId: result.device.id ?? null,
          transport: result.transport,
          sleepSchedule: schedule,
        },
        null,
        2
      )
    );
    return;
  }

  console.log(
    chalk.green(
      `\n✓ ${result.deviceName} is now sleeping` +
        chalk.dim(` (via ${formatRouteTag(result.transport)})`)
    )
  );
  if (schedule?.overrideUntil) {
    console.log(chalk.dim(`  Scheduled wake at ${schedule.overrideUntil}.`));
  } else if (schedule && !schedule.enabled) {
    console.log(
      chalk.dim(
        '  Sleep schedule is off; it will stay asleep until woken or a playlist is displayed.'
      )
    );
  }
  console.log();
}

/**
 * runDeviceWake sends `wakeNow` to a configured FF1 (`ff-cli device wake [name]`).
 *
 * @param name - Optional configured device name (defaults to default device)
 * @param options - Command flags (`--json`)
 * @param deps - Transport overrides (tests)
 */
export async function runDeviceWake(
  name: string | undefined,
  options: SleepToggleOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  const result = await runDeviceCommand(
    {
      deviceName: name,
      command: 'wakeNow',
      request: {},
      relayerFallback: true,
    },
    withJsonSafeNotices(deps, options.json)
  );
  throwOnFailure(result);

  const schedule = extractSleepSchedule(result.data);
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          device: result.deviceName,
          deviceId: result.device.id ?? null,
          transport: result.transport,
          sleepSchedule: schedule,
        },
        null,
        2
      )
    );
    return;
  }

  console.log(
    chalk.green(
      `\n✓ ${result.deviceName} is now awake` +
        chalk.dim(` (via ${formatRouteTag(result.transport)})`)
    )
  );
  if (schedule?.overrideUntil) {
    console.log(chalk.dim(`  Scheduled sleep at ${schedule.overrideUntil}.`));
  }
  console.log();
}

/**
 * runDeviceSchedule reads or updates a configured FF1's sleep schedule
 * (`ff-cli device schedule [name]`).
 *
 * When partial mutation flags are passed without `--enable` or `--disable`,
 * reads `getDeviceStatus` first on the same relay session so omitting
 * `--enable` never silently turns the schedule off (on the wire, `enabled`
 * is a required bool that defaults to false if absent).
 *
 * @param name - Optional configured device name (defaults to default device)
 * @param options - Schedule flags
 * @param deps - Transport overrides (tests)
 */
export async function runDeviceSchedule(
  name: string | undefined,
  options: ScheduleCommandOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  if (options.enable && options.disable) {
    throw new CommandFailure('Pass either --enable or --disable, not both.');
  }

  const sleepTime = options.sleep !== undefined ? parseClockTime(options.sleep) : undefined;
  const wakeTime = options.wake !== undefined ? parseClockTime(options.wake) : undefined;
  const days = options.days !== undefined ? parseScheduleDays(options.days) : undefined;
  const hasExplicitEnabled = Boolean(options.enable || options.disable);
  const isMutation =
    hasExplicitEnabled || sleepTime !== undefined || wakeTime !== undefined || days !== undefined;

  const ownsSession = !deps.relaySession;
  const relaySession = deps.relaySession ?? new RelaySession();
  const sessionDeps: DeviceCommandDeps = {
    ...withJsonSafeNotices(deps, options.json),
    relaySession,
  };

  try {
    if (!isMutation) {
      const statusResult = await runDeviceCommand(
        {
          deviceName: name,
          command: 'getDeviceStatus',
          request: {},
          relayerFallback: true,
          retry: true,
        },
        sessionDeps
      );
      throwOnFailure(statusResult);
      const schedule = extractSleepSchedule(statusResult.data);
      if (!schedule) {
        throw new CommandFailure(
          `Device "${statusResult.deviceName}" did not report a sleep schedule`,
          'Update FF OS to a release that supports sleep schedules.'
        );
      }

      if (options.json) {
        console.log(
          JSON.stringify(
            {
              device: statusResult.deviceName,
              deviceId: statusResult.device.id ?? null,
              transport: statusResult.transport,
              sleepSchedule: schedule,
            },
            null,
            2
          )
        );
        return;
      }

      console.log(
        chalk.blue(
          `\nSleep Schedule — ${statusResult.deviceName}` +
            chalk.dim(` (via ${formatRouteTag(statusResult.transport)})`)
        )
      );
      for (const line of formatSleepScheduleLines(schedule)) {
        console.log(line);
      }
      console.log();
      return;
    }

    let enabled: boolean;
    if (options.enable) {
      enabled = true;
    } else if (options.disable) {
      enabled = false;
    } else {
      // Preserve current `enabled` flag so partial updates (e.g. `--wake 08:00`)
      // never silently disable the schedule.
      const current = await runDeviceCommand(
        {
          deviceName: name,
          command: 'getDeviceStatus',
          request: {},
          relayerFallback: true,
          retry: true,
        },
        sessionDeps
      );
      throwOnFailure(current);
      const existing = extractSleepSchedule(current.data);
      if (!existing) {
        throw new CommandFailure(
          `Device "${current.deviceName}" did not report a sleep schedule`,
          'Pass --enable or --disable explicitly, or update FF OS to a release that supports sleep schedules.'
        );
      }
      enabled = existing.enabled;
    }

    const req: Record<string, unknown> = { enabled };
    if (sleepTime !== undefined) {
      req.sleepTime = sleepTime;
    }
    if (wakeTime !== undefined) {
      req.wakeTime = wakeTime;
    }
    if (days !== undefined) {
      req.days = days;
    }

    const updated = await runDeviceCommand(
      {
        deviceName: name,
        command: 'setSleepSchedule',
        request: req,
        relayerFallback: true,
      },
      sessionDeps
    );
    throwOnFailure(updated);

    const schedule = extractSleepSchedule(updated.data);
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            device: updated.deviceName,
            deviceId: updated.device.id ?? null,
            transport: updated.transport,
            sleepSchedule: schedule,
          },
          null,
          2
        )
      );
      return;
    }

    console.log(
      chalk.green(
        `\n✓ Updated sleep schedule on ${updated.deviceName}` +
          chalk.dim(` (via ${formatRouteTag(updated.transport)})`)
      )
    );
    if (schedule) {
      for (const line of formatSleepScheduleLines(schedule)) {
        console.log(line);
      }
      if (!schedule.enabled && !options.disable) {
        console.log(chalk.dim('  Schedule is currently disabled; pass --enable to turn it on.'));
      }
    }
    console.log();
  } finally {
    if (ownsSession) {
      relaySession.close();
    }
  }
}

/**
 * summarizePlayback extracts a concise playback summary from a `checkStatus`
 * reply (handling both full playlist and summary status forms).
 */
function summarizePlayback(playerStatus: Record<string, unknown> | null): {
  summary: string;
  details?: string;
} | null {
  if (!playerStatus) {
    return null;
  }
  const castCommand =
    typeof playerStatus.castCommand === 'string' ? playerStatus.castCommand : undefined;
  const isPaused = playerStatus.isPaused === true;
  const index = typeof playerStatus.index === 'number' ? playerStatus.index : undefined;
  const playlist =
    playerStatus.playlist &&
    typeof playerStatus.playlist === 'object' &&
    !Array.isArray(playerStatus.playlist)
      ? (playerStatus.playlist as Record<string, unknown>)
      : undefined;
  const playlistSummary =
    playerStatus.playlistSummary &&
    typeof playerStatus.playlistSummary === 'object' &&
    !Array.isArray(playerStatus.playlistSummary)
      ? (playerStatus.playlistSummary as Record<string, unknown>)
      : undefined;

  const title =
    typeof playlist?.title === 'string' && playlist.title.trim()
      ? playlist.title.trim()
      : typeof playlistSummary?.title === 'string' && playlistSummary.title.trim()
        ? playlistSummary.title.trim()
        : undefined;
  const playbackItems = Array.isArray(playerStatus.items)
    ? (playerStatus.items as Array<Record<string, unknown>>)
    : undefined;
  const playlistItems = Array.isArray(playlist?.items)
    ? (playlist.items as Array<Record<string, unknown>>)
    : undefined;
  const items = playbackItems ?? playlistItems;
  const itemCount =
    typeof playlistSummary?.itemCount === 'number'
      ? playlistSummary.itemCount
      : typeof playerStatus.itemCount === 'number'
        ? playerStatus.itemCount
        : items?.length;

  // FF1 defines `index` against playback order (`playerStatus.items`), which
  // differs from `playlist.items` when shuffled. Prefer `currentItem`, then
  // `playerStatus.items[index]`, and only fall back to `playlist.items[index]`.
  let currentWorkTitle: string | undefined;
  if (playerStatus.currentItem && typeof playerStatus.currentItem === 'object') {
    const item = playerStatus.currentItem as Record<string, unknown>;
    if (typeof item.title === 'string' && item.title.trim()) {
      currentWorkTitle = item.title.trim();
    }
  }
  if (
    !currentWorkTitle &&
    playbackItems &&
    index !== undefined &&
    index >= 0 &&
    index < playbackItems.length
  ) {
    const item = playbackItems[index];
    if (typeof item?.title === 'string' && item.title.trim()) {
      currentWorkTitle = item.title.trim();
    }
  }
  if (
    !currentWorkTitle &&
    playlistItems &&
    index !== undefined &&
    index >= 0 &&
    index < playlistItems.length
  ) {
    const item = playlistItems[index];
    if (typeof item?.title === 'string' && item.title.trim()) {
      currentWorkTitle = item.title.trim();
    }
  }

  const flags: string[] = [];
  if (isPaused) {
    flags.push('paused');
  }
  if (playerStatus.shuffle === true) {
    flags.push('shuffle');
  }
  if (
    typeof playerStatus.loopMode === 'string' &&
    playerStatus.loopMode &&
    playerStatus.loopMode !== 'none'
  ) {
    flags.push(`loop: ${playerStatus.loopMode}`);
  }

  if (!title && !currentWorkTitle && itemCount === undefined) {
    if (castCommand) {
      return { summary: castCommand };
    }
    return null;
  }

  const position =
    index !== undefined && itemCount !== undefined && itemCount > 0
      ? `item ${index + 1}/${itemCount}`
      : itemCount !== undefined
        ? `${itemCount} item${itemCount === 1 ? '' : 's'}`
        : undefined;

  const head = [title ?? 'Active playlist', position].filter(Boolean).join(' — ');
  const suffix = flags.length > 0 ? ` (${flags.join(', ')})` : '';
  return {
    summary: `${head}${suffix}`,
    details: currentWorkTitle ? `Work: ${currentWorkTitle}` : undefined,
  };
}

/**
 * runDeviceStatus reads live device status (`getDeviceStatus`) and playback
 * status (`checkStatus`) from a configured FF1 over LAN or relayer, sharing
 * one relay v2 session (`ff-cli device status [name]` and `ff-cli status <name>`).
 *
 * @param name - Optional configured device name (defaults to default device)
 * @param options - Command flags (`--json`)
 * @param deps - Transport overrides (tests)
 */
export async function runDeviceStatus(
  name: string | undefined,
  options: DeviceStatusOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  const ownsSession = !deps.relaySession;
  const relaySession = deps.relaySession ?? new RelaySession();
  const sessionDeps: DeviceCommandDeps = {
    ...withJsonSafeNotices(deps, options.json),
    relaySession,
  };

  try {
    const deviceResult = await runDeviceCommand(
      {
        deviceName: name,
        command: 'getDeviceStatus',
        request: {},
        relayerFallback: true,
        retry: true,
      },
      sessionDeps
    );
    throwOnFailure(deviceResult);

    // Best-effort playback status on the same session: if the player is
    // restarting or unreachable, device status itself still succeeds.
    const playerResult = await runDeviceCommand(
      {
        device: deviceResult.device,
        command: 'checkStatus',
        request: {},
        relayerFallback: true,
        retry: false,
      },
      sessionDeps
    );

    const deviceStatus = deviceResult.data;
    const playerStatus = playerResult.success ? playerResult.data : null;
    const sleepSchedule = extractSleepSchedule(deviceStatus);

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            device: deviceResult.deviceName,
            deviceId: deviceResult.device.id ?? null,
            host: deviceResult.device.host,
            transport: deviceResult.transport,
            deviceStatus,
            playerStatus,
          },
          null,
          2
        )
      );
      return;
    }

    const reportedName =
      typeof deviceStatus.deviceName === 'string' && deviceStatus.deviceName.trim()
        ? deviceStatus.deviceName.trim()
        : undefined;
    const titleName = reportedName ?? deviceResult.deviceName;
    const aliasNote =
      reportedName && reportedName !== deviceResult.deviceName
        ? ` (local config: ${deviceResult.deviceName})`
        : '';

    console.log(
      chalk.blue(
        `\nFF1 Status — ${titleName}` +
          chalk.dim(`${aliasNote} · via ${formatRouteTag(deviceResult.transport)}`)
      )
    );

    if (deviceResult.device.id) {
      console.log(`  Device ID:    ${deviceResult.device.id}`);
    }

    const installed =
      typeof deviceStatus.installedVersion === 'string' ? deviceStatus.installedVersion : undefined;
    const latest =
      typeof deviceStatus.latestVersion === 'string' ? deviceStatus.latestVersion : undefined;
    if (installed) {
      const updateNote =
        latest && latest !== installed ? chalk.yellow(` (update available: ${latest})`) : '';
      console.log(`  FF OS:        ${installed}${updateNote}`);
    }

    if (sleepSchedule) {
      for (const line of formatSleepScheduleLines(sleepSchedule)) {
        console.log(line);
      }
    }

    const playback = summarizePlayback(playerStatus);
    if (playback) {
      console.log(`  Displaying:   ${playback.summary}`);
      if (playback.details) {
        console.log(`                ${chalk.dim(playback.details)}`);
      }
    } else if (!playerResult.success) {
      console.log(`  Displaying:   ${chalk.dim('unavailable')}`);
    }

    if (typeof deviceStatus.screenRotation === 'string' && deviceStatus.screenRotation) {
      console.log(`  Orientation:  ${deviceStatus.screenRotation}`);
    }

    if (typeof deviceStatus.volume === 'number') {
      const muted = deviceStatus.isMuted === true ? chalk.dim(' (muted)') : '';
      console.log(`  Volume:       ${deviceStatus.volume}%${muted}`);
    }

    if (typeof deviceStatus.connectedWifi === 'string' && deviceStatus.connectedWifi) {
      const lanHost =
        typeof deviceStatus.lanHost === 'string' && deviceStatus.lanHost
          ? chalk.dim(` (${deviceStatus.lanHost})`)
          : '';
      console.log(`  Wi-Fi:        ${deviceStatus.connectedWifi}${lanHost}`);
    }

    const control =
      deviceStatus.control &&
      typeof deviceStatus.control === 'object' &&
      !Array.isArray(deviceStatus.control)
        ? (deviceStatus.control as Record<string, unknown>)
        : undefined;
    if (control && typeof control.lan === 'string') {
      console.log(`  LAN control:  ${control.lan}`);
    }

    console.log();
  } finally {
    if (ownsSession) {
      relaySession.close();
    }
  }
}

/**
 * runDeviceRename syncs a rename (or `--clear`) to the FF1 via `setDeviceName`
 * (owner tier) and updates `config.json`.
 *
 * Local validation (missing device, empty name, conflict with another
 * configured device) runs before any network call so invalid inputs fail fast
 * without mutating the FF1 or `config.json`.
 *
 * @param name - Current configured device name or host
 * @param newName - New device name (omitted when `options.clear` is true)
 * @param options - Optional flags (`--clear`, `--json`) and test config path
 * @param deps - Transport overrides (tests)
 */
export async function runDeviceRename(
  name: string,
  newName: string | undefined,
  options: DeviceRenameOptions = {},
  deps: DeviceCommandDeps = {}
): Promise<void> {
  if (options.clear && newName !== undefined) {
    throw new CommandFailure('Pass either <new-name> or --clear, not both.');
  }
  if (!options.clear && newName === undefined) {
    throw new CommandFailure(
      'Provide a <new-name> or pass --clear.',
      'Example: ff-cli device rename Office "Living Room"  or  ff-cli device rename Office --clear'
    );
  }

  const configPath = options.configPath ?? (await resolveExistingConfigPath());
  if (!configPath) {
    throw new CommandFailure('config.json not found', 'Run: ff-cli setup');
  }

  const config = await readConfigFile(configPath);
  const existingDevices = config.ff1Devices?.devices || [];

  if (existingDevices.length === 0) {
    throw new CommandFailure('No devices configured', 'Run: ff-cli device add');
  }

  const index = findConfiguredDeviceIndex(existingDevices, name);
  if (index === -1) {
    const names = existingDevices.map((d) => d.name || d.host).join(', ');
    throw new CommandFailure(
      `Device "${name}" not found`,
      names ? `Available devices: ${names}` : undefined
    );
  }
  const target = existingDevices[index];

  if (options.clear) {
    const fallbackName = target.id?.trim() ? target.id.trim().toLowerCase() : undefined;
    let plannedClear:
      | { devices: typeof existingDevices; unchanged: boolean; previousName?: string }
      | undefined;

    if (fallbackName) {
      try {
        plannedClear = renameDevice(existingDevices, name, fallbackName);
      } catch (error) {
        const names = existingDevices.map((d) => d.name || d.host).join(', ');
        throw new CommandFailure(
          (error as Error).message,
          names ? `Available devices: ${names}` : undefined
        );
      }
    } else {
      const updated = [...existingDevices];
      const nextEntry = { ...target };
      delete nextEntry.name;
      updated[index] = nextEntry;
      plannedClear = {
        devices: updated,
        unchanged: target.name === undefined,
        previousName: target.name,
      };
    }

    const remote = await runDeviceCommand(
      {
        device: target,
        command: 'setDeviceName',
        request: { name: '' },
        relayerFallback: true,
        requireOwner: true,
      },
      withJsonSafeNotices(deps, options.json)
    );
    throwOnFailure(remote);

    if (!plannedClear.unchanged) {
      config.ff1Devices = { devices: plannedClear.devices };
      await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
    }

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            cleared: true,
            previousName: plannedClear.previousName ?? null,
            deviceName: '',
            localName: fallbackName ?? null,
            deviceId: target.id ?? null,
            transport: remote.transport,
          },
          null,
          2
        )
      );
      return;
    }

    const from = plannedClear.previousName || target.host;
    const handleNote = fallbackName ? ` (local handle: ${fallbackName})` : '';
    console.log(
      chalk.green(
        `\n✓ Cleared device name on ${from}${handleNote}` +
          chalk.dim(` (via ${formatRouteTag(remote.transport)})`)
      )
    );
    console.log();
    return;
  }

  const sanitizedName = sanitizeDeviceName(newName!);
  if (!sanitizedName) {
    throw new CommandFailure(
      'New device name must not be empty',
      'Provide at least one visible character (invisible formatting characters are stripped by FF1).'
    );
  }

  // Validate identifier, non-empty name, and local uniqueness against the
  // FF1-sanitized name before hitting the device.
  let planned;
  try {
    planned = renameDevice(existingDevices, name, sanitizedName);
  } catch (error) {
    const names = existingDevices.map((d) => d.name || d.host).join(', ');
    throw new CommandFailure(
      (error as Error).message,
      names ? `Available devices: ${names}` : undefined
    );
  }

  const remote = await runDeviceCommand(
    {
      device: target,
      command: 'setDeviceName',
      request: { name: sanitizedName },
      relayerFallback: true,
      requireOwner: true,
    },
    withJsonSafeNotices(deps, options.json)
  );
  throwOnFailure(remote);

  // Use the FF1's own sanitized `deviceName` when returned so local config
  // cannot drift from what the device stored (`devicename.Save`). An explicit
  // empty string means the FF1 cleared its name rather than storing ours.
  if (typeof remote.data.deviceName === 'string' && remote.data.deviceName.trim() === '') {
    throw new CommandFailure(
      'The FF1 cleared its device name instead of storing the requested name',
      'Local config.json was not updated. Run `ff-cli device rename` again with a plain visible name.'
    );
  }
  const storedName =
    typeof remote.data.deviceName === 'string' ? remote.data.deviceName.trim() : sanitizedName;

  let finalResult = planned;
  if (storedName !== planned.renamed.name) {
    try {
      finalResult = renameDevice(existingDevices, name, storedName);
    } catch (error) {
      throw new CommandFailure(
        `The FF1 was renamed to "${storedName}", but local config.json could not be updated: ${(error as Error).message}`,
        'Resolve the name conflict in config.json or run `ff-cli device rename` with a distinct name.'
      );
    }
  }

  if (!finalResult.unchanged) {
    config.ff1Devices = { devices: finalResult.devices };
    await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
  }

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          previousName: finalResult.previousName ?? null,
          deviceName: storedName,
          deviceId: target.id ?? null,
          transport: remote.transport,
        },
        null,
        2
      )
    );
    return;
  }

  const from = finalResult.previousName || finalResult.renamed.host;
  if (finalResult.unchanged) {
    console.log(
      chalk.green(
        `\n✓ Synced device name: ${storedName}` +
          chalk.dim(` (via ${formatRouteTag(remote.transport)})`)
      )
    );
  } else {
    console.log(
      chalk.green(
        `\n✓ Renamed device: ${from} → ${storedName}` +
          chalk.dim(` (via ${formatRouteTag(remote.transport)})`)
      )
    );
  }
  console.log();
}
