# Configuration Guide

This guide explains how to configure ff-cli, field by field. Configuration priority is:

- `config.json` (highest)
- `.env`
- built‑in defaults (lowest)

## Getting started

```bash
# Create example config and edit it
npm run dev -- config init

# Validate your configuration
npm run dev -- config validate

# Show current config summary
npm run dev -- config show
```

## Top‑level fields

- **defaultDuration** (number, seconds)
  - Default per‑item display duration for static media without an intrinsic runtime (images). Falls back to 10s when unset.
  - Does NOT apply to video/audio items: with no explicit duration those are emitted without `duration` and with `display.loop: false`, so a DP-1 player advances at end-of-stream (§4.1) — the media plays its natural length.
- **generativeDuration** (number, seconds)
  - Display duration stamped on generative/interactive (HTML) works, which have no intrinsic runtime and no end-of-stream event. Defaults to **60s** (override via `DEFAULT_GENERATIVE_DURATION`).
  - Set to **0** to omit the duration entirely, so a conformant player parks on the work open-ended instead of rotating. Note: some players (including FF1) require every item to carry a `duration` and will reject a playlist whose items omit it — keep this non-zero unless you know your player tolerates an absent duration.
- **tokenSource** (`"raster"`)
  - Which service `find`, `build`, and `enrich` read token data from. Defaults to `raster`, the only one. See [tokenSource](#tokensource).
- **ipfsGateways** (object)
  - Gateways used to turn bare `ipfs://` sources into HTTPS URLs. See [ipfsGateways](#ipfsgateways).
- **supportLogs** (object)
  - Where `ff-cli report` sends a problem report. See [supportLogs](#supportlogs).

## browser

Optional settings used where headless/browser‑like behavior is needed.

- `browser.timeout` (number, ms): Operation timeout (default 90000).
- `browser.sanitizationLevel` ("none" | "low" | "medium" | "high" | 0‑3): Converted to numeric via `sanitizationLevelToNumber()`; invalid values are flagged during validation.

## playlist

Used for signing DP‑1 playlists.

- `playlist.privateKey` (string, Ed25519 private key in hex or base64): Used by the `sign` command to create DP-1 v1.1.0 multi-signatures, and as the default signing key for the owner-bound feed mutations (`publish --replace`, `unpublish`), which sign an authorization intent at request time. Those commands and `sign` all take `-k, --key` or `--key-file <path>` to override it for a single run — see [Where the signing key can come from](#where-the-signing-key-can-come-from). The `verify` command may derive the matching public key from this value (or `PLAYLIST_PRIVATE_KEY`) when you omit `--public-key`; **dp1-js applies that derived key only when verifying legacy flat `signature` strings**, not when checking `signatures[]` envelopes. If that derivation fails, `verify` prints a warning on stderr and continues without derived key material. The derived public key is emitted as PEM so Node can decode it without ambiguity. Hex may include or omit the `0x` prefix. You can also set this via `PLAYLIST_PRIVATE_KEY` in `.env`. `display` verifies playlists before delivery and only auto-signs the synthesized media URL fallback when signing is configured. `display` and `publish` verify before delivery or upload and reject unsigned or broken playlists.

  **Signing and key encoding:** Signing paths (`sign`, deterministic `build` when configured, and `-k/--key` overrides) accept the private key in any of these encodings:
  - **base64 PKCS#8 DER** — recommended; what `ff-cli setup` generates.
  - **32-byte raw Ed25519 seed** as **hex** (optional `0x`) or **base64**.
  - **PEM** (`-----BEGIN PRIVATE KEY-----`).
  - **PKCS#8 DER as hex**.

  ff-cli normalizes whichever form you supply to base64 PKCS#8 DER before handing it to **`dp1-js`** (`SignMultiEd25519`). A malformed key fails with an actionable message (e.g. _"Invalid Ed25519 signing key … run `ff-cli setup` to generate one"_) instead of dp1-js's cryptic OpenSSL ASN.1 error (`header too long` / `wrong tag`).

- `playlist.curatorName` (string): Display name recorded alongside your signing key in the `curators[]`
  of playlists built by `find` and `build`. Defaults to `ff-cli`; you can also set it via
  `PLAYLIST_CURATOR_NAME`. The feed authorizes a create by matching a signature's `kid` against a key
  declared in the document's own `curators[]`, so those commands write that declaration **before**
  signing — a name is required next to the key by DP-1, and the value is public and covered by the
  signature. The sample `YOUR_CURATOR_NAME` in `config.json.example` is treated as unset, so an untouched
  config falls through to `PLAYLIST_CURATOR_NAME` or the default rather than publishing under a
  placeholder.

  To read the `did:key` your signatures will carry, run `ff-cli status`. It reports the identity from
  `PLAYLIST_PRIVATE_KEY` even when no config file exists yet, and `ff-cli status --key <privateKey>`
  (or `--key-file <path>`) reports it for an explicit key — the one `sign` would use with the same flag.

- `playlist.role` (string): DP-1 signing role used by `ff-cli sign`. The shipped `config.json.example` sets `curator`, because a document signed as `agent` is ownerless to a role-aware feed and `ff-cli publish` refuses it. The code default when the key is omitted entirely is still `agent`. You can also set this via `PLAYLIST_ROLE` in `.env`. Guided `ff-cli setup`, `config validate`, and `sign --role` only accept the usual DP-1 signing roles (`agent`, `feed`, `curator`, `institution`, `licensor`). It does **not** apply to `find` and `build`, which always sign as `curator` — see [Signing role and ownership](#signing-role-and-ownership).

### Where the signing key can come from

Three sources, in this order of precedence:

1. **`-k, --key <privateKey>` or `--key-file <path>`** on the command line — `sign`, `status`,
   `unpublish`, and `publish --replace` all take both.
2. **`playlist.privateKey`** in `config.json`.
3. **`PLAYLIST_PRIVATE_KEY`** in the environment or in `.env`.

The file beats the environment, matching the repo-wide `config.json` > `.env` > defaults rule — with
one exception: a `playlist.privateKey` that is empty or still holds a `YOUR_`/`your_` sample
placeholder is treated as **unset**, so `PLAYLIST_PRIVATE_KEY` is used instead. Without that, an
untouched `config init` would beat a perfectly good environment key and every signing path would fail
on a key you never chose.

An explicit key wins for that one run only; nothing is written back. All three accept the same
encodings listed above, and the CLI normalizes whichever you supply before signing, so a key file is a
delivery mechanism rather than a fourth key format.

**Prefer `--key-file` to `--key`.** `--key` writes your private key into your shell history file and
exposes it in the process list, where any local user can read it for as long as the command runs.
Neither disclosure can be undone: an Ed25519 signing key _is_ the identity it asserts, and a playlist's
`curators[]` owner set is immutable, so a leaked key cannot be rotated out of a document that already
names it. `--key-file` keeps the material in a file you control:

```bash
ff-cli status --key-file ~/.config/ff-cli/signing.key      # whose key is this?
ff-cli sign playlist.json -r curator --key-file ~/.config/ff-cli/signing.key
```

**Keep the key file private** — `chmod 600` it, in a directory only you can enter. The CLI does not
check its permissions and will not refuse a world-readable one: a mode check cannot see the directory
above the file, cannot describe a Windows ACL, and would refuse paths that are perfectly appropriate,
so it would be ceremony rather than protection.

The rules on both flags:

- **Passing both is an error**, not a precedence rule. A precedence rule has to silently ignore one of
  the two keys you supplied, and a key you believe was used and was not is the failure this CLI keeps
  removing.
- **An empty `--key`** — what `--key "$SIGNING_KEY"` becomes when the variable is unset — is rejected,
  never treated as absent.
- **A `--key-file` that is missing, unreadable, or holds no key material** is rejected the same way.
  Neither ever falls back to the configured key: signing under an identity you did not choose is not
  something a publish or a delete can be taken back from.
- **A `--key-file` argument is always opened, whatever it looks like.** A directory really can be
  called `BEGIN`, and a key file really can be named after a content hash. What is gated is not the
  open but the _message_: a failure names the path only when it is short and no part of it is a
  complete key encoding, and otherwise says it could not be read without repeating it. Typing the key
  where the path goes — one keystroke from `--key` — is reported as that mistake, by name, with the
  value withheld.
- **The key is never echoed**, in any error, in any encoding — nor is a `--key-file` argument that may
  be one.

### Generate an Ed25519 private key

The simplest path is `ff-cli setup`, which generates a key for you (base64 PKCS#8 DER) and writes it to your config. To generate one yourself:

OpenSSL (recommended — produces a PKCS#8 DER key):

```bash
# Base64 PKCS#8 DER (recommended)
openssl genpkey -algorithm ED25519 -outform DER | base64 | tr -d '\n'

# Hex of the same PKCS#8 DER (alternative)
openssl genpkey -algorithm ED25519 -outform DER | xxd -p -c 256
```

Paste the value into `playlist.privateKey`. Any of these are accepted:

- **base64 PKCS#8 DER** (recommended): `MC4CAQAwBQYDK2Vw...`
- **32-byte raw seed** as hex (`0x`-prefixed or not) or base64 — e.g. the bare seed, not the full PKCS#8 blob.
- **PEM**: a `-----BEGIN PRIVATE KEY-----` block.
- **PKCS#8 DER as hex**.

If you need a different role, set `playlist.role` to one of the DP-1 signing roles such as `agent`, `feed`, `curator`, `institution`, or `licensor`. The CLI rejects any other string before it reaches `dp1-js`.

### Signing role and ownership

A feed decides who owns a playlist from the document itself: the keys in `curators[]` are the owner set.
Under **role-aware ownership**, a key counts as an owner only when that same key _also signed in the
`curator` role_ — being named is a claim, signing as `curator` is the proof.

`ff-cli publish` requires that role. **This is ff-cli's check, not every feed's answer today**: a feed that
does not yet enforce roles accepts an `agent`-signed document, so a manual upload of the same file can
still succeed. It is refused here because once accepted, such a document can never be replaced or deleted —
both need an owner signature it does not carry, and the only way to add one is to replace it. Publishing is
what makes that permanent.

The `kid`-to-`curators[]` match is different: feeds enforce that today, and a playlist failing it is
rejected by the server regardless of ff-cli.

Two consequences:

- `find` and `build` declare your key in `curators[]` and therefore always sign as `curator`, whatever
  `playlist.role` says. To build under a different role, build without a configured signing key and sign the
  result yourself with `ff-cli sign --role`.
- `ff-cli publish` refuses a playlist whose declared key signed under another role, and names the fix
  (`ff-cli sign <file> -r curator`, from any key declared in `curators[]`). This runs before any request,
  so it costs nothing — and deliberately does not defer to a feed that would accept the document today,
  because acceptance is what makes it unfixable.

Channels use `publisher` as the owner role instead of `curator`; ff-cli does not publish channels.

If you already have a base64 key and want hex, convert it:

```bash
echo -n "<BASE64_KEY>" | base64 -d | xxd -p -c 256
```

## feed

DP‑1 Feed API configuration.

- `feed.baseURLs` (string[]): Array of DP‑1 Feed Operator API v1 base URLs. The CLI queries all feeds in parallel.
- Legacy support: `feed.baseURL` (string) is still accepted and normalized to an array.
- Default: `https://feed.feralfile.com/api/v1` if not set.
- A configured URL on `dp1-feed-operator-api-prod.autonomy-system.workers.dev` (the deleted server ff-cli 3.0.0's `setup` wrote into `config.json`) is read as `https://feed.feralfile.com` with the same path, with a one-line note on stderr until you update it.
- Compatibility: API v1 of the DP‑1 Feed Operator server. See the repository for endpoints and behavior: [dp1-feed](https://github.com/display-protocol/dp1-feed).

Endpoints used by the CLI:

- `GET /api/v1/playlists` (supports `limit`, `offset`, and sorting)
- `GET /api/v1/playlists/{id}` (`fetch`)
- `POST /api/v1/playlists` (`publish`)
- `PUT /api/v1/playlists/{id}` (`publish --replace`)
- `DELETE /api/v1/playlists/{id}` (`unpublish`)

No credential is configured for any of these. The feed has no API key: every write is authorized by
signatures in the request body, and an `apiKey` left in an existing config is ignored.

`playlist.privateKey` is needed only where the CLI itself has to sign at request time — `publish
--replace` and `unpublish`, which sign the owner-bound intent that authorizes the write. Both accept
`-k, --key` or `--key-file <path>` to use a different key for one run, so a second owner identity does
not require editing this file. A plain
`publish` signs nothing: it uploads the `signatures[]` envelope the document already carries, so it
works with no key configured at all (the document must have been signed at some point, by
`ff-cli sign` or by whoever produced it, but not by this command).

**Choosing between several configured servers.** Commands that address a feed (`publish`, `unpublish`,
`fetch`, `find --publish`) take `-s, --server <index>`, a 0-based index into the list above. With one server
configured it is optional. With more than one and no `-s`, an interactive session asks; a session with no
terminal — a pipe, a cron job, a CI step — exits non-zero and prints the list rather than guessing, since
defaulting to index 0 would silently write to whichever feed happens to be first.

Environment variable alternative:

```env
FEED_BASE_URLS=https://feed.feralfile.com/api/v1,https://feed.example.com/api/v1
```

## tokenSource

Token data for `find`, `build`, and `enrich` (title, artist, description, the source to display, and on-chain provenance) comes from Raster's token records, read through Feral File's [source resolver](#source-resolver). Tokens are looked up 40 per request. Published releases need no configuration for this; see [Source resolver](#source-resolver) for the client key a build from source needs.

`raster` is the default and the only value:

```json
{ "tokenSource": "raster" }
```

Environment variable alternative:

```env
FF_TOKEN_SOURCE=raster
```

The Feral File indexer (ff-indexer-v2), which earlier releases used by default, has been shut down and is no longer supported. A `config.json` or environment that still sets `"indexer"` fails with a message saying so: remove `tokenSource` (or set `"raster"`) and `FF_TOKEN_SOURCE`.

Raster's data has known bugs, tracked on [feral-file#3546](https://github.com/feral-file/feral-file/issues/3546): some Feral File works point at a retired image host and display black, and evolving works display an older snapshot. No still image is supplied: Raster's preview renditions refuse non-browser clients, so items and `enrich` get no thumbnail.

There is no fallback to another source. A token Raster does not cover, or one that was burned, is reported as unresolved.

Raster has no way to list a contract's tokens. A `build_playlist` requirement without `tokenIds` fails with a message saying so, and a `query_address` requirement for an address that holds nothing is not retried as a contract. Give token ids, an owner address, or run `find` on the series URL instead.

Raster builds tokens on Ethereum mainnet, Tezos mainnet, and every network the source resolver lists at `GET /raster/chains` (Base, Arbitrum One, OP Mainnet, Zora and Shape today), in a wallet, in a `build_playlist` requirement (`"blockchain": "base"` or `"blockchain": "eip155:8453"`), and in `enrich`. Each such item states its network in `provenance.contract.chainId`. Tokens on other chains are skipped and counted. A series from `find` is Ethereum and Tezos only, because the source resolver's `/series` is.

## ipfsGateways

Raster returns many sources as bare `ipfs://` CIDs, which the FF1 cannot load. ff-cli rewrites them through a gateway:

- `ipfsGateways.feralFile`: used for Feral File works. Default `https://ipfs.feralfile.com/ipfs/`.
- `ipfsGateways.default`: used for everything else. Default `https://ipfs.filebase.io/ipfs/`.

A bare origin such as `https://gateway.example` is accepted and normalized to `https://gateway.example/ipfs/`. Sources on the retired `cdn.feralfileassets.com` host are rewritten to `cdn.artworks.feralfile.io`. Sources on the legacy `ipfs.bitmark.com` gateway go through `ipfsGateways.feralFile` instead.

```json
{
  "ipfsGateways": {
    "feralFile": "https://ipfs.feralfile.com/ipfs/",
    "default": "https://ipfs.filebase.io/ipfs/"
  }
}
```

Environment variable alternative:

```env
IPFS_GATEWAY_FERAL_FILE=https://ipfs.feralfile.com/ipfs/
IPFS_GATEWAY_DEFAULT=https://ipfs.filebase.io/ipfs/
```

## supportLogs

`ff-cli report` posts to Feral File's support-logs service, `https://support-logs.feralfile.com` by default. No configuration or key is needed; set `supportLogs.baseUrl` only to point at a staging or test service. It does not move an Art Computer's log upload, which goes to the support-logs its FF OS names.

```json
{
  "supportLogs": {
    "baseUrl": "https://support-logs.feralfile.com"
  }
}
```

Environment variable alternative:

```env
FF_SUPPORT_LOGS_URL=https://support-logs.feralfile.com
```

## Source resolver

`find` asks Feral File's source resolver (ff-source-resolver-service) which work a link or coordinate names, which tokens a series or collection page holds, and whether an address belongs to an artist. It is the only thing ff-cli talks to for Raster and the marketplaces, and it holds Raster's API key. `build` and `enrich` read Raster's token records through it too, so every token lookup depends on it. A `feral_file_artwork` requirement in `build` is resolved by it as well. Neort links are the one exception: Neort is off-chain and the service does not cover it, so `find` reads Neort's API directly.

The service reads a long collection or show page from Raster in parts (at most 120 tokens per request for most clients) and says how many it has not read yet. `find` asks again while that number falls, up to 10 requests (about 1,200 works), and builds from the longest answer it got. A page still partial after that is built from what was read.

Published releases carry ff-cli's own client key for the service; no configuration is needed. A build from source carries none. When the service refuses a run that sent no key, the error says so and names `FF_SOURCE_RESOLVER_API_KEY`; set it, or install the published release.

When a discovery lookup (`/work`, `/series`, an artist's works) fails or is refused, `find` says so and falls back: a token link or coordinate builds a one-item playlist, and an artist's address lists the wallet's holdings. Those still go through the service's token routes, so when the service refuses this client or cannot be reached at all, the fallback fails with the same error. A link only the service can read (a series page, a collection, a `raster.art/artwork/…` link) fails with a message saying so.

```env
# Client key sent as the API-KEY header. Overrides the key a release carries;
# local builds from source carry none.
FF_SOURCE_RESOLVER_API_KEY=your-client-key

# Point at another deployment (default: https://ff-source-resolver-service.feral-file.workers.dev).
SOURCE_RESOLVER_URL=https://ff-source-resolver-service.feral-file.workers.dev
```

## Required version

Commands that contact an FF1 check that this ff-cli is still supported:
`display`, `download`, `ssh`, `report`, and `device pair`, `controllers`,
`revoke`, `lan`, `unpair` and `add`. Commands that work on files, feeds or
config.json only (`validate`, `sign`, `build`, `find`, `publish`, `status`,
`setup`, `device list`, …) are never checked.

When the installed version is below the required one, the command prints

```
ff-cli <installed> is no longer supported. Update: npm i -g @feralfile/cli
```

on stderr and exits with status 1 before it does anything, on the FF1's own
network too. Scripts and agents see the non-zero exit.

How the required version is read:

- It is `cli_update.required_version` in the remote config document the Feral
  File app also reads, `<base>/ff-app.json`. The base is
  `https://ff-app-docs.pages.dev`; `REMOTE_CONFIG_URL` in the environment
  replaces it (there is no config.json key).
- ff-cli tries to read it at most once a day, failed attempts included, with
  a 2 second limit, and keeps the result in `required-version.json` next to
  the user config (`~/.config/ff-cli/`, or `$XDG_CONFIG_HOME/ff-cli/`). The
  kept value applies until the next read, so the check costs no network on
  most commands.
- A read that succeeds always replaces the kept value. A document with no
  such key, or a value that is not a plain `major.minor.patch`, means no
  required version.
- When nothing has been read yet, or the read failed and nothing is kept, or
  the installed version is not a plain `major.minor.patch` (a beta), the
  command runs.

This is a compatibility check, not a security control: it tells an install
that can no longer talk to current FF1 software to update.

## ff1Devices

Configure devices you want to display art on.

- `ff1Devices.devices` (array of objects):
  - `name` (string): Friendly device label. Free‑form; pick anything memorable.
  - `id` (string): Stable physical ID discovered from FF1 (for example
    `FF1-ABCD1234`). Relayer pairing stores the topic under this ID in the OS
    credential vault, and controller pairing names the controller key file after it.
  - `host` (string): Device base URL. For LAN devices, use `http://<ip>:1111`. The device typically listens on port `1111`.

During `ff-cli setup`, the CLI will attempt local discovery via mDNS (`_ff1._tcp`). If devices are found, you can pick one and the host will be filled in automatically. If discovery returns nothing, setup falls back to manual entry.

> **mDNS is best-effort.** It frequently does not cross subnets — a common case with mesh routers (e.g. eero) that put wired and Wi-Fi clients on different `/24`s. If discovery comes up empty even though the device is reachable by IP, skip it entirely and add the device directly:
>
> ```bash
> ff-cli device add --host http://<device-ip>:1111 --name <name> --id FF1-XXXXXXXX
> ```

You can also manage devices independently with:

- `ff-cli device add` – Add a device interactively (with mDNS discovery), or
  non-interactively with `--host`, `--name`, and the physical `--id` shown in
  Feral File mobile. Manual devices need the ID before relayer pairing.
- `ff-cli device list` – Show all configured devices.
- `ff-cli device status [name]` – Show live FF1 status, sleep state/schedule, and active playback over LAN or relayer (same as `ff-cli status <name>` or `ff-cli status -d <name>`; `--json` for raw output).
- `ff-cli device sleep [name]` / `ff-cli device wake [name]` – Put an FF1 into sleep mode or wake it now (`--json` for raw output).
- `ff-cli device schedule [name]` – Read or update an FF1's sleep schedule (`--enable`, `--disable`, `--sleep <HH:MM>`, `--wake <HH:MM>`, `--days <sun..sat|all|weekdays|weekends>`, `--json`). Partial updates preserve the current enabled state.
- `ff-cli device rotate [name]` – Rotate screen orientation by 90 degrees clockwise (or `--counterclockwise`).
- `ff-cli device volume [name]` – Read or set system volume (`--set <0-100>`) and mute state (`--mute` / `--unmute`).
- `ff-cli device panel [name]` – Read attached monitor DDC/CI status or adjust one monitor setting per command (`--brightness`, `--contrast`, `--volume`, `--power on|standby|off`).
- `ff-cli device settings [name]` – Read or update saved display preferences (`--framing artwork|fit|fill`, `--scaling fit|fill|stretch|auto`, `--tombstone timed|on|off`).
- `ff-cli device duration [name]` – Read or set the default item duration override (`--set <seconds|auto>`).
- `ff-cli device reboot [name]` – Request an FF1 reboot.
- `ff-cli device shutdown <name>` – Power off an FF1 (owner only; requires confirmation or `--yes`).
- `ff-cli device update [name]` – Check FF OS version (`--check`) or request an asynchronous FF OS update (owner only).
- `ff-cli device factory-reset <name>` – Factory-reset an FF1 and delete local controller keys only on confirmed OK (owner only; requires typed confirmation or `--confirm <name-or-id>`).
- `ff-cli device wifi-setup <name>` – Start SoftAP Wi-Fi setup mode on an FF1 with contract `"2"` (owner only; requires confirmation or `--yes`).
- `ff-cli device content-policy [name]` – Read or update `--mature <on|off>` and `--strict-personal <on|off>` (writes require owner).
- `ff-cli device series-playback [name]` – Read or set `--set <auto|first|full|random>` (writes require owner; `auto` clears the override).
- `ff-cli device analytics [name]` / `ff-cli device beta [name]` – Read or toggle `--enable` / `--disable` (writes require owner).
- `ff-cli device gamepad [name]` – Read or set (`--enable` / `--disable`) whether web works can read gamepads (owner only; off by default).
- `ff-cli device auto-update [name]` – Read or set whether an FF1 installs scheduled software updates automatically (`--on` / `--off`; changing requires owner).
- `ff-cli device rename <name> [new-name] [--clear]` – Rename an FF1 on the device and sync local config, or `--clear` to clear the on-device name back to the serial fallback (owner only; host, API key, and default status are untouched; also accepts the host URL as the identifier).
- `ff-cli device remove <name>` – Remove a device by name.
- `ff-cli device default <name>` – Promote a device to the top of the list so it is used when `-d` is omitted.
- `ff-cli device pair [name]` – Pair ff-cli with an FF1. ff-cli reads the
  FF1's status on the LAN to pick the path:
  - FF OS with secure control and an owner: print a
    `https://link.feralfile.com/controller#…` link that opens the Feral File
    app at **Add controller** for that FF1 (on a terminal, also a QR code of
    the same link for the phone's camera, and the bare text to paste). Nothing
    appears in the app until an owner opens the link; they choose Owner or
    Can display and tap Add. ff-cli waits up to 10 minutes by default. ff-cli pins the FF1's control profile from the owner's sealed answer
    and enrolls as a **controller**. Needs an internet connection; see
    [Secure control pairing](#secure-control-pairing).
  - FF OS without secure control: display a one-time code and key-bound security check; in Feral File
    mobile choose **Pair with ff-cli**, enter the code, and confirm both values
    match before sharing. The app sends the relayer topic, which ff-cli stores
    in the operating system credential vault.
  - FF OS with secure control but no owner yet: nothing to pair with. ff-cli
    stops with "Set this FF1 up as owner in the Feral File app, then add this
    computer with Add controller." (the one-time code is not offered: the
    relayer topic does nothing on that FF OS). Until then, `display` works
    without pairing from the FF1's network.
  - Status unreadable (FF1 off the LAN): the QR path, with a hint. Pass
    `--topic-handoff` to force the one-time-code path.

  The status is not authenticated, so ff-cli says which path it chose from
  it, and never chooses the one-time code when it already holds controller
  keys for the FF1 (a controller file, a pending replacement or the keys of
  an unfinished pairing); only `--topic-handoff` does then.

- `ff-cli device controllers [name]` – List the controllers paired with an FF1
  and any pending requests (owner only). On FF OS with display grants the list
  also shows Play sites that an owner approved through mint pairing, with role
  `display`, platform `web` and the site's origin in the LABEL column
  (`(unverified)` when the relay did not attest it). A display row may only
  cast to the FF1; `ff-cli device revoke` removes it like any controller.
- `ff-cli device revoke <controller-id> [name]` – Revoke a controller, or deny
  its pending request (owner only).
- `ff-cli device lan --open|--close [name]` – Open or close LAN control (owner
  only). Open (the default on the FF1): anyone on the FF1's network can display
  art and read its status without pairing; resetting it, changing its Wi-Fi,
  `ssh` and turning it off stay the owner's. Closed: only paired controllers,
  on its network too. Sent sealed with ff-cli's owner grant; without a grant
  ff-cli stops before sending anything. Prints the state the FF1 reports.
  Close it on shared networks such as offices, hotels and museums.
- `ff-cli device unpair [name]` – Revoke ff-cli's own access on the FF1 (best
  effort) and delete its controller keys. It always asks first (owner keys get
  a stronger warning); `-y, --yes` skips the question.
  Owner keys need confirmation (or `--yes`): if no other owner can reach the
  FF1, deleting them leaves it without a reachable owner until a factory reset.

Setup and `device add` both preserve existing devices. Adding a device with the same host as an existing one updates it in place.

For an explicitly enrolled owner Tailscale connection, use the FF1's Tailscale IPv4
address with the **same physical `--id` and existing `--name`**. Save its old
host first. This updates that device in place, preserving its list position,
API key and ID; relayer credentials remain in the vault under the same ID.
The configured host is replaced, with no automatic LAN/Tailscale failover.
See the [owner-access procedure](https://github.com/feral-file/ffos/blob/36e25cec84505271a7232d6936bb46a19fab5cfd/docs/OWNER_TAILSCALE.md).

Selection rules when sending:

- If you omit `-d`, the first configured device is used.
- If you pass `-d <name>`, the CLI matches the device by `name` (case-insensitive) or by host URL — the same rules as `device remove`/`default`/`rename`, so unnamed entries can be targeted by host. If not found, you’ll see an error listing available devices.

Device cast contract:

The device exposes a single HTTP endpoint, `POST http://<device>:1111/api/cast`. `ff-cli display` casts a DP-1 playlist with:

```jsonc
POST http://<device>:1111/api/cast
Content-Type: application/json
// API-KEY: <optional, only if the device requires one>

{
  "command": "displayPlaylist",
  "request": {
    "dp1_call": { /* the full signed DP-1 playlist object */ },
    "intent": { "action": "now_display" }
  }
}
```

The `intent` field is **required** — without it the device returns `{"message":{"ok":false}}` with no further explanation. `dp1_call` may be the playlist inline (as above) or a hosted playlist URL string; ff-cli sends the resolved playlist object.

When LAN delivery is unreachable, `display` prints an explicit notice and retries
the same command through `ff1Relayer.baseUrl`. The per-device topic is read from
the operating system credential vault, never `config.json`. Pair it from the
mobile app first:

```bash
ff-cli device pair office                  # FF OS without secure control: one-time code
ff-cli device pair office --topic-handoff  # force the one-time code (FF1 not on this LAN)
```

On FF OS without secure control, the CLI and mobile confirmation both show the
same 12-hex-digit security check. Comparing it authenticates the CLI public key
out of band, so an active broker cannot silently substitute its own encryption
key. On FF OS with secure control, the topic arrives inside the owner's sealed
answer when the FF1 still uses the topic relayer; ff-cli stores it only after
the FF1's enroll reply verified, and the enroll itself uses the relayer only
with a topic stored earlier. The topic is never printed.

The default relayer is
`https://tv-cast-coordination.autonomy-system.workers.dev`. Override it with
`ff1Relayer.baseUrl` or `FF1_RELAYER_URL`. Signed topic-only relayer deployments
need no additional key. Deployments that retain the cloud-edge compatibility
gate may receive `ff1Relayer.apiKey` or `FF1_RELAYER_API_KEY`; ff-cli never
bundles that shared key.

Two relayer answers are about the FF1's connection, not about a key:

- "FF1 "…" is not connected to the relayer right now" (relayer error 1003):
  no connection from the FF1 is open on its topic, so nothing was sent. The
  FF1 is off, offline, or still reconnecting (it does so by itself); try again
  in a minute or run ff-cli on the FF1's network. If the FF1 was reset or set
  up again since pairing, run `ff-cli device pair <name>`.
- "FF1 "…" did not answer through the relayer within 5 seconds" (relayer error
  1004): the command reached the FF1's relayer connection but no reply came in
  time, often on a weak Wi-Fi link. It may still have run, so check the FF1
  before running the command again.

#### Relay v2

Relay v2 routes by channel instead of a topic. ff-cli reaches a paired FF1 on
its keyed channel only: the channel ID is the thumbprint of the FF1's signing
key from the profile pinned at pairing, never the device ID. The relay
authenticates no one, so the channel carries only sealed envelopes and a reply
counts only when it verifies under that pinned profile. An FF1 on firmware
that does not join the keyed channel has no relay v2 route from ff-cli; it is
still reached on the LAN, and it joins once it has taken its update.
`device pair` uses relay v2 for its pairing channel, which is a separate,
one-time channel.

With the default relayer, the v2 endpoint is the production relay v2 Worker,
`wss://relayer.feralfile.io`, which keeps working after the legacy relayer is
retired. A custom `ff1Relayer.baseUrl` that is a bare HTTPS origin is used as
its own v2 endpoint. Either way pairing needs no setting. Override it with
`ff1Relayer.v2Endpoint` or `FF1_RELAY_V2_ENDPOINT`: an HTTPS or WSS origin
(plain HTTP only on loopback), with no credentials, path or query. An empty
value turns v2 off; `device pair` then reports that pairing is unavailable.

When ff-cli is paired as a controller, a command that cannot reach the FF1 on
the LAN goes over relay v2 first when the v2 endpoint is set explicitly, or
when the FF1's last verified status listed `relayV2` in its control
transports (ff-cli remembers this in the controller file). Otherwise it uses
the topic relayer.

```json
{
  "ff1Relayer": {
    "v2Endpoint": "https://relay.example"
  }
}
```

- The stored topic is used only when relay v2 proves the command was not
  delivered: it could not connect, or the relay refused it for every peer and
  no part of it was acknowledged. The topic route then carries a newly sealed
  request.
- When the command may have reached the FF1 (it was acknowledged, or the
  connection dropped after sending, or no verified reply came in time), ff-cli
  reports "Outcome unknown" and does not send it again. Check the FF1 before
  running the command again.
- Relay refusals while connecting, and relay backpressure, are retried with
  backoff.
- `device pair` finishes its enroll over a relayer topic this machine held
  from before the pairing, when it has one: that topic reaches the real FF1,
  which cannot answer an enroll sealed to a forged profile. Only when the
  relayer answers that the topic has no device (1003) or is retired (410),
  or the legacy host answers 404 (it was shut down), or no topic is held,
  does it go to the LAN and then relay v2; any other relayer failure
  (offline, a timeout, a 5xx, a DNS failure) stops there. When the
  credential vault cannot be read, whether a topic is held is unknown, so the
  enroll uses the LAN only, never relay v2. Relay v2 lets a
  controller be added remotely: the FF1 profile comes from the owner's sealed
  pairing result, so a reply on the keyed channel has to verify under
  it. A first-owner enroll with a screen invitation never uses relay v2.
- A command that reaches the relayer topic only to hear that the topic leads
  nowhere (the same 1003, 410 or 404) also tries relay v2, even before a
  verified status has said the FF1 is on v2, and a verified reply there
  records that it is. So does a command when ff-cli holds no topic for the
  FF1, or cannot read its credential vault: with no topic route there is
  nothing a relay v2 attempt could cost. If the legacy host's name stops resolving instead,
  ff-cli cannot tell that from an offline network; update ff-cli to a
  release without the legacy relayer.
- The owner's sealed pairing result must fit one relay frame (32 KiB; results
  are about 1 KiB). If the relay connection drops while `device pair` waits,
  pairing stops; run it again to show a new code.
- On relay v2 a `replay` answer is reported as an unknown outcome, never
  retried: the FF1 may have received two copies of the same request.

On the first cast after boot the device may return an empty body. ff-cli retries this automatically and, if it persists, reports a clear "accepted the request but returned no usable response" error rather than crashing on a JSON parse.

Compatibility checks:

- `display` and `ssh` perform a compatibility preflight before sending commands to FF1. The CLI gets the device version by calling `POST /api/cast` with `{ "command": "getDeviceStatus", "request": {} }` and reads `message.installedVersion` from the response.

- Minimum supported FF1 OS versions:
  - `display` (`displayPlaylist`): `1.0.0` or newer
  - `ssh` (`sshAccess`): `1.0.9` or newer

- If the CLI cannot get a version from the device (e.g. network or malformed response), it continues and sends the command.
- If the detected version is below the minimum, the command fails early with an error that includes the detected version.
- `ssh` sends the relayer topic stored by `ff-cli device pair` (OS keyring) in the `X-FF1-Topic` header. A claimed FF1 on newer FF OS rejects plaintext `sshAccess` without it (HTTP 401 `topic_required`). With no stored topic the request is sent without the header, which unclaimed devices and older FF OS accept.

- When ff-cli is paired as a controller (a controller file exists for the
  device), the preflight, `display` and `ssh` are all sent as secure envelopes
  instead; see below.

### Secure control pairing

Current FF OS authorizes every command per controller (FF1 control protocol
v1). The FF1 itself decides who may do what; the LAN and the relayer only carry
encrypted, signed requests. ff-cli takes part as a controller:

```bash
ff-cli device pair office                 # print the link, wait for an owner, enroll
ff-cli device pair office --label studio  # name the owner sees (default: hostname); 1-64 characters,
                                          # no control or invisible formatting (bidi, zero-width) characters
ff-cli device pair office --timeout 120   # wait less for an owner (seconds, 10-600; default 600)
ff-cli device pair office --resume        # finish a pairing an owner already approved
ff-cli device pair office --yes           # move a corrupt controller file aside without asking
```

Pairing is owner-initiated, like adding an SSH key: nothing is requested from
the FF1 and no code is compared.

1. ff-cli shows a QR code and the same text to paste (`ff1-ctl:1|…`). It
   carries this computer's public controller keys, a one-time pairing secret
   and a relay channel ID. The QR uses this computer's existing keys for the
   FF1 when it has them, so a re-pair (after a revoke, a role change or a
   factory reset) keeps one controller ID on the FF1. Otherwise the keys are
   saved to `controllers/pairing/<device ID>.keys.json` once the relay
   channel is open, before the QR is shown, so a retry after a timeout or Ctrl-C shows the same keys (with a
   new secret and channel) and completes a registration an owner already
   made.
2. On an owner's phone, open the FF1 in the Feral File app, choose **Add
   controller**, scan the code (or paste the text), and pick the role.
3. The app registers ff-cli on the FF1, then sends ff-cli a sealed answer over
   the relay channel. ff-cli accepts only an answer it can open with this
   run's keys that carries its pairing secret, its own controller ID, and the
   configured FF1's device ID; anything else on the channel is ignored. It pins
   the FF1's control profile from that answer: every reply must then be signed
   by its key.
4. ff-cli enrolls with the FF1 (LAN first, relayer if the LAN is unreachable)
   and prints the role it was granted.

Pairing needs an internet connection: the relay carries the owner's answer and
keeps nothing. It also needs an FF1 that already has an owner (choose **Secure
this FF1** in the app first); ff-cli cannot become an FF1's first owner. If no
owner answers within the timeout, the pairing is "not completed", not
rejected: running `device pair` again shows a new code for the same keys.
If an owner declines, the command fails. If the owner's
answer arrived but enrolling did not finish (the FF1 was unreachable, Ctrl-C),
`ff-cli device pair <name> --resume` finishes it without a new code.

If ff-cli is already paired with the FF1 under a different identity (the FF1
was factory reset), it says that the new pairing will replace it, and keeps
the current keys in place until the new pairing is enrolled: a failed or
abandoned pairing never loses an existing grant. The pending replacement is
kept in `controllers/pairing/` until then.

`ff-cli device unpair <name>` first asks the FF1 to revoke ff-cli's own access
(a sealed self-revoke, best effort with a short timeout), then deletes the keys
whatever the answer. Older FF OS refuses a controller's self-revoke, and an FF1
never lets its last owner revoke itself; in those cases the FF1 keeps listing
the controller until an owner revokes it. Unpair also deletes the keys of an
unfinished pairing; if an owner already added them, it prints their
controller ID for an owner to revoke.

Roles:

- **owner** – every command, including `ssh` and controller management.
- **controller** – displaying art (`display`) and device status. `ssh`,
  `device controllers` and `device revoke` need an owner grant.

Controller keys live in one file per FF1:

```
$XDG_CONFIG_HOME/ff-cli/controllers/<device ID>.json   # default ~/.config/ff-cli/controllers/
```

The file holds this computer's private controller keys, the pinned FF1 profile
(generation and key pins), facts from the owner's answer (channel, FF1 name,
role, expiry), the granted role, expiry and notification key, and the request
counter. ff-cli creates it with mode `0600` inside a `0700` directory
and replaces it atomically on every write. It is never printed or logged.
**Windows:** mode bits do not apply; the file relies on the ACL of your user
profile directory, so keep `%USERPROFILE%\.config` private to your account.

Treat the file like an SSH private key: anyone who copies it can act as this
controller until an owner revokes it. Do not restore it from an old backup —
the counter inside must only grow, and an FF1 rejects reused counters
(`replay`). When an FF1 answers `replay` in a reply signed by its key, ff-cli
moves the counter ahead and sends the command once more as a new request. If
it keeps happening, check that no other computer uses a copy of the file, then
run `ff-cli device pair <name>` again: the current keys stay in place until the
new pairing is finished. A controller file that
cannot be read (permissions, a program holding it) is never overwritten; a
corrupt one is moved aside to `<device ID>.json.corrupt-<time>` (after a
question, or `--yes`) before a new pairing.
`device remove` keeps the file, so re-adding the same FF1 keeps its pairing.

Requests go to `POST /api/cast` as
`{"command":"ff1Envelope","request":{"v":1,"jwe":"…"}}` on the LAN. When the
LAN is unreachable, `display`, enrolling (`device pair`), `device controllers`,
`device revoke` and unpair's self-revoke go through the relayer instead (they are encrypted and signed
either way); the version preflight and `ssh` stay LAN-only. Each attempt,
including every retry, is a new request with a new counter. FF1s on older FF OS
(no controller file for them) keep the plaintext path described above.

Errors and what to do:

| Message                                                                                                                         | Cause                                                                                                                                                                                     | Fix                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "This FF1 accepts this command only from its owner, or the owner turned off control from its Wi-Fi." | ff-cli is not paired and the command is owner only (`ssh`), or the owner closed LAN control (`ff-cli device lan --close`) | `ff-cli device pair <name>`; an owner scans the code with **Add controller** |
| "This FF1 accepts requests only from its own network."                   | The FF1 serves only callers on its own network, and this computer (or the device host) is outside it | Run ff-cli on the FF1's network, with the device host set to its address there |
| "… has no owner yet, so ff-cli cannot pair with it." / "… has no owner yet, and SSH access needs one." | Secure control with no owner yet: there is no owner to add ff-cli | Set the FF1 up as owner in the Feral File app, then `ff-cli device pair <name>` and add it with **Add controller** |
| "…does not know this ff-cli controller", "…was revoked or has expired", "…has not been approved", "…still waiting for approval" | No active grant for these keys                                                                                                                                                            | `ff-cli device pair <name>` (or `--resume`); an owner scans the code with **Add controller**. If the owner gave the FF1 up (it shows a setup code, or no one has set it up since), `ff-cli device unpair <name>` to use it without pairing |
| "Pairing was not completed: no owner answered…"                                                                                 | No verified answer reached ff-cli before `--timeout`                                                                                                                                      | Run `ff-cli device pair <name>` again (needs internet)                                                                                                                                                                                     |
| "Pairing is not available: … relay v2 is turned off"                                                                            | Relay v2 is off: `ff1Relayer.v2Endpoint`/`FF1_RELAY_V2_ENDPOINT` is empty, the relayer settings are invalid, or `ff1Relayer.baseUrl` is not a bare HTTPS origin and no v2 endpoint is set | Remove the empty override, or set an HTTPS/WSS origin (see [Relay v2](#relay-v2))                                                                                                                                                          |
| "This command needs owner access…"                                                                                              | `ssh` or controller management with a controller grant                                                                                                                                    | An owner grants the owner role in the app                                                                                                                                                                                                  |
| "The FF1 could not open the request." / "…rejected the request signature."                                                      | The FF1's control identity changed (for example a factory reset), or the device address now reaches another FF1. These answers are not authenticated: anyone on the path can send one     | Check the device address first. If the FF1 was factory reset: `ff-cli device pair <name>` (the current keys stay until the new pairing is finished). Do not unpair                                                                         |
| "The reply did not verify against the paired FF1 identity…"                                                                     | A reply not signed by the pinned FF1 (wrong device, or a forged relayer reply)                                                                                                            | Check the device host; if the FF1 was reset, `ff-cli device pair <name>`. Do not unpair                                                                                                                                                    |
| "The FF1 is busy; try again."                                                                                                   | The FF1 was checking too many requests at once and did not run this one (`display` retries it automatically with a new request)                                                           | Run the command again                                                                                                                                                                                                                      |
| "The FF1 has no grant for ff-cli, although an owner's Feral File app reported adding it."                                       | An owner removed ff-cli again before it enrolled                                                                                                                                          | `ff-cli device pair <name>`                                                                                                                                                                                                                |
| "The FF1 rejected the request counter as already used."                                                                         | The counter is still behind after ff-cli moved it ahead once (another computer uses a copy of the file)                                                                                   | Stop the other copy; run the command again. Do not unpair                                                                                                                                                                                  |
| "The FF1 rejected the request as malformed."                                                                                    | Usually a clock more than 5 minutes ahead of the FF1's                                                                                                                                    | Fix the clock on this computer (or let the FF1 finish setting its time), then retry                                                                                                                                                        |

Troubleshooting note:

- If you get an unsupported-version error, update your FF1 OS and retry. If version detection seems inconsistent, check that device host and key are correct and retry with the device directly reachable.

Examples:

```bash
# Send to first device
npm run dev -- display playlist.json

# Display on a specific device by exact name
npm run dev -- display playlist.json -d "Living Room Display"
```

Minimal `config.json` example (selected fields):

```json
{
  "defaultDuration": 10,
  "playlist": {
    "privateKey": "your_ed25519_private_key_hex_or_base64_here",
    "role": "curator"
  },
  "feed": {
    "baseURLs": ["https://feed.feralfile.com/api/v1"]
  },
  "ff1Devices": {
    "devices": [
      {
        "name": "Living Room Display",
        "id": "FF1-ABCD1234",
        "host": "http://192.168.1.100:1111"
      }
    ]
  }
}
```

## Security and validation

- Do not commit secrets. Keep `config.json`, `.env`, and keys out of version control.
- Validate changes regularly:

```bash
npm run dev -- config validate
```

If configuration is invalid, the CLI prints actionable errors and a non‑zero exit code.
