import { Command } from 'commander';
import chalk from 'chalk';
import { promises as fs } from 'fs';
import { findConfiguredDeviceIndex, findExistingDeviceEntry } from '../utilities/device-lookup';
import { normalizeDeviceHost } from '../utilities/device-normalize';
import { upsertDevice } from '../utilities/device-upsert';
import { promoteDeviceToDefault } from '../utilities/device-default';
import { readConfigFile, resolveExistingConfigPath } from './helpers/config-files';
import { discoverAndSelectDevice } from './helpers/device-discovery';
import { createPrompt, promptYesNo } from './helpers/prompt';
import {
  CommandFailure,
  type PairOptions,
  type LanOptions,
  runControllers,
  runLan,
  runPair,
  runRevoke,
  runUnpair,
} from './helpers/device-control';
import {
  type DeviceRenameOptions,
  type DeviceStatusOptions,
  type ScheduleCommandOptions,
  type SleepToggleOptions,
  runDeviceRename,
  runDeviceSchedule,
  runDeviceSleep,
  runDeviceStatus,
  runDeviceWake,
} from './helpers/device-settings';
import {
  type AutoUpdateOptions,
  type DisplaySettingsOptions,
  type DurationOptions,
  type PanelOptions,
  type RebootOptions,
  type RotateOptions,
  type VolumeOptions,
  runDeviceAutoUpdate,
  runDeviceDuration,
  runDevicePanel,
  runDeviceReboot,
  runDeviceRotate,
  runDeviceSettings,
  runDeviceVolume,
} from './helpers/device-controls';
import {
  type ContentPolicyOptions,
  type FactoryResetOptions,
  type SeriesPlaybackOptions,
  type ShutdownOptions,
  type ToggleFeatureOptions,
  type UpdateOptions,
  type WifiSetupOptions,
  runDeviceAnalytics,
  runDeviceBeta,
  runDeviceContentPolicy,
  runDeviceGamepad,
  runDeviceFactoryReset,
  runDeviceSeriesPlayback,
  runDeviceShutdown,
  runDeviceUpdate,
  runDeviceWifiSetup,
} from './helpers/device-owner';
import { persistDeviceRemoval } from './helpers/device-removal';
import { fetchWithTimeout } from '../utilities/http';
import { readDeviceStatus } from '../utilities/support-report';
import { lanReadTimeoutMs } from '../utilities/control/pairing';

/** DEVICE_ID_STATUS_TIMEOUT_MS bounds the status read that names a manually added FF1 at an
 *  address; a `.local` name gets the longer lanReadTimeoutMs deadline. */
const DEVICE_ID_STATUS_TIMEOUT_MS = 3_000;

const deviceCommand = new Command('device').description('Manage configured FF1 devices');

deviceCommand
  .command('pair')
  .description(
    'Pair ff-cli with a configured FF1: on secure control, print a link an owner opens on their phone to approve it in the Feral File app (needs internet and an owner); on FF OS without secure control, receive relayer access through a one-time code'
  )
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option(
    '--label <label>',
    "Name the owner sees when adding ff-cli (default: this computer's hostname)"
  )
  .option('--timeout <seconds>', 'How long to wait for an owner, 10-600 (default: 600)')
  .option('--resume', 'Finish a pairing an owner already approved, without a new code')
  .option('-y, --yes', 'Move a corrupt controller file aside without asking')
  .option(
    '--topic-handoff',
    'Use the one-time code and "Pair with ff-cli" in the app (FF OS without secure control); chosen automatically when the FF1 reports no secure control'
  )
  .action(async (name: string | undefined, options: PairOptions) => {
    await runControlAction('Pairing failed:', () => runPair(name, options));
  });

deviceCommand
  .command('controllers')
  .description('List the controllers paired with an FF1 (owner only)')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .action(async (name?: string) => {
    await runControlAction('Error:', () => runControllers(name));
  });

deviceCommand
  .command('revoke')
  .description(
    'Revoke this ff-cli’s own access to an FF1; other controllers are removed in the Feral File app'
  )
  .argument('<controller-id>', 'Controller ID shown by `ff-cli device controllers`')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .action(async (ctl: string, name?: string) => {
    await runControlAction('Error:', () => runRevoke(ctl, name));
  });

deviceCommand
  .command('lan')
  .description(
    'Open or close control from the FF1’s Wi-Fi without pairing: when open, anyone on its network can display art and read its status (owner only)'
  )
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--open', 'Let anyone on its network display art without pairing')
  .option('--close', 'Accept commands only from paired controllers, on its network too')
  .action(async (name: string | undefined, options: LanOptions) => {
    await runControlAction('Error:', () => runLan(name, options));
  });

deviceCommand
  .command('status')
  .description('Show live status, sleep state, and playback for a configured FF1')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--json', 'Print raw JSON status for scripts and agents')
  .action(async (name: string | undefined, options: DeviceStatusOptions) => {
    await runControlAction('Error:', () => runDeviceStatus(name, options));
  });

deviceCommand
  .command('sleep')
  .description('Put a configured FF1 into sleep mode now')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string | undefined, options: SleepToggleOptions) => {
    await runControlAction('Error:', () => runDeviceSleep(name, options));
  });

deviceCommand
  .command('wake')
  .description('Wake a configured FF1 from sleep mode now')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string | undefined, options: SleepToggleOptions) => {
    await runControlAction('Error:', () => runDeviceWake(name, options));
  });

deviceCommand
  .command('schedule')
  .description('Read or update the sleep schedule on a configured FF1')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--enable', 'Enable the sleep schedule')
  .option('--disable', 'Disable the sleep schedule')
  .option('--sleep <HH:MM>', 'Daily sleep time in 24-hour HH:MM (device local time)')
  .option('--wake <HH:MM>', 'Daily wake time in 24-hour HH:MM (device local time)')
  .option('--days <days>', 'Active days (comma-separated sun..sat, or all, weekdays, weekends)')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string | undefined, options: ScheduleCommandOptions) => {
    await runControlAction('Error:', () => runDeviceSchedule(name, options));
  });

deviceCommand
  .command('rotate')
  .description('Rotate screen orientation by 90 degrees (clockwise by default)')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--counterclockwise', 'Rotate 90 degrees counterclockwise instead of clockwise')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string | undefined, options: RotateOptions) => {
    await runControlAction('Error:', () => runDeviceRotate(name, options));
  });

deviceCommand
  .command('volume')
  .description('Read or set system audio volume and mute state on a configured FF1')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--set <0-100>', 'Set system volume percentage (0–100)')
  .option('--mute', 'Mute system audio')
  .option('--unmute', 'Unmute system audio')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string | undefined, options: VolumeOptions) => {
    await runControlAction('Error:', () => runDeviceVolume(name, options));
  });

deviceCommand
  .command('panel')
  .description('Read or adjust attached monitor DDC/CI panel settings (one setting per command)')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--brightness <0-100>', 'Set monitor brightness (0–100)')
  .option('--contrast <0-100>', 'Set monitor contrast (0–100)')
  .option('--volume <0-100>', 'Set monitor speaker volume (0–100)')
  .option('--power <on|standby|off>', 'Set monitor power state (on, standby, or off)')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string | undefined, options: PanelOptions) => {
    await runControlAction('Error:', () => runDevicePanel(name, options));
  });

deviceCommand
  .command('settings')
  .description('Read or update saved display settings (framing, scaling, tombstone) on an FF1')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--framing <mode>', 'Set standing framing preference (artwork, fit, or fill)')
  .option('--scaling <mode>', 'Set fallback scaling mode (fit, fill, stretch, or auto)')
  .option('--tombstone <mode>', 'Set artwork label mode (timed, on, or off)')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string | undefined, options: DisplaySettingsOptions) => {
    await runControlAction('Error:', () => runDeviceSettings(name, options));
  });

deviceCommand
  .command('duration')
  .description('Read or set the default item duration override on a configured FF1')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--set <seconds|auto>', 'Set default duration in seconds, or "auto" to follow playlists')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string | undefined, options: DurationOptions) => {
    await runControlAction('Error:', () => runDeviceDuration(name, options));
  });

deviceCommand
  .command('reboot')
  .description('Reboot a configured FF1')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string | undefined, options: RebootOptions) => {
    await runControlAction('Error:', () => runDeviceReboot(name, options));
  });

deviceCommand
  .command('shutdown')
  .description('Power off a configured FF1 (owner only; requires confirmation or --yes)')
  .argument('<name>', 'Configured device name')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string, options: ShutdownOptions) => {
    await runControlAction('Error:', () => runDeviceShutdown(name, options));
  });

deviceCommand
  .command('update')
  .description('Check FF OS version (--check) or request an FF OS update (owner only)')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--check', 'Check installed vs latest FF OS version without starting an update')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string | undefined, options: UpdateOptions) => {
    await runControlAction('Error:', () => runDeviceUpdate(name, options));
  });

deviceCommand
  .command('factory-reset')
  .description('Factory-reset an FF1 and clear local controller keys on confirmation (owner only)')
  .argument('<name>', 'Configured device name')
  .option('--confirm <name-or-id>', 'Non-interactive confirmation matching the device name or ID')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string, options: FactoryResetOptions) => {
    await runControlAction('Error:', () => runDeviceFactoryReset(name, options));
  });

deviceCommand
  .command('wifi-setup')
  .description('Put an FF1 into SoftAP Wi-Fi setup mode (owner only; drops current Wi-Fi)')
  .argument('<name>', 'Configured device name')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string, options: WifiSetupOptions) => {
    await runControlAction('Error:', () => runDeviceWifiSetup(name, options));
  });

deviceCommand
  .command('content-policy')
  .description('Read or update the durable content policy on an FF1 (writes require owner)')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--mature <on|off>', 'Allow or hide mature content (on or off)')
  .option('--strict-personal <on|off>', 'Apply strict filtering to personal works (on or off)')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string | undefined, options: ContentPolicyOptions) => {
    await runControlAction('Error:', () => runDeviceContentPolicy(name, options));
  });

deviceCommand
  .command('series-playback')
  .description('Read or set the device-level series playback override (writes require owner)')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--set <mode>', 'Set override mode (auto, first, full, or random)')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string | undefined, options: SeriesPlaybackOptions) => {
    await runControlAction('Error:', () => runDeviceSeriesPlayback(name, options));
  });

deviceCommand
  .command('analytics')
  .description('Read or toggle anonymous analytics on an FF1 (writes require owner)')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--enable', 'Enable anonymous analytics')
  .option('--disable', 'Disable anonymous analytics')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string | undefined, options: ToggleFeatureOptions) => {
    await runControlAction('Error:', () => runDeviceAnalytics(name, options));
  });

deviceCommand
  .command('beta')
  .description('Read or toggle beta features on an FF1 (writes require owner)')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--enable', 'Enable beta features')
  .option('--disable', 'Disable beta features')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string | undefined, options: ToggleFeatureOptions) => {
    await runControlAction('Error:', () => runDeviceBeta(name, options));
  });

deviceCommand
  .command('gamepad')
  .description('Read or set whether web works on an FF1 can read gamepads (owner only)')
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--enable', 'Let web works read gamepads')
  .option('--disable', 'Stop web works from reading gamepads')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string | undefined, options: ToggleFeatureOptions) => {
    await runControlAction('Error:', () => runDeviceGamepad(name, options));
  });

deviceCommand
  .command('auto-update')
  .description(
    'Read or set whether a configured FF1 installs scheduled software updates automatically (changing requires owner)'
  )
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('--on', 'Enable automatic software updates (owner only)')
  .option('--off', 'Disable automatic software updates (owner only)')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string | undefined, options: AutoUpdateOptions) => {
    await runControlAction('Error:', () => runDeviceAutoUpdate(name, options));
  });

deviceCommand
  .command('unpair')
  .description("Revoke ff-cli's access on an FF1 (best effort) and delete its controller keys")
  .argument('[name]', 'Configured device name (uses the default device when omitted)')
  .option('-y, --yes', 'Delete the keys without asking')
  .action(async (name: string | undefined, options: { yes?: boolean }) => {
    await runControlAction('Error:', () => runUnpair(name, options));
  });

/**
 * runControlAction runs a pairing/controller action and prints a failure as
 * an error line plus its follow-up, setting a non-zero exit code.
 *
 * @param prefix - Error prefix
 * @param action - Action to run
 */
async function runControlAction(prefix: string, action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    console.error(chalk.red(`\n${prefix}`), (error as Error).message);
    if (error instanceof CommandFailure && error.details) {
      console.error(chalk.dim(error.details));
    }
    console.error();
    process.exitCode = 1;
  }
}

deviceCommand
  .command('list')
  .description('List all configured FF1 devices')
  .action(async () => {
    try {
      const configPath = await resolveExistingConfigPath();
      if (!configPath) {
        console.log(chalk.red('config.json not found'));
        console.log(chalk.dim('Run: ff-cli setup'));
        process.exit(1);
      }

      const config = await readConfigFile(configPath);
      const devices = config.ff1Devices?.devices || [];

      if (devices.length === 0) {
        console.log(chalk.yellow('\nNo devices configured'));
        console.log(chalk.dim('Run: ff-cli device add'));
        console.log();
        return;
      }

      console.log(chalk.blue(`\nFF1 Devices (${devices.length})\n`));
      devices.forEach((device, index) => {
        const isFirst = index === 0;
        const marker = isFirst ? chalk.green('→') : ' ';
        const nameLabel = device.name || 'unnamed';
        console.log(`${marker} ${chalk.bold(nameLabel)}`);
        console.log(`    Host: ${chalk.dim(device.host)}`);
        if (device.apiKey) {
          console.log(`    API key: ${chalk.green('Set')}`);
        }
        if (device.id) {
          console.log(`    Device ID: ${chalk.dim(device.id)}`);
        }
        if (isFirst) {
          console.log(`    ${chalk.dim('(default)')}`);
        }
        console.log();
      });
    } catch (error) {
      console.error(chalk.red('\nError:'), (error as Error).message);
      process.exit(1);
    }
  });

deviceCommand
  .command('add')
  .description('Add a new FF1 device (with mDNS discovery)')
  .option('--host <host>', 'Device host (skip discovery)')
  .option('--name <name>', 'Device name')
  .option('--id <id>', 'Stable FF1 device ID (required for manual relayer pairing)')
  .action(async (options: { host?: string; name?: string; id?: string }) => {
    // Lazy prompt: non-interactive paths (--host + --name) must never block on stdin.
    let prompt: ReturnType<typeof createPrompt> | null = null;
    const ask = async (question: string): Promise<string> => {
      if (!prompt) {
        prompt = createPrompt(
          'Pass --host http://<device-ip>:1111 and --name <name> to add or update a device without questions.'
        );
      }
      return prompt.ask(question);
    };
    const closePrompt = () => {
      if (prompt) {
        prompt.close();
      }
    };

    try {
      const configPath = await resolveExistingConfigPath();
      if (!configPath) {
        console.log(chalk.red('config.json not found'));
        console.log(chalk.dim('Run: ff-cli setup'));
        process.exit(1);
      }

      const config = await readConfigFile(configPath);
      const existingDevices = config.ff1Devices?.devices || [];

      let hostValue = '';
      let discoveredName = '';
      const suppliedId = options.id?.trim().toUpperCase();
      if (suppliedId && !/^FF1-[A-Z0-9]{4,}$/.test(suppliedId)) {
        throw new Error('Device ID must use the FF1-XXXXXXXX format');
      }
      if (suppliedId && !options.host) {
        throw new Error('--id is only needed with --host; discovered devices provide their ID');
      }
      let discoveredId: string | undefined = suppliedId;
      let discoveredAddresses: string[] | undefined;

      if (options.host) {
        hostValue = normalizeDeviceHost(options.host);
      } else {
        console.log(chalk.blue('\nDiscover FF1 devices...\n'));
        const selection = await discoverAndSelectDevice(ask, existingDevices);
        hostValue = selection.hostValue;
        discoveredName = selection.discoveredName;
        discoveredId = selection.discoveredId;
        discoveredAddresses = selection.discoveredAddresses;

        if (!hostValue) {
          console.log(chalk.dim('\nNo device added.'));
          closePrompt();
          return;
        }
      }

      // Find any existing entry that represents this device, including cases
      // where the host URL changed (IP ↔ .local) since the device was last added.
      const existingEntry = findExistingDeviceEntry(
        existingDevices,
        hostValue,
        discoveredName,
        discoveredId,
        discoveredAddresses
      );
      const existingIndex = existingEntry
        ? existingDevices.findIndex((d) => d === existingEntry)
        : -1;

      if (existingIndex !== -1) {
        if (options.host && options.name) {
          // Non-interactive: auto-overwrite when both flags are supplied.
          console.log(
            chalk.yellow(
              `\nUpdating existing device: ${existingDevices[existingIndex].name || existingDevices[existingIndex].host}`
            )
          );
        } else {
          console.log(
            chalk.yellow(
              `\nDevice already configured: ${existingDevices[existingIndex].name || existingDevices[existingIndex].host}`
            )
          );
          const overwrite = await promptYesNo(ask, 'Update this device?', false);
          if (!overwrite) {
            console.log(chalk.dim('No changes made.'));
            closePrompt();
            return;
          }
        }
      }

      // Preserve the stored friendly name as the default so a blank prompt never
      // clobbers a curated label (even after a host-URL change).
      const existingName = existingEntry?.name || '';
      let deviceName: string;
      if (options.name) {
        deviceName = options.name;
      } else {
        const defaultName = existingName || discoveredName || '';
        const namePrompt = defaultName
          ? `Device name (kitchen, office, etc.) [${defaultName}]: `
          : 'Device name (kitchen, office, etc.): ';
        const nameAnswer = await ask(namePrompt);
        deviceName = nameAnswer || defaultName || 'ff1';
      }

      // Reject a name that is already used by a DIFFERENT device (not the one being updated).
      // Only applies when existingIndex !== -1: we know exactly which row to update, so a
      // same-name entry at a different index is provably a different device. When
      // existingIndex === -1 (no confirmed match, e.g. manual IP → .local migration),
      // a same-name entry is the upsertDevice case-3 migration path — blocking it would
      // prevent the user from retaining their existing device name during host migration.
      // Case-insensitive: lookups everywhere else ignore case, so "Kitchen"
      // alongside "kitchen" would make one of them unreachable by name.
      const nameConflict =
        existingIndex !== -1
          ? existingDevices.find(
              (d, i) => d.name?.toLowerCase() === deviceName.toLowerCase() && i !== existingIndex
            )
          : undefined;
      if (nameConflict) {
        if (options.name) {
          console.error(
            chalk.red(
              `\nError: device name "${deviceName}" is already used by another device (${nameConflict.host}).`
            )
          );
          console.error(chalk.dim('Use a different name or run "ff-cli device remove" first.'));
          closePrompt();
          process.exit(1);
        }
        console.log(
          chalk.yellow(
            `"${deviceName}" is already used by another device. Please choose a different name.`
          )
        );
        const retryAnswer = await ask('Device name: ');
        deviceName = retryAnswer || 'ff1';
        const retryConflict =
          existingIndex !== -1
            ? existingDevices.find(
                (d, i) => d.name?.toLowerCase() === deviceName.toLowerCase() && i !== existingIndex
              )
            : undefined;
        if (retryConflict) {
          console.error(chalk.red(`\nName "${deviceName}" is also taken. No changes made.`));
          closePrompt();
          return;
        }
      }

      // A manual host has no discovered ID, and pairing needs one: without it
      // `device pair` sent the user back here, which stored none again. The
      // LAN status names the device; like an mDNS record it is unauthenticated
      // and only labels the entry. It never replaces a stored ID: the rows this
      // update can land on (the matched one, else upsertDevice's same-host or
      // same-name row) are left alone when one already has an ID, and an ID
      // another row already holds is not recorded here (that would merge the
      // two rows or orphan a controller record keyed by the old ID).
      if (options.host && !discoveredId) {
        const targets =
          existingIndex !== -1
            ? [existingDevices[existingIndex]]
            : existingDevices.filter((d) => d.host === hostValue || d.name === deviceName);
        if (!targets.some((d) => d.id)) {
          const { device: status } = await readDeviceStatus(
            { name: deviceName, host: hostValue, apiKey: targets[0]?.apiKey },
            (input, init) =>
              fetchWithTimeout(
                input,
                init ?? {},
                lanReadTimeoutMs(hostValue, DEVICE_ID_STATUS_TIMEOUT_MS)
              )
          );
          const statusId = status.device_id?.trim().toUpperCase();
          const holder = statusId
            ? existingDevices.find(
                (d) => !targets.includes(d) && d.id?.trim().toUpperCase() === statusId
              )
            : undefined;
          if (!statusId || !/^FF1-[A-Z0-9]{4,}$/.test(statusId)) {
            console.log(
              chalk.dim('Could not read a device ID from the FF1; pairing needs --id FF1-XXXXXXXX.')
            );
          } else if (holder) {
            console.log(
              chalk.yellow(
                `The FF1 at ${hostValue} reports ${statusId}, which is already configured as "${holder.name || holder.host}". ` +
                  'Not recording it here: remove that device first, or pass --id.'
              )
            );
          } else {
            discoveredId = statusId;
            console.log(chalk.dim(`Device ID ${statusId} from the FF1's LAN status.`));
          }
        }
      }

      const result = upsertDevice(
        existingDevices,
        { name: deviceName, host: hostValue, id: discoveredId, addresses: discoveredAddresses },
        existingIndex !== -1 ? existingIndex : undefined
      );
      console.log(chalk.green(`\n${result.updated ? 'Updated' : 'Added'} device: ${deviceName}`));

      config.ff1Devices = { devices: result.devices };
      await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
      console.log(chalk.dim(`Total devices: ${result.devices.length}\n`));

      closePrompt();
    } catch (error) {
      console.error(chalk.red('\nError:'), (error as Error).message);
      closePrompt();
      process.exit(1);
    }
  });

deviceCommand
  .command('remove')
  .description('Remove a configured FF1 device')
  .argument('<name>', 'Device name to remove')
  .action(async (name: string) => {
    try {
      const configPath = await resolveExistingConfigPath();
      if (!configPath) {
        console.log(chalk.red('config.json not found'));
        process.exit(1);
      }

      const config = await readConfigFile(configPath);
      const existingDevices = config.ff1Devices?.devices || [];

      const deviceIndex = findConfiguredDeviceIndex(existingDevices, name);

      if (deviceIndex === -1) {
        console.error(chalk.red(`\nDevice "${name}" not found`));
        if (existingDevices.length > 0) {
          const names = existingDevices.map((d) => d.name || d.host).join(', ');
          console.log(chalk.dim(`Available devices: ${names}`));
        }
        process.exit(1);
      }

      const { removed, updatedDevices } = await persistDeviceRemoval(config, deviceIndex, {
        persistConfig: async (updatedConfig) => {
          await fs.writeFile(configPath, `${JSON.stringify(updatedConfig, null, 2)}\n`, 'utf-8');
        },
        warn: (message) => console.warn(chalk.yellow(message)),
      });
      console.log(chalk.green(`\nRemoved device: ${removed.name || removed.host}`));
      console.log(chalk.dim(`Remaining devices: ${updatedDevices.length}\n`));
    } catch (error) {
      console.error(chalk.red('\nError:'), (error as Error).message);
      process.exit(1);
    }
  });

deviceCommand
  .command('rename')
  .description(
    'Rename an FF1 on the device and sync local config, or --clear to reset to serial (owner only)'
  )
  .argument('<name>', 'Current device name or host')
  .argument('[new-name]', 'New device name (omit when using --clear)')
  .option('--clear', 'Clear the on-device name and fall back to the device serial')
  .option('--json', 'Print raw JSON response')
  .action(async (name: string, newName: string | undefined, options: DeviceRenameOptions) => {
    await runControlAction('Error:', () => runDeviceRename(name, newName, options));
  });

deviceCommand
  .command('default')
  .description('Set the default FF1 device (reorders so this device is used when -d is omitted)')
  .argument('<name>', 'Device name or host to promote to default')
  .action(async (name: string) => {
    try {
      const configPath = await resolveExistingConfigPath();
      if (!configPath) {
        console.log(chalk.red('config.json not found'));
        console.log(chalk.dim('Run: ff-cli setup'));
        process.exit(1);
      }

      const config = await readConfigFile(configPath);
      const existingDevices = config.ff1Devices?.devices || [];

      if (existingDevices.length === 0) {
        console.log(chalk.yellow('\nNo devices configured'));
        console.log(chalk.dim('Run: ff-cli device add\n'));
        process.exit(1);
      }

      let result;
      try {
        result = promoteDeviceToDefault(existingDevices, name);
      } catch (error) {
        console.error(chalk.red(`\n${(error as Error).message}`));
        const names = existingDevices.map((d) => d.name || d.host).join(', ');
        console.log(chalk.dim(`Available devices: ${names}\n`));
        process.exit(1);
      }

      const label = result.promoted.name || result.promoted.host;

      if (result.alreadyDefault) {
        console.log(chalk.dim(`\n"${label}" is already the default.\n`));
        return;
      }

      config.ff1Devices = { devices: result.devices };
      await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');

      console.log(chalk.green(`\nDefault device: ${label}`));
      console.log(chalk.dim('Other commands now target this device when -d is omitted.\n'));
    } catch (error) {
      console.error(chalk.red('\nError:'), (error as Error).message);
      process.exit(1);
    }
  });

export { deviceCommand };
