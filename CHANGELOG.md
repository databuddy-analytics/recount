# Changelog

## 1.1.6

- Add `deferAttributes`, which lets an application put off recording an element whose attributes change many times a second, and `recorder.flushAttributes()`, which records what waits. Recount doesn't read a waiting element, so an animation costs far less while it runs. Attributes that show or hide content by themselves, such as `hidden` and `open`, and those that block or mask it are never put off.
- Show a masked attribute value when a stylesheet on the page names it, as `[data-view="grid"]` does, so elements styled that way keep their look. The rest of a value that only partly matches stays masked.
- Record the picture the browser chose from `srcset`, `sizes` and `<picture>`, and a new one when that choice changes.
- Recognize `/_next/image/` and `/_vercel/image/` addresses that end in a slash.
- Record `<meta name="color-scheme">`, so a dark page replays dark. Other `meta` elements are still left out.
- Return to the recorded scroll position once late pictures, styles and fonts make the page long enough.
- After a seek, show entrance animations as far along as they were at that moment, so menus, drawers and sections that had faded in are no longer invisible. Animations driven by scrolling follow the recorded scroll position while playback is paused, so sections that appear as the page scrolls are no longer blank.
- Play recorded videos when `contentSecurityPolicy` allows their address. They run by themselves, loop, and stop with the player. Before, a video never loaded and only its poster showed.
- Record when a video starts to move, not only when it was told to play. On a slow connection the replay ran ahead of what the visitor saw.
- Load pictures and videos marked `crossorigin` from servers that only answer the original site.
- Add `recordCanvases()` in `@databuddy/replay/canvas`, which records small pictures of canvases. It is off unless you pass it.
- Replay a page in the light or dark look its visitor had. Recordings now note whether the visitor prefers dark, prefers less motion, and uses a mouse or touch, and playback answers the page's stylesheets with that. Before, the viewer's own device decided, so a dark page replayed light and a phone page got its mouse styles. A visitor who switches while recorded switches in the replay. Older recordings play as before.
- Give canvases their size in playback. A page without scripts draws a canvas at zero size, which moved everything after it.
- Keep `@import` of a stylesheet from another site, such as Google Fonts, inside a stylesheet. It was dropped, so those pages replayed in a fallback font. The player loads it when `contentSecurityPolicy` allows its host.
- Keep the empty box of a blocked element where the element was. Its margins were lost, and a blocked chat button pinned to a corner took up room in the page.
- Leave a clear space for an image that isn't recorded, instead of the browser's broken picture.
- Hide the controls browsers draw on videos that never had any, and the keyboard focus ring after a click.

## 1.1.5

- Record at most one edit a second in an editable area whose page rewrites the text on every key, as in any other.
- Leave out how far a frame scrolls when its whole body is an editor.

## 1.1.4

- Leave out how far editable areas scroll, which told how much was typed in them.

## 1.1.3

- Stop reading what fields hold. Every filled field now records the same eight-character mask, so a recording no longer shows how long a password or card number is. Emptied fields without a placeholder or `required` keep showing the mask.
- Record text in editable areas, and the `value` attribute of custom elements, with the same mask. Selections there no longer show how much was typed. This now includes documents in `designMode`, whose text was recorded as written with `maskText: false`.
- Record repeated edits of a field or editable text at most once a second, because their number gave the length. The first edit after a click is always kept.
- Leave out how far fields scroll, which also gave the length, and the text inside a `textarea`, whose value is what playback shows.
- Existing recordings and the file format are unchanged.

## 1.1.2

- Mask `aria-valuenow`, where date and number fields built from editable elements repeat what someone types, and `download` file names.
- Record the names but not the values of framework attributes such as `wire:snapshot`, `x-data`, `hx-vals` and `ng-reflect-model`, and of attributes on custom elements other than common styling and layout ones. Selectors such as `[x-cloak]` still match in playback.
- Record native popovers opening and closing, and show them in playback.
- Record edits made through `rule.style.color = "red"`. An edit made later through a saved `rule.style` reference still needs `setProperty`.
- Keep the source image's address for `/_next/image` and `/_vercel/image`, and the `family` and `display` parameters of Google Fonts links. The player loads a linked stylesheet it has no text for when `contentSecurityPolicy` allows its host.
- Keep stylesheets on pages where Prototype.js replaces `Array.from`.
- Existing recordings and the file format are unchanged.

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
