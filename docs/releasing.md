# Releases

Releases of `@gblab/skm` come from `dev`. The `main` branch mirrors upstream.

## Routine Releases

1. Run `pnpm changeset` for a user-facing change.
2. Commit the generated Markdown file and merge the change into `dev`.
3. Review the version PR, including `package.json` and `CHANGELOG.md`.
4. Merge the version PR into `dev`.

The release workflow checks formatting, types, unit tests, and the installed package.
Changesets publishes new versions to npm and creates the corresponding GitHub releases.

## GitHub Release App

The release workflow uses a GitHub App installation token to open version PRs and
create GitHub releases. Install the app on `gerardbalaoro/skm` with **Contents** and
**Pull requests** set to **Read and write**. Use the app whose ID appears in
`.github/workflows/publish.yml`. Store its private key as `RELEASE_APP_PRIVATE_KEY`
in the `npm-publish` environment.

## npm Trusted Publishing

Configure npm trusted publishing for `@gblab/skm` with these values.

| Setting           | Value                                |
| ----------------- | ------------------------------------ |
| GitHub owner      | `gerardbalaoro`                      |
| Repository        | `skm`                                |
| Workflow filename | `publish.yml`                        |
| Environment       | `npm-publish`                        |
| Allowed action    | Direct publishing with `npm publish` |

Use GitHub-hosted runners and keep `id-token: write` on the release job. npm
authenticates the workflow through OIDC. The GitHub App token authorizes only the
GitHub operations.

## Validate an Artifact

Build and pack into an empty directory.

```bash
mkdir -p /tmp/skm-release
pnpm build
pnpm pack --pack-destination /tmp/skm-release
```

Run the installed-package checks with the filename from `pnpm pack`.

```bash
SKILLS_E2E_PACKAGE=/tmp/skm-release/gblab-skm-0.1.1.tgz pnpm exec vitest run --config e2e/vitest.config.ts e2e/package.e2e.ts e2e/api.e2e.ts
```

The suite checks the CLI, runtime dependencies, public API, and TypeScript declarations.
