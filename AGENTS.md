# AGENTS.md — ff-cli

Repository contract for coding agents working on `ff-cli`, the Node.js/TypeScript CLI for FF1 computational art workflows, DP-1 envelopes, playlist validation/publishing, and FF1 device operations.

## Engineering principles

Follow [Canon's engineering principles](https://github.com/feral-file/canon/blob/main/reference/engineering-principles.md) (the 5-step algorithm: question requirements, delete, simplify, shorten the cycle, automate last) and Canon's Error Correction Culture: PRs have no named approver or merge gate; safety comes from checks, harnesses, and fast correction.

## Conventions and boundaries

- Domain terms: `FF1`, `DP-1 envelope`, `DP-1 conformance`, `computational art playlist`, `channel endorsement`, `FF1 device`.
- Prefer deleting or replacing flawed code paths over layering compatibility shims.
- Use TypeScript for new or updated source when practical; keep functions small, single-purpose, and testable.
- Keep user documentation in `docs/README.md`, `docs/EXAMPLES.md`, `docs/CONFIGURATION.md`, and `docs/RELEASING.md`; update docs when user-facing behavior or CLI output changes.
- Config priority: `config.json` > `.env` > defaults; validate config before use.
- Never commit secrets, `config.json`, `.env`, or `node_modules`. Clean up temporary scripts in `/.tmp`.

## Verification

Run the CI verification entrypoint (Node.js 22):

```bash
npm run verify
```

Use `npm run lint:fix` optionally, then re-run `npm run verify`. Use Conventional Commits.

## Cutting a release

Always use `./scripts/release/cut-release.sh <patch|minor|major|x.y.z>` from a clean `main` checked out at `origin/main`. The script bumps `package.json` + `package-lock.json`, commits, tags, pushes, and creates the GitHub Release atomically. The GitHub Release event triggers `release.yml` and the npm publish — pushing a tag alone silently skips publish.

## Completion review and tool assets

- For non-trivial changes, run one fresh-context review using `prompts/code-review.md` (generated from Canon's `reference/review-contract.md`; never edit it by hand).
- Findings and verdicts are observability for the named human change owner, never a prerequisite for commit, push, PR creation, merge, or release. This supersedes tool-specific rules that treat a local review verdict as a gate.
- Tool adapters: `.cursor/rules/`, `.cursor/agents/`, `opencode.json`.

## Interfaces with other repositories

Before changing something another repository may use (an HTTP route, a message or event, a schema, a config key, a published package), read this repository's entries in Canon's interface map. Each entry names the other repository and one file on each side. The map is a lead, not the answer: open both files before acting.

```sh
gh api repos/feral-file/canon/contents/reference/interface-map.json -H 'Accept: application/vnd.github.raw' \
  | jq -c '.relationships[] | select(.status != "retired") | select(.producer == "feral-file/ff-cli" or .consumer == "feral-file/ff-cli") | {producer, consumer, kind, contract, status, producer_evidence, consumer_evidence}'
```
