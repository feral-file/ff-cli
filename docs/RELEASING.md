# Releasing ff-cli

How releases happen, how to cut one, and what to do when things go sideways.

## Cut a release

For **stable releases** (plain `x.y.z`), use `./scripts/release/cut-release.sh` from a clean `main` checked out at `origin/main`:

```bash
./scripts/release/cut-release.sh <patch|minor|major|x.y.z>
```

Do **not** use `cut-release.sh` for beta pre-releases: it immediately publishes a non-prerelease GitHub Release (`gh release create` without `--prerelease`), which routes `release.yml` to plain `npm publish` without `--tag beta` (rejected by npm 11 for pre-release versions). Use the [Beta releases](#beta-releases) procedure instead.

The script atomically:

1. Verifies you are on a clean `main` matching `origin/main` and runs `npm run verify`.
2. Runs `npm version <bump>` (`.npmrc` pins `tag-version-prefix=` so tags are unprefixed, e.g. `1.2.0`), updating `package.json` and `package-lock.json`, committing, and tagging.
3. Pushes `main` and the tag.
4. Creates the GitHub Release, which triggers `release.yml` (verifies tag == `package.json` version, runs CI, publishes to npm via OIDC with provenance, and confirms the package is live).

**Never push a version tag without creating the GitHub Release:** `release.yml` triggers on the GitHub Release event, so pushing a tag alone silently skips npm publish.

### Beta releases

For pre-release versions containing `beta` (e.g. `1.2.0-beta.0`), start from a clean `main` checked out at `origin/main`:

1. Run `npm run verify`.
2. Bump and commit the version (`npm version 1.2.0-beta.0 -m "chore(release): %s"`), then push `main` and the unprefixed tag (`git push origin main && git push origin 1.2.0-beta.0`).
3. Publish through one of the two beta paths in `release.yml` (both run `npm publish --tag beta --access public --provenance`):
   - **Pre-release GitHub Release (must set prerelease before publication):** create the release with `--prerelease` (`gh release create 1.2.0-beta.0 --prerelease --title 1.2.0-beta.0 --generate-notes`, or check **Set as a pre-release** in the GitHub UI before publishing). Marking a release as pre-release afterward does not alter the original `published` event.
   - **Manual workflow dispatch:** run **Actions → Release → Run workflow** from `main` with the `version` input set to the exact `beta` version in `package.json`.

## How publishing works

The `publish-npm` job in `release.yml` authenticates to npm via **GitHub Actions OIDC** (npm Trusted Publishing):

| Piece | Why |
|---|---|
| `permissions: id-token: write` on the job | Lets GitHub Actions mint an OIDC token at runtime. |
| `node-version: '24'` (only this job) | Node 22's bundled npm 10.x doesn't support OIDC publishing; Node 24 ships npm 11.x. The package's `engines: node >=22` runtime floor for consumers is separate. |
| `npm publish --provenance` | Generates a sigstore SLSA provenance attestation and submits package + attestation to npm. |
| `package.json` `"repository": { "url": "git+https://github.com/feral-file/ff-cli.git" }` | npm cross-checks this against provenance ("built from feral-file/ff-cli") and rejects publishes if it doesn't match. |
| **No `NPM_TOKEN` secret** | OIDC replaces static tokens entirely; do not re-add `NPM_TOKEN`. |

The trust config lives at https://www.npmjs.com/package/@feralfile/cli/access — publisher: GitHub Actions, org `feral-file`, repo `ff-cli`, workflow `release.yml`. Changing the workflow filename, repo, or org breaks publishes until updated there.

## GitHub Actions workflows

- **`ci.yml`** — formatting, lint, tests, build on Node 22 across ubuntu/macos/windows (runs on PRs, pushes to `main`, and via `release.yml`).
- **`release.yml`** — verifies version, runs CI, publishes to npm (Node 24 + OIDC + provenance), and verifies the package is live. Triggers on published GitHub Releases or manual dispatch (beta only).
- **`codeql.yml`**, **`dependency-review.yml`** — security scanning.

## Release notes & required version

Call out breaking changes (including any future `package.json` `engines` floor bump; currently `>=22`) plainly in the GitHub Release description — npm surfaces `engines` inconsistently and operators read release notes first.

### Required version (`cli_update.required_version`)

ff-cli reads `cli_update.required_version` from the remote config document shared with the Feral File app (`https://ff-app-docs.pages.dev/ff-app.json`; see [Required version](./CONFIGURATION.md#required-version)). Installs below it refuse every command that contacts an FF1.

- Raise it on that remote config document **after** the target release is live on npm, using a plain `major.minor.patch`.
- **Note it in release notes:** below the required version, FF1 commands print `ff-cli <installed> is no longer supported. Update: npm i -g @feralfile/cli` and exit `1`, including on the FF1's LAN. Scripts, CI, and agents will fail until updated.
- Installs pick up changes within a day (one read attempt/day). To roll back a bad value, remove the key or lower it; the next successful read replaces the cached file.
- This is a compatibility lever, not a security control (deleting `required-version.json` and blocking the host bypasses it; releases predating the check never read it).

## Troubleshooting

### `404 Not Found - PUT https://registry.npmjs.org/@feralfile%2fcli`

npm reports missing publish access as 404. Verify:

1. The trusted publisher at https://www.npmjs.com/package/@feralfile/cli/access matches org, repo, workflow filename, and environment.
2. The job sets `permissions: id-token: write`.
3. No `NPM_TOKEN` / `NODE_AUTH_TOKEN` env var is set (that switches npm to token auth).

### `422 Unprocessable Entity ... "repository.url" ... expected to match`

Ensure `package.json` has `"repository": { "type": "git", "url": "git+https://github.com/feral-file/ff-cli.git" }` to match the SLSA provenance source repo.

### `npm error code MODULE_NOT_FOUND ... Cannot find module 'promise-retry'`

Do not run `npm install -g npm@latest` on top of a running npm; use a Node version that already bundles the required npm (Node 24 in `publish-npm`).

### `EOTP — This operation requires a one-time password`

Only occurs on manual local publishes with 2FA enabled: pass `--otp <6-digit>` or run in a real TTY. CI uses OIDC and bypasses 2FA.

### `Version mismatch: package.json is X but tag is Y`

`verify-version` caught a mismatch. Align `package.json` with the tag and cut a new release, or recreate the release with the matching tag.

### Release fired but never reached npm

The tag is consumed even on failure (cannot republish the same version). Bump to the next patch version and re-run `./scripts/release/cut-release.sh`. Optionally `gh release delete <tag> --cleanup-tag` for the unpublished release.
