# ff1-control-v1 fixtures (vendored)

These files are a verbatim copy of
`components/feral-controld/control/testdata/fixtures/` from
`feral-file/ffos` branch `fix/phone-owner-anchor` at commit
`4c2c8b45`. 89 JSON files: keys.json, 22 positive and 66 negative.
`claim_qr.json` (the FF1's own claim QR, §11) is not vendored: ff-cli never
reads one.

The normative spec is `docs/ff1-control-v1.md` in the same commit; §12 defines
the fixture format and §5.7 the display-grant vectors (`setup.displayGrants`,
`keys.controllers.display`). The Go generator is
`components/feral-controld/control/internal/fixturegen`.

Do not edit these files by hand. To update them, regenerate them in ffos
(`go run ./control/cmd/genfixtures` from `components/feral-controld`), copy the
directory here, and update the commit above. `tests/control-conformance.test.ts`
runs every vector, with the §5.6 ones (`controllerQR`, `controllerCode`,
`registration`) in `tests/control-registration.test.ts` and the link builds of
`controllerLink` in `tests/device-pair-link.test.ts`.
