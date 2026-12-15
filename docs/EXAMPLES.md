# Examples

Copy‑pasteable commands that work with the current CLI. ff-cli is deterministic: there's no built-in chat. Natural language belongs in your coding agent (Claude Code, Codex), which drives these commands via the `ff-control` skill. No LLM API key required.

## Setup

```bash
npm install
npm run dev -- setup
```

Manual config path:

```bash
npm run dev -- config init
npm run dev -- config validate
```

## Use with a coding agent

ff-cli ships a [Claude Code](https://docs.claude.com/en/docs/claude-code) / Codex skill at `skills/ff-control/SKILL.md`. Once installed, ask your agent in plain language ("Get 3 works from reas.eth and display on Living Room", "Build a playlist from this Objkt URL and publish to my feed") and it translates the request into `ff-cli find` or `ff-cli build` and runs the validate → display/publish flow for you.

Recommended local install path:

```bash
git clone --depth=1 https://github.com/feral-file/ff-cli /tmp/ff-cli \
  && mkdir -p ~/.claude/skills \
  && cp -r /tmp/ff-cli/skills/ff-control ~/.claude/skills/
```

The rest of this doc shows the deterministic commands the skill (or you) drives directly.

## Find an artwork

`ff-cli find` resolves a marketplace URL, raw `chain:contract:tokenId`, or wallet address into a DP-1 playlist ready to display. Sources: Art Blocks, Objkt, fxhash, OpenSea, SuperRare, Feral File, Neort, Verse, raw on-chain coordinates, and wallet addresses.

```bash
# Paste a URL and display it on your FF1
npm run dev -- find https://www.artblocks.io/collection/ringers-by-dmitri-cherniak --display

# Tezos / hic et nunc via Objkt (the alias resolves to a KT1 contract)
npm run dev -- find https://objkt.com/tokens/hicetnunc/111068 --display

# Feral File artwork (public id may be hex or numeric)
npm run dev -- find https://feralfile.com/exhibitions/artwork/f0240e04d64717e319584957f6a83954b029254ad1260b6320472ea8c0c5b1cf --display

# Save without displaying
npm run dev -- find ethereum:0xababababab20053426ad1c782de9ea8444358070:5001410 -o send-receive.json

# Single on-chain token by coordinates
npm run dev -- find ethereum:0xb932a70A57673d89f4acfFBE830E8ed7f75Fb9e0:52932 -o token.json

# Tezos token by coordinates
npm run dev -- find tezos:KT1BcNnzWze3vCviwiETYNwcFSwjv6RihZEQ:22 -o tez-token.json

# Wallet address: find one work by the artist, or list holdings if no artist claims the address
npm run dev -- find 0xaeE022552B539dB18297D7481b6D547C622488B3 -l 10 -o wallet.json

# Limit a large series to the first N tokens
npm run dev -- find https://www.artblocks.io/collection/ringers-by-dmitri-cherniak -l 5 -o ringers.json

# Build and publish to a configured feed server
npm run dev -- find https://objkt.com/tokens/hicetnunc/111068 --publish

# Build, display on a named device, and skip interactive prompts
npm run dev -- find https://objkt.com/tokens/hicetnunc/111068 --display -d "Living Room Display" -y

# -y alone also displays (the scripted default); add --no-display to build and save without casting
npm run dev -- find https://objkt.com/tokens/hicetnunc/111068 -y --no-display
```

OpenSea and Verse accept both item and collection/series URLs:

```bash
# OpenSea collection (Ethereum); slug resolved from the public page, no API key
npm run dev -- find https://opensea.io/collection/your-collection-slug -l 5 -o opensea.json

# Verse series
npm run dev -- find https://verse.works/series/your-series-slug -l 5 -o verse.json
```

Run `npm run dev -- find --help` for the full input list and options.

## Build from structured params

Use `ff-cli build` when you already have the contract, token IDs, feed names, or artwork ids and want explicit control over ordering, durations, and title. The input is a JSON object with `requirements` and optional `playlistSettings`.

```bash
# From a file
npm run dev -- build examples/params-example.json -o playlist.json

# From stdin
cat examples/params-example.json | npm run dev -- build -o playlist.json
```

Each requirement has a `type`:

- `build_playlist` — `blockchain`, `contractAddress`, `tokenIds`, optional `quantity`
- `feral_file_artwork` — `artworkId` (a Feral File public artwork id or `/exhibitions/artwork/{id}` URL)
- `query_address` — `ownerAddress`, optional `quantity` (first matches in provider order), optional `includeContracts` (contract address allowlist applied before quantity)
- `fetch_feed` — `playlistName`, `quantity`

`playlistSettings` may set `title`, `durationPerItem`, `preserveOrder` (set `false` to shuffle), and `deviceName`.

### From a contract + token IDs

```bash
cat > /tmp/eth-tokens.json <<'JSON'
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
    "title": "ETH Tokens",
    "preserveOrder": false,
    "durationPerItem": 7
  }
}
JSON

npm run dev -- build /tmp/eth-tokens.json -o playlist-eth.json -v
```

Tezos works the same way with `"blockchain": "tezos"` and a `KT1...` contract:

```bash
cat > /tmp/tez-tokens.json <<'JSON'
{
  "requirements": [
    {
      "type": "build_playlist",
      "blockchain": "tezos",
      "contractAddress": "KT1BcNnzWze3vCviwiETYNwcFSwjv6RihZEQ",
      "tokenIds": ["22", "8"]
    }
  ],
  "playlistSettings": { "title": "Tezos Tokens", "preserveOrder": false }
}
JSON

npm run dev -- build /tmp/tez-tokens.json -o playlist-tez.json -v
```

### From a wallet address

```bash
cat > /tmp/wallet.json <<'JSON'
{
  "requirements": [
    {
      "type": "query_address",
      "ownerAddress": "0xaeE022552B539dB18297D7481b6D547C622488B3",
      "quantity": 5
    }
  ],
  "playlistSettings": { "title": "From a wallet" }
}
JSON

npm run dev -- build /tmp/wallet.json -o playlist-wallet.json -v
```

### From a feed playlist

Feed playlist queries require reachable feed servers in your config. Reference exhibition titles from the official playlist repository: `https://github.com/feral-file/dp1-feed/tree/main/playlists`.

```bash
cat > /tmp/feed.json <<'JSON'
{
  "requirements": [
    { "type": "fetch_feed", "playlistName": "Unsupervised", "quantity": 3 }
  ],
  "playlistSettings": { "title": "From a feed", "preserveOrder": false }
}
JSON

npm run dev -- build /tmp/feed.json -o playlist-feed.json -v
```

### From a Feral File artwork

```bash
cat > /tmp/ff-artwork.json <<'JSON'
{
  "requirements": [
    {
      "type": "feral_file_artwork",
      "artworkId": "https://feralfile.com/exhibitions/artwork/f0240e04d64717e319584957f6a83954b029254ad1260b6320472ea8c0c5b1cf"
    }
  ],
  "playlistSettings": { "title": "Feral File Artwork" }
}
JSON

npm run dev -- build /tmp/ff-artwork.json -o playlist.json
```

### Mixing sources in one playlist

Combine multiple requirements; shuffle with `preserveOrder: false` and set per-item timing with `durationPerItem`.

```bash
cat > /tmp/mixed.json <<'JSON'
{
  "requirements": [
    {
      "type": "build_playlist",
      "blockchain": "tezos",
      "contractAddress": "KT1BcNnzWze3vCviwiETYNwcFSwjv6RihZEQ",
      "tokenIds": ["22", "8"]
    },
    {
      "type": "build_playlist",
      "blockchain": "ethereum",
      "contractAddress": "0xb932a70A57673d89f4acfFBE830E8ed7f75Fb9e0",
      "tokenIds": ["52932", "52457"]
    },
    { "type": "fetch_feed", "playlistName": "Unsupervised", "quantity": 3 },
    { "type": "query_address", "ownerAddress": "reas.eth", "quantity": 1 }
  ],
  "playlistSettings": {
    "title": "Mixed",
    "preserveOrder": false,
    "durationPerItem": 6,
    "deviceName": "Living Room Display"
  }
}
JSON

npm run dev -- build /tmp/mixed.json -o playlist-mixed.json -v
```

## Enrich an existing playlist

A playlist whose items carry `provenance` but no `inlineManifest` labels
title-only on the FF1 tombstone, and shows empty tiles in the app for every
live HTML work. `enrich` repairs it in place.

```bash
ff-cli enrich playlist.json --chain-id eip155:1
```

```text
Enrich playlist

  18/18 looked up...

18 of 18 item(s) enriched
  Output: playlist.json
```

`--chain-id eip155:1` is the operator's statement that the playlist's `evm`
contracts with no `chainId` are on Ethereum. DP-1 records every EVM network as
`chain: "evm"`; since DP-1 v1.2.0 the network is `provenance.contract.chainId`,
which ff-cli writes on every item it builds. A playlist made before that needs
the flag, and the flag writes `chainId` into those contracts; without it those
items are skipped rather than guessed at, because the wrong network returns a
different artwork's metadata. A Tezos playlist, or one whose contracts already
carry `chainId`, needs no flag.

Items the token source cannot resolve are listed rather than guessed at:

```text
Nothing to enrich

  Skipped 3:
    Kim Asendorf — PXL NET — no provenance.contract chain/address/tokenId to look up
    Untitled — the token source returned nothing for it
    Pre-Process — chain "evm" names no network; pass --chain-id (e.g. eip155:1) to state it, or add provenance.contract.chainId
```

Enrichment changes the document, so a signed playlist loses its envelope and
has to be re-signed:

```bash
ff-cli enrich playlist.json --chain-id eip155:1
ff-cli sign playlist.json
ff-cli display playlist.json -d "living room"
```

Casting does not care about the signing role. Add `-r curator` to that `sign` if the playlist is also
going to a feed: `ff-cli publish` requires the owner role, for the reasons in
[Publish to Feed Server](#publish-to-feed-server).

## Validate / Sign / Display

```bash
# Validate playlist structure
npm run dev -- validate playlist.json
npm run dev -- validate "https://cdn.example.com/playlist.json"

# Validate structure AND verify signatures
npm run dev -- verify playlist.json

# Sign playlist (uses key/role from config, or override via --key / --role)
npm run dev -- sign playlist.json -o signed.json

# Display on the configured default device
npm run dev -- display playlist.json

# Display on a specific named device
npm run dev -- display signed.json -d "Living Room Display"

# Display a hosted DP-1 playlist
npm run dev -- display "https://cdn.example.com/playlist.json"

# Display a playlist straight from a DP-1 feed server (the URL the feed hands out)
# Wallet-signed (eip191) documents need --skip-verify until #103 lands
npm run dev -- display "https://feed.feralfile.com/api/v1/playlists/<slug>" --skip-verify

# Display a media URL directly
npm run dev -- display "https://example.com/video.mp4"

# Skip verification only if you must send a non-conformant payload (not recommended)
npm run dev -- display playlist.json --skip-verify
```

### Keep a playlist for display with no network

```bash
# After displaying, keep the playlist on the device and wait until every item is held
npm run dev -- download playlist.json -d "Living Room Display"

# A playlist published to a feed: save it, then download the file (download takes a file, not a URL)
npm run dev -- fetch <id-or-url> -o playlist.json
npm run dev -- download playlist.json

# Queue and return at once; run it again without --no-wait to check
npm run dev -- download playlist.json --no-wait

# Keep the work the FF1 is displaying, with no playlist file (even one another phone sent)
npm run dev -- download --displayed -d "Living Room Display"
```

Without `--no-wait`, `download` exits 0 only when every item is held with
complete coverage, and 1 when an item failed, is incomplete, or was still
downloading at `--timeout` (default 180 seconds). With `--no-wait` it exits 0
as soon as the device has queued the playlist, before anything is known to be
held.

> **No feed server is required to cast.** A device can display any static, signed DP-1 playlist hosted at a public URL — sign it (`sign`), upload the JSON anywhere that serves it over HTTPS (S3, Supabase Storage, a static host, etc.), then `ff-cli display "<url>"`. The DP-1 Feed server ([Publish to Feed Server](#publish-to-feed-server) below) adds discovery and curation, but is optional for simply displaying your own playlists.

### Display a signed capsule

```bash
ff-cli display artwork.dp1c -d Office --signer 'did:key:z...'
```

Place the detached signature beside the archive as `artwork.dp1c.sig.json`
and supply the expected signer DID. Use an owner-paired CLI on the FF1's LAN.
The FF1 must support `displayCapsule` and have offline caching enabled. The
archive limit is 1.5 MiB compressed. Controld validates the capsule and
requests ordinary offline playback.

## Publish to Feed Server

Publish validated playlists to a DP-1 feed server for sharing and discovery.

### Configuration

Add feed servers to `config.json`:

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

### Publish Commands

```bash
# Interactive: list servers and ask which to use
npm run dev -- publish playlist.json

# Direct: publish to specific server (server index 0)
npm run dev -- publish playlist.json -s 0

# Replace a playlist already stored under this document id
npm run dev -- publish playlist.json --replace -s 0

# Show help
npm run dev -- publish --help
```

A bare Enter at the interactive prompt selects nothing either, and fails with the list. The prompt has no
default by design: it is being asked precisely because the CLI cannot tell which feed was meant, and
`Number('')` is `0` — the first server, usually production.

**With more than one server configured and no `-s`, a non-interactive session fails rather than
choosing.** Under a pipe, a cron job, or a CI step there is no terminal to answer the prompt, and
defaulting to the first server would write to production for a script that meant the other one:

```
$ ff-cli publish playlist.json < /dev/null; echo "exit=$?"

Publish playlist

Multiple feed servers configured (2); pass --server <index>
  0: https://feed.feralfile.com/api/v1
  1: http://localhost:8787
exit=1
```

The same rule applies to `unpublish`. With a single server configured, `-s` stays optional everywhere.

### Flow

1. **Verify** - Playlist structure and signatures checked; unsigned or broken playlists are rejected
2. **Select Server** - If multiple servers, choose which one (interactive or via `-s` flag)
3. **Publish** - Send the verified playlist to the selected feed server
4. **Confirm** - Returns playlist ID and server details

### Example Output

```
$ npm run dev -- publish playlist.json

📡 Publishing playlist to feed server...

Multiple feed servers found. Select one:
  0: http://localhost:8787/api/v1
  1: https://feed.example.com/api/v1

Select server (0-based index): 0

✅ Playlist published successfully!
   Playlist ID: 84e028f8-ea12-4779-a496-64f95f0486cd
   Server: http://localhost:8787/api/v1
   Status: Published to feed server (created)
```

### Error Handling

**Validation failed:**

```
❌ Failed to publish playlist
   Playlist validation failed: dpVersion: Required; id: Required
```

**File not found:**

```
❌ Failed to publish playlist
   Playlist file not found: /path/to/playlist.json
```

Both of these are caught locally, before anything is uploaded.

**Not signed:**

```
Publish failed
  Playlist verification failed: Playlist signature verification failed
```

Declare your key in `curators[]`, then sign it as the owner before publishing:

```bash
ff-cli status                          # the did:key to declare
ff-cli sign <file> -r curator
```

Plain `ff-cli sign` would use `playlist.role` (default `agent`), producing a document the next two checks
refuse — under role-aware ownership a declared key counts as an owner only when it signed as `curator`, and
`ff-cli publish` requires that whether or not the target feed enforces it yet. (Posting the unsigned
document straight to the feed answers
`{"error":"unauthorized","message":"missing authentication: request body must carry signatures"}`.)

**Signed, but the signer is not declared as a curator:**

```
Publish failed
  Playlist is signed, but the signing key is not declared as a curator.

The feed accepts a publish when a signature's kid appears in the playlist's own curators[].
  Add this to the playlist before signing:
    "curators": [{ "name": "Your name", "key": "did:key:z6Mkv7qJ..." }]
  then sign again from the unsigned file, with the same key you just declared:
    ff-cli sign <file> -r curator --key <private key for did:key:z6Mkv7qJ...>
  Drop --key if that key is your configured one; "sign" uses the configured key otherwise, and a
  signature from an undeclared key would not satisfy the feed. Start from the unsigned file
  because declaring curators[] changes the signed payload: signing appends, so the earlier
  signature would be left covering a document that no longer exists.
```

This is the most common publish failure, and it is not about credentials. The feed accepts a create when
the document carries a signature whose `kid` matches a key declared in its own `curators[]`; posting such
a document directly returns
`{"error":"signature_verification_failed","message":"curator signature verification: no valid curator signature found"}`,
which reads as a signing fault, so `ff-cli` diagnoses it locally instead.

**Order matters.** A signature covers every field except `signature`/`signatures`, so `curators[]` has to
be declared *before* signing. Adding it afterwards invalidates the signature, and signing again does not
repair it — signing **appends**, leaving the earlier entry covering a document that no longer exists, so
verification fails before upload.

```bash
# 1. Read your signing identity — this is the kid your signatures will carry.
ff-cli status          # → Signing identity (did:key)  did:key:z6Mk...

# 2. Declare it in the UNSIGNED playlist.
#    "curators": [{ "name": "Your Name", "key": "did:key:z6Mk..." }]
#    DP-1 requires `name` alongside `key`.

# 3. Sign once as curator, then publish. The role must match the claim in curators[].
ff-cli sign playlist.json -r curator
ff-cli publish playlist.json
```

If a playlist is already signed and you need to add `curators[]`, start again from the unsigned file
rather than re-signing: remove `signatures`, declare the curator, then sign.

`ff-cli publish` checks this before uploading, so a missing declaration fails immediately with the key to
add rather than as a server error. No API key is involved: the feed does not accept one.

**Declared, but signed under a non-owner role:**

```
Publish failed
  Playlist is signed by a declared curator, but under a non-owner role ("agent").

This is ff-cli's check, not a feed's answer. Feeds are moving to role-aware ownership, where
  a key in curators[] counts as an owner only if it also signed as "curator". A feed that
  does not check the role yet will accept this document, and then be unable to authorize a
  replace or a delete for it: both need an owner signature it does not carry. Publishing it is
  what makes that permanent, so ff-cli refuses here instead.

  curators[] is already correct — only the role is missing, so add that signature to this file:
    ff-cli sign <file> -r curator --key <private key for a declared curator>
  Any key this playlist declares will do — you do not need the one that signed under the wrong
  role. Declared: did:key:z6Mkv7qJ...
  It must be one of those: a curator signature from an undeclared key satisfies neither
  this check nor role-aware ownership, since both read roles only from declared keys. "sign"
  uses the configured key unless --key says otherwise; drop --key if a declared key is already
  your configured one, and confirm which identity a key carries with
  "ff-cli status --key <private key>".
  Signing appends, and the payload hash excludes signatures, so the existing entry stays valid
  and the document ends up carrying both. No unsigned copy is needed: you only have to start
  from one when changing signed content such as curators[] itself.
```

Declaring a key in `curators[]` is a claim that it owns the playlist; signing as `curator` is the proof.
This failure means the document is right and the signature is not — the fix is the role, not `curators[]`.

**This one is repairable in place**, unlike the two above. Nothing signed needs to change, so appending is
enough — the payload hash covers the document with `signature`/`signatures` stripped, which leaves the
earlier entry valid over bytes that did not move:

```bash
# --key only when the declared curator is not your configured key; `ff-cli status --key <k>`
# reports which identity a key carries.
ff-cli sign playlist.json -r curator --key <declared curator's key>   # ["agent"] -> ["agent","curator"]
ff-cli publish playlist.json
```

The signature has to come from a key the playlist already declares — **any** of them, not specifically the
one that signed under the wrong role. On a playlist with several curators, whoever holds one of the other
declared keys can repair it. `sign` uses the configured key unless `--key` says otherwise, so on a machine
whose configured key is not declared, the plain command appends a `curator` signature the feed ignores and
the publish fails identically.

Start again from an unsigned document only when the fix changes signed content — adding `curators[]`, for
instance. There the earlier signature would cover a document that no longer exists.

**This is a CLI preflight, not a report of what a feed said.** A feed that does not yet check the role
accepts such a document, so uploading it by hand can still succeed. It is refused here because once
accepted it can never be replaced **or** deleted: both need an owner signature it does not carry, and the
only way to add one is to replace the document. Publishing is what makes that permanent.

`find` and `build` sign as `curator` automatically, since they declare the key themselves. This applies to
documents you sign by hand, where `playlist.role` (default `agent`) decides the role.

## Replace or Delete a Published Playlist

A feed's `PUT` and `DELETE` are **owner-bound**, and neither accepts an API key. Both carry a short-lived
signed **intent** — `ff-cli` builds it, signs it in the `curator` role with the configured
`playlist.privateKey` (or with `-k, --key` when you name one for that command), and sends it alongside
(replace) or as (delete) the request body. Only a key the **stored** playlist names in
`curators[]` can authorize either. This is the whole reason `publish` refuses a document with no
owner-role signature: once such a playlist is created it can never be replaced or deleted.

### Replace

```bash
# 1. Start from the PUBLISHED document, not a rebuilt one.
ff-cli fetch <id> -o playlist.json -s 0

# 2. Edit it. `id`, `slug`, `created` and the curators[] owner set must all stay as published.

# 3. Re-sign FRESH. This flag is required here — see below.
ff-cli sign playlist.json -r curator --replace-signatures

# 4. Replace.
ff-cli publish playlist.json --replace -s 0
```

**Step 3 needs `--replace-signatures`.** The document you fetched carries the curator's signature and
the feed's own, both taken over the content as published. Editing it moves bytes those signatures cover,
and `sign` **appends** rather than replaces — so a plain re-sign produces an envelope holding two stale
entries and one good one, which `sign` then refuses to write:

```
$ ff-cli sign playlist.json -r curator

Sign playlist

Sign failed: Signed playlist verification failed: signed playlist is not verifiable

If you edited this playlist after it was signed, the existing signatures no longer
  cover it, and signing again cannot repair them — signing appends. Sign fresh instead:
    ff-cli sign playlist.json -r curator --replace-signatures
  That discards every existing entry, including any feed signature, and signs the
  document as it stands now. It is the path a feed replace expects.
```

Signing fresh drops the feed's entry along with the curator's, which is correct: it covers the pre-edit
content too, and the feed appends a new one of its own after it verifies the replacement.

**On a co-curated playlist this drops the other curators' signatures too.** The command verifies every
discarded entry against the document as it now stands and names each one, so you can see whose
signatures will not be on what you publish. Entries that still verify — all of them, if you have not
actually edited anything — are reported as removed; keep the previous file if you want them back.
Entries that do not verify are reported as exactly that, with no explanation attached: this command sees
only the document as it stands, so it cannot tell a changed document from a signature that was never
valid.

```
$ ff-cli sign playlist.json -r curator --replace-signatures

Sign playlist

✓ Playlist signed and saved to: /path/to/playlist.json

Playlist signed
  Replaced 3 existing signatures:
    - a signature claiming your key (curator, ...Dy8sokwC) — removed; could not be verified against this document
    - another key's signature (curator, ...L5ufrpW3) — removed; could not be verified against this document
    - another key's signature (feed, ...1Rq7Lzik) — removed; could not be verified against this document
  3 other signatures could not be verified against this document:
    ...Dy8sokwC (curator) — claims your key, unverified
    ...L5ufrpW3 (curator)
    ...1Rq7Lzik (feed)
  That is consistent with the content having changed since they were made, and
  equally with their never having been valid — this command only has the document
  as it stands, so it cannot tell which. If you want those signatures on what you
  publish, their holders have to sign this document; signing appends, so they can
  add to this file without disturbing yours.
  A feed appends its own signature again after it verifies a replacement.
  Signatures: 1
```

**Your own earlier entry is in that list, and named as a claim rather than as yours.** It was made over
the content before the edit, so it no longer verifies — and an entry that does not verify has not
established whose it is. Reading a `kid` as proof of authorship is how a forged entry would hide behind
your identity, so the command says what it checked: this signature claims your key, and could not be
confirmed. On an unedited document the same entry verifies and is reported plainly as replaced.

Four things that report deliberately does **not** say.

It does not call an entry *void*. That would assert it verified against the previous content and no
longer does — and the previous content was edited in place, so it exists nowhere by the time `sign`
runs. A failed verification is equally consistent with an edit, with a tampered entry, and with one
that was never valid; the command reports what it checked and offers both explanations.

It does not treat `role: "feed"` as the feed's own. Any key can emit that role and the CLI holds no
feed identity to check a `kid` against. That a feed re-appends its signature after verifying a
replacement is a general fact, printed as one, not a claim about the entry above it.

It does not rewrite anyone's role. `agent`, `institution` and `licensor` are valid DP-1 roles, so each
entry is named with the role it actually carries.

It does not credit an unverified entry to the key it names — not even to yours. Attribution follows
verification, never the other way round.

A flat legacy `signature` gets its own line, because it carries no `kid` and no `role` and the
multi-signature verifier has nothing to check it with:

```
    - a legacy flat signature (no kid, no role) — removed; not checkable here
  A legacy flat signature carries no kid or role, so nothing here can judge it.
```

Running the flag on a document you have **not** edited is a different situation, because nothing was
invalidated — the signing payload excludes `signatures`, so the discarded entries still cover the
content. **If any of them belongs to another key, an in-place run refuses:**

```
$ ff-cli sign playlist.json -r curator --replace-signatures

Sign playlist

Sign failed: This would discard 1 still-valid signature from other keys. Write the result elsewhere so the original stays:
    ff-cli sign playlist.json -r curator --replace-signatures --output <new file>
```

Only its holder could make that signature again, so overwriting the one file that carries it costs
something this command cannot restore. Writing elsewhere keeps the original exactly where it is:

```
$ ff-cli sign playlist.json -r curator --replace-signatures -o out.json

Sign playlist

✓ Playlist signed and saved to: /path/to/out.json

Playlist signed
  Replaced 2 existing signatures:
    - your own earlier signature (curator, ...XppfYVjB) — replaced by this signing
    - another key's signature (curator, ...UNFmeU8D) — removed; still valid over this content
  1 other signature still verified over this content and was removed anyway.
  Your input file is untouched, so it remains valid there.
  A feed appends its own signature again after it verifies a replacement.
  Signatures: 1
```

The refusal is narrow: it is about what cannot be recovered, not about how many signatures go. An
in-place run still proceeds when the only entries dropped are **your own** — sign again to add any of
them back — or ones that **no longer verify**, which the input could not restore either.

**`sign` overwrites only a document it has read.** Before writing, it reads the destination back and
compares it with the document being signed. Equal means this is that document, wherever the name now
points, and the rule above applies to it. Different means the destination holds something never
inspected, and the run is refused:

```
$ ff-cli sign playlist.json -r curator --replace-signatures -o notes.json

Sign failed: notes.json already exists and is not the playlist being signed; choose a new name, or pass --force to overwrite it.
```

`--force` allows it, and the report names what it replaced. This is a content rule, not an identity
one: no comparison of paths or inodes can promise that the file about to be truncated is the file that
was read, because a name can be re-pointed between any two system calls — but comparing the bytes
through the descriptor being written can. A destination that already exists needs read permission for
that reason.

**It narrows the race; it does not close it.** The read and the overwrite are two operations, and an
editor writing in the same instant can still lose its change — every tool that edits a file in place
carries this, and nothing in userspace removes it portably. A fresh `--output` name is the write that
cannot collide, because nothing is there to lose.

If the destination turns out to hold the **same** document as the input — a copy taken with `cp`, say —
it is treated exactly as an in-place run, because without file identity a copy and a second name for the
input are the same thing. So the same narrow rule decides it: the run is refused **only when it would
discard a still-valid signature from another key**. That is the whole of what the refusal protects, and
a copy carrying only your own signatures, or only ones that no longer verify, is simply written — the
input is a different file and is not touched either way.

When it does refuse, `--force` deliberately does **not** override it: force is for replacing a different
document, never for destroying a signature only its holder could make again. Delete the copy and re-run,
or pick another `--output` name; a name that does not exist is written with no check at all.

The rule holds on every platform and assumes nothing about the filesystem. An earlier version kept a
copy of the input instead; that requires reproducing the source's access, which is not portable — POSIX
ACLs grant what mode bits do not describe, macOS extended ACLs are not constrained by the mask, and
Windows mode bits constrain nothing — so every implementation of it was a way for the copy to disclose
the document. Refusing needs none of that.

Appending stays the default, because it is right whenever the content has not changed — a second curator
co-signing an unedited playlist keeps the first endorsement, and the payload hash excludes `signatures`
so the earlier entry stays valid.

```
$ ff-cli publish playlist.json --replace -s 0

Replace playlist

Replaced
  Playlist ID: 97595a2f-a790-477c-aa42-b4f2ec9f1e3b
  Server: https://feed.feralfile.com/api/v1
  Status: Replaced on feed server
```

`--replace` is never applied on your behalf. A plain `publish` of an id the feed already holds still
fails with a conflict, because creating and overwriting are different intentions and only one of them is
recoverable.

Re-running `find` or `build` does **not** produce a replacement: each run mints a new `id`, `slug`, and
`created`, and the feed compares all three against the stored row. `ff-cli` checks them locally and names
the fields that moved, because the feed's own answer is a bare `400`:

```
Replace failed
  The document changes fields a replace may not change.

A replace keeps identity and ownership fixed: id, slug, and created must equal the stored
  document's, and the curators[] owner set is immutable.
    slug: stored "snowfro-send-receive", document "a-completely-new-slug"
    created: stored "2026-09-07T23:32:39.660Z", document "2026-09-08T01:02:03.000Z"
```

### Delete

```bash
# id, slug, or a feed URL — all resolve to the same playlist.
ff-cli unpublish 97595a2f-a790-477c-aa42-b4f2ec9f1e3b -s 0
ff-cli unpublish https://feed.feralfile.com/api/v1/playlists/97595a2f-a790-477c-aa42-b4f2ec9f1e3b -s 0
```

```
$ ff-cli unpublish 97595a2f-a790-477c-aa42-b4f2ec9f1e3b -s 0 -y

Unpublish playlist

Unpublished
  Playlist ID: 97595a2f-a790-477c-aa42-b4f2ec9f1e3b
  Slug: snowfro-send-receive
  Server: https://feed.feralfile.com/api/v1
  Status: Deleted from feed server (the id is now tombstoned and cannot be reused)
```

Without `-y`, `unpublish` shows the title and the server and asks, defaulting to **no**. The delete
tombstones the id: the playlist cannot be restored, and a later publish naming that id is refused. Build
a new playlist instead of trying to recreate it.

### Signing with a key other than the configured one

The configured `playlist.privateKey` is the default, not the only option. `unpublish` and
`publish --replace` take `-k, --key` and `--key-file <path>`, like `ff-cli sign` and `ff-cli status`,
and either one overrides that default both for the intent signature and for the local ownership check —
so holding a second owner key no longer means editing `config.json`:

```bash
ff-cli unpublish <id> -s 0 --key <private key for a stored owner>
ff-cli publish playlist.json --replace -s 0 --key <private key for a stored owner>
```

`ff-cli status --key <private key>` reports which identity a key carries, which is how you check it
against the `Keys that have proved ownership:` list in a refusal. `unpublish` also prints `Signing as:`, both in its
confirmation and under `-y`, so the identity that performs an irreversible delete is always in the
record. It resolves that key once, before the lookup and before the prompt, and signs with the same
material — editing `config.json` while a confirmation is open cannot change who the delete runs as.

#### Keeping the key off the command line

`--key` puts the private key in your shell history file and in the process list, where any local user
can read it while the command runs. `--key-file <path>` reads the same material from a file instead, on
all four commands, with the same key encodings:

```bash
ff-cli status   --key-file ~/.config/ff-cli/owner.key          # whose key is this?
ff-cli sign     playlist.json -r curator --key-file ~/.config/ff-cli/owner.key
ff-cli unpublish <id> -s 0 --key-file ~/.config/ff-cli/owner.key
ff-cli publish  playlist.json --replace -s 0 --key-file ~/.config/ff-cli/owner.key
```

Keep the file private (`chmod 600`, in a directory only you can enter) — the CLI does not check its
permissions. Passing `--key` and `--key-file` together is an error rather than a precedence rule, and a
key file that is missing, unreadable, or empty is refused rather than quietly falling back to the
configured key:

```
$ ff-cli unpublish <id> -y --key-file ./owner.key    # file was truncated

Cannot sign the delete
  The key file at ./owner.key holds no key material. Refusing rather than falling back to
  the configured key: a signature made under an identity you did not choose is not something
  a publish or a delete can be taken back from.
```

A refusal names the key you actually used. If it came from `--key`, the retry says `--key`; if it came
from `--key-file`, the retry says `--key-file`; it will not send you to `playlist.privateKey` for a run
that never read it.

An empty `--key` is **rejected**, not ignored:

```
$ ff-cli unpublish <id> -y --key "$SIGNING_KEY"     # variable unset

Cannot sign the delete
  The --key value is empty. This usually means a shell variable did not expand
  (for example --key "$SIGNING_KEY" with SIGNING_KEY unset). Refusing rather than falling
  back to the configured key: a signature made by the wrong identity is not something a
  delete can be taken back from.
```

A plain `publish` **refuses** `--key` and `--key-file` rather than ignoring them: it signs nothing at
request time, so the flag would do nothing. `ff-cli fetch` has neither for the same reason — it is a
read.

### When ownership cannot be proved

A key counts as an owner only when the **stored** playlist names it in `curators[]` **and** carries its
valid `curator`-role signature. Being named is a claim; signing in the owner role is the proof, and the
CLI checks both against the stored document before it signs an intent.

That distinction has one large real population: playlists published while the default signing role was
`agent`. They declare a curator and carry only that key's `agent` signature, so nothing can ever
authorize a write to them — not even the holder of the declared key, because adding the missing proof
would itself be a replace:

```
Unpublish failed
  No key has proved ownership of this playlist, so none can delete it.

A key counts as an owner only when it is named in curators[] AND signed the document as
  "curator". This playlist names a curator and carries no valid curator signature
  from that key — the shape of a playlist published while the default signing role was
  "agent".
  Declared:
    did:key:z6Mkv7qJ...
  Nothing can repair it, including holding one of those keys: adding the missing signature
  would be a replace, and a replace needs the very proof that is missing. Publish a corrected
  playlist under a new id instead.
```

This is why `publish` refuses to create such a document in the first place: the refusal at publish time
is recoverable, and this one is not.

### When the key is not an owner

`ff-cli` reads the stored playlist before it signs anything, so this is refused locally and nothing is
sent. The feed's own answer would be a bare `403`, naming neither the identity you offered nor the ones
that would have worked:

```
$ ff-cli unpublish 885b2ea6-74e2-44fe-96d0-e8728f6bba9c -s 0 -y

Unpublish playlist

Unpublish failed
  The configured signing key is not an owner of this playlist, so it cannot delete it.

Only a key the stored playlist names in curators[] AND that signed it as "curator" can
  authorize a delete; the feed derives ownership from the stored document, not from a local copy.
  Your configured identity:
    did:key:z6MkoX8i2dynyvLh4hUHZt8b42q9uAwwCWxM4NSX4YDfMtaC
  Keys that have proved ownership:
    did:key:z6MkoDkq5YXsFGXPiD6HDUVfze5mvhU5QF4hTy59pVVPYg82
  Point playlist.privateKey at the key listed above, or pass one for this run with --key (confirm
  any key's identity with "ff-cli status --key <private key>").
  Ownership cannot be granted after the fact: the owner set is immutable, so a playlist signed
  by the wrong key stays that way.
```

That run used the configured key, so the refusal names it as configured. Had it been given
`--key`, the same refusal would name that key instead and the retry line would read
`Run it again with an owner key: --key <private key for the key listed above>` — a refusal always
points at the key the command actually used, never at a config file the run never read.

Ownership cannot be granted after the fact — the owner set is immutable, and only an owner could change
it — so the only fix is to hold a declared key. A playlist whose stored `curators[]` is **empty** is a
harder case with the same shape: nobody owns it, no signature can ever authorize a write, and `ff-cli`
says so rather than sending you after a key that does not exist. That is the state every playlist
published without an owner-role signature is frozen in, and it is what the `publish` owner-role gate
above exists to prevent.

## Complete Flow (build → validate → sign → display → publish)

```bash
# 1. Build a playlist (via find or build)
npm run dev -- find https://objkt.com/tokens/hicetnunc/111068 -o playlist.json

# 2. Validate it
npm run dev -- validate playlist.json

# 3. Sign it. Declare curators[] BEFORE this step: the signature covers it, and the feed only
#    accepts a publish when a signature's kid matches a declared curator key.
#    Run `ff-cli status` for the kid (add -k <key> if you sign with `sign --key`).
#    -r curator: ff-cli publish requires the owner role (role-aware ownership); the kid match is
#    what feeds enforce today.
npm run dev -- sign playlist.json -r curator -o signed.json

# 4. Display it on a device
npm run dev -- display signed.json -d "Living Room Display"

# 5. Publish to a feed server
npm run dev -- publish signed.json -s 0
```

With a signing key configured, `find` and `build` already produce a signed `playlist.json` with your
key declared in `curators[]`. Skip step 3 and use `playlist.json` in steps 4 and 5 — there is no
`signed.json` on that path:

```bash
npm run dev -- display playlist.json -d "Living Room Display"
npm run dev -- publish playlist.json -s 0
```

Set `playlist.curatorName` in the config to control the name recorded in `curators[]`; it defaults
to `ff-cli`.

`ff-cli find` can collapse build + display + publish into one command:

```bash
npm run dev -- find https://objkt.com/tokens/hicetnunc/111068 --display -d "Living Room Display" --publish
```

## FF1 device management

```bash
# List configured devices
npm run dev -- device list

# Add a device interactively (with mDNS discovery)
npm run dev -- device add

# Add a device non-interactively
npm run dev -- device add --host 192.168.1.100 --name kitchen

# Show live status, sleep state, and playback for a device
npm run dev -- device status kitchen
npm run dev -- status kitchen --json

# Sleep, wake, and configure the sleep schedule
npm run dev -- device sleep kitchen
npm run dev -- device wake kitchen
npm run dev -- device schedule kitchen --enable --sleep 22:00 --wake 07:30 --days weekdays

# Display, audio, panel (DDC), and reboot controls
npm run dev -- device rotate kitchen
npm run dev -- device volume kitchen --set 50
npm run dev -- device panel kitchen --brightness 70
npm run dev -- device settings kitchen --framing artwork --tombstone timed
npm run dev -- device duration kitchen --set auto
npm run dev -- device reboot kitchen

# Owner lifecycle & policy controls
npm run dev -- device update kitchen --check
npm run dev -- device content-policy kitchen --mature off
npm run dev -- device series-playback kitchen --set auto
npm run dev -- device analytics kitchen --disable
npm run dev -- device beta kitchen --enable

# Rename an FF1 on-device and sync local config (owner only)
npm run dev -- device rename kitchen gallery
npm run dev -- device rename gallery --clear

# Remove a device by name
npm run dev -- device remove kitchen

# Set the default device (used when -d is omitted)
npm run dev -- device default office
```

## Troubleshooting

```bash
# Show current configuration
npm run dev -- config show

# Reinitialize config
npm run dev -- config init

# Validate configuration
npm run dev -- config validate
```
