# Contributing to Recount

Bug reports, fixes and new browser cases are welcome.

## Report a bug

Open an [issue](https://github.com/databuddy-analytics/recount/issues) with the browser and version, what you recorded, what playback showed and what you expected. A minimal page or a small recording that reproduces it helps most. Remove anything private from a recording before you attach it: recordings can contain page text, URLs and attributes.

Report security problems privately as described in [SECURITY.md](SECURITY.md), not in an issue.

## Make a change

1. Install [Bun](https://bun.sh) 1.4.5 or later, then run `bun install --frozen-lockfile` and `bunx playwright install chromium firefox webkit`.
2. Add a test that fails without your change. Unit tests live in `tests/*.test.ts` and run with `bun run test`. Recording and playback behaviour belongs in `tests/browser.spec.ts`, which runs in Chromium, Firefox and WebKit with `bun run test:browser`.
3. Run `bun run lint`, `bun run check-types`, `bun run test` and `bun run test:browser`. CI runs the same commands on every pull request.
4. If the change affects size or speed, run `bun run bench` before and after and put both results in the pull request.
5. To try a change by hand, run `bun run demo` and serve `_site` with any static server, for example `bunx serve _site`.
6. Open a pull request that says what changed and why.

Keep the package free of runtime dependencies. Changes to the file format also update [format/README.md](format/README.md), the schema and `format/vectors.json`.

By contributing you agree that your contribution is licensed under the [MIT license](LICENSE).
