# Contributing

Issues and pull requests are welcome.

## Setup

```bash
npm install
npm run lint
npm run typecheck
npm test
npm run verify       # lint, typecheck, build, tests, check:dist
npm run check:types  # are-the-types-wrong on the packed tarball
npm run smoke        # install the tarball in a temp project and use it
npm run docs         # TypeDoc HTML in docs/api/ (gitignored)
```

CI runs all of these except `docs`.

`npm install` is the supported path. This repository does not commit a
lockfile, so use `npm install`, not `npm ci`.

Node.js 20 or newer is required. The package has no runtime dependencies; keep it
that way. Dev-only tools (TypeScript, tsup, vitest, ESLint, gpt-tokenizer) are
fine.

## Rules

- TypeScript strict mode. Add TSDoc to every exported symbol.
- Keep modules small and single-purpose. Buffer, scoring, tokens, serialization
  and CLI stay separate.
- Do not throw on normal eviction paths. Report through `ExportReport`.
- Add a test for every behavior change. Run `npm run verify` before you open a
  pull request.
- Keep the eviction order deterministic: `priority`, then score, then `seq`,
  then `id`. Eviction logic lives in `src/trim.ts` (`planTrim`), which is pure.
- Keep the token estimator monotonic: inserting a character must never lower
  a count. `test/estimator.test.ts` has a property test for it.
- Every script in `examples/` must run against the build; the test suite runs
  them.
- Update `CHANGELOG.md` and the README when the public API or the CLI changes.
- Do not add a runtime dependency. The package must stay dependency-free.

## Commit messages

Use short imperative subjects, for example `add importance bonus test` or
`fix cli save and load`. One logical change per pull request.

## License

By contributing, you agree that your contribution is licensed under the MIT
license of this project. Copyright (c) 2026 Alteric Turner.
