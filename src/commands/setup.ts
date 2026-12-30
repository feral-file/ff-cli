import { Command } from 'commander';
import chalk from 'chalk';
import crypto from 'crypto';
import { promises as fs } from 'fs';
import { findExistingDeviceEntry } from '../utilities/device-lookup';
import { upsertDevice } from '../utilities/device-upsert';
import { normalizeDeviceHost } from '../utilities/device-normalize';
import { ensureConfigFile, isMissingConfigValue, readConfigFile } from './helpers/config-files';
import { discoverAndSelectDevice } from './helpers/device-discovery';
import { createPrompt, promptYesNo } from './helpers/prompt';
import { configuredFF1Devices } from '../utilities/config-placeholders';
import { parsePlaylistPrivateKeyToKeyObject } from '../utilities/ed25519-key-derive';
import { resolveExplicitSigningKey } from '../utilities/signing-key-source';
import { playlistSigningDidKey } from '../utilities/signing-identity';
import {
  DP1_PLAYLIST_SIGNING_ROLES,
  DEFAULT_DP1_PLAYLIST_SIGNING_ROLE,
  resolveDp1PlaylistSigningRole,
} from '../utilities/playlist-signing-role';

interface SetupOptions {
  nonInteractive?: boolean;
  key?: string;
  keyFile?: string;
  generateKey?: boolean;
  force?: boolean;
  role?: string;
  deviceHost?: string;
  deviceName?: string;
}

/**
 * didKeyOrNull derives the signing identity for key material, or null when the
 * material does not parse (a placeholder or corrupt value is not an identity
 * anyone owns playlists with).
 *
 * @param {string} keyMaterial - Configured or supplied key material
 * @returns {string | null} The did:key, or null
 */
function didKeyOrNull(keyMaterial: string): string | null {
  try {
    return playlistSigningDidKey(keyMaterial);
  } catch {
    return null;
  }
}

/**
 * assertKeyReplacementAllowed refuses to replace a configured signing key with
 * a different one unless the caller passed --force.
 *
 * The configured key is the curator identity that owns every playlist it
 * published: `publish --replace` and `unpublish` only accept that key. setup
 * keeps no copy of the old key, so replacing it silently is permanent. This
 * happened in practice: an agent ran the documented `setup --non-interactive
 * --generate-key` on a machine that was already configured and swapped its
 * owner key without a word. The interactive "Keep existing signing key?"
 * question is its own confirmation and does not come through here.
 *
 * "Configured" means the identity signing uses today: the config key, or
 * PLAYLIST_PRIVATE_KEY when config holds none. A config key always wins over
 * the environment (getPlaylistConfig), so writing one would mask an
 * environment identity just as surely as overwriting a config key.
 *
 * @param {string} currentKey - Effective key material (may be a placeholder or empty)
 * @param {string} nextKey - Key material setup is about to write
 * @param {string} flag - The flag that asked for the change, named in the error
 * @param {boolean} force - Whether --force was passed
 * @param {string} [source] - Where currentKey came from, when not config.json
 * @throws {Error} When an existing, different identity would be replaced without --force
 */
function assertKeyReplacementAllowed(
  currentKey: string,
  nextKey: string,
  flag: string,
  force: boolean,
  source?: string
): void {
  if (force || isMissingConfigValue(currentKey)) {
    return;
  }
  const currentDid = didKeyOrNull(currentKey);
  if (currentDid === null || currentDid === didKeyOrNull(nextKey)) {
    return;
  }
  throw new Error(
    `A signing key is already configured (${currentDid}${source ? `, from ${source}` : ''}). ` +
      'It owns the playlists you published; ' +
      'replacing it means you can no longer replace or unpublish them. ' +
      `Re-run without ${flag} to keep it, or add --force to replace it.`
  );
}

/** Generate a fresh Ed25519 signing key as base64 PKCS#8 DER (the recommended form). */
function generateSigningKeyBase64(): string {
  const keyPair = crypto.generateKeyPairSync('ed25519');
  return keyPair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
}

export const setupCommand = new Command('setup')
  .description('Guided setup for config, signing key, and device')
  .option(
    '-y, --non-interactive',
    'Run without prompts (for agents/CI); uses flags and safe defaults. Auto-enabled when stdin is not a TTY.'
  )
  .option(
    '--key <privateKey>',
    'Signing key material (base64 PKCS#8 DER, 32-byte seed as hex/base64, or PEM)'
  )
  .option(
    '--key-file <path>',
    'Read the signing key from this file instead of the command line (preferred for provisioning)'
  )
  .option('--generate-key', 'Generate a new Ed25519 signing key (only when none is configured)')
  .option(
    '--force',
    'Allow --generate-key, --key, or --key-file to replace a configured signing key (it owns your published playlists)'
  )
  .option('--role <role>', `Signing role (${DP1_PLAYLIST_SIGNING_ROLES.join(', ')})`)
  .option(
    '--device-host <host>',
    'FF1 device host, e.g. http://192.168.1.50:1111 (skips mDNS discovery)'
  )
  .option('--device-name <name>', 'Friendly name for the device')
  .action(async (options: SetupOptions) => {
    // Treat a non-TTY stdin as non-interactive: agents driving the CLI cannot
    // answer prompts, and the report shows feeding stdin to the prompts does not
    // work. The explicit flag forces it even on a TTY.
    const nonInteractive = Boolean(options.nonInteractive) || !process.stdin.isTTY;

    let prompt: ReturnType<typeof createPrompt> | null = null;
    // Lazily open the prompt so non-interactive runs never touch stdin.
    const getAsk = () => (prompt ??= createPrompt()).ask;
    try {
      // Resolve and validate an explicit key BEFORE anything touches disk.
      //
      // ensureConfigFile() writes a sample config when none exists, so resolving afterwards meant a
      // run that could never succeed — a missing key file, an unreadable one, both flags at once, a
      // key that does not parse — still left a config.json behind. On a machine being provisioned
      // that is the difference between "nothing happened, fix the flag" and a half-configured host
      // whose state the next run has to reason about.
      //
      // Provisioning is exactly where `--key` hurts most: an unattended run puts the key in the
      // process list of a machine nobody is watching, and in whatever shell or CI log recorded the
      // command. `--key-file` reads it from a file the provisioner already had to place.
      //
      // It is honoured on the interactive path too, not only under --non-interactive. A key on the
      // command line is an instruction; prompting past it — "Keep existing signing key?" — would ask
      // a question the operator has already answered, and answering it for them by ignoring the flag
      // is the quiet lie this CLI keeps removing.
      const explicitKey = resolveExplicitSigningKey(options);
      if (explicitKey !== undefined) {
        // Validate eagerly so a bad key fails here with a clear message rather
        // than later inside dp1-js during signing.
        //
        // Presence, not truthiness: `--key ""` is what an unset shell variable expands to, and it
        // used to fall through to "generate a new key" — provisioning a machine with an identity
        // nobody chose, silently, which is the whole hazard this flag family exists around. It now
        // fails the same validation any other unusable value does.
        try {
          parsePlaylistPrivateKeyToKeyObject(explicitKey.material);
        } catch (error) {
          throw new Error(
            `Invalid ${explicitKey.flag}: ${(error as Error).message}. ` +
              'Expected base64 PKCS#8 DER, a 32-byte raw seed as hex/base64, or PEM.'
          );
        }
      }

      const { path: configPath, created } = await ensureConfigFile();
      if (created) {
        console.log(chalk.green(`Created ${configPath}`));
      }

      const config = await readConfigFile(configPath);

      console.log(chalk.blue(`\nff-cli setup${nonInteractive ? ' (non-interactive)' : ''}\n`));

      const currentKey = config.playlist?.privateKey || '';
      const currentRole = config.playlist?.role || '';
      let signingKey = currentKey;
      let signingRole = currentRole;

      // The identity signing uses today. With no usable key in config, signing falls back to
      // PLAYLIST_PRIVATE_KEY, and a config key written now would silently take its place.
      const envKey = process.env.PLAYLIST_PRIVATE_KEY?.trim() || '';
      const keyFromEnv = isMissingConfigValue(currentKey) && !isMissingConfigValue(envKey);
      const effectiveKey = keyFromEnv ? envKey : currentKey;
      const keySource = keyFromEnv ? 'PLAYLIST_PRIVATE_KEY' : undefined;
      const force = Boolean(options.force);

      // Already resolved and validated above, before any file was created.
      if (explicitKey !== undefined) {
        assertKeyReplacementAllowed(
          effectiveKey,
          explicitKey.material,
          explicitKey.flag,
          force,
          keySource
        );
        signingKey = explicitKey.material;
      } else if (nonInteractive) {
        // Key precedence with no explicit key: --generate-key, then keep an
        // existing usable key, otherwise generate one so signing works.
        if (options.generateKey || isMissingConfigValue(effectiveKey)) {
          const generated = generateSigningKeyBase64();
          assertKeyReplacementAllowed(effectiveKey, generated, '--generate-key', force, keySource);
          signingKey = generated;
          console.log(chalk.dim('Generated a new Ed25519 signing key.'));
        } else if (keyFromEnv) {
          console.log(chalk.dim('Signing with PLAYLIST_PRIVATE_KEY; config.json keeps no key.'));
        }
      } else {
        if (isMissingConfigValue(effectiveKey)) {
          signingKey = generateSigningKeyBase64();
        } else if (keyFromEnv) {
          console.log(chalk.dim('Signing with PLAYLIST_PRIVATE_KEY; config.json keeps no key.'));
        } else {
          const ask = getAsk();
          const keepKey = await promptYesNo(ask, 'Keep existing signing key?', true);
          if (!keepKey) {
            const keyAnswer = await ask(
              'Paste signing key (base64 or hex), or leave blank to regenerate: '
            );
            signingKey = keyAnswer || generateSigningKeyBase64();
          }
        }
      }

      // The role applies to whichever identity signs, including PLAYLIST_PRIVATE_KEY when
      // config keeps no key; skipping it there silently dropped --role.
      if (signingKey || keyFromEnv) {
        if (nonInteractive) {
          // Role precedence: --role, then existing role, then the default.
          try {
            signingRole = resolveDp1PlaylistSigningRole(
              options.role,
              signingRole || DEFAULT_DP1_PLAYLIST_SIGNING_ROLE
            );
          } catch (error) {
            throw new Error(
              `Invalid --role: ${(error as Error).message} ` +
                `Supported roles: ${DP1_PLAYLIST_SIGNING_ROLES.join(', ')}.`
            );
          }
        } else {
          const ask = getAsk();
          const roleHint = DP1_PLAYLIST_SIGNING_ROLES.join(', ');
          while (true) {
            const roleAnswer = await ask(
              `Signing role (${roleHint}) [${currentRole || DEFAULT_DP1_PLAYLIST_SIGNING_ROLE}]: `
            );
            try {
              signingRole = resolveDp1PlaylistSigningRole(
                roleAnswer,
                signingRole || DEFAULT_DP1_PLAYLIST_SIGNING_ROLE
              );
              break;
            } catch (error) {
              console.log(chalk.red((error as Error).message));
              if (!roleAnswer.trim()) {
                console.log(
                  chalk.dim('Enter one of the supported roles above, or fix the stored value.')
                );
              }
            }
          }
        }

        config.playlist = {
          ...(config.playlist || {}),
          // With the identity in PLAYLIST_PRIVATE_KEY, keep whatever config held (empty or a
          // placeholder) so the environment key keeps signing.
          privateKey: signingKey || (config.playlist?.privateKey ?? ''),
          role: signingRole,
        };
      }

      const configuredDevices = configuredFF1Devices(config.ff1Devices?.devices || []);
      const existingDevices = configuredDevices;
      // Drop bundled example rows before discovery. Otherwise setup sees the
      // sample placeholder as an existing device and lets users skip the device
      // prompt without ever configuring a usable FF1 host.
      config.ff1Devices = { devices: configuredDevices };

      if (existingDevices.length > 0) {
        console.log(
          chalk.dim(
            `\nConfigured devices: ${existingDevices.map((d) => d.name || d.host).join(', ')}`
          )
        );
      }

      if (nonInteractive) {
        // Non-interactive device step: only act when a host is supplied. mDNS
        // discovery is interactive and unreliable across subnets, so we never
        // run it here — agents should pass --device-host.
        if (options.deviceHost) {
          const hostValue = normalizeDeviceHost(options.deviceHost);
          const existingEntry = findExistingDeviceEntry(
            existingDevices,
            hostValue,
            '',
            undefined,
            undefined
          );
          const existingIndex = existingEntry
            ? existingDevices.findIndex((d) => d === existingEntry)
            : -1;
          const deviceName = options.deviceName || existingEntry?.name || 'art-computer';
          const result = upsertDevice(
            existingDevices,
            { name: deviceName, host: hostValue },
            existingIndex !== -1 ? existingIndex : undefined
          );
          console.log(chalk.dim(`${result.updated ? 'Updated' : 'Added'} device: ${deviceName}`));
          config.ff1Devices = { devices: result.devices };
        } else {
          config.ff1Devices = { devices: existingDevices };
          if (existingDevices.length === 0) {
            console.log(
              chalk.dim(
                'No device configured. Add one with: ff-cli device add --host http://<device-ip>:1111 --name <name>'
              )
            );
          }
        }
      } else {
        const ask = getAsk();
        const selection = await discoverAndSelectDevice(ask, existingDevices, { allowSkip: true });

        if (selection.hostValue) {
          // Prefer the already-stored label so re-running setup (or re-adding a device
          // that returned on a new IP) doesn't clobber the friendly name.
          const existingEntry = findExistingDeviceEntry(
            existingDevices,
            selection.hostValue,
            selection.discoveredName,
            selection.discoveredId,
            selection.discoveredAddresses
          );
          const existingIndex = existingEntry
            ? existingDevices.findIndex((d) => d === existingEntry)
            : -1;
          const existingName = existingEntry?.name || '';
          const defaultName = existingName || selection.discoveredName || 'art-computer';
          const namePrompt =
            defaultName !== 'art-computer'
              ? `Device name (kitchen, office, etc.) [${defaultName}]: `
              : 'Device name (kitchen, office, etc.): ';
          const nameAnswer = await ask(namePrompt);
          let deviceName = nameAnswer || defaultName || 'art-computer';

          // Same name-collision guard as `device add`: reject names that would
          // clobber a different device entry. Only fires when existingIndex !== -1
          // (we know the row); when existingIndex === -1, a same-name entry is the
          // case-3 migration path.
          const setupNameConflict =
            existingIndex !== -1
              ? existingDevices.find((d, i) => d.name === deviceName && i !== existingIndex)
              : undefined;
          if (setupNameConflict) {
            console.log(
              chalk.yellow(
                `"${deviceName}" is already used by another device. Please choose a different name.`
              )
            );
            const retryAnswer = await ask('Device name: ');
            deviceName = retryAnswer || 'art-computer';
            const retryConflict =
              existingIndex !== -1
                ? existingDevices.find((d, i) => d.name === deviceName && i !== existingIndex)
                : undefined;
            if (retryConflict) {
              console.log(chalk.yellow(`"${deviceName}" is also taken. Skipping device.`));
              config.ff1Devices = { devices: existingDevices };
              await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
              return;
            }
          }

          const result = upsertDevice(
            existingDevices,
            {
              name: deviceName,
              host: selection.hostValue,
              id: selection.discoveredId,
              addresses: selection.discoveredAddresses,
            },
            existingIndex !== -1 ? existingIndex : undefined
          );
          console.log(chalk.dim(`${result.updated ? 'Updated' : 'Added'} device: ${deviceName}`));
          config.ff1Devices = { devices: result.devices };
        } else if (existingDevices.length > 0) {
          config.ff1Devices = { devices: existingDevices };
        }
      }

      await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');
      if (prompt) {
        prompt.close();
        prompt = null;
      }

      console.log(chalk.green('\nSetup complete'));
      console.log(chalk.dim(`   Config: ${configPath}`));

      const hasSigningKey = !isMissingConfigValue(config.playlist?.privateKey || '');
      const hasDevice = configuredFF1Devices(config.ff1Devices?.devices || []).length > 0;

      if (!hasSigningKey || !hasDevice) {
        console.log(chalk.yellow('\nNext steps:'));
        if (!hasSigningKey) {
          console.log(chalk.yellow('  • Add a playlist signing key'));
        }
        if (!hasDevice) {
          console.log(chalk.yellow('  • Add an FF1 device host'));
        }
      }

      console.log(chalk.dim('\nRun: ff-cli display <url-or-playlist>'));
    } catch (error) {
      console.error(chalk.red('\nSetup failed:'), (error as Error).message);
      process.exit(1);
    } finally {
      if (prompt) {
        prompt.close();
      }
    }
  });
