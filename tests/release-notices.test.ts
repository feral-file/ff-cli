import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { notifyReleases } from '../src/utilities/release-notices';

const day = 86400000;
const notes = [
  '### FF OS 3.2.6 — Downloads',
  '### Feral File Mobile App 1.9.47 — Profiles',
  '### ff-cli 4.7.3 — Find',
  '### FF OS 3.2.5 — Older',
].join('\n');

function fixture(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ff-notices-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const messages: string[] = [];
  let requests = 0;
  const sources = { notes, npm: '4.7.3' };
  const run = (now: number) =>
    notifyReleases('4.7.3', {
      dir,
      now,
      write: (text) => messages.push(text),
      fetchFn: async (url, init) => {
        requests++;
        assert.ok(init?.signal);
        if (String(url).includes('registry.npmjs.org')) {
          return Response.json({ version: sources.npm });
        }
        if (!sources.notes) {
          throw new Error('unreachable');
        }
        return new Response(sources.notes);
      },
    });
  return { run, messages, sources, requests: () => requests };
}

test('only the newest initial headlines, then every new release exactly once', async (t) => {
  const { run, messages, sources, requests } = fixture(t);
  await Promise.all([run(1), run(1)]);
  await run(2);
  assert.equal(requests(), 2);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /FF OS 3.2.6.*Downloads/s);
  assert.match(messages[0], /Mobile App 1.9.47/);
  assert.match(messages[0], /ff-cli 4.7.3/);
  assert.doesNotMatch(messages[0], /Older|npm i/);
  sources.notes =
    '### FF OS 3.2.10 — Ten\n### FF OS 3.2.9 — Nine\n### FF OS 3.2.9 — Duplicate\n' + notes;
  await run(day + 1);
  assert.match(messages[1], /Ten.*Nine/s);
  assert.doesNotMatch(messages[1], /Duplicate|Downloads|Mobile App|ff-cli|npm i/);
  sources.notes = notes;
  await run(2 * day + 1);
  assert.equal(messages.length, 2);
});

test('npm can advance without notes and the two checks recover independently', async (t) => {
  const { run, messages, sources } = fixture(t);
  sources.notes = '';
  sources.npm = '4.7.10';
  await run(1);
  assert.match(messages[0], /4\.7\.10.*npm i -g @feralfile\/cli/s);
  sources.notes = notes;
  await run(day + 1);
  assert.match(messages[1], /Downloads/);
  assert.doesNotMatch(messages[1], /npm i/);
  sources.npm = '4.7.9';
  await run(2 * day + 1);
  sources.npm = '5.0.0';
  await run(3 * day + 1);
  assert.equal(messages.length, 3);
  assert.match(messages[2], /5\.0\.0/);
  assert.doesNotMatch(messages[2], /Downloads/);
});

test('invalid npm versions and terminal controls never reach the terminal', async (t) => {
  const { run, messages, sources } = fixture(t);
  sources.npm = '4.7.99-beta.1';
  sources.notes = '### FF OS 3.2.7 — Hello\x1b[2J world';
  await run(1);
  assert.match(messages[0], /Hello/);
  assert.doesNotMatch(messages[0], /\x1b|npm i/);
});
