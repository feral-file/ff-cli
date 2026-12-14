import { Command } from 'commander';
import chalk from 'chalk';
import { promises as fs } from 'fs';
import { createHash, randomBytes } from 'crypto';
import { dirname, basename, join } from 'path';
import {
  enrichPlaylistManifests,
  type Dp1Playlist,
  type IndexerItem,
  type SkippedItem,
  type TokenLookup,
} from '../utilities/enrich-playlist';
import { validatePlaylist } from '../utilities/playlist-verifier';
// Rename semantics, not inode identity. This command writes a temp file and renames it over the
// destination, and rename() replaces a directory ENTRY: onto a hard link it repoints that one name and
// leaves the input's own name on the untouched original inode. So a hard-link -o is a genuinely
// distinct output here, and treating it as in-place makes the stale-input guard below refuse a write
// that was never unsafe. The signer's direct-write path needs the opposite predicate; see same-file.ts.
import { isSameEntryForRename } from '../utilities/same-file';

import { getTokenSource, isResolved } from '../utilities/token-source';
import type { TokenSource } from '../utilities/token-source-contract';
import { ETHEREUM_MAINNET, TEZOS_MAINNET } from '../utilities/chain-id';

interface EnrichOptions {
  output?: string;
  force: boolean;
  chainId?: string;
  verbose: boolean;
}

/**
 * EVM_CHAIN_ID is the shape --chain-id accepts: a CAIP-2 `eip155` chain id
 * with a decimal reference. It is stamped only onto `evm` contracts, so any
 * other namespace would write a pair the DP-1 schema refuses.
 */
const EVM_CHAIN_ID = /^eip155:[1-9][0-9]*$/;

/**
 * parseChainIdOption validates --chain-id before anything is read or looked
 * up, so a typo fails fast instead of being written into the playlist.
 *
 * @param value - The flag's raw value
 * @returns The chain id, trimmed
 * @throws Error naming the expected shape
 */
export function parseChainIdOption(value: string): string {
  const trimmed = value.trim();
  if (!EVM_CHAIN_ID.test(trimmed)) {
    throw new Error(
      `--chain-id must be an EVM CAIP-2 chain id such as eip155:1 (Ethereum) or eip155:8453 (Base), got "${value}"`
    );
  }
  return trimmed;
}

/** The open file the atomic write drives. Structural, so a real `FileHandle` satisfies it. */
export interface AtomicWriteHandle {
  chmod(mode: number): Promise<void>;
  chown(uid: number, gid: number): Promise<void>;
  stat(): Promise<{ mode: number }>;
  writeFile(data: string): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

/**
 * The filesystem surface `writePlaylistAtomically` uses.
 *
 * Injected only so tests can reach the permission sequence. The interesting
 * case — a chown that SUCCEEDS and clears the set-user-ID and set-group-ID
 * bits — cannot be produced on a real filesystem without root, and a test that
 * needs root is a test that does not run. Everything else in this file still
 * goes through the real `fs`.
 */
export interface AtomicWriteFs {
  lstat(path: string): Promise<{ isSymbolicLink(): boolean }>;
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<{ mode: number; uid: number; gid: number }>;
  open(path: string, flags: string, mode?: number): Promise<AtomicWriteHandle>;
  rm(path: string, options: { force: boolean }): Promise<void>;
  readFile(path: string): Promise<Buffer>;
  rename(from: string, to: string): Promise<void>;
}

/**
 * writePlaylistAtomically replaces a file only once the new bytes are safely on
 * disk.
 *
 * The default destination is the input file, and a plain write truncates it
 * first. Enrichment runs after a network lookup that can be slow (minutes on
 * the indexer, which warms unseen tokens), so the window between truncation and a complete write is a
 * window in which an interruption, a full disk, or an I/O error leaves the
 * curator with an empty or half-written playlist and no copy of what they had.
 * A rename within the same directory is atomic, so the original file survives
 * intact until the replacement is complete.
 *
 * The temporary file is created alongside the destination rather than in the
 * system temp directory: rename is only atomic within a filesystem, and those
 * are not guaranteed to be the same one.
 *
 * Exported for tests: whether a destination counts as the input depends on this
 * function's rename semantics, and pairing it with the wrong predicate is a
 * mistake that has already been made once.
 */
export async function writePlaylistAtomically(
  destination: string,
  contents: string,
  expectedDigest?: string,
  filesystem: AtomicWriteFs = fs
): Promise<boolean> {
  // Follow a symlink to its target before replacing anything. rename() would
  // replace the link itself, silently detaching a playlist that other paths
  // reach through that name while reporting success.
  let target = destination;
  const existing = await filesystem.lstat(destination).catch(() => null);
  if (existing?.isSymbolicLink()) {
    target = await filesystem.realpath(destination);
  }

  const temporary = join(
    dirname(target),
    `.${basename(target)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  );

  // What a replacement preserves, and what it cannot.
  //
  // Preserved: the permission mode — applied before the file holds anything,
  // then restored and verified against the inode after each of the two things
  // that clear set-user-ID and set-group-ID, which are the chown and the write
  // itself — and the owner and group, where a failed chown refuses the
  // replacement outright. Those are what decide access for a file whose
  // permissions are described by mode bits alone, which is the common case.
  // Where any of it cannot be reproduced the write is refused rather than
  // completed with different access.
  //
  // NOT preserved: access-control lists. A replacement is a new inode, and a
  // new inode's ACL comes from the directory's default ACL, not from the file
  // being replaced — so named entries granting or denying specific users and
  // groups are gone, and whatever the directory hands out is there instead.
  // Mode bits cannot carry them across, because mode bits cannot describe a
  // named entry at all: on Linux the group bits are the POSIX mask rather than
  // the group's own permissions, macOS extended ACLs are evaluated ahead of the
  // mode and ignore the mask entirely, and Windows ACLs are not mode bits in
  // any sense. Node exposes no portable way to read an ACL, let alone reapply
  // one, so this is a limit of the replacement strategy and not an oversight
  // that a few more syscalls would close. Reading the mode and finding it
  // unchanged proves nothing about whether access widened or narrowed.
  //
  // What to do when it matters: enrich to a fresh name with `--output`, in a
  // directory whose access is what you want the result to have. That is a
  // create rather than a replace, so nothing is silently reassigned — the new
  // file simply has the access its directory gives it, visibly.
  //
  // The destination's mode has to be known before the file exists, not after
  // it holds the contents. Creating at the default 0o666-minus-umask and
  // chmod'ing afterwards leaves the enriched playlist readable by other local
  // users for the length of the write — short, but a disclosure window on a
  // file the curator deliberately restricted.
  const current = await filesystem.stat(target).catch(() => null);
  const mode = current ? current.mode & 0o7777 : undefined;

  try {
    // 'wx' fails rather than truncating if the name somehow exists, so a
    // collision can never destroy another process's work in progress.
    const handle = await filesystem.open(temporary, 'wx', mode);
    try {
      // open() applies the mode through umask, which can strip bits the
      // destination had. chmod is not subject to umask, so this restores the
      // exact mode — still before any bytes are written. It runs here, before
      // the chown below, so the disclosure window stays closed even though
      // chown will undo part of it.
      if (mode !== undefined) {
        await handle.chmod(mode);
      }
      // A replacement is a new inode, so it carries this process's ownership
      // rather than the destination's. Silently reassigning a playlist that
      // belongs to another user or a shared group can lock collaborators out
      // of it, or widen who can reach it. Carry the ownership across, and when
      // that is not permitted refuse the in-place replacement instead of
      // completing it with different access than the file had.
      //
      // Only where POSIX identity exists. Windows has no getuid/getgid and
      // reports uid and gid as 0 on every stat, so the comparison there would
      // always "differ" and chown a file whose ownership never moved. (libuv
      // makes fchown a no-op on Windows, so nothing would break — but the
      // branch would be asserting something it cannot know.)
      const uid = process.getuid?.();
      const gid = process.getgid?.();
      const canCompareOwnership = uid !== undefined && gid !== undefined;
      if (current && canCompareOwnership && (current.uid !== uid || current.gid !== gid)) {
        try {
          await handle.chown(current.uid, current.gid);
        } catch {
          await filesystem.rm(temporary, { force: true }).catch(() => undefined);
          throw new OwnershipError(target, 'ownership');
        }
        // chown clears set-user-ID and set-group-ID. POSIX requires it of any
        // chown by a process without appropriate privileges, and Linux does it
        // for an executable regardless — the whole point is that a setuid file
        // must not survive changing hands, since it would then run as its new
        // owner. Correct in general, and wrong for this one case: the file is
        // not changing hands, it is being restored to the hands it was already
        // in. The restore happens just below, in the same step that verifies
        // it.
      }

      // Verify against the inode rather than trusting the calls above.
      //
      // Both chmod calls can report success and still leave a different mode:
      // restoring set-group-ID needs the caller to be in the file's group, and
      // a filesystem may decline the bit outright. Every one of those endings
      // is the same fact — this replacement would not carry the access the
      // original had — and the whole reason the ownership branch refuses is
      // that completing such a write silently is worse than not writing.
      //
      // Checked here so a refusal costs nothing already on disk, and again
      // after the write below, which can undo it.
      await requirePreservedMode(handle, mode, temporary, target, filesystem);

      await handle.writeFile(contents);

      // Write clears set-user-ID and set-group-ID too, for the same reason
      // chown does: POSIX permits it on any write to a regular file by a
      // process without appropriate privileges, and Linux does it. So the
      // check above was necessary and not sufficient — a mode that passed it
      // could still be renamed into place as 0o0750 where the original was
      // 0o6750. Restore and verify once more, with nothing left that can
      // change it: after this point the file is only synced and renamed.
      //
      // The earlier chmod still cannot move here. It is what keeps the
      // enriched contents from being briefly world-readable, and that window
      // opens the moment bytes exist.
      await requirePreservedMode(handle, mode, temporary, target, filesystem);

      // rename() is atomic against concurrent readers but says nothing about
      // power loss: the directory entry can reach disk before the data it
      // points at. Without this a crash mid-write can leave the playlist
      // present and empty, which is the outcome the temporary file exists to
      // prevent. Sync the contents first, then the directory entry after.
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Checked here, as late as the sequence allows: everything expensive is
    // already done, so the interval between this read and the rename below is
    // a few syscalls rather than the minutes a lookup takes.
    //
    // It narrows the race; it cannot close it. Comparing and then replacing is
    // not atomic against an editor that does not participate in any protocol,
    // and nothing available in userspace makes it so — every tool that edits a
    // file in place carries this. Passing no digest (a distinct --output) opts
    // out entirely, which is the safe path when a file is being actively
    // edited.
    if (expectedDigest !== undefined) {
      const current = await filesystem.readFile(target).catch(() => null);
      const digest = current && createHash('sha256').update(current).digest('hex');
      if (digest !== expectedDigest) {
        await filesystem.rm(temporary, { force: true }).catch(() => undefined);
        return false;
      }
    }
    await filesystem.rename(temporary, target);
    await syncDirectory(dirname(target), filesystem);
    return true;
  } catch (error) {
    await filesystem.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * OwnershipError marks a refusal to replace a file whose ownership this
 * process cannot reproduce, so the caller can explain it rather than print a
 * bare errno.
 */
class OwnershipError extends Error {
  constructor(
    readonly target: string,
    readonly kind: 'ownership' | 'permissions' = 'ownership'
  ) {
    super(`cannot preserve ${kind} of ${target}`);
    this.name = 'OwnershipError';
  }
}

/**
 * requirePreservedMode re-applies the destination's mode to the replacement and
 * proves it took.
 *
 * Called twice, because two different operations clear set-user-ID and
 * set-group-ID and both sit between the first chmod and the rename: chown does
 * it, and so does an unprivileged write to a regular file. POSIX permits the
 * clearing in both cases and Linux performs it, so a mode verified before the
 * write can still reach the destination as something narrower.
 *
 * Verified against the inode rather than inferred from the calls, because a
 * chmod can report success and still not take: restoring set-group-ID needs the
 * caller to be in the file's group, and a filesystem may decline the bit
 * outright. Every one of those endings is the same fact — this replacement
 * would not carry the access the original had — and completing such a write
 * silently is precisely what the ownership refusal exists to prevent.
 *
 * A destination that did not exist has no mode to preserve, so this is a no-op.
 *
 * @param handle - Open temporary file that will be renamed over the destination
 * @param mode - Permission bits the destination carried, or undefined
 * @param temporary - Path of the temporary file, removed on refusal
 * @param target - Destination, named in the refusal
 * @param filesystem - Filesystem in use
 * @throws OwnershipError when the mode cannot be reproduced
 */
async function requirePreservedMode(
  handle: AtomicWriteHandle,
  mode: number | undefined,
  temporary: string,
  target: string,
  filesystem: AtomicWriteFs
): Promise<void> {
  if (mode === undefined) {
    return;
  }
  await handle.chmod(mode);
  const written = await handle.stat();
  if ((written.mode & 0o7777) !== mode) {
    await filesystem.rm(temporary, { force: true }).catch(() => undefined);
    throw new OwnershipError(target, 'permissions');
  }
}

/**
 * syncDirectory flushes a directory entry so a rename survives power loss.
 *
 * Best-effort by design. Directory fsync is not portable — Windows rejects it
 * outright — and a durability barrier that cannot be raised is not a reason to
 * fail a write that has already succeeded. The data itself was synced before
 * the rename, so the worst case here is the old name surviving a crash, not a
 * corrupt file.
 */
async function syncDirectory(directory: string, filesystem: AtomicWriteFs): Promise<void> {
  try {
    const handle = await filesystem.open(directory, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    /* not supported on this platform or filesystem */
  }
}

/**
 * reportInvalid prints structural validation diagnostics and exits non-zero.
 *
 * Enrichment refuses to work on a document DP-1 rejects, and refuses to write
 * one. Writing an invalid playlist would replace the operator's file with
 * something sign, publish, and display all reject later, having reported success.
 */
function reportInvalid(
  stage: string,
  result: { error?: string; details?: Array<{ path: string; message: string }> }
): never {
  console.error(chalk.red(`\n${stage}`));
  if (result.error) {
    console.error(chalk.dim(`  ${result.error}`));
  }
  for (const detail of result.details ?? []) {
    console.error(chalk.dim(`  ${detail.path}: ${detail.message}`));
  }
  console.error(chalk.dim('\n  The file was left unchanged.\n'));
  process.exit(1);
}

/**
 * SKIP_COPY explains each skip in the operator's terms rather than the code's.
 * `no-provenance` is the one a person can act on, so it says what to add.
 */
/**
 * lookupNetworksOrMainnet asks the token source which networks it looks up.
 *
 * When it cannot say (Raster's list comes from the source resolver, which may
 * be unreachable), enrichment still runs on Ethereum and Tezos mainnet, which
 * every source covers, and says so: items on other networks are then skipped
 * as unsupported rather than the whole run failing.
 */
async function lookupNetworksOrMainnet(source: TokenSource): Promise<ReadonlySet<string>> {
  try {
    return await source.lookupNetworks();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(
      chalk.yellow(
        `  Could not read the networks the token source looks up (${message});` +
          ' looking up Ethereum and Tezos mainnet only.'
      )
    );
    return new Set([ETHEREUM_MAINNET, TEZOS_MAINNET]);
  }
}

const SKIP_COPY: Record<SkippedItem['reason'], string> = {
  'already-labelled': 'already has a manifest (use --force to replace)',
  'external-ref': 'carries an external ref, which outranks an inline manifest',
  'no-provenance': 'no provenance.contract chain/address/tokenId to look up',
  'ambiguous-chain':
    'chain "evm" names no network; pass --chain-id (e.g. eip155:1) to state it, or add provenance.contract.chainId',
  'unsupported-network': 'its network is not one the token source can look up',
  // The lookup adapter keeps only resolved tokens, so there is no per-item
  // reason to relay here.
  'not-indexed': 'the token source returned nothing for it',
  'no-metadata': 'the token source resolved it but has no artist, description, or still image',
};

export const enrichCommand = new Command('enrich')
  .description('Add missing artist, title, and thumbnail metadata to a playlist')
  .argument('<file>', 'Path to the DP-1 playlist file')
  .option('-o, --output <filename>', 'Write here instead of overwriting the input')
  .option('--force', 'Replace manifests that already exist', false)
  .option(
    '--chain-id <caip2>',
    'Network of every "evm" contract that names none, e.g. eip155:1. It is written into ' +
      'those contracts (DP-1 v1.2.0 chainId). Without it they are skipped, because "evm" ' +
      'names a family and the wrong network yields another artwork.',
    parseChainIdOption
  )
  .option('-v, --verbose', 'Show detailed output', false)
  .action(async (file: string, options: EnrichOptions) => {
    try {
      console.log(chalk.blue('\nEnrich playlist\n'));

      // Hash the exact bytes parsed, not a stat taken afterwards: an edit
      // between the read and the stat would leave the snapshot describing
      // newer content while enrichment still worked from the older bytes.
      const original = await fs.readFile(file);
      const originalDigest = createHash('sha256').update(original).digest('hex');
      const playlist = JSON.parse(original.toString('utf-8')) as Dp1Playlist;
      const total = Array.isArray(playlist.items) ? playlist.items.length : 0;
      if (total === 0) {
        console.error(chalk.red('That playlist has no items.'));
        process.exit(1);
      }

      // Validate before spending time on token lookups for a document
      // that was never going to be writable.
      const before = await validatePlaylist(playlist);
      if (!before.valid) {
        reportInvalid('That playlist is not valid DP-1:', before);
      }

      // Warming previously-unseen tokens can take minutes, so a human watching
      // this needs to see it move. Matches the progress line `find` prints.
      let printedProgress = false;
      const onProgress = (done: number, count: number): void => {
        printedProgress = true;
        process.stdout.write(chalk.dim(`\r  ${done}/${count} looked up...`));
      };

      // Enrichment never sets duration (the curator's timing is not ours to
      // touch). The raw results are used rather than bare items so the token
      // source's still rides beside each item: the item itself drops the still
      // whenever it equals the source the token source chose, and enrichment
      // needs it against the curator's source instead.
      const source = getTokenSource();
      const networks = await lookupNetworksOrMainnet(source);
      const lookup: TokenLookup = async (tokens, onProgressCallback) => {
        const results = await source.resolveTokens(tokens, { onProgress: onProgressCallback });
        return results
          .filter(isResolved)
          .map((result) => ({ ...(result.item as IndexerItem), still: result.still }));
      };

      const result = await enrichPlaylistManifests(playlist, lookup, {
        force: options.force,
        chainId: options.chainId,
        networks,
        onProgress,
      });
      if (printedProgress) {
        process.stdout.write('\n');
      }

      // Said before anything is written, so an operator who did not mean to
      // state the network still has the file they started with.
      if (result.stampedChainId > 0) {
        console.log(
          chalk.yellow(
            `\n  ${result.stampedChainId} "evm" contract(s) named no network and now say` +
              `\n  chainId ${options.chainId}, as --chain-id stated. That is a claim about` +
              `\n  the artwork's identity; check it before you sign.`
          )
        );
      }

      const destination = options.output ?? file;
      // A --chain-id stamp is a change too: it is the migration this flag
      // exists for, so it is written even when no manifest was attached.
      // --output names a file the caller expects to find afterwards, so it is
      // written even when nothing was enriched. Overwriting the input on a
      // no-op would be pure risk for no gain, so that case still writes
      // nothing.
      const shouldWrite =
        result.enriched > 0 || result.stampedChainId > 0 || options.output !== undefined;
      if (shouldWrite) {
        // Re-validate the enriched candidate. An inline manifest is schema-
        // checked the same way a fetched one is (playlists extension §3.6), so
        // a malformed manifest from the token source must not reach the file.
        const after = await validatePlaylist(result.playlist);
        if (!after.valid) {
          reportInvalid('Enrichment produced an invalid playlist:', after);
        }
        const replaced = await writePlaylistAtomically(
          destination,
          JSON.stringify(result.playlist, null, 2),
          (await isSameEntryForRename(destination, file)) ? originalDigest : undefined
        );
        if (!replaced) {
          console.error(chalk.red('\nThat playlist changed while the lookup ran.'));
          console.error(
            chalk.dim(
              '  Enrichment was computed from the earlier version, so writing it\n' +
                '  would discard whatever changed. Nothing was written. Re-run to\n' +
                '  enrich the current file, or pass -o to write somewhere else.\n'
            )
          );
          process.exit(1);
        }
      }

      console.log(
        result.enriched > 0
          ? chalk.green(`\n${result.enriched} of ${total} item(s) enriched`)
          : chalk.yellow('\nNothing to enrich')
      );
      if (shouldWrite) {
        console.log(chalk.dim(`  Output: ${destination}`));
      }

      if (result.skipped.length > 0) {
        const shown = options.verbose ? result.skipped : result.skipped.slice(0, 10);
        console.log(chalk.dim(`\n  Skipped ${result.skipped.length}:`));
        for (const skip of shown) {
          console.log(chalk.dim(`    ${skip.title} — ${SKIP_COPY[skip.reason]}`));
        }
        if (shown.length < result.skipped.length) {
          console.log(
            chalk.dim(`    ...and ${result.skipped.length - shown.length} more (-v to list)`)
          );
        }
      }

      // Say this loudly. A signed playlist that silently lost its envelope
      // fails at the device, which is the worst place to discover it.
      if (result.signatureInvalidated) {
        console.log(chalk.yellow('\n  Signature removed — the document changed.'));
        console.log(chalk.dim(`  Re-sign before displaying: ff-cli sign ${destination}`));
      }
      console.log();
    } catch (error) {
      if (error instanceof OwnershipError) {
        // Two endings, one remedy. Say which one it was: "belongs to another user" sends someone to
        // check ownership, and that is the wrong place to look when the ownership carried across fine
        // and a set-group-ID bit is what could not be reproduced.
        console.error(
          chalk.red(
            error.kind === 'ownership'
              ? '\nThat playlist belongs to another user or group.'
              : '\nThat playlist has permissions this replacement cannot reproduce.'
          )
        );
        console.error(
          chalk.dim(
            (error.kind === 'ownership'
              ? `  Replacing it in place would hand it to you and could lock others out,\n`
              : `  Replacing it in place would give it access the original did not have,\n`) +
              `  so nothing was written. Write elsewhere instead:\n` +
              `    ff-cli enrich ${error.target} -o enriched.json\n`
          )
        );
        process.exit(1);
      }
      console.error(chalk.red('\nError:'), (error as Error).message);
      if (options.verbose) {
        console.error(chalk.dim((error as Error).stack));
      }
      process.exit(1);
    }
  });
