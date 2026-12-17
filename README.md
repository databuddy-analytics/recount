# Recount

Record browser sessions for [visual playback](#visual-replay) or [a timeline an agent can read](#headless-capture). Recount has no runtime dependencies. You control collection, storage and delivery.

```sh
npm install @databuddy/replay
```

[Databuddy](https://www.databuddy.cc) records its customers' sessions with Recount. [How it compares with rrweb](https://www.databuddy.cc/blog/recount-vs-rrweb). The package is published from this repository's [release workflow](.github/workflows/release.yml) with npm provenance, so each version on npm links back to the commit it was built from.

| Import from `@databuddy/replay` | What you get | Minified JS | Gzip |
| --- | --- | ---: | ---: |
| `/headless` → `recordHeadless` | Live actions, form validation and errors | 11,774 B | 4,851 B |
| `/headless` → `extractTimeline` | Labeled actions and page changes from a recording | 7,598 B | 3,261 B |
| `/events` → `replayActions` | Action times and node IDs from a recording | 1,103 B | 627 B |
| `/record` → `record` | Snapshots, DOM changes and interactions | 28,960 B | 11,521 B |
| `/dom` → `recordDOM` | Snapshots and DOM changes only | 17,520 B | 7,325 B |
| `/player` → `createPlayer` | Sandboxed playback and seeking | 19,903 B | 8,186 B |

## Benchmarks

Against rrweb 2.4.0, Recount used **61.0% less recorder JavaScript**, started **3.12× faster** on 1,000 products and finished eight seeks **11.40× faster** on the same recording. The bars compare minified JavaScript before compression. Recount covers a [narrower set of playback features](#playback-limits).

### Browser JavaScript

```text
                                     Minified        Gzip
Recorder · 61.0% fewer bytes · 2.56×
Recount  ██▌                         28,960 B    11,521 B
rrweb    ██████▍                     74,227 B    22,836 B

Player · 92.9% fewer bytes · 14.08×
Recount  █▊                          19,903 B     8,186 B
rrweb    ████████████████████████   280,141 B    86,897 B
```

### Recorder startup

Time for `record()` to return with a full snapshot and observers installed. The first warmup checks the product count.

| Products | rrweb median | Recount median | Speedup | rrweb p95 | Recount p95 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 0.990 ms | 0.390 ms | **2.54×** | 1.105 ms | 0.445 ms |
| 1,000 | 9.385 ms | 3.005 ms | **3.12×** | 11.775 ms | 3.850 ms |
| 5,000 | 51.550 ms | 16.190 ms | **3.18×** | 65.190 ms | 22.035 ms |

### Updating 1,000 products

We changed 900 prices and 900 stock flags and replaced 100 rows in 100 batches. Each run checks the changes in every batch. When the page measures its size only at the end, the browser can lay out all the new rows together. Recount reads their scroll positions after layout or on stop.

| Page measures size | No recorder | rrweb | Recount | Speedup vs rrweb |
| --- | ---: | ---: | ---: | ---: |
| Once at the end | 5.125 ms | 10.475 ms | 9.225 ms | **1.14×** |
| After each batch | 28.075 ms | 37.155 ms | 33.130 ms | **1.12×** |

With one layout at the end, Recount saved 1.250 ms at the median. The 95th percentile was 14.115 ms for rrweb and 13.065 ms for Recount. Each recorder had the lower p95 in at least one run.

### Masked price updates

We raised 100 prices by one cent 60 times. Only 30 prices crossed $100 and needed another mask character. Recount skipped edits that left the visible text unchanged. The benchmark checks every masked price after every update.

| Recorder | Text edits | Raw JSON | Gzip |
| --- | ---: | ---: | ---: |
| rrweb | 6,000 | 187,059 B | 3,948 B |
| Recount | 30 | 15,643 B | 1,059 B |

That saved **91.6%** of the raw bytes and **73.2%** with gzip. Both files use the original event arrays. Public prices still record every visible change.

### Seeking through the same recording

Both players loaded the rrweb recording from the product test. We spaced the 100 updates 50 ms apart, then jumped forward and backward eight times. Before timing, we checked the row count, stock flags and first price at every stop.

| Eight seeks | rrweb | Recount | Speedup |
| --- | ---: | ---: | ---: |
| Median | 178.565 ms | 15.670 ms | **11.40×** |
| p95 | 235.295 ms | 25.405 ms | **9.26×** |

Dividing the medians above gives 11.40×. Within individual runs the speedup ranged from 9.89× to 11.58×. The timer covers synchronous work in the seek calls. It excludes startup and painting. Recount reuses the existing page when the requested state can be reached by applying later events.

### rrweb's DOM workloads

Both recorders ran the same six [rrweb 2.4.0 benchmark pages](https://github.com/rrweb-io/rrweb/blob/rrweb%402.4.0/packages/rrweb/test/benchmark/dom-mutation.test.ts). Times include the page changes, mutation delivery, a layout read and stopping the recorder. The runner checks the number of inserted elements and class changes after timing.

| Page change | rrweb | Recount | Speedup |
| --- | ---: | ---: | ---: |
| Move a list of 10,000 items | 99.2 ms | 48.2 ms | **2.06×** |
| Add, remove and re-add 10,000 nodes | 83.0 ms | 46.8 ms | **1.77×** |
| Change 10,000 classes | 15.7 ms | 9.2 ms | **1.71×** |
| Build 100 trees, 257 levels deep | 299.6 ms | 162.4 ms | **1.84×** |
| Nest 1,000 elements one by one | 22.9 ms | 13.5 ms | **1.70×** |
| Insert 1,000 branches of 10 nodes | 68.3 ms | 36.3 ms | **1.88×** |

Recount finished all six workloads faster in each of the three runs. Across those 18 comparisons, rrweb took 1.53× to 2.06× as long.

### Checkout forms

A field named `style` can hide `form.style` from JavaScript. In a separate [checkout stress test](https://github.com/databuddy-analytics/recount/pull/10), we gave fields 32 names and checked the result after scrolling, resizing and removing forms. Recount matched the page in **32 of 32** cases and rrweb in **18 of 32**. Chromium, Firefox and WebKit agreed in both test orders. We picked names likely to cause collisions, so these results don’t predict failure rates on real checkouts.

### Recording size and compression

Each recorder captured the same 1,000 products and 100 update batches. The first two columns use the raw event arrays. The third uses `encodeReplay` on Recount’s events. Each row applies one compressor to all three files.

| Compression | rrweb JSON | Recount JSON | Recount packed | Compress | Decompress |
| --- | ---: | ---: | ---: | ---: | ---: |
| None | 578,539 B | 554,739 B | 139,424 B | — | — |
| Gzip | 44,663 B | 41,964 B | 6,312 B | 0.407 ms | 0.112 ms |
| Raw DEFLATE | 44,645 B | 41,946 B | 6,294 B | 0.378 ms | 0.073 ms |
| Brotli 4 | 31,777 B | 29,092 B | 3,791 B | 0.374 ms | 0.091 ms |
| Brotli 10 | 18,246 B | 16,354 B | 2,752 B | 42.872 ms | 0.060 ms |
| Brotli 11 | 18,525 B | 18,038 B | 3,081 B | 242.856 ms | 0.064 ms |
| Zstandard 1 | 20,758 B | 19,006 B | 3,782 B | 0.061 ms | 0.040 ms |
| Zstandard 3 | 25,453 B | 22,629 B | 4,012 B | 0.059 ms | 0.041 ms |

Packing removed **74.9%** of Recount’s JSON bytes in this catalog. With gzip, the packed file was **85.9% smaller** than gzipped rrweb JSON. Repeated product rows compress particularly well. These figures apply to one synthetic recording and exclude rrweb’s optional packer.

Compression times cover only the packed bytes. Packing took 1.126 ms and unpacking took 1.327 ms. Reading the decoded events with `extractTimeline` took 0.741 ms in Bun without a browser.

Use `writeReplayFile` for portable gzip. For server storage, Brotli 10 produced the smallest catalog. Zstandard 1 compressed it in 0.061 ms and used 1,030 B more. A storage service can compress the UTF-8 output of `encodeReplay` separately. Save the compression method with the batch and decompress before calling `decodeReplay`.

### File encoding

Each comparison starts with **identical events**. The benchmark compares a minified JSON array with `encodeReplay(events)`, gzips each stream separately at level 9 and checks every decoded event against the original.

| Workload | JSON | Recount | JSON gzip | Recount gzip | Gzip savings | JSON ÷ Recount (gzip) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 28 rrweb fixtures, 267 events | 73,400 B | 34,955 B | 17,601 B | 13,588 B | **22.8%** | **1.30×** |
| 250 numbered rows, then 250 text edits | 38,690 B | 10,085 B | 2,937 B | 178 B | **93.9%** | **16.50×** |
| 600 moves, 300 scrolls, 50 clicks | 93,795 B | 12,639 B | 5,731 B | 918 B | **84.0%** | **6.24×** |

Recount packs viewport and document headers, omits zero scroll offsets and empty attribute maps, stores differences between IDs, timestamps and numbered labels, and uses columns for single movements and tuples for pointer batches. Header savings matter most on short recordings. The last two workloads are synthetic and highly repetitive.

### Reproduce the numbers

Run the benchmark with Bun and Playwright Chromium installed. The [checkout stress test](https://github.com/databuddy-analytics/recount/pull/10) has its own procedure.

```sh
bun install --frozen-lockfile
for run in 1 2 3; do bun run bench; done
```

To include the six DOM workloads, pass the absolute path to `packages/rrweb/test/html` in a trusted checkout of the `rrweb@2.4.0` tag as the final argument to `bench`. Each workload runs on fresh documents with one warmup and seven timed runs per recorder, alternating the order.

- **Build** · Bun 1.4.5 bundles each named import separately for the browser, with minification and gzip level 9. The JavaScript baseline uses `record` from `@rrweb/record` and `Replayer` from `@rrweb/replay`, both 2.4.0. Both are benchmark-only dependencies.
- **Environment** · Apple M4 Max, macOS 26.5.1, headless Chromium 156.0.8078.4. Synthetic pages, varying machine load. Small differences can change between runs.
- **Capture** · On a cross-origin isolated page the recorders alternate for five warmups and 101 timed starts. Each product has a name and an Add button. Startup excludes page creation, script loading, teardown and encoding. Updates rotate through six warmups and 60 timed runs per recorder and with recording off. Timing includes layout and stopping, and excludes startup, painting and encoding.
- **Playback** · Two warmups and 15 timed sets of eight seeks per player, alternating order. Recount includes events at the target time. The rrweb seek uses the next millisecond because it applies events strictly before its target.
- **Storage** · The catalog and masked prices use Bun’s default `node:zlib` gzip settings. We also measured raw DEFLATE, Brotli qualities 4, 10 and 11, and Zstandard levels 1 and 3 on the catalog. The benchmark checks decompression, every decoded event and the extracted timeline. Each operation has five warmups and 31 timed runs. Timestamps affect compressed size.
- **Summary** · We report the middle of three readings for each median, p95 or file size. Speedups divide the rrweb time by the Recount time shown in the same row.

## Headless capture

After consent, capture events and control metadata without DOM snapshots, mutation observers, HTML, CSS, text, field values or pixels. Headless sessions cannot be played back.

```ts
import { recordHeadless } from "@databuddy/replay/headless";

const recorder = recordHeadless({
  maskPath: path => path.replace(/\d+/g, ":id"),
  emit: event => console.log(JSON.stringify(event)),
});
```

Use fixed public names in `data-replay-label`. A click on a button icon identifies the button and keeps the icon’s session-local ID. An unlabeled field can inherit the identifier from a wrapping `<label>` without a `for` attribute. An empty required email field can emit this event.

```json
{"kind":"invalid","nodeId":2,"target":{"tag":"input","type":"email","label":"email"},"userTriggered":true,"reason":"valueMissing","offsetMs":830}
```

- `offsetMs` measures time since start. Page events report the viewport and URL on entry and path changes. Query or hash changes alone produce no event.
- The timeline includes clicks, touch, focus, scroll, resize, selection counts, media controls, visibility, connectivity, form attempts, resets and validation. A submit event records an attempt. `userTriggered` reflects browser trust.
- Text edits coalesce until change, blur or validation. Silent script writes are ignored. Error events give categories only, without messages, stack traces or payloads. Disable them with `recordErrors: false`.
- Enable movement with `recordMovement: true` and pointer capture on. Start a recorder in each frame you control. A click, focus or input event that reaches the document from an open shadow tree also starts form tracking inside that tree. Earlier events confined to the tree can be missed.
- With `includeContext: true`, a control can carry its enclosing section's [public label](#which-request-finished). The headless recorder skips DOM changes. Reading status notices requires a visual recording.

### Read a visual recording without a browser

In [Databuddy’s checkout demo](https://www.databuddy.cc/blog/recount-vs-rrweb), the shopper clicks button 181 twice. At 6.25 seconds its label is `add-to-bag`. At 8 seconds it’s `view-bag`. The timeline follows the label change, so an agent can distinguish the two actions without rendering the page.

```ts
import { readReplayFile } from "@databuddy/replay/codec";
import { extractTimeline } from "@databuddy/replay/headless";

const events = await readReplayFile(file);
const clicks = [];
for (const event of extractTimeline(events)) {
  if (event.kind === "click") {
    clicks.push([event.offsetMs, event.target?.label, event.nodeId]);
  }
}
console.log(JSON.stringify(clicks));
```

| Checkout data sent to the agent | JSON bytes | Tokens |
| --- | ---: | ---: |
| All 116 decoded events | 49,621 | 18,028 |
| 78 timeline entries, including 11 clicks and 12 input events | 10,064 | 3,091 |
| Time, label and node ID for all 11 clicks | 295 | 98 |

We counted `JSON.stringify` output with `tiktoken` 1.0.22 and `o200k_base`, excluding prompt text. The timeline used **82.9% fewer tokens** on this recording. The click list leaves out other actions and page changes.

Pass one continuous iterable in capture order in Node, Bun or a worker. Both `extractTimeline` and `replayActions` can read a generator that yields events from successive decoded chunks. Stopping at the first matching action leaves later chunks unread. Event indexes and times span the entire session.

The timeline follows node IDs, control state and edit counts across snapshots. Unknown targets keep their IDs. A page entry can repeat with a new snapshot. It does not establish that the visitor navigated. The timeline omits text, values, styles and custom payloads. Live-only signals such as validation failures cannot be reconstructed.

`extractTimeline` accepts `maskPath` and `recordMovement`. Batched movement can have earlier offsets than preceding events. `index` always points to the source event. For just pointer, touch, focus, input and media actions, use `replayActions(events)` from `/events`.

### What happened after a retry?

Two people can click the same retry button and see different results. Give the feedback element a public label, for example `<p role="status" data-replay-label="awaiting-carrier">`. Update the label when the status changes. Pass `includeNotices: true` when reading a visual recording to keep the actions and feedback together.

```ts
const steps = [];
for (const event of extractTimeline(events, { includeNotices: true })) {
  if (event.kind === "click" || (event.kind === "input" && event.userTriggered)) {
    steps.push([event.offsetMs, event.kind, event.target?.label]);
  } else if (event.kind === "changes") {
    for (const notice of event.notices ?? []) {
      steps.push([event.offsetMs, notice.role, notice.label]);
    }
  }
}
```

In a synthetic run of 60 cases, two agents independently identified all five retries that still showed `processing` at close. One worked from 85 recording chunks. The other received only the steps above, **95.1% fewer tokens** than the timeline. We used the same tokenizer as the checkout example.

| Input | Entries | JSON bytes | Tokens |
| --- | ---: | ---: | ---: |
| Decoded recording | 1,993 | 1,595,830 | 517,642 |
| Timeline with notices | 1,793 | 228,104 | 71,538 |
| Clicks, user edits and notices | 405 | 11,922 | 3,517 |

Notices cover labeled alerts and statuses added, relabeled or revealed in the recorded DOM. The reader skips snapshots, blocked regions, `hidden`, `aria-hidden="true"`, closed dialogs and the body of closed `details` elements. Changes inside the visible `summary` still count. The reader cannot evaluate CSS or verify a backend result.

### Which request finished?

Several panels can have the same Retry button and finish in a different order. Give each panel a fixed public label. Keep names, emails and customer IDs out of labels.

```html
<article data-replay-label="north">
  <button data-replay-label="retry">Retry</button>
  <p role="status" data-replay-label="queued">In queue</p>
</article>
```

Set `includeContext: true` to get `north` on both the click and the next status update. The reader follows label changes in recording order, even when a panel gets reused.

```ts
const steps = [];
for (const event of extractTimeline(events, { includeContext: true, includeNotices: true })) {
  if (event.kind === "click") {
    steps.push([event.offsetMs, event.target?.context, "click", event.target?.label]);
  } else if (event.kind === "changes") {
    for (const notice of event.notices ?? []) {
      steps.push([event.offsetMs, notice.context, notice.role, notice.label]);
    }
  }
}
```

In a synthetic rollout, eight panels displayed 24 services over three rounds. Results arrived out of order while old entries kept changing inside collapsed panels. Given only the rows above, Gemini 4 Neon identified all 12 retries in order and all 24 final on-screen states. Chromium, Firefox and WebKit produced identical rows.

| Rollout input | Entries | JSON bytes | Tokens (`o200k_base`) |
| --- | ---: | ---: | ---: |
| Decoded Chromium recording | 303 | 299,019 | 90,324 |
| Timeline with notices and context | 303 | 36,455 | 11,556 |
| Clicks and notices with context | 124 | 4,033 | 1,302 |

The 124 rows used **98.6% fewer tokens** than the decoded recording. This count uses the same tokenizer as the checkout example. The filter omits the page tree and unrelated actions. A label identifies a panel, but overlapping attempts within it can still require a separate request ID to verify the result.

We also recorded the rollout with rrweb 2.4.0. Reading either recorder's events with `extractTimeline` gave the same 4,033 bytes in all three browsers. Here is what it took to keep the full visual session in Chromium. Each column uses one file for the whole recording.

| Input to storage | Bytes | Gzip 9 | Brotli 10 |
| --- | ---: | ---: | ---: |
| rrweb JSON, 451 events | 319,228 | 21,434 | 9,422 |
| Same rrweb events through `encodeReplay` | 171,007 | 9,494 | 6,413 |
| Recount JSON, 303 events | 299,019 | 19,163 | 8,028 |
| Same Recount events through `encodeReplay` | 139,346 | 6,803 | 4,814 |

Both packed files decoded to their original event arrays. The recorder determines which events exist. Packing alone cut the gzipped rrweb recording by **55.7%**.

Strict 1.0.0 and 1.0.1 readers reject the optional [context and notices fields](format/README.md#timeline). Leave both options off for those readers.

## Visual replay

Start in a ready document after consent. The viewport and first snapshot arrive synchronously. Keep events in order.

```ts
import type { ReplayEvent } from "@databuddy/replay/events";
import { record } from "@databuddy/replay/record";

const events: ReplayEvent[] = [];
const recorder = record({ emit: event => events.push(event) });
```

The visual recorder groups pointer samples for up to 500 ms and preserves their individual times. It flushes movement before interactions, label changes, a new snapshot, page exit and stop. Imported recordings can deliver a batch after a label change. The timeline then uses the label at delivery. Masked text fields update while the user types. Set `recordInputs: "change"` to record only the final masked length on change, page hide, snapshot or stop. Scripted updates are still recorded.

Call `recorder.snapshot()` for a fresh starting point, including when resuming capture. `beforeSnapshot` can veto a snapshot. For long sessions, flush batches outside input handlers and handle delivery and retries in your application.

- `recordDOM` skips interaction listeners, field state, frame documents and dynamic stylesheet hooks.
- The recorder inlines readable CSS imports and follows stylesheets that load after recording starts, including in open shadow trees. Use `recordStyles: "live"` for rules edited or deleted before startup. It reads every rule up front and resends a whole sheet when its style text changes. Set `recordStyles: false` to skip stylesheet observation.
- `recordIframes: true` enables same-origin frames. Parent blocking and private regions extend through nested frames. When a frame navigates to another origin, playback clears the old page.
- For a cooperating cross-origin frame, set `frameMessages` to the child’s `ready` and `snapshot` message names. The child sends a snapshot and masked updates over the transferred port. Recount skips cross-origin frames inside private regions because the parent cannot enforce masking there.

### Privacy and controls

Both recorders support `active` for consent checks. Call `stop()` to drain pending work or abort the supplied `signal` to discard it. Delete previously saved data separately. `onError` reports capture failures. If a consent check or snapshot hook throws, capture stops. Set `recordPointer`, `recordInputs`, `recordScroll`, `recordSelection` or `recordMedia` to `false` to skip the corresponding observer.

| Data | What gets recorded |
| --- | --- |
| Sensitive areas | `data-replay-block` or `rr-block` excludes the subtree. Visual playback keeps a sized placeholder. |
| Page text | Masked by default in visual recordings. Use `data-replay-unmask` or `maskText: false` for public text. The `rr-mask` class keeps text and numeric display values private even within public sections. |
| Display values | Progress bars, meters and numbered list items retain their numeric values outside private regions. `maskDisplayValues: true` masks these values and strips fragments from SVG `href` changes. Local SVG references in snapshots are preserved. |
| Fields | Visual recordings mask typed values. Length and checked state can remain visible. Number inputs display the mask as a placeholder during playback. Dropdown choices are omitted. Use `recordInputs: false` to omit field state. |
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

Keep transport metadata alongside each batch. An extra field on a full snapshot makes the codec preserve that entire event as JSON. For a flag that applies to only some snapshots, store their event indexes with the batch and restore the flag after decoding. This keeps the tree compact without losing the flag.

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
- Pointer and scroll positions between samples are estimates. A click interrupts the pointer path. Each scrolling element keeps its own path through clicks. Page, snapshot and viewport changes stop interpolation. On a repeat snapshot of the same page and viewport, the player keeps the last mouse position without repeating a click or carrying over a hover target. It skips this for touch events and recordings with attached frames, where coordinates may be relative to a child document.

## File format

The [format draft](format/README.md) defines the numeric codes and [conformance examples](format/vectors.json). Documents contain `kind` (`replay` or `timeline`) and `events`. Replays can also contain `motion` columns. The build includes `format/recount.schema.json`.

```ts
import { encodeRecount, parseRecount } from "@databuddy/replay/format";

const recording = parseRecount(json);
const validated = encodeRecount(recording);
```

Use this optional entry point for interchange in a browser, worker or server. Invalid data, including unsupported WebGL events, raises a `TypeError` without quoting the input. Validation cannot establish consent or redact data.

## Development

Install with `bun install --frozen-lockfile`, then run `bun run build` for a self-contained ES module package in `dist/`. The build targets ES2020. Run `bun run lint`, `bun run check-types`, `bun run test` and `bun run test:browser`. The browser suite builds first and runs in Chromium, Firefox and WebKit; install them once with `bunx playwright install chromium firefox webkit`.

Tests round-trip all 28 [rrweb 2.4.0 event streams](https://github.com/rrweb-io/rrweb/tree/rrweb%402.4.0/packages/rrweb/test/events). Selected browser assertions cover seeking, rewinding and single-event chunks. To refresh `tests/rrweb.json`, serialize each upstream array with `Date.now()` fixed at zero. Use filenames for default exports and export names for named arrays. Keep the MIT notice.

See [CONTRIBUTING.md](CONTRIBUTING.md) to propose a change and [SECURITY.md](SECURITY.md) to report a vulnerability privately.

[MIT license](LICENSE)
