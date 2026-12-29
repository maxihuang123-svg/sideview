# Releasing Sideview

The package is `sideview`, the executable is `sideview`, and public source lives at [maxihuang123-svg/sideview](https://github.com/maxihuang123-svg/sideview). The project uses the existing MIT license. A GitHub release can distribute an npm-compatible tarball independently of the npm registry.

## Build and check

Use a clean checkout of the intended source revision. Pick a Unix build host for the release tarball so its CLI has the executable bit even when extracted manually. The same package installs on Windows through npm's generated command shim.

1. Check the registry, account ownership and existing GitHub tags. An unpublished name or a successful dry run does not establish publishing rights. Update the version in the manifest and lockfile, release links, sample, and changelog together.
2. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to a local Chromium or headless shell. If browser tests skip, resolve the missing dependency before releasing.
3. Run the following in the project root. Replace the version in the archive name for later versions.

```sh
npm ci --prefer-offline
npm run typecheck
npm run build
npm test
npm run bench:self
npm audit --omit=dev
mkdir -p artifacts
npm pack --pack-destination artifacts
npm run verify:package -- artifacts/sideview-0.7.0.tgz
npm publish --dry-run --access public --registry=https://registry.npmjs.org/ ./artifacts/sideview-0.7.0.tgz
# Keep the leading ./ so npm treats the argument as a local file.
```

`prepack` rebuilds the server and browser from source. There is no Sideview install-time compilation. The consumer check needs `tar`, npm, the development dependencies and a headless browser. It checks the archive file list, executable, MIT license, CLI help and diagnostics, real file edits, opt-out access and both simulated demos. The consumer runs outside the checkout with a synthetic home and empty npm configuration.

## Distribute and verify

- Record only synthetic projects. For the activity walkthrough, run `sideview --demo` at 1280 × 800. Select **Next update** twice. Open the registration screen explanation, close it and advance through the two check results. For the shop, start `sideview --demo shop`, open the printed URL at 1280 × 800 and follow the six steps. Select **Search results**, reveal its code, close it, then replace `headphones` with `studio`. Finish on the timing comparison. Keep the simulation label, omit sound and remove private metadata. Check the animated image, reduced-motion poster and full recording. Keep media out of the npm archive.
- Calculate SHA-256 checksums for the exact archive and video files. Attach them and the checksum list to the GitHub release targeting the tested commit. Use a new version for a different published build.
- Download the release without credentials. Check the hashes and run `npm run verify:package -- artifacts/sideview-0.7.0.tgz https://github.com/maxihuang123-svg/sideview/releases/download/v0.7.0/sideview-0.7.0.tgz` to compare the installed integrity with the local bytes. Exercise the README commands and inspect the public README and media links.
- A local checksum identifies a file. It provides no npm build attestation. For an authorized npm publication, verify the registry and package ownership, then use a supported, authorized publishing identity. See npm's [provenance requirements](https://docs.npmjs.com/generating-provenance-statements/) and [trusted publishing setup](https://docs.npmjs.com/trusted-publishers/). A local dry run cannot prove permissions or generate provenance. Do not describe a GitHub-only artifact as published on npm.
