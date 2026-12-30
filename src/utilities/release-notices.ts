import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { getConfigPaths } from '../config';
import { isBelow } from './required-version';

const day = 24 * 60 * 60 * 1000;
const changelog = 'https://docs.feralfile.com/docs/changelog.md';
const registry = 'https://registry.npmjs.org/@feralfile%2fcli/latest';

interface State {
  attemptedAt: number;
  title?: string;
  npm?: string;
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
    if (typeof state?.attemptedAt === 'number') {
      return {
        attemptedAt: state.attemptedAt,
        title: typeof state.title === 'string' ? state.title : undefined,
        npm: typeof state.npm === 'string' ? state.npm : undefined,
      };
    }
  } catch {
    // No usable history. Start with the latest date.
  }
  return { attemptedAt: -Infinity };
}

// Match the mobile app: only the first heading identifies a revision.
// If the old title disappeared, avoid dumping the entire archive.
function collect(markdown: string, state: State): string[] {
  const headings = [...markdown.matchAll(/^###[ \t]+(\S[^\r\n]*)/gm)];
  const first = headings[0];
  if (!first || first[1].trim() === state.title) {
    return [];
  }
  const previous = headings.findIndex((h) => h[1].trim() === state.title);
  const current =
    previous < 0
      ? markdown.slice(first.index).split(/^##[ \t]+/m, 1)[0]
      : markdown.slice(first.index, headings[previous].index);
  state.title = first[1].trim();
  const lines = headings
    .filter((h) => h.index < first.index + current.length)
    .map((h) => stripVTControlCharacters(h[1].trim()).replace(/\p{Cc}/gu, ' '));
  lines.push('Release notes: https://docs.feralfile.com/changelog/');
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
      const lines = collect(markdown, state);
      let latest: unknown;
      try {
        latest = JSON.parse(metadata).version;
      } catch {
        // The registry did not return package metadata.
      }
      if (
        typeof latest === 'string' &&
        isBelow(installed, latest) &&
        isBelow(state.npm ?? installed, latest)
      ) {
        state.npm = latest;
        lines.push('ff-cli ' + latest + ' is available. Update: npm i -g @feralfile/cli');
      }
      if (lines.length) {
        (options.write ?? console.error)('\n' + lines.join('\n'));
      }
      state.attemptedAt = now;
      fs.writeFileSync(pending, JSON.stringify(state) + '\n');
      fs.renameSync(pending, file);
    } catch {
      fs.rmSync(pending, { force: true });
    }
  } catch {
    // Read-only homes, competing checks and write failures never fail the command.
  }
}
