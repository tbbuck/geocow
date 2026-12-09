# Releasing geocow

Releases, frontend bundles, and Homebrew bottles are built and published by [`.github/workflows/release.yml`](../.github/workflows/release.yml).

## Cutting a release

1. **Automated (recommended):** trigger the `Release` workflow from `main`:

   ```sh
   gh workflow run release.yml -f version=0.1.0   # initial release (or explicit X.Y.Z / vX.Y.Z)
   gh workflow run release.yml -f version=patch   # or minor / major
   ```

   You can also run it from the GitHub Actions UI (**Actions → Release → Run workflow**).

   The workflow runs the full Rust, Web, and packaging checks, bumps `Cargo.toml`, `Cargo.lock`, and `web/package.json` (if the target version differs from the current one), commits and pushes to `main` if changed, creates an annotated `v<version>` tag, builds the `web/dist` tarball, creates the GitHub Release, compiles and tests Homebrew bottles on macOS and Linux, attaches the bottles and `geocow.rb` to the GitHub Release, and (if configured) updates the Homebrew tap.

2. **Manual tag push:** if you bump the versions locally (`node packaging/bump-version.ts <version>`), commit, and push a `vX.Y.Z` tag, the workflow verifies that `Cargo.toml`, `Cargo.lock`, and `web/package.json` all match the tag and runs the same build, release, and bottle pipeline.

## One-time Homebrew tap setup

1. Create a public GitHub repository named `tbbuck/homebrew-tap` (with a `README.md` or empty initial commit on `main`).
2. In `tbbuck/geocow` (**Settings → Environments → `Release`**):
   - Add environment **variable** `HOMEBREW_TAP_REPO` = `tbbuck/homebrew-tap`.
   - Create a fine-grained PAT with **Contents: Read and write** scoped to `tbbuck/homebrew-tap` and save it as environment **secret** `HOMEBREW_TAP_TOKEN`.
   - If you enable **Deployment branches and tags** on the `Release` environment, allow **both** `main` (for `workflow_dispatch` runs, whose `github.ref` stays `refs/heads/main`) and `v*` tags (for manual tag pushes).
3. Note on branch protection: if `main` in `tbbuck/homebrew-tap` or `tbbuck/geocow` blocks direct pushes from `GITHUB_TOKEN` / the PAT, allow the bot/PAT or bump versions locally before pushing the tag.

If `HOMEBREW_TAP_REPO` is unset (such as on a fork), the release workflow still builds and uploads all bottle tarballs plus the ready-to-use `geocow.rb` formula directly to the GitHub Release.

Once published, users install with:

```sh
brew install tbbuck/tap/geocow
```
