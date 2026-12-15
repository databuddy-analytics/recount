# Recount

[![npm](https://img.shields.io/npm/v/@databuddy/replay)](https://www.npmjs.com/package/@databuddy/replay) [![CI](https://github.com/databuddy-analytics/recount/actions/workflows/ci.yml/badge.svg)](https://github.com/databuddy-analytics/recount/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Record browser sessions for [visual playback](#visual-replay) or [a timeline an agent can read](#headless-capture). Recount has no runtime dependencies. You control collection, storage and delivery.

```sh
npm install @databuddy/replay
```

[Databuddy](https://www.databuddy.cc) records its customers' sessions with Recount. [How it compares with rrweb](https://www.databuddy.cc/blog/recount-vs-rrweb). The package is published from this repository's [release workflow](.github/workflows/release.yml) with npm provenance, so each version on npm links back to the commit it was built from.

| Import from `@databuddy/replay` | What you get | Minified JS | Gzip |
| --- | --- | ---: | ---: |
| `/headless` → `recordHeadless` | Live actions, form validation and errors | 11,519 B | 4,720 B |
| `/headless` → `extractTimeline` | A timeline from a saved replay, without a browser | 6,995 B | 2,984 B |
| `/record` → `record` | Snapshots, DOM changes and interactions | 26,603 B | 10,391 B |
| `/dom` → `recordDOM` | Snapshots and DOM changes only | 14,976 B | 6,227 B |
| `/player` → `createPlayer` | Sandboxed playback and seeking | 18,226 B | 7,549 B |

## Benchmarks

All comparisons use rrweb 2.4.0. The bars compare minified JavaScript before compression. Recount covers a [narrower set of playback features](#playback-limits).

### Browser JavaScript

```text
                                      Minified       Gzip
Recorder · 64.2% fewer bytes · 2.79×
Recount  ██▎                         26,603 B    10,391 B
rrweb    ██████▍                     74,227 B    22,836 B

Player · 93.5% fewer bytes · 15.37×
Recount  █▌                          18,226 B     7,549 B
rrweb    ████████████████████████   280,141 B    86,897 B
```

### Recorder startup

Time for `record()` to return with a full snapshot and observers installed. The first warmup checks the product count.

| Products | rrweb median | Recount median | Speedup | rrweb p95 | Recount p95 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 0.605 ms | 0.250 ms | **2.42×** | 0.700 ms | 0.335 ms |
| 1,000 | 6.430 ms | 2.100 ms | **3.06×** | 8.075 ms | 2.665 ms |
| 5,000 | 34.975 ms | 11.370 ms | **3.08×** | 39.450 ms | 14.955 ms |

### Updating 1,000 products

We changed 900 prices and 900 stock flags and replaced 100 rows in 100 batches. Each run checks the changes in every batch. When the page measures its size only at the end, the browser can lay out all the new rows together. Recount reads their scroll positions after layout or on stop.

| Page measures size | No recorder | rrweb | Recount | Speedup vs rrweb |
| --- | ---: | ---: | ---: | ---: |
| Once at the end | 3.155 ms | 6.995 ms | 6.170 ms | **1.13×** |
| After each batch | 15.045 ms | 19.445 ms | 18.470 ms | **1.05×** |

The raw JSON for the initial snapshot and the updates was **554,739 B** with Recount and **578,539 B** with rrweb.

### rrweb's DOM workloads

Both recorders ran the same six [rrweb 2.4.0 benchmark pages](https://github.com/rrweb-io/rrweb/blob/rrweb%402.4.0/packages/rrweb/test/benchmark/dom-mutation.test.ts). Times include the page changes, mutation delivery, a layout read and stopping the recorder. The runner checks the number of inserted elements and class changes after timing.

| Page change | rrweb | Recount | Speedup |
| --- | ---: | ---: | ---: |
| Move a list of 10,000 items | 60.6 ms | 31.0 ms | **1.95×** |
| Add, remove and re-add 10,000 nodes | 50.6 ms | 28.2 ms | **1.79×** |
| Change 10,000 classes | 8.2 ms | 7.8 ms | **1.05×** |
| Build 100 trees, 257 levels deep | 152.8 ms | 79.4 ms | **1.92×** |
| Nest 1,000 elements one by one | 14.6 ms | 8.9 ms | **1.64×** |
| Insert 1,000 branches of 10 nodes | 34.6 ms | 17.5 ms | **1.98×** |

A class change was the closest result, with a gap of 0.4 ms across 10,000 elements. Deep trees benefited most from checking ancestry only for elements with a scroll offset to report. These are synthetic Chromium measurements. They include time the browser spends on the page itself.

### File encoding

Each comparison starts with **identical events**. The benchmark compares a minified JSON array with `encodeReplay(events)`, gzips each stream separately and checks every decoded event against the original.

| Workload | JSON | Recount | JSON gzip | Recount gzip | Gzip savings | JSON ÷ Recount (gzip) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 28 rrweb fixtures, 267 events | 73,400 B | 34,955 B | 17,601 B | 13,588 B | **22.8%** | **1.30×** |
| 250 numbered rows, then 250 text edits | 38,690 B | 10,085 B | 2,937 B | 178 B | **93.9%** | **16.50×** |
| 600 moves, 300 scrolls, 50 clicks | 93,795 B | 12,639 B | 5,731 B | 918 B | **84.0%** | **6.24×** |

Recount packs viewport and document headers, omits zero scroll offsets and empty attribute maps, stores differences between IDs, timestamps and numbered labels, and uses columns for single movements and tuples for pointer batches. Header savings matter most on short recordings. The last two workloads are synthetic and highly repetitive.

### Reproduce the numbers

Run the benchmark with Bun and Playwright Chromium installed.

```sh
bun install --frozen-lockfile
for run in 1 2 3; do bun run bench; done
```

To include the six DOM workloads, pass the absolute path to `packages/rrweb/test/html` in a trusted checkout of the `rrweb@2.4.0` tag as the final argument to `bench`. Each workload runs on fresh documents with one warmup and seven timed runs per recorder, alternating the order. The numbers above use the middle of three run medians for each recorder.

- **Build** · Bun 1.4.5 bundles each named import separately for the browser, with minification and gzip level 9. The JavaScript baseline uses `record` from `@rrweb/record` and `Replayer` from `@rrweb/replay`, both 2.4.0. Both are benchmark-only dependencies.
- **Timing** · Apple M4 Max, macOS 26.5.1, headless Chromium 156.0.8078.4. On each isolated synthetic page, the recorders alternate for five warmups and 101 timed starts each. Each product row has a name and an Add button. Public text is visible and inputs are masked. Startup excludes DOM creation, script loading, teardown and encoding. Each update test rotates through six warmups and 60 timed runs per recorder, including a run with recording off. Update timings include layout measurement and stopping the recorder. They exclude startup, painting and encoding. Ratios use unrounded timings.
- **Summary** · Each run prints a median and p95 per recorder and page size. Take the middle of the three readings for each timing, then divide rrweb’s time by Recount’s.

## Headless capture

After consent, capture events and control metadata without DOM snapshots, mutation observers, HTML, CSS, text, field values or pixels. Headless sessions cannot be played back.

```ts
import { recordHeadless } from "@databuddy/replay/headless";

const recorder = recordHeadless({
  maskPath: path => path.replace(/\d+/g, ":id"),
  emit: event => console.log(JSON.stringify(event)),
});
```

Use fixed public names in `data-replay-label`. A click on a button icon identifies the button and keeps the icon’s session-local ID. An empty required email field can emit this event.

```json
{"kind":"invalid","nodeId":2,"target":{"tag":"input","type":"email","label":"email"},"userTriggered":true,"reason":"valueMissing","offsetMs":830}
```

- `offsetMs` measures time since start. Page events report the viewport and URL on entry and path changes. Query or hash changes alone produce no event.
- The timeline includes clicks, touch, focus, scroll, resize, selection counts, media controls, visibility, connectivity, form attempts, resets and validation. A submit event records an attempt. `userTriggered` reflects browser trust.
- Text edits coalesce until change, blur or validation. Silent script writes are ignored. Error events give categories only, without messages, stack traces or payloads. Disable them with `recordErrors: false`.
- Enable movement with `recordMovement: true` and pointer capture on. Each recorder observes one document and events that cross open shadow boundaries. Start one in each frame you control.

### Read a visual recording without a browser

```ts
import { readReplayFile } from "@databuddy/replay/codec";
import { extractTimeline } from "@databuddy/replay/headless";

const events = await readReplayFile(file);
for (const event of extractTimeline(events)) {
  if (event.kind === "click") console.log(event.offsetMs, event.target);
}
```

Pass one continuous iterable in capture order in Node, Bun or a worker. The reader follows node IDs, control state and edit counts across snapshots. Unknown targets keep their IDs. It omits text, values, styles and custom payloads. Live-only signals such as validation failures cannot be reconstructed.

`extractTimeline` accepts `maskPath` and `recordMovement`. Batched movement can have earlier offsets than preceding events. `index` always points to the source event. For just pointer, touch, focus, input and media actions, use `replayActions(events)` from `/events`.

## Visual replay

Start in a ready document after consent. The viewport and first snapshot arrive synchronously. Keep events in order.

```ts
import type { ReplayEvent } from "@databuddy/replay/events";
import { record } from "@databuddy/replay/record";

const events: ReplayEvent[] = [];
const recorder = record({ emit: event => events.push(event) });
```

The visual recorder groups pointer samples for up to 500 ms and preserves their individual times. It flushes movement before interactions, a new snapshot, page exit and stop. Masked text fields update while the user types. Set `recordInputs: "change"` to record only the final masked length on change, page hide, snapshot or stop. Scripted updates are still recorded.

Call `recorder.snapshot()` for a fresh starting point, including when resuming capture. `beforeSnapshot` can veto a snapshot. For long sessions, flush batches outside input handlers and handle delivery and retries in your application.

- `recordDOM` skips interaction listeners, field state, frame documents and dynamic stylesheet hooks.
- The recorder inlines readable CSS imports and follows stylesheets that load after recording starts, including in open shadow trees. Use `recordStyles: "live"` for rules edited or deleted before startup. It reads every rule up front and resends a whole sheet when its style text changes. Set `recordStyles: false` to skip stylesheet observation.
- `recordIframes: true` enables same-origin frames. Cross-origin frames require a cooperating child. Set `frameMessages` to its `ready` and `snapshot` message names. The child sends a full snapshot and masked updates over the transferred port.

### Privacy and controls

Both recorders support `active` for consent checks. Call `stop()` to drain pending work or abort the supplied `signal` to discard it. Delete previously saved data separately. `onError` reports capture failures. Set `recordPointer`, `recordInputs`, `recordScroll`, `recordSelection` or `recordMedia` to `false` to skip the corresponding observer.

| Data | What gets recorded |
| --- | --- |
| Sensitive areas | `data-replay-block` or `rr-block` excludes the subtree. Visual playback keeps a sized placeholder. |
| Page text | Masked by default in visual recordings. Use `data-replay-unmask` or `maskText: false` for public text. The `rr-mask` class keeps text and numeric display values private even within public sections. |
| Display values | Progress bars, meters and numbered list items retain their numeric values outside private regions. `maskDisplayValues: true` masks these values and strips fragments from SVG `href` changes. Local SVG references in snapshots are preserved. |
| Fields | Visual recordings mask typed values. Length and checked state can remain visible. Dropdown choices are omitted. Use `recordInputs: false` to omit field state. |
| URLs | Credentials, query strings and fragments are stripped. Use `maskPath` for identifiers in paths. |
| Labels and metadata | Labels are copied verbatim. CSS, classes, IDs and custom attributes can contain private data. Inspect a test recording before collecting sessions. |

### Save and load

```ts
import { readReplayFile, writeReplayFile } from "@databuddy/replay/codec";

const file = await writeReplayFile(events);
const restored = await readReplayFile(file);
```

`writeReplayFile` returns a gzip `Blob` when both native compression streams are available, otherwise compact JSON. The reader detects gzip by its header. Without gzip support, decompress the file first.

For text storage use `encodeReplay` and `decodeReplay`. Each batch decodes independently. Playback needs a viewport and full snapshot before incremental changes. Append batches in order for the lowest cost. The player reindexes late events by timestamp and keeps arrival order for ties. The codec preserves extension data such as WebGL commands without validating it. Use trusted input.

### Play and inspect

```ts
import { createPlayer } from "@databuddy/replay/player";

const root = document.createElement("div");
document.body.append(root);
const player = createPlayer({ root, events });
player.play();
```

The player starts paused. Use `play(ms)`, `pause()`, `seek(ms)`, `currentTime`, `duration`, `append(events)`, `setSpeed(rate)` and `setSkipInactive(skip)`. Options include `autoPlay`, `skipInactive`, `speed`, `onFinish`, `onResize`, `onSkip`, `onError` and `contentSecurityPolicy`. The replayed page loads no remote files by default; pass a policy such as `img-src data: https://example.com` to show images from the recorded site. `onSkip(true)` fires when playback starts fast-forwarding through more than ten seconds without interaction, and `onSkip(false)` when it stops. Call `destroy()` on unmount. Scrolls glide in over up to 300 ms and reach the recorded offset at the recorded time, so a seek still lands on the exact position.

To inspect an action, call `player.seek(action.offsetMs)` then `player.getNode(action.nodeId)`. Resolve again after seeking. Missing nodes return `undefined`. A seek includes all events at that time. To stop before a later removal at the same timestamp, pass `events.slice(0, action.index + 1)` to the player.

### Playback limits

- The scriptless iframe blocks remote resources. External images, fonts and styles may be missing. It supports open shadow trees, dialogs and hover styles. Autocomplete is disabled. Treat recorded content as untrusted.
- Pausing and finishing also pause CSS animations in browsers with constructible stylesheets. Inline `!important` rules can override that pause. Seeking does not reconstruct an animation's exact progress.
- Capture skips pixels. The player restores embedded PNG, JPEG and WebP canvas images. Canvas and WebGL commands, closed shadow roots and third-party plugins are unsupported.
- Media controls and elapsed time replay offline and muted. Loop boundaries can drift without a known duration.
- Pointer and scroll positions between samples are estimates. The cursor moves between elements in the same document. Interpolation stops at clicks, resizes, frame changes and idle gaps. Each scrolling element follows its own path. Recorded samples retain their coordinates.

## File format

The [format draft](format/README.md) defines the numeric codes and [conformance examples](format/vectors.json). Documents contain `kind` (`replay` or `timeline`) and `events`. Replays can also contain `motion` columns. The build includes `format/recount.schema.json`.

```ts
import { encodeRecount, parseRecount } from "@databuddy/replay/format";

const recording = parseRecount(json);
const validated = encodeRecount(recording);
```

Use this optional entry point for interchange in a browser, worker or server. Invalid data, including unsupported WebGL events, raises a `TypeError` without quoting the input. Validation cannot establish consent or redact data.

## Development

Install with `bun install --frozen-lockfile`, then run `bun run build` for a self-contained ES module package in `dist/`. The build targets ES2020 syntax and expects `String.prototype.replaceAll` at runtime. Run `bun run lint`, `bun run check-types`, `bun run test` and `bun run test:browser`. The browser suite builds first and runs in Chromium, Firefox and WebKit; install them once with `bunx playwright install chromium firefox webkit`.

Tests round-trip all 28 [rrweb 2.4.0 event streams](https://github.com/rrweb-io/rrweb/tree/rrweb%402.4.0/packages/rrweb/test/events). Selected browser assertions cover seeking, rewinding and single-event chunks. To refresh `tests/rrweb.json`, serialize each upstream array with `Date.now()` fixed at zero. Use filenames for default exports and export names for named arrays. Keep the MIT notice.

See [CONTRIBUTING.md](CONTRIBUTING.md) to propose a change and [SECURITY.md](SECURITY.md) to report a vulnerability privately.

[MIT license](LICENSE)
