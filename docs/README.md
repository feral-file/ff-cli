# ff-cli Documentation

ff-cli is a set of deterministic commands for building DP-1 (Display Protocol 1) playlists and displaying them on an Art Computer. There's no built-in chat — natural language belongs in your coding agent (Claude Code, Codex), which drives ff-cli through the `ff-control` skill. No LLM API key required. This doc covers install, config, and day‑to‑day usage.

## Install

```bash
npm i -g @feralfile/cli
```

`npm` and `npx` require **Node.js 22 or newer** (see `package.json` `engines`). When a release raises the Node floor, that is a **breaking** change for Node 18/20 users; the GitHub Release for that version should say so explicitly (see `./RELEASING.md` for maintainer guidance).

## Configure

```bash
# Guided setup (recommended)
ff-cli setup
```

Unattended provisioning takes the same flags without prompting. Pass an existing signing key with
`--key-file <path>` rather than `--key`, which puts the key in the process list of a machine nobody is
watching and in whatever shell or CI log recorded the command:

```bash
ff-cli setup --non-interactive --key-file /run/secrets/ff-signing.key \
  --role curator --device-host http://192.168.1.50:1111 --device-name studio
```

`--key` and `--key-file` together is an error, and an empty or unreadable key file is refused rather
than quietly generating a new identity for the machine. Setup also never replaces a signing key that is
already configured: `--generate-key`, `--key`, and `--key-file` refuse when a different key is in place,
because that key owns every playlist you published (`publish --replace` and `unpublish` accept only it).
Add `--force` to replace it anyway. See
[Where the signing key can come from](./CONFIGURATION.md#where-the-signing-key-can-come-from).

See the full configuration reference here: `./CONFIGURATION.md`.

During setup, you can pick FF1 devices to add. Use `ff-cli device add` to add more devices later, and `ff-cli device list` to see what's configured. The first device is the default for `display` commands (override with `-d`).

Manual config path:

```bash
ff-cli config init
ff-cli config validate
```

### config.json structure (minimal)

```json
{
  "defaultDuration": 10,
  "playlist": {
    "privateKey": "your_ed25519_private_key_hex_or_base64_here",
    "curatorName": "YOUR_CURATOR_NAME"
  },
  "feed": { "baseURLs": ["https://feed.feralfile.com/api/v1"] },
  "ff1Devices": {
    "devices": [
      {
        "name": "Living Room Display",
        "host": "http://192.168.1.100:1111"
      }
    ]
  }
}
```

### Environment variables (optional)

See `./CONFIGURATION.md` for environment variable mappings.

## Quick Start

```bash
# Resolve a URL, on-chain coords, or wallet and build a playlist
ff-cli find https://www.artblocks.io/collection/ringers-by-dmitri-cherniak -o playlist.json

# Build and display it on your FF1 in one step
ff-cli find https://objkt.com/tokens/hicetnunc/111068 --display

# Build from pre-structured params (JSON file or stdin)
ff-cli build examples/params-example.json -o playlist.json
```

For development in this repo:

```bash
npm run build
node dist/index.js find https://objkt.com/tokens/hicetnunc/111068 --display
```

If you're running from source without a build, use:

```bash
npm run dev -- find https://objkt.com/tokens/hicetnunc/111068 --display
```

## Two ways to build a playlist

ff-cli is deterministic: no chat, no model orchestration. There are two entry points for assembling a playlist.

1. **`ff-cli find "<input>"`** — resolve a marketplace URL, raw `chain:contract:tokenId`, or wallet address into a DP-1 playlist ready to display. Add `--display` to build and display in one step. This is the fastest path for a single artwork, a collection/series, or a wallet.
2. **`ff-cli build <params.json>`** — build from pre-structured `requirements` and `playlistSettings` (JSON file or stdin). Use this when you already have the contract, token IDs, feed names, or artwork ids and want explicit control over ordering, durations, and title.

Both paths run the same deterministic pipeline: fetch metadata, assemble a DP-1 envelope, and validate it. Validation rejects malformed data rather than passing it through. Natural language lives in your coding agent (Claude Code, Codex) via the `ff-control` skill, which translates a request into one of these two commands.

## Commands (cheat sheet)

- `build [params.json]` – Deterministic build from JSON or stdin. `ff-cli build --help` lists the requirement types and settings
  - Options: `-o, --output <file>`, `-v, --verbose`
  - Exits 1 when any requirement finds nothing or fails, when named `tokenIds` do not all resolve, or when the send to `playlistSettings.deviceName` fails. The playlist is still saved when anything was collected; when nothing was, no file is written
- `validate <file-or-url>` – Validate playlist structure only. The schema follows the fields the playlist carries: playlists-extension fields (such as `note`, `curators` or `dynamicQuery`) and item content-rating fields are checked too, and `items: []` is accepted only with a `dynamicQuery`. `sign`, `verify`, `display` and `publish` parse the same way
- `verify <file-or-url>` – Validate structure and verify signatures. On failure, the CLI labels structure issues separately from signature verification. dp1-js uses `--public-key` (or a key derived from `playlist.privateKey` / `PLAYLIST_PRIVATE_KEY` when omitted) **only** for legacy flat `signature` verification; DP-1 v1.1.0 `signatures[]` envelopes are verified without relying on that argument. If deriving or normalizing key material fails, the CLI prints a warning on stderr and continues without it (legacy verification still requires a usable key when the playlist uses a flat `signature`). The derived key is emitted as PEM. Supported key forms: hex with optional `0x`, PEM, or 32-byte raw public key as hex or base64
- `sign <file>` – Sign playlist with a DP-1 v1.1.0 multi-signature envelope (private key string is forwarded to **`dp1-js`**; same hex or base64 PKCS#8 DER forms as `playlist.privateKey` in `./CONFIGURATION.md`). The command verifies the final envelope before writing output and refuses to persist tampered or otherwise unverifiable `signatures[]`.
  - Options: `-k, --key <privateKey>`, `--key-file <path>`, `-r, --role <role>`, `-o, --output <file>`, `--replace-signatures`, `--force`
  - `--key-file <path>` reads the key from a file instead of the command line, which is where `--key` leaves it in your shell history and in the process list. Same key encodings, same normalization; keep the file private, since the CLI does not check its permissions. `--key` and `--key-file` together is an error, and an empty or unreadable key file is refused rather than falling back to the configured key
  - **It overwrites only a document it has read.** Before writing, the destination is read back and compared with the document being signed; if it holds something else, the run is refused rather than destroying a file the command never inspected. `--force` allows that overwrite, and the report names the file it replaced. A destination holding the *same* document — a copy of the input — is treated as an in-place run, so it is refused only when it would discard a still-valid signature from another key, and `--force` does not override that one. The read and the overwrite are not atomic, so an editor writing in the same instant can still lose its change, as with any in-place tool — a fresh `--output` name is the write that cannot collide. A destination that already exists needs read permission
  - Signing **appends** by default, so repeated runs accumulate endorsements. That is only correct while the signed content is unchanged: editing a signed playlist moves bytes the earlier signatures cover, and the envelope check then refuses to write the result. `--replace-signatures` discards every existing entry — including a feed's own co-signature — and signs the document as it stands. It is the required step before `publish --replace`
  - **An in-place run refuses when it would discard a still-valid signature from another key**, since only its holder could make that signature again: write the result elsewhere with `-o, --output`, which leaves the original where it is. The refusal is about what cannot be recovered — an in-place run still proceeds when the only entries dropped are your own, or ones that no longer verify
  - `--replace-signatures` names each discarded entry by role and the last 8 characters of its `kid`, and verifies it against the document as it now stands. Your own earlier signature is replaced by the same run. Another key's entry that **still verifies** — which is every entry when the content was not edited, since the signing payload excludes `signatures` — is reported as removed; keep the previous file if you want it back. An entry that does **not** verify is reported as exactly that and no more: the command has only the document as it stands, so it cannot tell an edit from an entry that was never valid, and it does not guess. Roles are carried through as found (`agent`, `institution` and `licensor` are as valid as `curator`), and a flat legacy `signature` is reported as not checkable, since it carries no key or role at all
- `display <source>` – Display a playlist file, playlist URL, media URL, or web page on an FF1 device (`play` still works for existing scripts; runs `verify` before sending; only the CLI-synthesized media/web URL fallback is auto-signed when a signing key is configured; use `--skip-verify` to bypass the gate)
  - A web page that declares its DP-1 playlist displays that playlist, not the page. A page declares it in its head with `<link rel="alternate" type="application/json" href="…/playlist.json" title="DP-1 playlist">`; the `href` may be relative. Feral File exhibition pages do, so `display https://feralfile.com/exhibitions/<slug>` displays the exhibition. The declared playlist is verified like any hosted playlist, and one that does not load is an error. `--web` displays the page itself
  - Any other URL that does not load as a playlist is sent as a single item: a media file displays as media, and anything else displays as a web page
  - A URL that answers 404 or 410, a host that does not resolve, and a `.json` URL that does not load as a playlist are refused, so a missing page is never cast as an error page. `--web` checks the first two as well. Other failures to read the URL (a 403 from bot protection, a 5xx, a timeout) still send it, with a note, because the device fetches it itself
  - Marketplace links (Art Blocks, OpenSea, objkt, Feral File, …) that declare no playlist are sent to `find`, which resolves the artwork. `--web` displays the page itself instead
  - Options: `-d, --device <name>`, `--web` (display the URL as a web page, skipping the marketplace redirect), `--skip-verify` (skip signature verification; not recommended)
  - When a structurally valid loaded playlist is unsigned (including `signatures: []`) and a signing key is configured, the verification failure points to `ff-cli sign` before the bypass option. Local file commands are labeled separately for POSIX shells and PowerShell so apostrophes and shell metacharacters stay literal. `sign` reads local files: save a hosted playlist locally, sign it, then upload the signed file to the same URL or display the signed local file.
- `download <file>` – Keep a playlist on an FF1 device so it displays with no network (the Feral File app calls this Download; the device stores the works in its offline cache). `<file>` is a playlist file that lists its items
  - A URL is refused: save the playlist first (`ff-cli fetch <id-or-url> -o playlist.json` for one published to a feed) and download the file, so the command checks exactly the items the device was given. A dynamic playlist, an item with no `source`, and an item with an inline `data:` source are refused too, before anything is sent: the device does not download an inline source, so nothing says whether what it loads is held. An item that names a whole series (`seriesRegistry` provenance with a `seriesId` and no `tokenId`) is refused as well: the device expands it into editions the command cannot check, so list the editions as items of their own, each with its `tokenId`. So is a playlist with a member name the device would read and the command would not, such as `SeriesId` or `DynamicQuery`: the device matches these names in any letter case, so spell them exactly. A playlist that fails the DP-1 schema its fields require (core plus the playlists and content-rating extensions), or carries no signature of any form the schema accepts (`signatures[]`, or the legacy flat `signature`), is refused too (`ff-cli sign` adds a `signatures[]` entry); the signature is checked for presence, not verified, and `download` has no `--skip-verify`
  - `--timeout` bounds the whole wait, status requests included. Addresses are printed without their query string, since a source can be a signed URL
  - By default it waits until every item is held, printing one line per item (title, state, bytes, and whether coverage is complete), then a summary
  - When it waits (the default), it exits 0 only when every item is `ready` with complete coverage, and 1 when any item failed, is held incompletely, was not queued by the device, or was still downloading at the timeout; the message counts each. With `--no-wait` it prints the queued count and exits 0 once the device has queued the playlist: that exit 0 says nothing about what is held
  - Options: `-d, --device <name>`, `--no-wait` (queue and exit), `--timeout <seconds>` (default 180)
  - `download --displayed [--index <n>]` keeps the work the FF1 is displaying, with no playlist file. This includes a work another phone or the default playlist put there. It reads the FF1's list (`checkStatus`), names the work on screen (or the one at `--index`, zero-based) by its position and DP-1 id, and waits for it like a file download. A work with no id is refused, because without one the FF1 cannot confirm the display did not change in between. So is an inline `data:` work. It reads the work from the summary form an FF1 sends for a list too large for one status reply (`getPlaylistItems`) the same way. It needs FF OS with the `displayed` selector (ffos-user#483); an older FF OS answers that it is too old
  - Runs over the local network only. With secure control a controller ("Can display") grant is enough. A device with offline display turned off answers that it cannot keep works
- `find <input>` – Resolve a marketplace URL, raw `chain:contract:tokenId`, or wallet address into a DP-1 playlist ready to display
  - Sources: Art Blocks, Objkt, fxhash, OpenSea, SuperRare, Feral File, Neort, Verse, raw on-chain coordinates, and wallet addresses
  - OpenSea forms: `/assets/ethereum/{contract}/{tokenId}`, `/item/ethereum/{contract}/{tokenId}`, and `/collection/{slug}` (Ethereum collections, resolved by the source resolver)
  - Verse forms: `/items/ethereum/{contract}/{tokenId}` and `/series/{slug}`
  - Options: `-o, --output <path>`, `-l, --limit <n>` (default 1024 works, up to 10000), `--display`, `--no-display` (never cast; combine with `-y` to build and save without displaying; `-p`, `--play` and `--no-play` still work for existing scripts), `-d, --device <name>`, `--publish`, `-s, --server <index>`, `-y, --yes` (skip prompts; without `-o` or `--publish` it displays the playlist on a device, so add `--no-display` to skip casting), `--skip-verify`
  - Links, coordinates, series, and artist addresses are resolved by Feral File's source resolver, which reads Raster and the marketplaces; Neort links are read from Neort directly. A token builds its whole series when it belongs to one of distinct works; editions of one work build one item.
  - A collection or show page is read as the DP-1 playlist the source resolver returns for it, and its items are used as delivered: a work with no Ethereum or Tezos token behind it (off-chain, Bitmark, a plain URL) stays in, and the items keep that playlist's `defaults`. A project page that names a work through one representative token still builds that token's series. A feralfile.com series or show page is always read this way, and falls back to the series listing only when the playlist cannot be read. A delivered `source` the FF1 may not load (a `data:` URI, or over 1024 characters) is kept and reported.
  - A wallet address picks one work by the artist or lists holdings when Raster finds no artist. Use `build` with `query_address` to query holdings directly.
  - When a source resolver lookup for the series or the artist fails, `find` falls back to one token instead of the whole series, and a wallet's holdings instead of an artist's works (see the Source resolver section of CONFIGURATION.md).
  - Without a terminal, pass `-y`: a question with no terminal to answer it fails with exit 1 and names the flag, rather than waiting or exiting 0 with nothing built
- `enrich <file>` – Add missing artist, title, and thumbnail metadata to a playlist that already exists. Resolves each item by its `provenance.contract` and writes an inline Ref Manifest; `source`, `duration`, `title`, and `id` are never touched. Drops the signature when it changes anything, so re-sign afterwards. Raster supplies no still image, so `enrich` adds artist and description but no thumbnail
  - DP-1 `evm` names a chain family rather than a network. An item whose contract carries `chainId` (DP-1 v1.2.0) is looked up on that network; an `evm` contract without one is skipped unless `--chain-id <caip2>` states the network, which is then written into those contracts. Getting that wrong attaches another artwork's metadata
  - Raster looks up Ethereum and Tezos mainnet and every network the source resolver lists at `GET /raster/chains` (Base, Arbitrum One, OP Mainnet, Zora and Shape today). An item on another network is reported, not looked up elsewhere
  - Options: `-o, --output <file>`, `--force` (replace existing manifests), `--chain-id <caip2>` (e.g. `eip155:1`), `-v, --verbose`
- `publish <file>` – Publish a playlist to a feed server (runs `verify` before upload and rejects unsigned or broken playlists)
  - Options: `-s, --server <index>` (server index if multiple configured), `--replace` (replace the playlist already stored under this document id instead of creating a new one), `-k, --key <privateKey>` (signs the replace authorization; `--replace` only), `--key-file <path>` (the same key, read from a file)
  - `--key` and `--key-file` are both refused on a plain `publish`, which signs nothing at request time — it uploads the `signatures[]` envelope the document already carries. Sign the file with `ff-cli sign --key-file` instead
- `fetch <id-or-url>` – Save a published playlist from a feed server. Accepts a playlist id, a slug, or a feed URL. The document goes to `-o` when given and to stdout otherwise (status lines always go to stderr, so `ff-cli fetch <id> > playlist.json` works). This is the starting point for `publish --replace`, which requires the stored `id`, `slug`, and `created`. A document that fails the DP-1 schema its fields require, or carries no signature, is still saved as served and exits 0, with a warning on stderr naming what fails; signatures are not verified
  - Options: `-s, --server <index>`, `-o, --output <file>`. There is no `--key`: a fetch is a plain read and signs nothing
- `unpublish <id-or-url>` – Delete a playlist from a feed server. Accepts a playlist id, a slug, or a feed URL. Requires the signing key to be an owner of the stored playlist, and confirms before deleting
  - Options: `-s, --server <index>`, `-y, --yes` (skip the confirmation), `-k, --key <privateKey>` (signs the delete authorization), `--key-file <path>` (the same key, read from a file)
- `report` – Send a problem report privately to Feral File support and print its reference, `Support [<id>]`. The text comes from `--message` or `--file`, or from stdin when neither is given
  - Options: `--message <text>`, `--file <path>`, `--email <address>` (where support may reply: a bare ASCII address such as `name@example.com`, no display name or angle brackets), `-d, --device <name>` (adds the Art Computer's device ID, FF OS version and branch, and asks it to upload its logs under the same reference), `--dry-run` (print the JSON and send nothing)
  - Exits 1 only when the report did not reach support. See [Report a problem to Feral File support](#report-a-problem-to-feral-file-support)
- `ssh <enable|disable>` – Manage SSH access on an FF1 device
  - Options: `-d, --device <name>`, `--pubkey <path>`, `--ttl <duration>`
- `device list` – List all configured FF1 devices
- `device add` – Add a device with mDNS or manual `--host`, `--name`, and `--id`
  - Options: `--host <host>`, `--name <name>`, `--id <id>`
  - Custom FF OS IDs such as `studio-display` are accepted and keep their case. A manual address update checks LAN status for an ID conflict and refuses to overwrite a different saved identity. Verify the ID in the app, then repeat with an explicit `--id` to correct a stale entry; pairing still verifies the owner-provided profile against that ID.
- `device pair [name]` – Pair ff-cli with an FF1: on FF OS with secure control, show a QR code that an owner scans with "Add controller" in the Feral File app, then enroll with the role the owner picked (needs internet; the FF1 must already have an owner); on FF OS without secure control, display a one-time code for "Pair with ff-cli" in the app and store the relayer access it sends; an FF1 with secure control but no owner yet is not paired: set it up as owner in the app first
  - Options: `--label <label>`, `--timeout <seconds>` (10–600, default 600), `--resume` (finish a pairing an owner already approved), `-y, --yes` (move a corrupt controller file aside without asking), `--topic-handoff` (force the one-time-code path, e.g. when the FF1 is not on this LAN)
- `device controllers [name]` – List an FF1's paired controllers, Play sites with a display grant, and pending requests (owner only)
- `device revoke <controller-id> [name]` – Revoke a controller or deny its pending request (owner only)
- `device lan --open|--close [name]` – Open or close LAN control: when open, anyone on the FF1's network can display art and read its status without pairing (owner only)
- `device status [name]` – Show live FF1 status, sleep state/schedule, and what is displaying (same as `ff-cli status <name>`; `--json` for raw output)
- `device sleep [name]` – Put an FF1 into sleep mode now (`--json` for raw output)
- `device wake [name]` – Wake an FF1 from sleep mode now (`--json` for raw output)
- `device schedule [name]` – Read or update an FF1's sleep schedule (`--enable`, `--disable`, `--sleep <HH:MM>`, `--wake <HH:MM>`, `--days <sun..sat|all|weekdays|weekends>`, `--json`)
- `device rotate [name]` – Rotate screen orientation by 90 degrees (`--counterclockwise`, `--json`)
- `device volume [name]` – Read or set system volume and mute (`--set <0-100>`, `--mute`, `--unmute`, `--json`)
- `device panel [name]` – Read or adjust attached monitor DDC/CI panel settings (one setting per command: `--brightness <0-100>`, `--contrast <0-100>`, `--volume <0-100>`, `--power <on|standby|off>`, `--json`)
- `device settings [name]` – Read or update saved display settings (`--framing <artwork|fit|fill>`, `--scaling <fit|fill|stretch|auto>`, `--tombstone <timed|on|off>`, `--json`)
- `device duration [name]` – Read or set the default item duration override (`--set <seconds|auto>`, `--json`)
- `device reboot [name]` – Reboot an FF1 (`--json`)
- `device shutdown <name>` – Power off an FF1 (owner only; requires confirmation or `-y, --yes`, `--json`)
- `device update [name]` – Check FF OS version (`--check`) or request an FF OS update (owner only, `--json`)
- `device factory-reset <name>` – Factory-reset an FF1 and delete local controller keys on confirmed OK (owner only; requires typed confirmation or `--confirm <name-or-id>`, `--json`)
- `device wifi-setup <name>` – Put an FF1 into SoftAP Wi-Fi setup mode (owner only; drops current Wi-Fi; requires confirmation or `-y, --yes`, `--json`)
- `device content-policy [name]` – Read or update durable content policy (`--mature <on|off>`, `--strict-personal <on|off>`, `--json`; writes require owner)
- `device series-playback [name]` – Read or set device-level series playback override (`--set <auto|first|full|random>`, `--json`; writes require owner)
- `device analytics [name]` – Read or toggle anonymous analytics (`--enable`, `--disable`, `--json`; writes require owner)
- `device beta [name]` – Read or toggle beta features (`--enable`, `--disable`, `--json`; writes require owner)
- `device auto-update [name]` – Read or set whether an FF1 installs scheduled software updates automatically (`--on`, `--off`, `--json`; changing requires owner)
- `device unpair [name]` – Revoke ff-cli's own access on the FF1 (best effort), then delete its controller keys (always asks first; `-y, --yes` skips)
- `device rename <name> [new-name] [--clear]` – Rename an FF1 on the device and sync local config, or `--clear` to reset to the serial fallback (owner only; host, API key, and default status are untouched)
- `device remove <name>` – Remove a configured FF1 device
- `device default <name>` – Set the default FF1 device (used when `-d` is omitted)
- `config <init|show|validate>` – Manage configuration

## Usage Highlights

### Find an artwork

`ff-cli find` resolves a URL, raw `chain:contract:tokenId`, or wallet address into a DP-1 playlist ready to display.

```bash
# Paste a URL and display it on your FF1
ff-cli find https://www.artblocks.io/collection/ringers-by-dmitri-cherniak --display

# Tezos / hic et nunc via Objkt (the alias resolves to a KT1 contract)
ff-cli find https://objkt.com/tokens/hicetnunc/111068 --display

# Save without displaying
ff-cli find ethereum:0xababababab20053426ad1c782de9ea8444358070:5001410 -o send-receive.json

# Wallet address: find one work by the artist, or list holdings if no artist claims the address
ff-cli find 0xaeE022552B539dB18297D7481b6D547C622488B3 -l 10 -o wallet.json

# Build and publish to a configured feed server
ff-cli find https://objkt.com/tokens/hicetnunc/111068 --publish
```

Sources: Art Blocks, Objkt, fxhash, OpenSea, SuperRare, Feral File, Neort, Verse, raw on-chain coordinates, and wallet addresses. Run `ff-cli find --help` for the full input list.

### Build from structured params

```bash
ff-cli build params.json -o playlist.json
cat params.json | ff-cli build -o playlist.json
```

`params.json` should include `requirements` and optional `playlistSettings`. See `examples/params-example.json`. Each requirement has a `type`:

- `build_playlist` — `blockchain`, `contractAddress`, `tokenIds`, optional `quantity`. `blockchain` is `ethereum`, `tezos`, or another network the source resolver lists (`base`, `arbitrum`, `optimism`, `zora`, `shape`, or a CAIP-2 id such as `eip155:8453`). `tokenIds` is required: Raster cannot list a contract's tokens, so a requirement without them fails with a message saying so.
- `feral_file_artwork` — `artworkId` (a Feral File public artwork id or `/exhibitions/artwork/{id}` URL)
- `query_address` — `ownerAddress`, optional `quantity` (first matches in provider order), optional `includeContracts` (contract address allowlist applied before quantity)
- `fetch_feed` — `playlistName`, `quantity`

`playlistSettings` may set `title`, `durationPerItem`, `preserveOrder` (set `false` to shuffle), and `deviceName`. Feed playlists (for example `Unsupervised`, `Social Codes`) depend on your configured feed servers and network reachability; use exact or near-exact playlist titles for best results.

```json
{
  "requirements": [
    {
      "type": "build_playlist",
      "blockchain": "ethereum",
      "contractAddress": "0xb932a70A57673d89f4acfFBE830E8ed7f75Fb9e0",
      "tokenIds": ["52932", "52457"]
    }
  ],
  "playlistSettings": {
    "title": "My Mix",
    "preserveOrder": false,
    "durationPerItem": 7
  }
}
```

### Enrich a playlist that came from somewhere else

`find` and `build` label every item they create. A playlist assembled by hand,
copied from another document, or written before inline manifests existed has no
`inlineManifest`, and on a device that shows as a tombstone with no artist line
and an empty tile in the app's grid — the app can draw a thumbnail from an
image, video, or SVG source, but not from a live HTML work.

`ff-cli enrich` fills that in from the token source (Raster, read through
Feral File's source resolver), keyed on each item's `provenance.contract`:

```bash
ff-cli enrich playlist.json
ff-cli enrich playlist.json --chain-id eip155:1 -o labelled.json
ff-cli enrich playlist.json --chain-id eip155:1 --force   # replace existing manifests
```

DP-1 records an EVM contract as `chain: "evm"`, which names Ethereum, Polygon,
Arbitrum, Optimism, Base and Zora alike. Since DP-1 v1.2.0 a contract names its
network in `provenance.contract.chainId` (`eip155:1` for Ethereum), and
playlists ff-cli builds carry it. Older playlists do not, and enrichment will
not pick a network for you, because the wrong one returns a different artwork's
artist and still — into a document you then sign. `--chain-id` is your
statement of the network for every `evm` contract that names none. It is
written into those contracts as `chainId`, so the playlist states its network
from then on.

It writes `inlineManifest` (and, with `--chain-id`, `chainId` on contracts
that had none) and nothing else. Items with no
`provenance.contract` chain, address, and token id cannot be looked up and are
reported rather than guessed at, and items carrying an external `ref` are left
alone because `ref` outranks an inline manifest at the device. The playlist is
validated before and after; on failure the file is left untouched. Enriching
changes the document, so the signature is removed and the playlist must be
re-signed before displaying:

```bash
ff-cli enrich playlist.json --chain-id eip155:1 && ff-cli sign playlist.json
```

That role is fine for casting. Use `ff-cli sign playlist.json -r curator` if the enriched playlist is
also going to a feed.

### Validate, sign, and display

```bash
# Optional explicit validation (build flows already validate)
npm run dev -- validate playlist.json

# Sign (uses key and role from config, or overrides via --key / --role)
npm run dev -- sign playlist.json -o signed.json

# Display on configured default device (verifies playlists; only media URL fallbacks may be auto-signed)
npm run dev -- display playlist.json

# Display on a specific named device
npm run dev -- display playlist.json -d "Living Room Display"

# The display path performs a compatibility preflight check against the target FF1.
# If the device reports an unsupported FF1 OS version, the command fails with
# a clear version message before any cast request is sent.
# It also retries transient local-network errors (for example intermittent
# mDNS/Wi-Fi resolver failures) with a short backoff before returning a final error.
# On a paired FF1 whose LAN address refuses a connection, or does not accept one
# within 3 seconds, the cast goes through the relay at once instead of retrying
# the LAN. Its status read and the cast then share one relay connection.
#
# Large playlists: a paired FF1 says which forms it accepts and how large a
# playlist it plays. ff-cli compresses the playlist when the FF1 accepts that,
# sends a hosted playlist by URL when it is too large to send inline, and stops
# with a "too large" message when the playlist is over what that FF1 plays.

# Display a hosted DP-1 playlist
npm run dev -- display "https://cdn.example.com/playlist.json"

# Display a media URL or any web page directly
npm run dev -- display "https://example.com/video.mp4"
npm run dev -- display "https://example.com/"

# Display the playlist a page declares (Feral File exhibition pages declare theirs)
npm run dev -- display "https://feralfile.com/exhibitions/e-volved-formulae-8an"

# Display a page on a marketplace site as a page (display would otherwise send it to find)
npm run dev -- display --web "https://feralfile.com/"

# Skip signature verification only if you must send a non-conformant payload (not recommended)
npm run dev -- display playlist.json --skip-verify
```

### Keep a playlist for display with no network

```bash
# Display a playlist, then keep it on the device and wait until every item is held
ff-cli display playlist.json -d "Living Room Display"
ff-cli download playlist.json -d "Living Room Display"

# A playlist published to a feed: save it, then download the file
ff-cli fetch <id-or-url> -o playlist.json
ff-cli download playlist.json

# Queue the download and return at once (exit 0 means queued, not held)
ff-cli download playlist.json --no-wait

# Allow a large playlist ten minutes
ff-cli download playlist.json --timeout 600

# Keep the work on display, even one this computer did not send
ff-cli download --displayed -d "Living Room Display"

# The third work in the FF1's list instead (zero-based)
ff-cli download --displayed --index 2
```

Without `--no-wait`, `download` exits 0 only when every item is held with
complete coverage, so a script can trust it before the network goes away.
With `--no-wait` it exits 0 as soon as the device has queued the playlist,
before anything is known to be held; run it again without `--no-wait` to
check. An item reported as
`coverage incomplete` is held in part: some of what the work loads could not
be captured, and it may not display correctly with no network.

### Owner remote maintenance

FFOS images containing `feral-tailscale` support opt-in persistent owner SSH on
port 2222 through Tailscale. It requires the owner's authorized computer and SSH
key and remains available independently of controld. The procedure checks for
a complete installation. If support is absent, check the normal firmware release
channel; enrollment waits until a version containing it is published and installed. Follow the [owner-access procedure](https://github.com/feral-file/ffos/blob/36e25cec84505271a7232d6936bb46a19fab5cfd/docs/OWNER_TAILSCALE.md)
for enrollment, diagnostics, revocation and validation. The normal `ff-cli ssh`
commands below continue to manage temporary support SSH on port 22; disabling
support SSH does not revoke persistent owner access.

### SSH access

```bash
# Enable SSH access for 30 minutes
ff-cli ssh enable --pubkey ~/.ssh/id_ed25519.pub --ttl 30m -d "Living Room Display"

# Disable SSH access
ff-cli ssh disable -d "Living Room Display"

# `ff-cli ssh` also performs the same FF1 OS compatibility preflight used by `display`.
```

On newer FF OS, a claimed FF1 only accepts `ff-cli ssh` from a paired CLI: run
`ff-cli device pair "Living Room Display"` once (an owner scans the code with
"Add controller" in the Feral File app) before `ff-cli ssh enable|disable`. FF OS without secure
control does not require pairing. On FF OS with secure control, `ssh` needs the
**owner** role; a controller grant gets "This command needs owner access". An
FF1 with secure control but no owner yet refuses `ssh` too: set it up as owner
in the Feral File app, then pair ff-cli with **Add controller**.

### Report a problem to Feral File support

```bash
# Report what went wrong, with the Art Computer's logs
ff-cli report -d "Living Room Display" --message "The work displays black on the Art Computer; in a desktop browser it renders."

# From a file, with an address support can reply to
ff-cli report --file report.txt --email you@example.com

# Print exactly what would be sent, and send nothing
ff-cli report -d "Living Room Display" --file report.txt --dry-run
```

The report goes privately to Feral File support, the same pipeline the app's
Support & Feedback feeds, and ff-cli prints its reference in the app's form,
`Support [<id>]`. It carries the report text, `--email` when given, and the
ff-cli, OS and Node versions; nothing else leaves the computer. A report that
contains the configured signing key is refused.

With `-d`, the report also carries the Art Computer's device ID, FF OS version
and branch from its `/api/status`, and once the report is in, ff-cli asks that
Art Computer to upload its logs under the same reference, with a short-lived
key that works for that one report only. When ff-cli is paired with the Art
Computer under secure control, the request is a sealed envelope over the LAN,
or through the relayer when the LAN cannot reach it; otherwise it is a plain
LAN request. The Art Computer takes it at once and uploads in the background,
so it needs internet. On FF OS with secure control the request needs the **owner** role;
a controller grant gets "This command needs owner access". A log request the
Art Computer does not take prints a line and leaves the exit status at 0: the
report itself reached support. The exit status is 1 only when the report did
not, and the message says what to do next.

### Publish to feed server

```bash
# Publish to the first configured feed server (-s is required when more than one is configured)
npm run dev -- publish playlist.json -s 0

# Publish to specific server (if multiple configured)
npm run dev -- publish playlist.json -s 0
npm run dev -- publish playlist.json -s 1
```

The `publish` command:

- Verifies playlist signatures before upload
- Rejects unsigned or broken playlists
- Shows interactive server selection if multiple are configured
- Sends the verified playlist to the chosen feed server
- Returns the playlist ID on success

Configure feed servers in `config.json`:

Publishing needs no credentials. The feed authorizes a create from the signatures inside the playlist:
it requires a signature whose `kid` matches a key the document declares in `curators[]`.

`ff-cli publish` additionally requires that signature to carry the **`curator` role**. That is ff-cli's
check, not every feed's answer today: feeds are moving to role-aware ownership, where being named in
`curators[]` is a claim and signing as `curator` is the proof. A feed that does not check the role yet
accepts an `agent`-signed document — and can then authorize neither a replace nor a delete for it, since
both need an owner signature it does not carry. Publishing is what makes that permanent, so the CLI
refuses first.

Declare it before signing, not after: a signature covers `curators[]`, so adding the entry to an
already-signed playlist invalidates it, and signing again appends rather than replaces. Run
`ff-cli status` to read the `did:key` your signatures will carry, put it in `curators[]`, then sign
once **with the owner role**:

```bash
ff-cli sign playlist.json -r curator
```

The flag is needed because plain `ff-cli sign` uses `playlist.role`, which defaults to `agent` — a
document `ff-cli publish` then refuses. Set `"role": "curator"` under `playlist` in `config.json` to make
that the default for hand-signed playlists.

If you sign with `sign --key <privateKey>`, read that key's identity with
`ff-cli status --key <privateKey>` — the configured identity would be the wrong one to declare. `find`
and `build` need none of this: they declare the key and sign it as `curator` for you when a signing key
is configured. An `apiKey` left over in an existing config is ignored.

`--key-file <path>` is the same key from a file, on `sign`, `status`, `unpublish`, and
`publish --replace` alike — so `ff-cli status --key-file signing.key` reports the identity
`ff-cli sign --key-file signing.key` will assert. Prefer it: `--key` writes your private key into your
shell history and exposes it in the process list for the length of the run, and a signing key that has
been disclosed cannot be rotated out of a playlist that already names it. See
[Where the signing key can come from](./CONFIGURATION.md#where-the-signing-key-can-come-from).

```json
{
  "feedServers": [
    {
      "baseUrl": "http://localhost:8787/api/v1"
    },
    {
      "baseUrl": "https://feed.example.com/api/v1"
    }
  ]
}
```

### Change or remove a published playlist

A feed's `PUT` and `DELETE` are owner-bound. Neither takes an API key, and neither is authorized by the
document alone: both carry a short-lived **intent** that ff-cli signs in the `curator` role — with the
configured `playlist.privateKey` by default, or with whatever `-k, --key` or `--key-file <path>` names
for that one command (see
[Where the signing key can come from](./CONFIGURATION.md#where-the-signing-key-can-come-from), which
explains why the file is the safer of the two). Only a key the *stored* playlist names in `curators[]` can authorize either one, which is
why `publish` refuses to create a playlist that carries no owner-role signature — such a document can be
neither replaced nor deleted, ever.

```bash
# Edit a published playlist: fetch it, change the file, re-sign fresh, then replace.
ff-cli fetch <id> -o playlist.json -s 0
#   ...edit the title, items, or metadata...
ff-cli sign playlist.json -r curator --replace-signatures
ff-cli publish playlist.json --replace -s 0

# Delete a published playlist (id, slug, or feed URL all work).
ff-cli unpublish 97595a2f-a790-477c-aa42-b4f2ec9f1e3b -s 0
ff-cli unpublish https://feed.example.com/api/v1/playlists/97595a2f-a790-477c-aa42-b4f2ec9f1e3b
```

`--replace-signatures` is not optional on that path. The document you fetched carries the curator's
signature and the feed's, both taken over the pre-edit content; a plain `ff-cli sign` appends to them and
the envelope check then refuses to write a file with stale entries in it. Signing fresh drops both — the
feed re-appends its own after it verifies the replacement.

`--replace` keeps identity fixed: `id`, `slug`, and `created` must equal the stored document's, and the
`curators[]` owner set may not change. Editing a published playlist therefore means editing the document
you published — re-running `find` or `build` mints a fresh id, slug, and `created`, which is a new
playlist rather than a replacement. A `publish` without `--replace` is never silently upgraded to a
replace; an id the feed already holds fails with a conflict, as before.

The configured `playlist.privateKey` is only the default. `-k, --key` and `--key-file <path>` override
it on both commands — for the intent signature and for the local ownership check alike — the way
`ff-cli sign` and `ff-cli status` already accept them. Passing both is an error rather than a precedence
rule, since a precedence rule silently ignores one of the two keys you supplied. A `--key` that is
present but empty (what `--key "$SIGNING_KEY"` becomes when the variable is unset), and a `--key-file`
that is missing, unreadable, or holds nothing, are all **rejected**, never
treated as absent: falling back to the configured key would authorize the write under an identity you did
not choose, and a delete cannot be taken back. `unpublish` derives the identity before it looks the
playlist up, so a bad credential fails before you are asked to confirm anything, and it prints
`Signing as:` so the identity is visible in the record either way. The configured key is one identity;
the key that owns a given playlist may be another, and editing `config.json` to delete something you own
is not a workflow.

Both verbs prove ownership locally before signing anything. A key counts as an owner only when the
**stored** playlist names it in `curators[]` **and** carries its valid `curator`-role signature — being
named is a claim, signing in the owner role is the proof. A playlist that declares a curator but was
signed under another role (the shape of anything published while the default role was `agent`) can never
be replaced or deleted by anyone, and the CLI says so rather than sending a request the feed will refuse.

`unpublish` asks for confirmation first, showing the title and the server. `-y` skips it for scripts.
Deletion is final in a way worth knowing before you run it: the feed **tombstones** the id, so the
playlist cannot be restored and a later publish naming that id is refused. Build a new playlist instead.

### FF1 device management

```bash
# List configured devices
ff-cli device list

# Add a device (interactive with mDNS discovery)
ff-cli device add

# Add a device non-interactively
ff-cli device add --host 192.168.1.100 --name kitchen --id FF1-XXXXXXXX

# Show live device status, sleep state, and playback (LAN or relayer)
ff-cli device status office
ff-cli status office --json

# Sleep, wake, and manage the sleep schedule
ff-cli device sleep office
ff-cli device wake office
ff-cli device schedule office
ff-cli device schedule office --enable --sleep 22:00 --wake 07:30 --days weekdays

# Display, audio, panel (DDC), and reboot controls
ff-cli device rotate office
ff-cli device volume office --set 50
ff-cli device panel office --brightness 70
ff-cli device settings office --framing artwork --tombstone timed
ff-cli device duration office --set 60
ff-cli device auto-update office --off
ff-cli device reboot office

# Owner lifecycle & policy controls
ff-cli device update office --check
ff-cli device content-policy office --mature off --strict-personal on
ff-cli device series-playback office --set auto
ff-cli device analytics office --disable
ff-cli device beta office --enable
ff-cli device shutdown office --yes
ff-cli device wifi-setup office --yes
ff-cli device factory-reset office --confirm office

# Rename an FF1 on-device and sync local config (owner only)
ff-cli device rename kitchen gallery
ff-cli device rename gallery --clear

# Remove a device by name
ff-cli device remove kitchen

# Set the default device (used when -d is omitted)
ff-cli device default office
```

### Pair ff-cli as a controller (secure control)

Current FF OS only accepts commands from controllers an owner added. Pair once
per FF1:

```bash
ff-cli device pair office
#  Add ff-cli to office
#  On an owner's phone, open this FF1 in the Feral File app, choose "Add controller", and scan this code:
#  ...QR code, and the same text to paste...
#  ✓ An owner added ff-cli to Office FF1 as controller. Finishing the pairing...
#  ✓ ff-cli is paired with office as controller.

ff-cli device pair office --resume        # finish a pairing an owner already approved
ff-cli device controllers office          # owner only: who can control this FF1
ff-cli device revoke <controller-id> office
ff-cli device lan --close office          # owner only: no control from its Wi-Fi without pairing
ff-cli device unpair office               # revoke this ff-cli on the FF1, delete its keys
```

The owner's app sends its answer over the Feral File relay, so pairing needs an
internet connection, and the FF1 must already have an owner: ff-cli cannot be
an FF1's first owner. ff-cli accepts only an answer bound to the code it showed
and to the configured FF1. If nobody answers before `--timeout`, the pairing is
not completed; run it again for a new code (it keeps the same controller keys).
FF1s without secure control pair with a one-time code instead ("Pair with
ff-cli" in the app); `--topic-handoff` forces that path. On FF OS with LAN
control, `display` and status work without pairing from the FF1's own network
while its owner leaves LAN control open (`ff-cli device lan`); pair to control
it from elsewhere or once LAN control is closed. After pairing, `display`, `ssh` and the version preflight are sent encrypted and
signed; the FF1 decides what each controller may do. `owner` covers every
command; `controller` covers displaying art and status but not `ssh` or controller
management. Keys are stored in `~/.config/ff-cli/controllers/<device ID>.json`
(mode 0600). See `./CONFIGURATION.md#secure-control-pairing` for the file,
roles, and error messages.

Setup preserves existing devices when adding new ones. See selection rules and examples in `./CONFIGURATION.md`.

### Playlist signing (optional)

- Add `playlist.privateKey` (Ed25519 PKCS#8 DER as **hex** or **base64**, per `./CONFIGURATION.md`) and, optionally, `playlist.role` to `config.json`, or set `PLAYLIST_PRIVATE_KEY` and `PLAYLIST_ROLE`.
- The CLI passes that string to **`dp1-js`** for signing; the dependency decodes hex (`0x` optional) or base64 before loading the key.
- Signed playlists include a `signatures[]` envelope compliant with DP-1 v1.1.0 (via **`dp1-js`**).

## Constraints

- Per-requirement caps: `build_playlist` up to 20 with `tokenIds` (100 without), `query_address` up to 100 when `quantity` is a number (omitted or `"all"` takes the whole wallet), `fetch_feed` up to 20. Requirements add up; there is no total cap (DP-1 sets none; displaying checks the FF1's own limit)
- Per-source caps enforced in utilities
- Per-item timing: when no duration is given, video/audio items carry **no** `duration` and `display.loop: false`, so the player advances at end-of-stream (DP-1 §4.1) — the media plays its natural length. Static items use `defaultDuration` (10s unless configured). An explicit duration always wins.

## Links

- Examples: `./EXAMPLES.md`
- Releasing: `./RELEASING.md`
- DP1 spec: `https://github.com/display-protocol/dp1`
