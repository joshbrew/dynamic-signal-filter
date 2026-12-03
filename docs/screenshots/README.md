# Screenshot capture notes

Taken on **2026-12-02** in the app running locally on port 4175. These are unedited JPEG screenshots. The browser kept its normal size. Every image appears in the [README walkthrough](../../README.md#screenshots).

## Simulated heart-rate data

Run `npm ci` and `npm run dev` in this package directory. Open `/dist/examples/pulse-lab.html`. Use these settings:

- **Both + cleanup**, B seed **1710**, speed **60×**.
- Minimum shape match **72/100** and minimum rise **8 bpm**.
- Enable **Require accelerometer corroboration**, **Follow complete motion episodes** and **Show filtered estimate**.
- Choose **Subtract learned motion (preserve peaks)**.

The demo generates 2 heart-rate readings and 12.5 movement readings per second. These are simulated heart-rate values, not a raw optical pulse signal. The 12-minute recording repeats during live play. Time keeps advancing, old readings drop off, and the detector sees only data that has arrived.

The first run uses 13 saved examples from A, including 10 motion labels. We later save an event and an artifact from B, then train again with 15 examples. At that point B contains training examples, so it is no longer a separate test. The screenshots were taken at different times as the stream ran.

| Image | Steps |
| --- | --- |
| [01 · Full recording](01-label-prepare-run.jpg) | Prepare A examples. Click Score full test on B. Compare the original and filtered signal. |
| [03 · Original signal](03-motion-overlap-raw.jpg) | Select 420–450 seconds. Turn off Show filtered estimate, then zoom. The graph adds time on both sides and shows 6:50–7:40. |
| [04 · Filtered signal](04-motion-overlap-filtered.jpg) | Turn on Show filtered estimate and zoom again. Keep the same selection and settings. |
| [05 · Live stream](05-live-matching-and-filtering.jpg) | Click Start live at 60×. Watch the graphs and check count advance. |
| [06 · Label an event](06-pause-and-label-event.jpg) | Pause at 40:21. Select 36:42–37:10. Choose Event and name it Spike. |
| [07 · Label an artifact](07-label-motion-artifact.jpg) | Save the event. Select 37:46–38:01. Choose Artifact to filter and name it Motion artifact. |
| [08 · Train again](08-prepare-reviewed-live-labels.jpg) | Save the artifact. Click Prepare labels. The count is now 15. |
| [09 · Resume](09-resume-with-refined-detector.jpg) | Click Resume live. The tool uses the updated detector and filter. |
| [10 · Read the times](10-review-live-detection-times.jpg) | Compare the start, end, peak and First noticed times in the results table. |
| [11 · Save the filter](11-save-prepared-filter-and-api.jpg) | Pause. Expand Minimal API workflow. Click Save prepared filter and check that the JSON downloads. |

The first test found all 12 complete motion artifacts, with none missed and no extra artifact matches. Error dropped from 10.10 to 0.33 bpm RMSE, with no samples excluded. The filter covered 92.4% of artifact samples and changed 0.0% of clean samples. These results describe this simulated test. They do not establish accuracy on real sensors.

After taking the screenshots, we undid the two new B labels, prepared the original 13 examples again, and resumed the stream.

## Recorded pulse data

Follow the package README to load the optional PhysioNet PTT 1.1.0 data. Open `/dist/examples/empirical-ppg.html`. Choose **Person 1 · Walking**, **Tag + filter artifacts**, and **Learned motion · all axes**. Prepare the suggested labels. Expand **Settings & checks** and **Show all movement axes**.

| Image | What it shows |
| --- | --- |
| [12 · Failed filter checks](12-recorded-ppg-calibration-checks.jpg) | Optical pulse readings (100 Hz) and movement (50 Hz). The FIR filter learned from 5 sections and failed checks on 3 others. There are 0 estimated sections, 0 waiting and 3 gaps. |

This recording has no known clean pulse signal to compare with the output. The screenshot shows a failed filter check, not a recovered signal. The suggested labels were used without manual review, as shown in the app. The dataset is a separate download; it is not included with these screenshots or the npm package.
