# Releasing

The workspace packages under `packages/` are published together as one npm package, `@rien7/agent`, on one version. `examples/` are never published.

## What gets published

The package's identity (name, version, description, license, repository) is the root `package.json`. It is `private`, as is every workspace package, so nothing in the repository can be published by accident: `scripts/release.ts` stages the package instead.

- One `tsc` program (`tsconfig.build.json`) compiles every `src/` to JavaScript and declarations.
- Each workspace package `@rien7/agent-<x>` lands in `dist/<x>/` and is exported under `./<x>`: `@rien7/agent-kit` → `@rien7/agent/kit`, `@rien7/agent-kit/crew` → `@rien7/agent/kit/crew`. Each export is `{ "types": "./dist/….d.ts", "default": "./dist/….js" }`.
- Imports between workspace packages are rewritten to relative paths into `dist/`, and relative `.ts` specifiers in declarations to `.js`, so the published files name only their own files, Node built-ins and declared externals.
- Externals are merged from the workspace packages: their `dependencies` stay dependencies, their peers become optional peers (each is needed only by the subpaths that import it). Sibling `@rien7/agent-*` entries drop out.
- Code imports modules by their workspace names (`@rien7/agent-kit`); everything a reader sees names the published path (`@rien7/agent/kit`): the README, `docs/`, and comments and strings in shipped source, which reach the published declarations. `test/names.test.ts` fails on a workspace name anywhere but a module specifier (this file is exempt).
- The staged copy is `.release/node_modules/@rien7/agent/`: `dist/`, `package.json`, `LICENSE`, `README.md`.

Staging refuses: a workspace package not named `@rien7/agent-<x>`, an export that is not a `./src/*.ts` file, two exports on one subpath, a sibling dependency the workspace lacks, one external with two different ranges (or as both dependency and peer), an import of a workspace export that does not exist, and a built file importing a package the manifest does not declare.

`bun run release:verify` stages the package and checks it as a consumer would: Node loads every export, and `tsc` with Node's module resolution type-checks an import of every export, declarations included. CI runs it on every push and pull request.

## The version

- The version is `version` in the root `package.json`. Bump it in the pull request that should ship.
- `0.0.0` means never released: the package is staged and verified, never published.
- A version with a prerelease (`0.2.0-beta.1`) goes out under the `next` dist-tag; others under `latest`.
- Every subpath ships at that version. A breaking change in any of them is a breaking change of the package (for `0.x`, a minor bump).

## Publishing

`.github/workflows/release.yml` runs when the root `package.json` changes on `main`, and by hand (Actions → Release → Run workflow, with an optional dry run). It runs `bun run check`, stages and verifies the package, publishes the version if npm does not have it yet, and pushes a `v<version>` tag. A version already on npm is not an error, so re-running is safe.

Authentication is npm trusted publishing (OIDC): no token is stored in the repository, no 2FA is asked per release, and npm attaches provenance to every version.

### First release and trusted publishing

A trusted publisher can only be configured on a package that exists, so the first version goes out from a maintainer's machine (npm ≥ 11.15 for `npm trust`):

```sh
npm login
# set "version" in package.json, e.g. 0.1.0
bun scripts/release.ts publish --dry-run   # what would go out
bun scripts/release.ts publish             # one 2FA challenge
npm trust github @rien7/agent --file release.yml --repo rien7/agent --allow-publish -y
```

`--allow-publish` lets the workflow publish directly (a trusted publisher can always stage; publishing needs the permission). The same can be set on npmjs.com: package → Settings → Trusted publishing → GitHub Actions, repository `rien7/agent`, workflow `release.yml`, no environment. A new trusted publisher must publish successfully within 2 days, so push the next version soon after configuring it, or re-create it later. Then, under Publishing access, disallow tokens so only the workflow can publish.
