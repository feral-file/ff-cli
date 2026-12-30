import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { getConfigPaths } from '../config';
import { isBelow } from './required-version';

const day = 24 * 60 * 60 * 1000;
const changelog = 'https://docs.feralfile.com/docs/changelog.md';
const registry = 'https://registry.npmjs.org/@feralfile%2fcli/latest';
const heading = /^### (Feral File Mobile App|FF OS|ff-cli) (\d+\.\d+\.\d+) — (.+)$/gm;

interface State {
  attemptedAt: number;
  versions: Record<string, string>;
}

interface Options {
  dir?: string;
  now?: number;
  fetchFn?: typeof fetch;
  write?: (message: string) => void;
}

function readState(file: string): State {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      typeof state?.attemptedAt === 'number' &&
      state.versions &&
      typeof state.versions === 'object' &&
      !Array.isArray(state.versions) &&
      Object.values(state.versions).every(
        (value) => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value)
      )
    ) {
      return state;
    }
  } catch {
    // No usable history. Start with the latest entry per product.
  }
  return { attemptedAt: -Infinity, versions: {} };
}

// Compare each heading against the previous run, not the maximum reached
// during this scan. Several releases can land between two terminal sessions.
function collect(markdown: string, versions: State['versions']): string[] {
  const previous = { ...versions };
  const emitted = new Set<string>();
  const lines: string[] = [];
  for (const [, product, version, title] of markdown.matchAll(heading)) {
    const key = product + ' ' + version;
    if (emitted.has(key)) {
      continue;
    }
    if (previous[product] ? !isBelow(previous[product], version) : versions[product]) {
      continue;
    }
    emitted.add(key);
    if (!versions[product] || isBelow(versions[product], version)) {
      versions[product] = version;
    }
    const text = stripVTControlCharacters(title).replace(/\p{Cc}/gu, ' ');
    lines.push(key + ' — ' + text);
  }
  if (lines.length) {
    lines.push('Release notes: https://docs.feralfile.com/changelog/');
  }
  return lines;
}

async function read(url: string, request: typeof fetch): Promise<string> {
  try {
    const response = await request(url, { signal: AbortSignal.timeout(2000) });
    return response.ok ? await response.text() : '';
  } catch {
    // One unavailable service must not suppress the other.
    return '';
  }
}

/** Best-effort notices for successful interactive commands. No command data is sent. */
export async function notifyReleases(installed: string, options: Options = {}): Promise<void> {
  try {
    const dir = options.dir ?? path.dirname(getConfigPaths().userPath);
    const file = path.join(dir, 'release-notices.json');
    const pending = file + '.pending';
    const now = options.now ?? Date.now();
    const age = now - readState(file).attemptedAt;
    if (age >= 0 && age < day) {
      return;
    }
    fs.mkdirSync(dir, { recursive: true });

    // Claim this check before network I/O. A concurrent command skips it.
    // A process killed before the atomic rename leaves only a stale claim.
    if (fs.existsSync(pending) && Date.now() - fs.statSync(pending).mtimeMs > 60000) {
      fs.unlinkSync(pending);
    }
    fs.writeFileSync(pending, '', { flag: 'wx' });
    try {
      // Another process could have finished between the read and our claim.
      const state = readState(file);
      const elapsed = now - state.attemptedAt;
      if (elapsed >= 0 && elapsed < day) {
        fs.unlinkSync(pending);
        return;
      }
      const request = options.fetchFn ?? fetch;
      const [markdown, metadata] = await Promise.all([
        read(changelog, request),
        read(registry, request),
      ]);
      const lines = collect(markdown, state.versions);
      let latest: unknown;
      try {
        latest = JSON.parse(metadata).version;
      } catch {
        // The registry did not return package metadata.
      }
      if (
        typeof latest === 'string' &&
        isBelow(installed, latest) &&
        isBelow(state.versions.npm ?? installed, latest)
      ) {
        state.versions.npm = latest;
        lines.push('ff-cli ' + latest + ' is available. Update: npm i -g @feralfile/cli');
      }
      state.attemptedAt = now;
      fs.writeFileSync(pending, JSON.stringify(state) + '\n');
      fs.renameSync(pending, file);
      if (lines.length) {
        (options.write ?? console.error)('\n' + lines.join('\n'));
      }
    } catch {
      fs.rmSync(pending, { force: true });
    }
  } catch {
    // Read-only homes, competing checks and write failures never fail the command.
  }
}
