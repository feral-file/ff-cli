import { Command } from 'commander';
import chalk from 'chalk';
import { readConfigFile, resolveExistingConfigPath } from './helpers/config-files';
import { getConfigPaths, getPlaylistConfig } from '../config';
import { parsePlaylistPrivateKeyToKeyObject } from '../utilities/ed25519-key-derive';
import { isDp1PlaylistSigningRole } from '../utilities/playlist-signing-role';
import { playlistSigningDidKey } from '../utilities/signing-identity';
import { configuredFF1Devices } from '../utilities/config-placeholders';
import { resolveExplicitSigningKey } from '../utilities/signing-key-source';
import { CommandFailure } from './helpers/device-control';
import { runDeviceStatus } from './helpers/device-settings';

export const statusCommand = new Command('status')
  .description('Show local configuration status, or live status for an FF1 device')
  .argument('[device]', 'Show live status for this configured FF1 device')
  .option('-d, --device <name>', 'Show live status for this configured FF1 device')
  // Identity discovery must cover every key `sign` accepts, not just the configured one. `sign --key`
  // signs with a key the config never mentions, so reporting only the configured identity would hand the
  // user the wrong did:key to declare in curators[] — and a wrong declaration fails exactly like a
  // missing one.
  .option(
    '-k, --key <privateKey>',
    'Report the signing identity for this key instead of the configured one'
  )
  .option(
    '--key-file <path>',
    'Read the key to report on from this file instead of the command line'
  )
  .option('--json', 'Print raw JSON status')
  .action(
    async (
      deviceArg: string | undefined,
      options: { device?: string; key?: string; keyFile?: string; json?: boolean }
    ) => {
      try {
        if (deviceArg && options.device && deviceArg !== options.device) {
          const message = 'Specify a device either as an argument or with --device, not both.';
          if (options.json) {
            console.log(JSON.stringify({ error: message }, null, 2));
          } else {
            console.error(chalk.red('\nError:'), message);
          }
          process.exit(1);
        }
        const targetDevice = deviceArg ?? options.device;
        if (targetDevice && (options.key !== undefined || options.keyFile !== undefined)) {
          const message = '--key/--key-file cannot be combined with a device target.';
          if (options.json) {
            console.log(JSON.stringify({ error: message }, null, 2));
          } else {
            console.error(chalk.red('\nError:'), message);
          }
          process.exit(1);
        }
        if (targetDevice) {
          try {
            await runDeviceStatus(targetDevice, { json: options.json });
            return;
          } catch (error) {
            const message = (error as Error).message;
            const details = error instanceof CommandFailure ? error.details : undefined;
            if (options.json) {
              console.log(
                JSON.stringify({ error: message, ...(details ? { details } : {}) }, null, 2)
              );
            } else {
              console.error(chalk.red('\nError:'), message);
              if (details) {
                console.error(chalk.dim(details));
              }
              console.error();
            }
            process.exit(1);
          }
        }
        // An unusable key file is reported here rather than allowed to fall through. This command's whole
        // job is to answer "which identity is this?", so silently answering about the configured key
        // instead — which an empty file would do, since the check below is truthiness — would hand back a
        // did:key that belongs to something else and looks exactly like the right answer.
        let explicitKey: ReturnType<typeof resolveExplicitSigningKey>;
        try {
          explicitKey = resolveExplicitSigningKey(options);
        } catch (error) {
          const message = (error as Error).message;
          if (options.json) {
            console.log(JSON.stringify({ error: message }, null, 2));
          } else {
            console.log(chalk.red(message));
          }
          process.exit(1);
        }

        const overrideKey = explicitKey?.material.trim();

        // Presence, not truthiness — the same rule `sign` and the feed mutations enforce, and the reason
        // it is enforced here too. `--key ""` is what `--key "$SIGNING_KEY"` becomes when the variable is
        // unset, and falling through to the configured identity answers "whose key is this?" with a
        // different key's did:key. Nothing about that answer looks wrong, so it would be copied into
        // curators[], and a wrong declaration fails exactly like a missing one.
        if (explicitKey !== undefined && !overrideKey) {
          const message =
            `The ${explicitKey.flag} value is empty. This usually means a shell variable did not ` +
            `expand (for example ${explicitKey.flag} "$SIGNING_KEY" with SIGNING_KEY unset).`;
          if (options.json) {
            console.log(JSON.stringify({ error: message }, null, 2));
          } else {
            console.log(chalk.red(message));
            console.log(
              chalk.yellow(
                '  Refusing rather than reporting the configured identity, which belongs to a different\n' +
                  '  key. Run "ff-cli status" with no key flag if that is the identity you wanted.'
              )
            );
          }
          process.exit(1);
        }

        if (overrideKey) {
          try {
            const didKey = playlistSigningDidKey(overrideKey);
            if (options.json) {
              console.log(JSON.stringify({ signingDidKey: didKey }, null, 2));
            } else {
              console.log(chalk.green(`Signing identity (did:key) ${didKey}`));
              console.log(chalk.dim("  declare this in the playlist's curators[] before signing"));
            }
            return;
          } catch (error) {
            const message = `${explicitKey?.flag ?? '--key'} unusable: ${(error as Error).message}`;
            if (options.json) {
              console.log(JSON.stringify({ error: message }, null, 2));
            } else {
              console.log(chalk.red(message));
            }
            process.exit(1);
          }
        }

        const configPath = await resolveExistingConfigPath();
        if (!configPath) {
          // Name both places looked: when a caller's environment points the user config somewhere
          // unexpected (a sandboxed HOME with XDG_CONFIG_HOME still set), the path is the clue.
          const { localPath, userPath } = getConfigPaths();
          const notFoundMsg = `config.json not found (looked in ${localPath} and ${userPath})`;
          const envKey = process.env.PLAYLIST_PRIVATE_KEY?.trim();
          let envDidKey: string | null = null;
          let envKeyError: string | undefined;
          if (envKey) {
            try {
              envDidKey = playlistSigningDidKey(envKey);
            } catch (error) {
              envKeyError = (error as Error).message;
            }
          }
          if (options.json) {
            console.log(
              JSON.stringify(
                {
                  configFound: false,
                  error: notFoundMsg,
                  signingDidKey: envDidKey,
                  ...(envKeyError ? { playlistSigningKeyError: envKeyError } : {}),
                },
                null,
                2
              )
            );
            process.exit(1);
          }
          console.log(chalk.red(notFoundMsg));
          console.log(chalk.dim('Run: ff-cli setup'));
          // PLAYLIST_PRIVATE_KEY is a supported signing source on its own, and the did:key it implies is
          // the one value a user must know before they can write a publishable playlist — it has to be
          // declared in curators[] before signing. Exiting silently here would leave an environment-only
          // user unable to obtain it from anywhere. The exit status still reports "not configured".
          if (envDidKey) {
            console.log(chalk.green(`\nSigning identity (did:key) ${envDidKey}`));
            console.log(
              chalk.dim("  from PLAYLIST_PRIVATE_KEY; declare it in the playlist's curators[]")
            );
          } else if (envKeyError) {
            console.log(chalk.red(`\nPLAYLIST_PRIVATE_KEY unusable: ${envKeyError}`));
          }
          process.exit(1);
        }

        const config = await readConfigFile(configPath);
        const playlistConfig = getPlaylistConfig();

        const playlistKeyMaterial = playlistConfig.privateKey?.trim() || '';
        const playlistKeyError =
          playlistKeyMaterial.length > 0 ? validatePlaylistPrivateKey(playlistKeyMaterial) : null;
        const hasPlaylistSigningKey = playlistKeyMaterial.length > 0 && playlistKeyError === null;
        const configuredDevices = configuredFF1Devices(config.ff1Devices?.devices || []);
        let hasValidPlaylistRole = false;
        let playlistRoleDetail: string | undefined;
        let playlistRoleError: string | undefined;
        const playlistRoleMaterial = playlistConfig.role?.trim() || '';
        if (playlistRoleMaterial) {
          hasValidPlaylistRole = isDp1PlaylistSigningRole(playlistRoleMaterial);
          playlistRoleDetail = playlistRoleMaterial;
          if (!hasValidPlaylistRole) {
            playlistRoleError = playlistRoleMaterial;
          }
        }

        // The feed matches a signature's kid against the document's own curators[], so this value is not
        // decoration: without it a user cannot write a publishable playlist, and it appears nowhere else.
        let signingDidKey: string | undefined;
        if (hasPlaylistSigningKey) {
          try {
            signingDidKey = playlistSigningDidKey(playlistKeyMaterial);
          } catch {
            signingDidKey = undefined;
          }
        }

        const statuses = [
          {
            label: 'Config file',
            ok: true,
            detail: configPath,
          },
          {
            label: 'Playlist signing key',
            ok: hasPlaylistSigningKey,
            optional: false,
            detail: playlistKeyError
              ? `${playlistKeyError} (from config/env)`
              : playlistKeyMaterial
                ? 'from config/env'
                : undefined,
            hint: ' (needed for signing and legacy verification)',
          },
          {
            label: 'Signing identity (did:key)',
            ok: Boolean(signingDidKey),
            optional: false,
            detail: signingDidKey,
            hint: " (declare this in the playlist's curators[] so the feed accepts a publish)",
          },
          {
            label: 'Playlist signing role',
            ok: hasValidPlaylistRole,
            optional: true,
            detail: playlistRoleDetail,
            invalid: Boolean(playlistRoleError),
            hint: ' (used when signing playlists)',
          },
          {
            label: `FF1 devices (${configuredDevices.length})`,
            ok: configuredDevices.length > 0,
            detail:
              configuredDevices.map((d) => `${d.name || 'unnamed'} → ${d.host}`).join(', ') ||
              undefined,
          },
        ];

        if (options.json) {
          console.log(
            JSON.stringify(
              {
                configPath,
                playlistSigningKey: hasPlaylistSigningKey,
                signingDidKey: signingDidKey ?? null,
                playlistSigningRole: playlistRoleDetail ?? null,
                playlistSigningRoleValid: hasValidPlaylistRole,
                devices: configuredDevices.map((d) => ({
                  name: d.name ?? null,
                  id: d.id ?? null,
                  host: d.host,
                })),
              },
              null,
              2
            )
          );
        } else {
          console.log(chalk.blue('\n🔎 FF1 Status\n'));
          statuses.forEach((status) => {
            let label: string;
            if (status.ok) {
              label = chalk.green('OK');
            } else if ((status as { invalid?: boolean }).invalid) {
              label = chalk.red('Invalid');
            } else if (status.optional) {
              label = chalk.yellow('Not set');
            } else {
              label = chalk.red('Missing');
            }
            const detail = status.detail ? chalk.dim(` (${status.detail})`) : '';
            const hint =
              status.ok || !(status as { hint?: string }).hint
                ? ''
                : chalk.dim((status as { hint?: string }).hint as string);
            console.log(`${label} ${status.label}${detail}${hint}`);
          });
          if (configuredDevices.length > 0) {
            console.log(
              chalk.dim(
                '\nFor live device status, run: ff-cli device status [name]  (or: ff-cli status <name>)'
              )
            );
          }
        }

        const hasRequired = statuses.some(
          (status) =>
            !status.ok && (!status.optional || Boolean((status as { invalid?: boolean }).invalid))
        );
        if (hasRequired) {
          if (!options.json) {
            console.log(chalk.dim('\nRun: ff-cli setup'));
          }
          process.exit(1);
        }
      } catch (error) {
        const message = (error as Error).message;
        if (options.json) {
          console.log(JSON.stringify({ error: message }, null, 2));
        } else {
          console.error(chalk.red('\nStatus check failed:'), message);
        }
        process.exit(1);
      }
    }
  );

function validatePlaylistPrivateKey(material: string): string | null {
  try {
    parsePlaylistPrivateKeyToKeyObject(material);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}
