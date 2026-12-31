# ff-cli

A small Node.js CLI for building DP-1 playlists of digital art.

**Runtime:** Node.js 22 or newer (matches CI and the `dp1-js` dependency). That engine floor is a **breaking** change if you previously used Node 18 or 20—check the **GitHub Release** for the version you move to; release authors follow `docs/RELEASING.md` so the notes stay explicit.

ff-cli is a set of deterministic commands for building DP-1–conformant playlists and displaying them on an Art Computer: schema validation, indexing, JSON‑LD, signing, and device delivery. There's no built-in chat — natural language belongs in your coding agent (Claude Code, Codex), which drives ff-cli through the `ff-control` skill (see [Use with Claude Code](#use-with-claude-code)). No LLM API key required.

## Install

```bash
npm i -g @feralfile/cli
```

This installs a complete package (including `config.json.example` and the bundled `dp1-js`). Requires Node.js 22+.

## One-off Usage (npx)

```bash
npx @feralfile/cli setup
npx @feralfile/cli find https://www.artblocks.io/collection/ringers-by-dmitri-cherniak --display
```

## Quick Start

```bash
ff-cli setup
ff-cli find https://objkt.com/tokens/hicetnunc/111068 --display
ff-cli display "https://example.com/video.mp4"
ff-cli display "https://example.com/"          # any web page
```

If you need manual config actions instead of guided setup:

```bash
ff-cli config init
ff-cli config validate
```

### Non-interactive setup (agents / CI)

`ff-cli setup` is fully scriptable — no TTY required. It runs non-interactively when stdin is not a terminal, or when you pass `-y/--non-interactive`, and takes flags for every step:

```bash
# Register a device, no prompts. Generates a signing key only when none is configured,
# and keeps one that is.
ff-cli setup --non-interactive \
  --device-host http://192.168.1.50:1111 \
  --device-name "Living Room"

# Or supply your own key (base64 PKCS#8 DER, 32-byte seed as hex/base64, or PEM)
ff-cli setup -y --key "<private-key>"
```

`--generate-key`, `--key`, and `--key-file` refuse to replace a signing key that is already configured, because that key owns the playlists you published. Add `--force` only when you mean to replace it.

Without a terminal, `find` needs `-y` (it displays by default; add `--no-display` to only save). A question with no terminal to answer it exits 1 and names the flag.

Device pairing is also scriptable on its own: `ff-cli device add --host http://<ip>:1111 --name <name>` skips mDNS discovery entirely.

On FF OS with secure control, an FF1 only accepts commands from controllers an owner added. `ff-cli device pair <name>` shows a QR code; an owner scans it with **Add controller** in the Feral File app, checks that the app shows the same six-digit number ff-cli prints, and taps Add; ff-cli enrolls with the role they picked. Pairing needs an internet connection and an FF1 that already has an owner (ff-cli cannot be the first owner); `--resume` finishes a pairing an owner already approved, and `ff-cli device unpair <name>` revokes ff-cli on the FF1 before deleting its keys. FF1s without secure control pair through a one-time code ("Pair with ff-cli" in the app) that hands over relayer access; ff-cli picks the path from the FF1's status, and `--topic-handoff` forces the one-time code. Details: [docs/CONFIGURATION.md](./docs/CONFIGURATION.md#secure-control-pairing).

## Find an artwork

`ff-cli find` resolves a URL, raw `chain:contract:tokenId`, or a wallet address into a DP-1 playlist ready to display. The focus is computational and generative art; PFP collections and pre-ERC-721 contracts have limits noted below.

```bash
# Most satisfying: paste a URL, display it on your FF1
ff-cli find https://www.artblocks.io/collection/ringers-by-dmitri-cherniak --display

# Tezos / hic et nunc via Objkt (the alias resolves to a KT1 contract)
ff-cli find https://objkt.com/tokens/hicetnunc/111068 --display

# Feral File artwork, series, or show (read from the DP-1 document the page publishes)
ff-cli find https://feralfile.com/artworks/f0240e04d64717e319584957f6a83954b029254ad1260b6320472ea8c0c5b1cf --display

# Save without displaying
ff-cli find ethereum:0xababababab20053426ad1c782de9ea8444358070:5001410 --output send-receive.json
```

Sources: Art Blocks, Objkt, fxhash (canonical `/gentk/...`, live `/iteration/{slug}`, and project pages `/project/{slug}` / `/generative/{slug}`), OpenSea, SuperRare, Feral File, Neort (`/art/{id}`), raw on-chain coords, wallet addresses. Run `ff-cli find --help` for the full input list.

**Known limitations**

- **CryptoPunks (original)** don't index — the contract predates ERC-721 ([ff-indexer-v2#83](https://github.com/feral-file/ff-indexer-v2/issues/83)). The opt-in Raster token source resolves them.
- **Mainstream PFPs** (Azuki, BAYC, Pudgy Penguins) build a single-item playlist instead of a series — Raster's curation is effectively the series allowlist.
- **Indexer 502s on burst load** are intermittent ([ff-indexer-v2#82](https://github.com/feral-file/ff-indexer-v2/issues/82)) — retry clears or use `--limit N`.
- **The Raster token source is opt-in and under evaluation** (`tokenSource: "raster"`). It cannot list a contract, its Feral File metadata is a snapshot (an evolving work displays the version Raster recorded), and some Feral File works point at a retired image host and display black. See [docs/CONFIGURATION.md](docs/CONFIGURATION.md#tokensource).

## Use with Claude Code

ff-cli ships a [Claude Code](https://docs.claude.com/en/docs/claude-code) skill at `skills/ff-control/SKILL.md`. Install it once:

```bash
d="$(mktemp -d)" && git clone --depth=1 https://github.com/feral-file/ff-cli "$d" \
  && mkdir -p ~/.claude/skills && cp -r "$d/skills/ff-control" ~/.claude/skills/
```

Claude Code will surface it when you ask to build a playlist, display an artwork or URL on an Art Computer, or publish to a feed. The skill validates config, builds, validates the playlist, and sends or publishes — reporting the failing command + exit code if anything breaks. Full prompt and exact flow: [`skills/ff-control/SKILL.md`](./skills/ff-control/SKILL.md).

## Use with Codex

ff-cli ships the same `ff-control` skill in Codex's native skill format. Install it once:

```bash
d="$(mktemp -d)" && git clone --depth=1 https://github.com/feral-file/ff-cli "$d" \
  && mkdir -p ~/.codex/skills && cp -r "$d/skills/ff-control" ~/.codex/skills/
```

Codex will surface it when you ask to build a playlist, display an artwork or URL on an Art Computer, or publish to a feed. The installed skill is `skills/ff-control/SKILL.md`, so the execution flow stays defined in one place. Codex metadata and exact flow: [`skills/ff-control/agents/openai.yaml`](./skills/ff-control/agents/openai.yaml), [`skills/ff-control/SKILL.md`](./skills/ff-control/SKILL.md).

## Dev Quick Start

```bash
npm ci
npm run dev -- setup
npm run dev -- find https://objkt.com/tokens/hicetnunc/111068 --display
npm run dev -- display "https://example.com/video.mp4"
```

## Documentation

- Getting started and usage: `./docs/README.md`
- Configuration: `./docs/CONFIGURATION.md`
- SSH access: `ff-cli ssh enable|disable` in `./docs/README.md`
- Problem reports to Feral File support: `ff-cli report` in `./docs/README.md`

## Verification

GitHub Actions runs `.github/workflows/ci.yml` for pull requests, pushes to `main`/`master`, and reusable `workflow_call` jobs. CI uses Node.js 22, installs dependencies with `npm ci`, and runs the repo-wide verification entrypoint:

```bash
npm run verify
```

Run the same command locally before opening a PR. It checks formatting, lint, tests, TypeScript build, playlist validation smoke, and config validation smoke without mutating source files.

Other GitHub Actions workflows:

- `.github/workflows/release.yml` reuses CI, verifies the release version, publishes to npm, and checks the published package.
- `.github/workflows/dependency-review.yml` reviews dependency changes on pull requests.
- `.github/workflows/codeql.yml` runs CodeQL analysis on pull requests and pushes to `main`/`master`.

## Scripts

```bash
npm run dev            # Run CLI in dev (tsx)
npm run build          # Build TypeScript
npm run check          # Format check + lint + tests
npm run smoke          # Build + CLI smoke checks
npm run verify         # CI-equivalent validation entrypoint
npm run lint:fix       # Optional mutating lint fix; review changes before committing
```

## License

MIT
