# Daemon asset sources

Edit the TypeScript here for the scripts listed in this directory. Their generated
CommonJS and ES module files are checked in under `../assets` so hooks, shell
launchers, and plugin packages can continue to run their existing entry points.
The standalone plugin and daemon ship the same Claude hook bridge.

From the repository root, install the locked dependencies and build the daemon
once to provide the Windows launch declarations used by provider recovery.

```sh
npm ci
npm run build -w packages/work-rules
npm run build -w packages/daemon
node --import tsx packages/daemon/asset-sources/generate.mts
npm run mirror-skills
```

Commit the generated assets and any updated skill digests with the source.
Run the generator with `--check` to type-check and compare the outputs without
writing to the checkout.
