# Setup and development

## Develop and check

```sh
npm run build
npm test
npm run check:types
npm run check:pipeline
```

`npm test` runs only this tool's signal, artifact, simulation and session tests. An optional ONNX runtime parity test skips when `onnxruntime-web` is not installed. The save/load example writes into this project's `.temp/`, not the parent checkout. The test suite uses synthetic fixtures and does not download empirical data.

```text
src/analysis/    Detector, prepared pipeline, cleanup and workers
src/processing/ Native blocks, DSP/filtering, resampling and spectra
src/core/       Shared source identity contract
examples/       Four testing pages and UI/data adapters
scripts/        Build, local server, focused checks and opt-in data tools
tests/          Signal tests and small synthetic fixtures
docs/           Existing experiment reports and progress record
```

## Optional recorded data and runtimes

The simulator and walkthrough work without downloads. The PPG page accepts a prepared recording JSON through its import control. Existing prepared datasets can be placed in `dist/examples/empirical-ppg-data/`, or served from `PPG_DATA_DIR` without copying them into a build. This data is excluded from npm packaging.

Raw PhysioNet preparation is explicitly opt-in: `npm run data:fetch` saves checksummed files under this project's `.cache/`. `npm run data:prepare` needs a WFDB reader module with `openWfdb`, `wfdbPhysical` and `readWfdbAnnotations` exports; set `WFDB_MODULE` to its module specifier or absolute JavaScript path. No WFDB/device package is a mandatory dependency of this project.

For optional ONNX execution install `onnxruntime-web` explicitly with `npm install --no-save onnxruntime-web`. The server resolves that installation, or an explicit `ORT_DIST_DIR`; it does not search the parent repository's caches. ONNX export itself needs no runtime installation.

The saved JSON contains the trained detector and filter. Loading it keeps the same settings and learned values. Real PPG cleanup and performance on physical devices still need independent testing.

## Relationship to health-codec

The implementation lives here. The neighboring `health-codec` package imports it and keeps its existing commands and import paths. This package does not depend on `health-codec`.

This package has not been published to GitHub or npm. It is private and has no open-source license yet. Choose a license and repository details before publishing.

## Library-only build and archive

`npm run build:lib` builds the API and workers without building the demo pages. `npm run build` also builds the demos. `npm pack` includes the compiled API and workers plus the README and API guides. Source, tests, screenshots and demo pages remain in this repository; they are not copied into the library archive. No API or optional backend was removed.
