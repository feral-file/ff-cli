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

// Keep paragraph breaks and indent wrapped list items. Treat remote text as
// plain terminal copy, never as terminal formatting instructions.
function renderLine(line: string): string {
  const text = stripVTControlCharacters(line)
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
  const bullet = /^[-*] +/.test(text);
  const width = Math.min(76, process.stderr.columns || 76);
  const words = text.replace(/^[-*] +/, '').split(/\s+/);
  let row = (bullet ? '• ' : '') + words[0];
  const rows: string[] = [];
  for (const word of words.slice(1)) {
    if (row.length + 1 + word.length > width) {
      rows.push(row);
      row = (bullet ? '  ' : '') + word;
    } else {
      row += ' ' + word;
    }
  }
  return [...rows, row].join('\n');
}

// Match the app's section boundaries. The title alone identifies a revision,
// so editing a paragraph never causes another notice.
function collect(markdown: string, state: State): string[] {
  const source = markdown.replace(/\r\n/g, '\n');
  const headings = [...source.matchAll(/^###[ \t]+(\S[^\n]*)/gm)];
  const first = headings[0];
  if (!first || first[1].trim() === state.title) {
    return [];
  }
  const previous = headings.findIndex((h) => h[1].trim() === state.title);
  const entries: string[] = [];
  for (const [index, heading] of headings.entries()) {
    if (index === previous) {
      break;
    }
    const section = source.slice(heading.index + heading[0].length, headings[index + 1]?.index);
    const body = section.split(/^(?:---|Covers |##[ \t]+)/m, 1)[0].trim();
    const title = renderLine(heading[1]);
    entries.push(body ? title + '\n\n' + body.split('\n').map(renderLine).join('\n') : title);
    // No saved heading in the document: show just the newest date.
    if (previous < 0 && /^##[ \t]+/m.test(section)) {
      break;
    }
  }
  state.title = first[1].trim();
  return entries;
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
        (options.write ?? console.error)('\n' + lines.join('\n\n'));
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
