# Recount format

**Open specification · Draft · MIT**

A Recount document describes one sequence of events. A replay contains visual state and changes. A timeline contains observations for an agent and has no page tree. A producer can implement either profile in any language. No account, service, JavaScript runtime or browser is required to exchange files.

This directory travels with the [MIT license](../LICENSE). The build includes `recount.schema.json` (JSON Schema draft 7) and [vectors.json](vectors.json) beside this document. Run `bun run build` in the source package to generate the standalone copy in `dist/format`. The schema defines the exact fields, tagged alternatives and tuple sizes. The rules below define ordering, reconstruction and state checks that a structural schema cannot express. Both are required for conformance.

## Reading a document

1. Read one UTF-8 JSON value. A file beginning with bytes `1f 8b` uses gzip. Decompress before parsing. Use `application/json` or `application/gzip` as appropriate. Compression, framing, encryption, transport and consent are separate from event semantics.
2. Read an object with a `kind` of `replay` or `timeline` and an `events` array. Only a replay may contain `motion`. Reject unknown fields and codes.
3. Validate against the schema. Treat numbers as finite IEEE 754 binary64 values. IDs, ID deltas, counts and indexes must be integers in the inclusive range −9007199254740991 to 9007199254740991. Counts and timeline indexes start at zero. Negative IDs can occur in imports. An omitted property differs from explicit `null`. Writers must omit absent properties and use unique object keys. Compare decoded JSON values with object keys unordered and arrays ordered. Zero and negative zero compare equal.
4. Expand compact rows in order, checking all sums and counters below. Fail the document on any invalid row, unsafe integer, nonfinite result, underflow or unused motion sample. Keep event order even when timestamps tie or decrease. Never sort a recording to validate it.
5. Concatenate chunks **after** expansion. Reset all coding state for each chunk. Playback state, the session clock and node references can span chunks. A complete visual recording needs a viewport and a full snapshot for independent playback.

### Replay

```json
{"kind":"replay","events":[{"timestamp":100,"type":3,"data":{"source":3,"id":7,"x":0,"y":12}}]}
```

Visual timestamps are milliseconds on one capture clock. Point offsets are signed milliseconds relative to the enclosing event. Coordinates are CSS pixels. Pointer positions are viewport-relative within the recorded document and scroll coordinates are offsets of the target. Media times are seconds. A full snapshot replaces the current node index. Resolve IDs against the snapshot plus preceding edits, allowing later reuse. Preserve unresolved references in partial chunks.

| type | Meaning |
| --- | --- |
| 0, 1 | DOM content loaded, window loaded |
| 2 | Full snapshot with `node` and initial scroll `initialOffset` |
| 3 | Incremental update identified by `data.source` |
| 4 | Page URL and viewport dimensions |
| 5 | Custom event with a string `tag` and a JSON `payload` |

| source | Meaning |
| --- | --- |
| 0 | Text edits, attribute edits, additions and removals. A null attribute removes it. In a style patch false removes a property and a pair gives value and priority. |
| 1, 6, 12 | Mouse movement, touch movement, drag. Each point carries its own ID and time offset. |
| 2 | Pointer interaction. Codes 0–7 mean up, down, click, context menu, double click, focus, blur and touch start. Codes 9 and 10 mean touch end and cancel. Pointer types 0, 1 and 2 mean mouse, pen and touch. |
| 3, 4, 5 | Scroll, viewport resize, field state |
| 7 | Media controls. Codes 0–4 mean play, pause, seek, volume change and rate change. |
| 8, 13 | Stylesheet rules and property declarations. Target either a node `id` or a shared `styleId`. Index arrays trace nested rules. A declaration either sets or removes one property. |
| 14, 15 | Selection ranges and adopted stylesheets |

Node types 0–5 mean document, doctype, element, text, CDATA and comment in that order. Documents and elements carry ordered children. `rootId` identifies a containing document. `isShadowHost` marks a host and `isShadow` places the child in its shadow tree. On an addition, `parentId` identifies the parent and `nextId` the following sibling or null at the end. `previousId` is an optional preceding anchor. Sibling anchors may arrive later in the same batch. `isAttachIframe` marks an attached frame document.

### Timeline

```json
{"kind":"timeline","events":[{"offsetMs":125,"kind":"click","nodeId":8,"target":{"tag":"button","label":"place-order"}}]}
```

`offsetMs` is elapsed time from session start. For a timeline extracted from a replay, `index` is the zero-based source event number. Multiple points can share one index. A delayed movement can have an earlier offset than a preceding signal. Keep the original sequence.

Use `kind` to select fields. A click can have coordinates, an input can have checked state, a media signal can have playback position, and form signals carry the browser trust flag. That flag alone cannot establish human intent. `nodeId` identifies the original target. Optional `target` describes the nearest control or fallback element. Labels are explicit public identifiers. An error contains a category and optional target. A timeline omits field values, arbitrary payloads, page text and DOM snapshots. A submission does not establish whether a transaction succeeded.

An optional `notices` field on a `changes` entry contains a nonempty array of objects such as `{"nodeId":32,"role":"alert","label":"quantity-unavailable"}`. Each item has a node ID, a role of `alert` or `status` and a nonempty public `data-replay-label`. Omit the field when no notices apply. A notice reports a DOM change. CSS visibility and server outcomes are outside the format.

A target or notice may include a nonempty string `context`, for example `{"tag":"button","label":"retry","context":"north"}`. It identifies the enclosing section at the time of the event. Recount uses the nearest public ancestor label within the same document, skipping form labels and options. It omits context when the ancestor has the same label as the target or no label is available. This field alone cannot identify which request caused a status change.

## Compact event rows

The writer packs the scroll event above into a timestamp and four motion columns.

```json
{"kind":"replay","events":[100],"motion":[[3],[7],[0],[12]]}
```

At the start of each chunk set time to zero, each motion source's coordinates to (0, 0), and the shared numbered-text predictor to unset. An object row is a full expanded event. Set time to its absolute timestamp and leave other predictors alone. For all other rows, add the first value (or the numeric row itself) to time before emitting one event.

| Row | Expansion |
| --- | --- |
| `[dt, href, width, height]` | Page URL and viewport. A string in the second cell identifies this row. A page event that also lists the visitor's settings in `media` is written as an object row. |
| `[dt, -1, tree]` | Full snapshot at scroll position `{ "left": 0, "top": 0 }` |
| `[dt, -1, tree, initialOffset]` | Full snapshot with an explicit scroll position |
| `[dt, -2, data]` | Incremental event using the supplied expanded data, with no predictor changes |
| `[dt, 0, texts, attributes]` | Mutation with empty addition and removal lists |
| `[dt, 0, texts, attributes, adds, removes]` | Mutation. Append a seventh cell `true` only for `isAttachIframe`. |
| `[dt, source, [[id, x, y, timeOffset], …]]` | Pointer samples for mouse (1), touch (6) or drag (12). Coordinates are absolute. Add each offset to the batch timestamp. This row leaves the motion columns unchanged. |
| `dt` | Consume one sample from `motion` in row order |

### Motion

The optional `motion` field has the shape `[sources, ids, dxs, dys]`. The four arrays must each have a length equal to the count of numeric rows. Each sample adds dx and dy to the previous coordinates for **that source**, even when the node changes. Store the result as the new coordinates. Source 3 yields `{source,id,x,y}`. Sources 1, 6 and 12 yield `{source,positions:[{id,x,y,timeOffset:0}]}`. A full snapshot does not reset them. Use a pointer batch for multiple positions or nonzero offsets. Keep expanded data when deltas would lose precision or points carry extra fields.

### Packed trees

Traverse depth first, visiting the parent before its children, in array order. Start the previous node ID at zero for each snapshot or object-form addition. Tuple-form additions have their own starting value below.

- A string or number creates a text node with the next ID. Decode its text with the shared predictor.
- `[id, children]` creates a document with an explicit ID. Use a header for a document with extra fields such as `compatMode`.
- `[id]` creates an HTML doctype with an explicit ID, name `html` and empty `publicId` and `systemId`. Other doctypes use expanded leaves.
- `[tag]`, `[tag, attributes]`, `[tag, children]` and `[tag, attributes, children]` create an element with the next ID. Missing attributes become an empty object and missing children an empty list.
- An expanded leaf object has an explicit ID. Preserve all fields, including its text, without updating the numbered-text predictor.
- `[header, children]` uses a document or element header with explicit ID and an empty `childNodes` array. Fill it from the packed children. Never discard nonempty header children.

Every explicit ID becomes the new previous ID before visiting descendants. An implicit ID is the previous ID plus one. Check each result, including the last child.

### Mutations and text

Reset four independent ID accumulators to zero on **each** mutation row. Process text edits, attribute edits, additions and removals in that order for decoding. This order describes the file. A renderer can defer insertion until sibling anchors exist.

- Each text or attribute pair is `[idDelta, value]`. Add the delta to that list's accumulator. Decode non-null text values using the numbered-text predictor. Attribute values are expanded maps.
- Each tuple addition is `[idDelta, parentId, nextDeltaOrNull, tree]`. Both deltas use the **previous tuple addition's root ID** as their base. The first base is zero. Compute the new ID and following sibling, leave null unchanged, then set the accumulator to the new ID. Decode the tree starting one below that ID and require the root to match. Parent IDs are absolute.
- A removal tuple is `[idDelta, parentId]`. Add the first cell to the removal accumulator.
- An object addition or removal carries absolute IDs. Expand only the addition's packed tree. Neither object changes the list accumulator.

The text predictor spans packed trees and text edits for the entire chunk. A string ending in a maximal run of ASCII digits updates it only when the suffix is a nonnegative safe integer with no leading zeros except `0` itself. Store the preceding string verbatim as prefix and the integer as counter. Other strings and null leave it unchanged. A number requires an initialized predictor. Add that safe integer delta to the counter, require a nonnegative safe result and append its decimal spelling to the prefix. Never update the predictor from literal event rows, expanded data or attribute strings.

## Conformance

Use a literal event whenever a delta would change a number. Compare decoded values, since equivalent documents may differ in how they pack rows. Use a custom event with a namespaced tag and JSON payload for application data.

The lightweight storage codec can preserve unsupported events such as WebGL commands. They fall outside this draft and `parseRecount` rejects them.

Validation checks structure and coding state. It cannot guarantee that a session is complete, that a URL or label is safe to share, or that a custom payload is free of private data. Apply resource limits before decompressing or traversing untrusted data and report failures explicitly. Never execute recorded scripts.

Run these checks with `vectors.json` in any implementation.

- `valid` pairs compact `wire` with expected expanded replay `events`. Decode and compare, then re-encode and decode again.
- `timelines` are complete example documents. Preserve every field on a round trip.
- `malformed` must fail schema validation. `invalid` must fail decoding, including state checks that the schema cannot express.
- Test a fresh decoder on each vector. No vector relies on an earlier document.
