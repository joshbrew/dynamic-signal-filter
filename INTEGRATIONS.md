# Acquisition stays outside the signal tool

This project accepts canonical `AnalysisRecording` envelopes containing native `SignalBlock` data. It does not authenticate accounts, discover devices, acquire LSL streams or start BrainFlow boards itself.

```text
Selected device or acquisition host
  → timestamped native blocks with identity and units
  → logical role bindings in AnalysisRecording
  → pipeline.push(frame) / pipeline.read(chunks, onResult)
  → matches, raw values, optional cleanup, masks and metrics
```

Use `process(recording)` for complete recordings or overlapping windows. Use `push(frame)` for ordered new chunks, with one handle per independent acquisition. Await each call. Keep native rates and clocks explicit; synchronize separate clocks through measured mappings.

BLE/serial, Capacitor, LSL, BrainFlow, files and cloud APIs can feed this boundary through their own adapters. Install only the selected acquisition runtime. Sparse cloud logs need their own timestamped record semantics; do not present them as uniformly sampled waveforms without an explicit regularization step.

Within the original task-manager checkout, the neighboring `health-codec` project's README contains the device recipes, factory index, backend installation and BrainFlow profiles. Those integrations are optional consumers of this project, not bundled backends or standalone requirements.

See [the input contract and implementation recipes](SIGNAL-RECIPES.md#the-input-contract).
