# Changelog

## 1.1.1

- Extend URL redaction to SVG paint references and stylesheets assembled across text nodes. Local SVG references still work.
- Capture page changes made by the opening callback. Keep pending changes when an application takes a manual snapshot.
- Keep masked fields in sync when an application edits a range, steps a number or assigns a numeric or date value.
- Distinguish edits when a focused field moves between labeled contexts. Recognize alert and status roles with surrounding whitespace.
- Existing recordings and the file format are unchanged.

## 1.1.0

- Use `includeContext` to identify which panel a visitor interacted with. When reading a visual recording, `includeNotices` adds labeled status and alert changes to the timeline. Both options are off by default. Leave them off when exporting timelines for the strict 1.0.0 reader.
- Pass an iterable of events to `replayActions` to read across decoded chunks and stop at the first matching action.
- Reduce snapshot memory and skip repeated edits when the masked text stays the same. Existing replay files still work.
- Keep the cursor and scroll positions in sync when seeking backward. Preserve form edits and stylesheet changes when controls move between frames and open shadow trees.
- Strip private query parameters from more CSS URLs and respect consent and blocking changes in frames. Capture stops if the host declines a required privacy snapshot.
- Review the [source, tests and benchmarks](https://github.com/databuddy-analytics/recount) under the MIT license. The npm package includes provenance linking it to the build.

## 1.0.0

- First release: visual recorder (`/record`, `/dom`), headless recorder and timeline reader (`/headless`), player (`/player`), file codec (`/codec`) and the Recount interchange format (`/format`).
