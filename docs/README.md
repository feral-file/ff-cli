# ff-cli Reference

Public command reference for `@feralfile/cli` covering non-obvious behavior beyond `--help`. For installation, quick start, and coding-agent skills, see the [root README](../README.md). For config schema, signing-key rules, Relay v2, and secure control pairing, see [CONFIGURATION.md](./CONFIGURATION.md).

Requires **Node.js 22+**.

## Release notices

After a successful interactive command, ff-cli checks the [public changelog](https://docs.feralfile.com/changelog/) and npm at most once every 24 hours. The two requests run together with a two-second timeout each. The first `###` title identifies the whole changelog. When it changes, ff-cli prints each new title and its release notes above the saved title. On the first check or if the old title is gone, it prints the newest date’s entries. Edits below an unchanged first title stay quiet. Paragraphs and lists are formatted for the terminal. Publication footers stay on the website.

If npm has a newer stable CLI, ff-cli also prints the upgrade command once per available version. It never installs an update. The [required version check](./CONFIGURATION.md#required-version) still runs before commands that contact an FF1.

Notices go to stderr. Pipes, redirected streams, CI, `--json` and `--non-interactive` skip the check. The last check time, first title and last npm upgrade hint live in `release-notices.json` beside your user config. No command arguments or device information are sent.

## Setup & configuration

```bash
ff-cli setup                           # guided interactive setup
ff-cli config init && ff-cli config validate
```

Unattended setup runs automatically without a TTY or with `-y` / `--non-interactive`:

```bash
ff-cli setup --non-interactive --key-file /run/secrets/ff-signing.key \
  --role curator --device-host http://192.168.1.50:1111 --device-name studio
```

- Prefer `--key-file <path>` over `--key` (keeps private keys out of shell history and process lists). Passing both errors; empty/missing files fail without generating a replacement key.
- `setup` refuses to overwrite an existing configured signing key unless `--force` is passed (that key owns playlists you published). See [Where the signing key can come from](./CONFIGURATION.md#where-the-signing-key-can-come-from).

## Two ways to build a playlist

1. **`ff-cli find "<input>"`** — resolves a marketplace URL (Art Blocks, Objkt, fxhash, OpenSea, SuperRare, Feral File, Neort, Verse), raw `chain:contract:tokenId`, or wallet address into a validated DP-1 playlist.
2. **`ff-cli build <params.json>`** — deterministic build from structured `requirements` and `playlistSettings` (JSON file or stdin).

Both fetch metadata, assemble a DP-1 envelope, and validate strictly before writing.

## Commands

Run `ff-cli <command> --help` for full flag syntax. Key semantics and invariants:

### Building & editing playlists

- **`find <input>`** (`-o`, `-l/--limit` default 1024 / max 10000, `--display`/`--no-display`, `-d`, `--publish`, `-s`, `-y/--yes`, `--skip-verify`)
  - Resolves via Feral File's source resolver (Neort directly). A token in a multi-unique series builds the whole series; identical editions build one item.
  - Collection/show pages (including `feralfile.com`) use the page's declared DP-1 playlist as delivered, preserving off-chain/Bitmark items and playlist `defaults`.
  - Wallet addresses build one work by the artist if Raster recognizes an artist, else list wallet holdings (use `build` + `query_address` to always list holdings).
  - Without a TTY, pass `-y` (it displays by default unless `-o`, `--publish`, or `--no-display` is given); interactive prompts without a TTY exit `1`.
- **`build [params.json]`** (`-o`, `-v`)
  - Requirement types:
    - `build_playlist`: `blockchain` (`ethereum`, `tezos`, or any chain listed by `GET /raster/chains` / CAIP-2 id; bare `evm` is refused), `contractAddress`, required `tokenIds` (Raster cannot enumerate contracts), optional `quantity`.
    - `feral_file_artwork`: `artworkId` or `/exhibitions/artwork/{id}` URL.
    - `query_address`: `ownerAddress`, optional `quantity`, optional `includeContracts`.
    - `fetch_feed`: `playlistName`, `quantity`.
  - `playlistSettings`: `title`, `durationPerItem`, `preserveOrder` (`false` shuffles), `deviceName`.
  - Exits `1` if any requirement fails/misses named `tokenIds` or device display fails (still saves partial output when items were collected; writes nothing if empty).
- **`enrich <file>`** (`-o`, `--force`, `--chain-id <caip2>`, `-v`)
  - Fills missing `inlineManifest` metadata from Raster by `provenance.contract` without altering `source`, `duration`, `title`, or `id` (leaves items with external `ref` untouched; Raster supplies no thumbnails).
  - Bare `evm` contracts without `chainId` are skipped unless `--chain-id` (e.g. `eip155:1`) is given and written into them.
  - Drops existing signatures whenever the file changes — re-sign afterward (`ff-cli sign playlist.json -r curator` if publishing).

### Validation & signing

- **`validate <file-or-url>`** — validates DP-1 structure including playlists-extension (`note`, `curators`, `dynamicQuery`) and content-rating fields; `items: []` is valid only with `dynamicQuery`.
- **`verify <file-or-url>`** — validates structure and signatures separately. `--public-key` (or key derived from `playlist.privateKey`) applies **only** to legacy flat `signature` strings, not v1.1.0 `signatures[]`.
- **`sign <file>`** (`-k/--key`, `--key-file`, `-r/--role`, `-o`, `--replace-signatures`, `--force`)
  - Verifies the resulting `signatures[]` envelope before writing.
  - **Append vs replace:** appends by default (valid only if content did not change). After editing a signed playlist, pass `--replace-signatures` (required before `publish --replace`).
  - **Overwrite & foreign-signature guards:** refuses to overwrite an output path holding a different document unless `--force` is passed. An in-place `--replace-signatures` refuses to discard a still-valid signature from another key (even with `--force`) — write to a new `-o` path instead.

### Publishing & feed management

Feeds use signature-based authorization (no API key). When multiple feeds are configured, pass `-s, --server <index>` (required in non-interactive runs).

- **`publish <file>`** (`-s`, `--replace`, `-k/--key`, `--key-file`)
  - Verifies structure and signatures before upload. Enforces that a key declared in `curators[]` signed in the **`curator`** role (prevents publishing an unreplaceable/undeletable ownerless playlist).
  - Plain `publish` signs nothing and refuses `--key`/`--key-file` (sign with `ff-cli sign -r curator` first).
  - `--replace` signs an owner-bound `PUT` intent; `id`, `slug`, `created`, and `curators[]` must match the stored playlist. Plain `publish` never silently upgrades to a replace.
- **`fetch <id-or-url>`** (`-s`, `-o`) — fetches by id, slug, or URL (stdout if `-o` omitted; diagnostics go to stderr). Saves even invalid/unsigned documents with a stderr warning.
- **`unpublish <id-or-url>`** (`-s`, `-y/--yes`, `-k/--key`, `--key-file`) — verifies owner role locally before signing the `DELETE` intent. **Deletion tombstones the playlist ID permanently** (cannot be restored or re-published under the same ID).

### Displaying & offline download

- **`display <source>`** (`-d`, `--web`, `--skip-verify`; legacy alias `play`)
  - Accepts a playlist file, playlist URL, media URL, or web page. Verifies playlists before sending (only synthesized single-URL fallbacks are auto-signed when configured).
  - Web pages declaring `<link rel="alternate" type="application/json" href="…" title="DP-1 playlist">` (e.g. Feral File exhibitions) cast the declared playlist; other marketplace links redirect through `find`. Pass `--web` to display the URL as a plain web page.
  - Refuses `404`/`410`, unresolvable hosts, and non-playlist `.json` URLs rather than casting error pages.
  - On paired FF1s, automatically compresses large playlists (`dp1_call_gz`) when supported, falls back to hosted URL when too large inline, or fails early if over the device's advertised limits. Switches immediately from unreachable LAN to relay on paired devices.
- **`download <file>` / `download --displayed [--index <n>]`** (`-d`, `--no-wait`, `--timeout <seconds>` default `180`)
  - Stores playlist works in the FF1's offline cache (LAN only; controller grant suffices).
  - Requires a local, signed, schema-valid playlist file with static non-`data:` items (no URLs, dynamic playlists, or unexpanded `seriesRegistry` items; no `--skip-verify`). Use `ff-cli fetch` first for feed playlists.
  - `--displayed` caches the work currently on screen (or `--index`, zero-based) without a playlist file (requires FF OS with `displayed` selector and a work carrying a DP-1 `id`).
  - Exits `0` only when every item reaches `ready` with complete coverage (with `--no-wait`, exits `0` once queued, which does not confirm capture).

### Device management, pairing, SSH & support

- **`device <subcommand>`** — `list`, `add` (mDNS or `--host`/`--name`/`--id`), `remove`, `default`, `status` (same as `ff-cli status <name>`), `rename <name> [new-name] [--clear]` (owner), `sleep`, `wake`, `schedule`, `rotate`, `volume`, `panel` (DDC/CI, one setting/command), `settings`, `duration`, `reboot`.
  - Owner-only lifecycle & policy commands: `shutdown`, `update [--check]`, `factory-reset` (deletes local controller keys on confirmed OK), `wifi-setup` (SoftAP, drops Wi-Fi), `content-policy`, `series-playback`, `analytics`, `beta`, `auto-update`, `controllers`, `lan --open|--close`.
  - `revoke <controller-id>` removes ff-cli's own access only. Other controllers are added, changed, and removed in the Feral File app: the FF1 refuses ff-cli for those, whatever its role.
- **`device pair [name]`** (`--label`, `--timeout`, `--resume`, `-y`, `--topic-handoff`) & **`device unpair [name]`** (`-y`)
  - On FF OS with secure control, prints a link/QR (`Add controller` in the Feral File app) and enrolls over relay v2; requires internet and an existing owner on the FF1. Once the owner opens it, the app and ff-cli each show a six-digit number (`Add only if the app shows this number: 123 456`): the owner taps Add only when the two are the same. A code is good for one scan; run `device pair` again for a new one. Keys live in `~/.config/ff-cli/controllers/<device ID>.json` (`0600`). See [CONFIGURATION.md#secure-control-pairing](./CONFIGURATION.md#secure-control-pairing).
  - Legacy FF OS without secure control uses a one-time code (`Pair with ff-cli` in the app; force with `--topic-handoff`).
- **`ssh <enable|disable>`** (`-d`, `--pubkey <path>`, `--ttl <duration>`)
  - Manages temporary support SSH on port 22 (LAN only, FF OS ≥ `1.0.9`). Requires an **owner** grant on secure-control FF OS (paired topic on claimed legacy FF OS).
  - On FF OS with phone confirmation, `ssh enable` also needs a yes from a phone that owns the FF1: ff-cli prints that it is waiting, the owner allows it in the Feral File app, and the command finishes (it waits up to 5 minutes; a no ends it). An FF1 that no phone owns refuses `ssh enable` from ff-cli. SSH closes again after `--ttl`, or 7 days when none is given (older FF OS allows less; the command prints the time applied), and stays open across a restart of the FF1 until then. `ssh disable` asks nobody.
  - SSH always closes again: after `--ttl`, or after 7 days when `--ttl` is omitted or longer. The command prints the time the FF1 applied.
  - Persistent owner SSH on port 2222 over Tailscale is separate (`feral-tailscale`); see [OWNER_TAILSCALE.md](https://github.com/feral-file/ffos/blob/36e25cec84505271a7232d6936bb46a19fab5cfd/docs/OWNER_TAILSCALE.md). Disabling support SSH does not revoke persistent owner access.
- **`report`** (`--message`, `--file`, `--email`, `-d`, `--dry-run`)
  - Files a private report to Feral File support and prints `Support [<id>]` (refuses any report containing the configured signing key).
  - With `-d`, attaches FF1 device ID/version/branch and asks the FF1 (needs **owner** role on secure control) to upload its logs under the same reference. Exits `1` only if the report itself did not reach support.

## Workflow Examples

```bash
# Find, save, and display
ff-cli find https://www.artblocks.io/collection/ringers-by-dmitri-cherniak --display
ff-cli find ethereum:0xababababab20053426ad1c782de9ea8444358070:5001410 -o send-receive.json

# Build from structured params (file or stdin)
ff-cli build examples/params-example.json -o playlist.json

# Enrich an external playlist and re-sign
ff-cli enrich playlist.json --chain-id eip155:1 && ff-cli sign playlist.json -r curator

# Display a declared exhibition, a media URL, or force plain web view
ff-cli display "https://feralfile.com/exhibitions/e-volved-formulae-8an"
ff-cli display --web "https://feralfile.com/"

# Cache a playlist or the currently displayed work for offline playback
ff-cli download playlist.json -d "Living Room Display"
ff-cli download --displayed -d "Living Room Display"

# Publish, edit/replace, and unpublish
ff-cli publish playlist.json -s 0
ff-cli fetch <id> -o playlist.json -s 0
ff-cli sign playlist.json -r curator --replace-signatures --key-file ~/.config/ff-cli/signing.key
ff-cli publish playlist.json --replace -s 0 --key-file ~/.config/ff-cli/signing.key
ff-cli unpublish <id> -s 0 --key-file ~/.config/ff-cli/signing.key

# Pair, inspect controllers, close LAN control, enable SSH, file support report
ff-cli device pair office
ff-cli device controllers office
ff-cli device lan --close office
ff-cli ssh enable --pubkey ~/.ssh/id_ed25519.pub --ttl 30m -d office
ff-cli report -d office --message "Work renders black on FF1" --email you@example.com
```

## Constraints & Links

- **Per-requirement caps (`build`):** `build_playlist` up to 20 with `tokenIds` (100 without), `query_address` up to 100 when numeric (omitted/`"all"` takes the whole wallet), `fetch_feed` up to 20.
- **Media timing:** with no explicit duration, video/audio items omit `duration` and set `display.loop: false` (DP-1 §4.1 natural length); static items use `defaultDuration` (`10` s); generative HTML uses `generativeDuration` (`60` s).
- **Links:** [CONFIGURATION.md](./CONFIGURATION.md) · [RELEASING.md](./RELEASING.md) · [DP-1 spec](https://github.com/display-protocol/dp1)
