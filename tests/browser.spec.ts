import { execFileSync } from "node:child_process";
import { extractTimeline } from "../src/headless";
import type {
	Recorder,
	ReplayEvent,
	ReplayPlayer,
	TimelineEvent,
} from "../src/index";
import {
	EventType,
	type IncrementalData,
	IncrementalSource,
	type SerializedElement,
	type SerializedNode,
} from "../src/events";
import { test as base, expect, type Page, type Route } from "@playwright/test";
import fixtures from "./rrweb.json" with { type: "json" };
import { encodeRecount, parseRecount } from "../src/format";
import vectors from "../format/vectors.json" with { type: "json" };

declare global {
	interface Window {
		replayApp: typeof import("../src/index");
		recountFormat: typeof import("../src/format");
		recordCanvases: typeof import("../src/canvas").recordCanvases;
		checkoutRecorder: Recorder;
		activityRecorder: Pick<Recorder, "stop">;
		timeline: TimelineEvent[];
		checkoutEvents: ReplayEvent[];
		checkoutPlayer: ReplayPlayer;
		inspectReplay: <T>(
			name: keyof typeof fixtures.recordings,
			offsets: number[],
			read: (doc: Document) => T
		) => T[];
	}
}

/** Reports each time Recount's own code, not the page's, reads what a field holds. */
function reportFieldReads() {
	const report = (what: string) => {
		const caller = (new Error("read").stack ?? "")
			.split("\n")
			.filter((line) => /:\d+:\d+\)?\s*$/.test(line))
			// Playwright's WebKit names every init script bootstrap.js.
			.find((line) => !/field-reads\.js|bootstrap\.js/.test(line));
		if (
			caller?.includes("recount-bundle.js") &&
			// The player reads its own sandboxed copy, which only ever holds masks.
			!window.frameElement?.hasAttribute("sandbox")
		) {
			console.error(`FIELD_READ ${what} ${caller.trim()}`);
		}
	};
	const typed = (node: unknown): node is Element =>
		node instanceof HTMLTextAreaElement ||
		(node instanceof HTMLInputElement &&
			!/^(?:button|checkbox|image|radio|reset|submit)$/.test(node.type));
	for (const [prototype, keys] of [
		[
			HTMLInputElement.prototype,
			[
				"value",
				"valueAsNumber",
				"valueAsDate",
				"defaultValue",
				"files",
				"selectionStart",
				"selectionEnd",
			],
		],
		[
			HTMLTextAreaElement.prototype,
			["value", "defaultValue", "textLength", "selectionStart", "selectionEnd"],
		],
		[
			HTMLSelectElement.prototype,
			["value", "selectedIndex", "selectedOptions"],
		],
	] as const) {
		for (const key of keys) {
			const own = Object.getOwnPropertyDescriptor(prototype, key);
			const read = own?.get;
			if (own && read) {
				Object.defineProperty(prototype, key, {
					...own,
					get(this: Element) {
						report(key);
						return read.call(this);
					},
				});
			}
		}
	}
	const { getAttribute } = Element.prototype;
	Element.prototype.getAttribute = function (name) {
		if (name.toLowerCase() === "value" && typed(this)) {
			report("value attribute");
		}
		return getAttribute.call(this, name);
	};
	const oldValue = Object.getOwnPropertyDescriptor(
		MutationRecord.prototype,
		"oldValue"
	);
	const readOld = oldValue?.get;
	if (oldValue && readOld) {
		Object.defineProperty(MutationRecord.prototype, "oldValue", {
			...oldValue,
			get(this: MutationRecord) {
				if (this.attributeName === "value" && typed(this.target)) {
					report("previous value attribute");
				}
				return readOld.call(this);
			},
		});
	}
	window.FormData = new Proxy(FormData, {
		construct(target, args) {
			report("FormData");
			return Reflect.construct(target, args);
		},
	});
}

const test = base.extend<{ fieldReadGuard: undefined }>({
	fieldReadGuard: [
		async ({ page }, use) => {
			const reads = new Set<string>();
			page.on("console", (message) => {
				if (message.text().startsWith("FIELD_READ")) {
					reads.add(message.text());
				}
			});
			await page.addInitScript({
				content: `(${reportFieldReads})();\n//# sourceURL=field-reads.js`,
			});
			await use(undefined);
			expect([...reads], "Recount read what a field holds").toEqual([]);
		},
		{ auto: true },
	],
});

let bundle: string;

/** Loads a script from an address, because WebKit leaves inline scripts unnamed in the stacks the guard reads. */
async function addBundle(page: Page, body = bundle) {
	const url = "https://shop.example.test/recount-bundle.js";
	const serve = (route: Route) =>
		route.fulfill({ contentType: "text/javascript", body });
	await page.route(url, serve);
	await page.addScriptTag({ url });
	await page.unroute(url, serve);
}
test.beforeAll(() => {
	bundle = execFileSync(
		"bun",
		[
			"-e",
			`const entry = process.cwd() + "/consumer.js";
			const result = await Bun.build({
				entrypoints: [entry],
				files: { [entry]: 'import * as replay from "@databuddy/replay"; import * as format from "@databuddy/replay/format"; import { recordCanvases } from "@databuddy/replay/canvas"; window.replayApp = replay; window.recountFormat = format; window.recordCanvases = recordCanvases;' },
				target: "browser", format: "iife", minify: true,
			});
			if (!result.success) throw new AggregateError(result.logs);
			process.stdout.write(await result.outputs[0].text());`,
		],
		{ cwd: import.meta.dirname, encoding: "utf-8" }
	);
});

test("the field read guard notices a read from the bundle", async ({
	browser,
}) => {
	const page = await browser.newPage();
	const reads: string[] = [];
	page.on("console", (message) => reads.push(message.text()));
	await page.addInitScript({
		content: `(${reportFieldReads})();\n//# sourceURL=field-reads.js`,
	});
	await page.goto("about:blank");
	await page.setContent('<input value="synthetic">');
	await addBundle(
		page,
		'const f = document.querySelector("input"); f.value; f.getAttribute("value"); f.matches(":placeholder-shown");'
	);
	await expect
		.poll(() => reads.map((read) => read.split(" ").slice(0, 2).join(" ")))
		.toEqual(["FIELD_READ value", "FIELD_READ value"]);
	await page.close();
});

test("the built reader and writer pass the interchange examples without dynamic code generation", async ({
	page,
}) => {
	await page.setContent(
		`<meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-inline'">`
	);
	await page.addScriptTag({ content: bundle });
	const result = await page.evaluate(
		({ accepted, rejected }) => {
			const { parseRecount: read, encodeRecount: write } = window.recountFormat;
			return {
				events: accepted.map((file) => read(write(read(file))).events),
				rejected: rejected.filter((file) => {
					try {
						read(file);
						return false;
					} catch (error) {
						return (
							error instanceof TypeError &&
							error.message === "Invalid Recount document"
						);
					}
				}).length,
			};
		},
		{
			accepted: [
				...vectors.valid.map((example) => example.wire),
				...vectors.timelines,
			].map((document) => JSON.stringify(document)),
			rejected: [...vectors.invalid, ...vectors.malformed].map((example) =>
				JSON.stringify(example.wire)
			),
		}
	);
	expect(result.events).toEqual(
		[...vectors.valid, ...vectors.timelines].map((example) => example.events)
	);
	expect(result.rejected).toBe(
		vectors.invalid.length + vectors.malformed.length
	);
});

async function loadApp(page: Page) {
	await page.route("https://shop.example.test/**", (route) =>
		route.fulfill({
			contentType: "text/html",
			body: "<!doctype html><html><body></body></html>",
		})
	);
	await page.goto("https://shop.example.test/checkout?token=private-query");
	await page.evaluate(() => {
		document.body.innerHTML =
			'<main data-replay-unmask><label>Address<input></label><button>Save</button><p>Pending</p><section data-replay-block>private-order</section></main><div id="playback"></div>';
	});
	await addBundle(page);
	const requests: string[] = [];
	await page.route(/^https?:/, (route) => {
		requests.push(route.request().url());
		return route.abort();
	});
	return requests;
}

test("an independent app records a checkout and replays it without the tracker or a backend", async ({
	page,
}) => {
	const requests = await loadApp(page);
	await page.evaluate(() => {
		const state = document.querySelector("p");
		if (!state) {
			throw new Error("Missing checkout");
		}
		document.querySelector("button")?.addEventListener("click", () => {
			state.textContent = "Saved";
		});
		window.checkoutEvents = [];
		window.checkoutRecorder = window.replayApp.record({
			emit: (event) => window.checkoutEvents.push(event),
		});
	});
	await page.getByLabel("Address").fill("private-road");
	await page.keyboard.press("Tab");
	await page.getByRole("button", { name: "Save" }).click();
	const events = await page.evaluate(() => {
		window.checkoutRecorder.stop();
		return window.checkoutEvents;
	});
	expect(JSON.stringify(events)).not.toMatch(/private-(query|order|road)/);
	const encoded = encodeRecount({ kind: "replay", events });
	expect(parseRecount(encoded).events).toEqual(events);
	await page.evaluate(async (file) => {
		const recorded = window.replayApp.decodeReplay(file);
		const root = document.getElementById("playback");
		if (!root) {
			throw new Error("Missing playback root");
		}
		window.checkoutPlayer = window.replayApp.createPlayer({
			root,
			events: await window.replayApp.readReplayFile(
				await window.replayApp.writeReplayFile(recorded)
			),
		});
	}, encoded);
	const frame = page.frameLocator("#playback iframe");
	await expect(frame.locator("p")).toHaveText("Pending");
	await page.evaluate(() =>
		window.checkoutPlayer.seek(window.checkoutPlayer.duration)
	);
	await expect(frame.locator("p")).toHaveText("Saved");
	await expect(frame.locator("input")).toHaveValue("********");
	await page.evaluate(() => window.checkoutPlayer.seek(0));
	await expect(frame.locator("input")).toHaveValue("");
	await page.evaluate(() => window.checkoutPlayer.destroy());
	await expect(page.locator("#playback iframe")).toHaveCount(0);
	await expect(page.locator("main p")).toHaveText("Saved");
	expect(
		await page.evaluate(() =>
			["databuddy", "databuddyReplay", "databuddyConfig"].some(
				(key) => key in window
			)
		)
	).toBe(false);
	expect(requests).toEqual([]);
});

test("an agent can find a clicked shadow button, seek past removal and rewind", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const host = document.createElement("article");
		const root = host.attachShadow({ mode: "open" });
		const button = document.createElement("button");
		button.textContent = "Confirm";
		root.append(button);
		document.body.append(host);
		const trace: ReplayEvent[] = [];
		const rec = window.replayApp.record({
			emit: (e) => trace.push({ ...e, timestamp: trace.length * 100 }),
		});
		button.click();
		host.remove();
		rec.stop();
		const { readReplayFile, writeReplayFile, createPlayer, replayActions } =
			window.replayApp;
		const events = await readReplayFile(await writeReplayFile(trace));
		const click = [...replayActions(events)].find(
			(action) => action.kind === "click"
		);
		if (!click) {
			throw new Error("Expected a click in the replay");
		}
		const player = createPlayer({ root: document.body, events });
		const target = () => player.getNode(click.nodeId);
		player.seek(click.offsetMs);
		const first = target();
		player.seek(player.duration);
		const gone = target() === undefined;
		player.seek(click.offsetMs);
		const next = target();
		player.destroy();
		return {
			name: first?.nodeName,
			gone,
			restored: next?.textContent,
			replaced: next !== first,
			cleared: target() === undefined,
		};
	});
	expect(result).toEqual({
		name: "BUTTON",
		gone: true,
		restored: "*******",
		replaced: true,
		cleared: true,
	});
});

test("skipped markup leaves contiguous ids and list edits replay in sibling order", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const list = document.createElement("ol");
		document.body.replaceChildren(list);
		const row = (label: string) =>
			`<li><!--start--><template>private-template</template><span>${label}</span><!--end--></li>`;
		list.innerHTML = row("Item 9") + row("Item 10");
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.recordDOM({
			maskText: false,
			emit: (e) => events.push(e),
		});
		list.firstElementChild?.remove();
		list.insertAdjacentHTML("afterbegin", row("Item 7") + row("Item 8"));
		recorder.stop();
		const packed = window.replayApp.encodeReplay(events);
		const restored = window.replayApp.decodeReplay(packed);
		const snapshot = restored.find((e) => e.type === 2);
		if (!snapshot) {
			throw new Error("Missing document");
		}
		const ids: number[] = [];
		function collect(node: SerializedNode) {
			ids.push(node.id);
			if ("childNodes" in node) {
				node.childNodes.forEach(collect);
			}
		}
		collect(snapshot.data.node);
		const root = document.createElement("div");
		document.body.append(root);
		const player = window.replayApp.createPlayer({ root, events: restored });
		player.seek(player.duration);
		const doc = root.querySelector("iframe")?.contentDocument;
		const labels = Array.from(
			doc?.querySelectorAll("li") ?? [],
			(item) => item.textContent
		);
		player.destroy();
		return {
			labels,
			contiguous: ids.every((id, i) => id === i + 1),
			leaked: packed.includes("private-template"),
		};
	});
	expect(result).toEqual({
		labels: ["Item 7", "Item 8", "Item 10"],
		contiguous: true,
		leaked: false,
	});
});

test("masked quantities stay visible on number inputs and clearing restores the hint", async ({
	page,
}) => {
	await loadApp(page);
	const steps = await page.evaluate(() => {
		const input = document.createElement("input");
		input.type = "number";
		input.defaultValue = "27591";
		input.placeholder = "amount";
		document.body.append(input);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		input.value = "672";
		input.defaultValue = "7";
		input.placeholder = "new hint";
		input.value = "";
		input.defaultValue = "3299";
		recorder.stop();
		if (JSON.stringify(events).includes("27591")) {
			throw new Error("Quantity exposed");
		}
		const root = document.createElement("div");
		document.body.append(root);
		const player = window.replayApp.createPlayer({ root, events: [] });
		const values = [];
		for (const event of events) {
			player.append([event]);
			player.seek(player.duration);
			const field = root
				.querySelector("iframe")
				?.contentDocument?.querySelector("input[type=number]");
			if (field) {
				values.push(field.getAttribute("placeholder"));
			}
		}
		player.destroy();
		return values;
	});
	expect(steps).toEqual(["********", "********", "********", "*** ****"]);
});

test("masked typing arrives before blur and stop drains the last change once", async ({
	page,
}) => {
	await loadApp(page);
	await page.evaluate(() => {
		window.checkoutEvents = [];
		window.checkoutRecorder = window.replayApp.record({
			emit: (event) => window.checkoutEvents.push(event),
		});
	});
	await page.getByLabel("Address").pressSequentially("road");
	await expect(page.getByLabel("Address")).toBeFocused();
	expect(
		await page.evaluate(() =>
			window.checkoutEvents.flatMap((event) =>
				event.type === 3 && event.data.source === 5 ? [event.data.text] : []
			)
		)
	).toEqual(["********"]);
	const events = await page.evaluate(() => {
		const status = document.querySelector("p");
		if (!status) {
			throw new Error("Missing status");
		}
		status.textContent = "Edited";
		window.checkoutRecorder.stop();
		window.checkoutRecorder.stop();
		status.textContent = "After stop";
		return window.checkoutEvents;
	});
	expect(
		events.flatMap((event) =>
			event.type === EventType.IncrementalSnapshot &&
			event.data.source === IncrementalSource.Input
				? [event.data.text]
				: []
		)
	).toEqual(["********"]);
	expect(JSON.stringify(events)).toContain("Edited");
	expect(JSON.stringify(events)).not.toMatch(/road|After stop/);
});

for (const mode of ["recordDOM", "record"] as const) {
	test(`${mode} can capture only DOM changes and release the page on abort`, async ({
		page,
	}) => {
		await loadApp(page);
		const result = await page.evaluate(async (key) => {
			const input = document.querySelector("input");
			const button = document.querySelector("button");
			if (!input || !button) {
				throw new Error("Missing controls");
			}
			const setter = () =>
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")
					?.set;
			const original = setter();
			const controller = new AbortController();
			const events: ReplayEvent[] = [];
			const options = {
				signal: controller.signal,
				emit: (event: ReplayEvent) => events.push(event),
			};
			const recorder =
				key === "recordDOM"
					? window.replayApp.recordDOM(options)
					: window.replayApp.record({
							...options,
							recordPointer: false,
							recordInputs: false,
							recordStyles: false,
							recordMedia: false,
							recordSelection: false,
							recordScroll: false,
						});
			const untouched = original === setter();
			input.value = "sensitive";
			input.dispatchEvent(new Event("change", { bubbles: true }));
			button.click();
			button.textContent = "Confirm";
			await Promise.resolve();
			recorder.snapshot();
			controller.abort();
			const count = events.length;
			button.textContent = "After stop";
			await Promise.resolve();
			recorder.stop();
			return { untouched, count, events };
		}, mode);
		expect(result.untouched).toBe(true);
		expect(result.events).toHaveLength(result.count);
		expect(
			result.events.filter((e) => e.type === EventType.FullSnapshot)
		).toHaveLength(2);
		const changes = result.events.filter(
			(e) => e.type === EventType.IncrementalSnapshot
		);
		expect(changes.map((e) => e.data.source)).toEqual([
			IncrementalSource.Mutation,
		]);
		expect(JSON.stringify(changes)).toContain("Confirm");
		expect(JSON.stringify(result.events)).not.toMatch(/After stop|sensitive/);
	});
}

test("plays streamed nodes and a fresh snapshot without fetching recorded resources", async ({
	page,
}) => {
	const requests = await loadApp(page);
	const body: SerializedElement = {
		type: 2,
		id: 3,
		tagName: "body",
		attributes: {
			style: "background-image:url(https://outside.test/tracking)",
		},
		childNodes: [
			{
				id: 4,
				type: 2,
				tagName: "p",
				attributes: {},
				childNodes: [{ id: 5, type: 3, textContent: "Coffee" }],
			},
			{
				id: 6,
				type: 2,
				tagName: "img",
				attributes: {
					src: "https://outside.test/image",
					onerror: "parent.document.body.remove()",
				},
				childNodes: [],
			},
		],
	};
	const html: SerializedElement = {
		type: 2,
		id: 2,
		tagName: "html",
		attributes: {},
		childNodes: [body],
	};
	const initialEvents: ReplayEvent[] = [
		{
			type: 4,
			timestamp: 0,
			data: { href: "https://shop.test", width: 640, height: 480 },
		},
		{
			type: 2,
			timestamp: 0,
			data: {
				initialOffset: { left: 0, top: 0 },
				node: { id: 1, type: 0, childNodes: [html] },
			},
		},
		{
			type: 3,
			timestamp: 100,
			data: {
				source: 0,
				attributes: [],
				texts: [],
				removes: [],
				adds: [
					{
						parentId: 7,
						nextId: null,
						node: { type: 3, id: 8, textContent: "Tea" },
					},
					{
						parentId: 3,
						nextId: 4,
						node: {
							type: 2,
							id: 7,
							tagName: "p",
							attributes: {},
							childNodes: [],
						},
					},
				],
			},
		},
	];
	const current = await page.evaluate(
		(file) => {
			const events = window.replayApp.decodeReplay(file);
			const fresh: ReplayEvent[] = [];
			window.replayApp.recordDOM({ emit: (e) => fresh.push(e) }).stop();
			const root = document.getElementById("playback");
			if (!root) {
				throw new Error("Missing playback root");
			}
			const player = window.replayApp.createPlayer({
				root,
				events: events.slice(0, 2),
			});
			player.append(events.slice(2));
			player.setSpeed(2);
			player.play();
			window.checkoutPlayer = player;
			return window.replayApp.encodeReplay(fresh);
		},
		encodeRecount({ kind: "replay", events: initialEvents })
	);
	const items = page.frameLocator("#playback iframe").locator("p");
	await expect(items).toHaveText(["Tea", "Coffee"]);
	await page.evaluate(() => {
		window.checkoutPlayer.pause();
		window.checkoutPlayer.seek(0);
	});
	await expect(items).toHaveText(["Coffee"]);
	await page.evaluate((fresh) => {
		const player = window.checkoutPlayer;
		player.append(window.replayApp.decodeReplay(fresh));
		player.seek(player.duration);
	}, current);
	await expect(items).toHaveText(["Pending"]);
	await page.evaluate(() => window.checkoutPlayer.destroy());
	expect(requests).toEqual([]);
});

test("missing sibling anchors still restore descendants in either arrival order", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const events: ReplayEvent[] = [];
		window.replayApp.recordDOM({ emit: (e) => events.push(e) }).stop();
		const initial = events.find((e) => e.type === 2);
		if (!initial || !("childNodes" in initial.data.node)) {
			throw new Error("Missing document");
		}
		const html = initial.data.node.childNodes.find((n) => n.type === 2);
		const body = html?.childNodes.find(
			(n) => n.type === 2 && n.tagName === "body"
		);
		if (!body) {
			throw new Error("Missing body");
		}
		const root = document.createElement("div");
		document.body.append(root);
		const results = [];
		for (const reverse of [false, true]) {
			const player = window.replayApp.createPlayer({ root, events });
			const summary = (id: number, label: string): SerializedElement => ({
				type: 2,
				id,
				tagName: "summary",
				childNodes: [],
				attributes: { role: "status", "data-replay-label": label },
			});
			const mutation = {
				type: 3,
				timestamp: initial.timestamp + 1,
				data: {
					source: 0,
					attributes: [],
					texts: [],
					removes: [],
					adds: [
						{
							parentId: body.id,
							nextId: 99,
							node: { type: 2, tagName: "header", childNodes: [], id: 98 },
						},
						{
							parentId: body.id,
							nextId: 100,
							node: { type: 2, tagName: "nav", childNodes: [], id: 99 },
						},
						{
							parentId: body.id,
							nextId: 999,
							node: { type: 2, tagName: "article", childNodes: [], id: 100 },
						},
						{
							parentId: 100,
							nextId: null,
							node: { type: 2, tagName: "strong", childNodes: [], id: 101 },
						},
						{
							parentId: 101,
							nextId: null,
							node: { type: 3, textContent: "Tea", id: 102 },
						},
						{ parentId: 110, nextId: 112, node: summary(111, "active") },
						{ parentId: 110, nextId: 113, node: summary(112, "other") },
						{ parentId: 110, nextId: 115, node: summary(114, "saved") },
						{
							parentId: 110,
							previousId: 114,
							nextId: null,
							node: summary(115, "latest"),
						},
						{
							parentId: body.id,
							nextId: null,
							node: {
								type: 2,
								id: 109,
								tagName: "div",
								childNodes: [
									{
										type: 2,
										id: 110,
										tagName: "details",
										childNodes: [summary(113, "old")],
									},
								],
							},
						},
					],
				},
			} satisfies ReplayEvent;
			if (reverse) {
				mutation.data.adds.reverse();
			}
			player.append([mutation]);
			player.seek(player.duration);
			const doc = root.querySelector("iframe")?.contentDocument;
			const changes = [
				...window.replayApp.extractTimeline([...events, mutation], {
					includeNotices: true,
				}),
			];
			results.push([
				doc?.querySelector("article strong")?.textContent,
				Array.from(
					doc?.querySelectorAll("header,nav,article") ?? [],
					(el) => el.localName
				),
				Array.from(doc?.querySelectorAll("details summary") ?? [], (el) =>
					el.getAttribute("data-replay-label")
				),
				changes.flatMap((e) =>
					e.kind === "changes" ? (e.notices?.map((n) => n.label) ?? []) : []
				),
			]);
			player.destroy();
		}
		return results;
	});
	const expected = [
		"Tea",
		["header", "nav", "article"],
		["active", "other", "old", "saved", "latest"],
		["active"],
	];
	expect(result).toEqual([expected, expected]);
});

test("late edits play in timestamp order even across an appended snapshot", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const events: ReplayEvent[] = [];
		let timestamp = 0;
		const rec = window.replayApp.recordDOM({
			emit: (event) => events.push({ ...event, timestamp }),
		});
		const status = document.querySelector("p")?.firstChild;
		if (!status) {
			throw new Error("Missing status");
		}
		for (const value of ["Paid", "Packed", "Shipped"]) {
			timestamp += 100;
			status.nodeValue = value;
			await Promise.resolve();
		}
		timestamp = 400;
		rec.snapshot();
		rec.stop();
		const player = window.replayApp.createPlayer({
			root: document.body,
			events: events.filter((e) => e.timestamp !== 200).toReversed(),
			skipInactive: true,
		});
		const read = () =>
			document.querySelector("iframe")?.contentDocument?.querySelector("p")
				?.textContent;
		player.seek(250);
		const states = [read()];
		player.append(events.filter((e) => e.timestamp === 200));
		states.push(read());
		for (const at of [400, 350, 150, 0]) {
			player.seek(at);
			states.push(read());
		}
		player.seek(250);
		player.append([
			{
				type: 4,
				timestamp: -100,
				data: { width: 640, height: 480, href: "/" },
			},
		]);
		const shifted = { text: read(), time: player.currentTime };
		player.destroy();
		return { states, shifted };
	});
	expect(result.shifted).toEqual({ text: "Packed", time: 350 });
	expect(result.states).toEqual([
		"Paid",
		"Packed",
		"Shipped",
		"Shipped",
		"Paid",
		"Pending",
	]);
});

test("skipping idle time reports when it starts and stops and can be turned off during playback", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const events: ReplayEvent[] = [];
		window.replayApp
			.recordDOM({ emit: (event) => events.push({ ...event, timestamp: 0 }) })
			.stop();
		const id = 1;
		const move = (timestamp: number): ReplayEvent => ({
			type: 3,
			timestamp,
			data: { source: 1, positions: [{ id, x: 10, y: 10, timeOffset: 0 }] },
		});
		const skips: boolean[] = [];
		const player = window.replayApp.createPlayer({
			root: document.body,
			events: [...events, move(0), move(100_000)],
			skipInactive: true,
			onSkip: (skipping) => skips.push(skipping),
		});
		const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
		player.play(0);
		const deadline = performance.now() + 5000;
		while (player.currentTime <= 2000 && performance.now() < deadline) {
			await wait(20);
		}
		const skipped = player.currentTime;
		player.setSkipInactive(false);
		const turnedOff = player.currentTime;
		await wait(300);
		const normal = player.currentTime - turnedOff;
		player.destroy();
		return { skips, skipped: skipped > 2000, normal: normal < 1000 };
	});
	expect(result).toEqual({ skips: [true, false], skipped: true, normal: true });
});

test("a late pointer batch cannot rewind an active skip", async ({ page }) => {
	await loadApp(page);
	await page.clock.install({ time: 1_800_000_000_000 });
	await page.clock.pauseAt(1_800_000_010_000);
	await page.evaluate(() => {
		const events: ReplayEvent[] = [];
		window.replayApp
			.recordDOM({ emit: (event) => events.push({ ...event, timestamp: 0 }) })
			.stop();
		events.push({
			type: 3,
			timestamp: 20_000,
			data: { source: 3, id: 1, x: 0, y: 100 },
		});
		window.checkoutPlayer = window.replayApp.createPlayer({
			root: document.body,
			events,
			skipInactive: true,
			autoPlay: true,
		});
	});
	await page.clock.fastForward(4950);
	const before = await page.evaluate(() => {
		const player = window.checkoutPlayer;
		player.append([
			{
				type: 3,
				timestamp: 20_100,
				data: {
					source: 1,
					positions: [{ id: 1, x: 12, y: 30, timeOffset: -400 }],
				},
			},
		]);
		return player.currentTime;
	});
	expect(before).toBeGreaterThan(19_700);
	expect(before).toBeLessThan(20_000);
	await page.clock.fastForward(80);
	expect(await page.evaluate(() => window.checkoutPlayer.currentTime)).toBe(
		20_000
	);
	await page.evaluate(() => window.checkoutPlayer.destroy());
});

test("the replayed page loads remote images only when the embedder's policy allows them", async ({
	page,
}) => {
	await loadApp(page);
	await page.route("https://cdn.example.test/dot.png", (route) =>
		route.fulfill({
			contentType: "image/png",
			body: Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
				"base64"
			),
		})
	);
	const loaded = await page.evaluate(async () => {
		const main = document.querySelector("main");
		if (!main) {
			throw new Error("Missing main");
		}
		main.innerHTML = '<img src="https://cdn.example.test/dot.png">';
		const events: ReplayEvent[] = [];
		window.replayApp
			.recordDOM({ emit: (event) => events.push({ ...event, timestamp: 0 }) })
			.stop();
		const results = [];
		for (const contentSecurityPolicy of [
			undefined,
			"img-src data: https://cdn.example.test",
		]) {
			const root = document.createElement("div");
			document.body.append(root);
			const player = window.replayApp.createPlayer({
				root,
				events,
				contentSecurityPolicy,
			});
			const image = root
				.querySelector("iframe")
				?.contentDocument?.querySelector("img");
			await new Promise((done) => setTimeout(done, 300));
			results.push((image?.naturalWidth ?? 0) > 0);
			player.destroy();
			root.remove();
		}
		return results;
	});
	expect(loaded).toEqual([false, true]);
});

test("document modes keep the original box sizes in the page and its frames", async ({
	page,
}) => {
	await loadApp(page);
	const states = await page.evaluate(() => {
		const field = '<input style="width:120px;padding:10px;border:2px solid">';
		document.body.innerHTML = `${field}<iframe></iframe>`;
		const inner = document.querySelector("iframe")?.contentDocument;
		if (!inner) {
			throw new Error("Missing inner document");
		}
		inner.open();
		inner.write(field);
		inner.close();
		document.doctype?.remove();
		const measure = (doc?: Document | null) => [
			doc?.compatMode,
			doc?.querySelector("input")?.offsetWidth,
		];
		const original = [measure(document), measure(inner)];
		const events: ReplayEvent[] = [];
		const { record, createPlayer, decodeReplay, encodeReplay } =
			window.replayApp;
		record({ emit: (e) => events.push(e), recordIframes: true }).stop();
		const root = document.createElement("div");
		document.body.append(root);
		const player = createPlayer({
			root,
			events: decodeReplay(encodeReplay(events)),
		});
		player.seek(player.duration);
		const doc = root.querySelector("iframe")?.contentDocument;
		const replay = [
			measure(doc),
			measure(doc?.querySelector("iframe")?.contentDocument),
		];
		player.destroy();
		return { original, replay };
	});
	expect(states.original).toEqual([
		["CSS1Compat", 144],
		["BackCompat", 120],
	]);
	expect(states.replay).toEqual(states.original);
});

test("pausing and finishing freeze CSS animations without starting authored pauses", async ({
	page,
}) => {
	await loadApp(page);
	const states = await page.evaluate(async () => {
		const style = document.createElement("style");
		style.textContent =
			"@keyframes fade{to{opacity:0}} p,button,em{animation:fade 10s infinite} button{animation-play-state:paused} em{animation-play-state:running!important}";
		document.head.append(style);
		const badge = document.createElement("aside");
		document.body.append(badge);
		badge
			.attachShadow({ mode: "open" })
			.append(style.cloneNode(true), document.createElement("p"));
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		document.body.append(document.createElement("em"));
		recorder.stop();
		for (const e of events) {
			e.timestamp = e.type === 3 ? 100 : 0;
		}
		const { promise: finished, resolve: done } = Promise.withResolvers<void>();
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
			onFinish: () => done(),
		});
		const doc = document.querySelector("iframe")?.contentDocument;
		function read() {
			const shadow = doc?.querySelector("aside")?.shadowRoot;
			return [
				doc?.querySelector("p"),
				doc?.querySelector("button"),
				doc?.querySelector("em"),
				shadow?.querySelector("p"),
			].map((el) => el?.getAnimations()[0]?.playState);
		}
		player.seek(100);
		const result = [read()];
		player.play(100);
		result.push(read());
		player.pause();
		result.push(read());
		player.play(100);
		await finished;
		result.push(read());
		player.destroy();
		return result;
	});
	const paused = ["paused", "paused", "paused", "paused"];
	expect(states).toEqual([
		paused,
		["running", "paused", "running", "running"],
		paused,
		paused,
	]);
});

test("a seek lands on a menu that has faded in, and partway through one that hasn't", async ({
	page,
}) => {
	await loadApp(page);
	const opacities = await page.evaluate(async () => {
		const style = document.createElement("style");
		style.textContent = `@keyframes fade{from{opacity:0}to{opacity:1}}
			aside,p.shown{animation:fade 1s linear both}`;
		document.head.append(style);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		const menu = document.createElement("aside");
		menu.attachShadow({ mode: "open" }).innerHTML =
			"<style>@keyframes fade{from{opacity:0}to{opacity:1}} i{display:block;animation:fade 1s linear both}</style><i>Item</i>";
		document.body.append(menu);
		await new Promise((resolve) => setTimeout(resolve, 50));
		document.querySelector("p")?.classList.add("shown");
		await new Promise((resolve) => setTimeout(resolve, 50));
		document.body.className = "open";
		recorder.stop();
		let change = 0;
		for (const event of events) {
			event.timestamp = event.type === 3 ? ++change * 2000 : 0;
		}
		events.push({ type: 5, timestamp: 9000, data: { tag: "end", payload: 0 } });
		const root = document.createElement("div");
		document.body.append(root);
		const player = window.replayApp.createPlayer({ root, events });
		const read = (at: number) => {
			player.seek(at);
			const doc = root.querySelector("iframe")?.contentDocument;
			const shown = doc?.querySelector("aside");
			return [
				shown,
				shown?.shadowRoot?.querySelector("i"),
				doc?.querySelector("p"),
			].map((node) =>
				node
					? Number(Number(getComputedStyle(node).opacity).toFixed(2))
					: undefined
			);
		};
		const result = [read(2250), read(4500), read(6100), read(2250)];
		player.destroy();
		return result;
	});
	expect(opacities).toEqual([
		[0.25, 0.25, 1],
		[1, 1, 0.5],
		[1, 1, 1],
		[0.25, 0.25, 1],
	]);
});

test("sections revealed by scrolling show while playback is paused", async ({
	page,
}) => {
	await loadApp(page);
	test.skip(
		!(await page.evaluate(() => CSS.supports("animation-timeline: view()"))),
		"this browser has no scroll-driven animations"
	);
	const result = await page.evaluate(async () => {
		document.body.innerHTML = `<style>
				@keyframes reveal { from { opacity: 0 } to { opacity: 1 } }
				div { height: 1500px }
				section { height: 100px; animation: reveal linear both; animation-timeline: view(); animation-range: entry 0% entry 100% }
			</style><div></div><section></section><div></div>`;
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		scrollTo(0, 1300);
		await new Promise((resolve) => setTimeout(resolve, 300));
		recorder.stop();
		const stage = document.createElement("main");
		document.body.append(stage);
		const player = window.replayApp.createPlayer({ root: stage, events });
		const opacity = async (time: number) => {
			player.seek(time);
			await new Promise((resolve) => setTimeout(resolve, 100));
			const section = stage
				.querySelector("iframe")
				?.contentDocument?.querySelector("section");
			return (
				section &&
				section.ownerDocument.defaultView?.getComputedStyle(section).opacity
			);
		};
		return [await opacity(0), await opacity(player.duration), await opacity(0)];
	});
	expect(result).toEqual(["0", "1", "0"]);
});

test("the page around a blocked element doesn't move", async ({ page }) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		document.body.innerHTML = `<style>
				.card { margin: 16px 8px 24px; padding: 10px; width: 50% }
				.chat { position: fixed; right: 12px; bottom: 20px; width: 60px; height: 60px }
				.tag { margin-left: 30px }
				.hidden { display: none }
			</style>
			<p>before</p><div class="card" data-replay-block>private card</div>
			<div class="chat" data-replay-block>private chat</div>
			<p>one <span class="tag" data-replay-block>private tag</span> <b>two</b></p>
			<div class="hidden" data-replay-block>private menu</div><footer>after</footer>`;
		const events: ReplayEvent[] = [];
		window.replayApp
			.record({ emit: (event) => events.push(event), maskText: false })
			.stop();
		const places = (doc: Document | null | undefined) =>
			["footer", "b", "p + div"].map((selector) => {
				const rect = doc?.querySelector(selector)?.getBoundingClientRect();
				return [Math.round(rect?.left ?? -1), Math.round(rect?.top ?? -1)];
			});
		const live = places(document);
		const chat = document.querySelector(".chat")?.getBoundingClientRect();
		const stage = document.createElement("div");
		stage.style.cssText = "position:absolute;left:0;top:0";
		document.body.append(stage);
		const player = window.replayApp.createPlayer({ root: stage, events });
		player.seek(player.duration);
		const replay = stage.querySelector("iframe")?.contentDocument;
		const replayed = replay
			?.querySelectorAll("body > div")[1]
			?.getBoundingClientRect();
		return {
			live,
			played: places(replay),
			chat: [chat?.left, chat?.top, chat?.width],
			chatPlayed: [replayed?.left, replayed?.top, replayed?.width],
			data: JSON.stringify(events),
		};
	});
	expect(result.played).toEqual(result.live);
	expect(result.chatPlayed).toEqual(result.chat);
	expect(result.data).not.toContain("private ");
});

test("a video that waits for its data is recorded again when it moves", async ({
	page,
}) => {
	await loadApp(page);
	const plays = await page.evaluate(async () => {
		document.body.insertAdjacentHTML("beforeend", "<video></video>");
		const video = document.querySelector("video");
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		const count = () =>
			events.filter(
				({ data, type }) => type === 3 && "source" in data && data.source === 7
			).length;
		const counts: number[] = [];
		video?.dispatchEvent(new Event("play"));
		video?.dispatchEvent(new Event("playing"));
		counts.push(count());
		await new Promise((resolve) => setTimeout(resolve, 400));
		video?.dispatchEvent(new Event("playing"));
		video?.dispatchEvent(new Event("playing"));
		counts.push(count());
		recorder.stop();
		return counts;
	});
	expect(plays).toEqual([1, 2]);
});

test("a looping video plays by itself, lands in the right loop after a seek and stops with the player", async ({
	page,
}) => {
	await loadApp(page);
	// Two seconds of 16 by 16 pixels.
	const clip =
		"GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAALpEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEyTbuMU6uEHFO7a1OsggLB7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjMuMS4xMDFXQYxMYXZmNjMuMS4xMDFEiYhAn0AAAAAAABZUrmvXrgEAAAAAAABO14EBc8WISjUy2XOO03ucgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QO5rKA4JCwgRC6gRCagQJVsIRVuYEBVe6BAOwBAAAAAAAAAgAAElTDZ/pzc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYzLjEuMTAxc3PVY8CLY8WISjUy2XOO03tnyKBFo4dFTkNPREVSRIeTTGF2YzYzLjEuMTAxIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDIuMDAwMDAwMDAwAB9DtnVBCueBAKO9gQAAgPACAJ0BKhAAEAAARwiFhYiFhIgCAgJ1qgP4A/oCDU0YAP79bvP/45k3MMT/jm3/8WE8DijI//FRAKOVgQD6ALEBAAEQEAAYABhYL/QACAAAo5WBAfQAsQEAARAQABgAGFgv9AAIAACjlYEC7gCxAQABEBAAGAAYWC/0AAgAAKO8gQPogLACAJ0BKhAAEAAARwiFhYiFhIgCAgJ1qgP4Agz9KAD+/00S//xYV/FhX8WFf/FhX/z8zu3F/OYAo5WBBOIAsQEAARAQABgAGFgv9AAIAACjlYEF3ACxAQABEBAAGAAYWC/0AAgAAKOVgQbWALEBAAEQEAAYABhYL/QACAAAHFO7a6O7j7OBALeK94EB8YIBsfCBA7uQs4ID6LeK94EB8YIBsfCBhw==";
	const file = Buffer.from(clip, "base64");
	await page.route("**/clip.webm", (route) => {
		const range = route
			.request()
			.headers()
			.range?.match(/=(\d+)-(\d*)/);
		const from = Number(range?.[1] ?? 0);
		const to = Math.min(Number(range?.[2] || file.length), file.length - 1);
		return route.fulfill({
			body: file.subarray(from, to + 1),
			contentType: "video/webm",
			headers: {
				"Accept-Ranges": "bytes",
				"Content-Range": `bytes ${from}-${to}/${file.length}`,
			},
			status: 206,
		});
	});
	const plays = await page.evaluate(() => {
		document.body.insertAdjacentHTML(
			"beforeend",
			'<video id="clip" src="/clip.webm" muted loop autoplay preload="none"></video>'
		);
		const events: ReplayEvent[] = [];
		window.replayApp.record({ emit: (event) => events.push(event) }).stop();
		document.querySelector("#clip")?.remove();
		const json = JSON.stringify(events).replace(
			'"autoplay":',
			'"rr_mediaState":"played","rr_mediaLoop":true,"autoplay":'
		);
		const shown: ReplayEvent[] = JSON.parse(json);
		for (const event of shown) {
			event.timestamp = 0;
		}
		shown.push({ type: 5, timestamp: 9000, data: { tag: "end", payload: 0 } });
		window.checkoutPlayer = window.replayApp.createPlayer({
			root: document.body,
			events: shown,
			contentSecurityPolicy: "default-src 'none'; media-src *",
		});
		window.checkoutPlayer.seek(5500);
		return document.createElement("video").canPlayType("video/webm");
	});
	test.skip(!plays, "this browser build has no WebM");
	const read = () =>
		page.evaluate(() => {
			const video = document
				.querySelector("iframe")
				?.contentDocument?.querySelector("video");
			return {
				paused: video?.paused,
				ready: (video?.readyState ?? 0) > 1,
				time: Number(video?.currentTime.toFixed(1)),
			};
		});
	await expect
		.poll(async () => {
			await page.evaluate(() => window.checkoutPlayer.seek(5500));
			return read();
		})
		.toEqual({ paused: true, ready: true, time: 1.5 });
	const moves = await page.evaluate(async () => {
		const video = document
			.querySelector("iframe")
			?.contentDocument?.querySelector("video");
		if (!video) {
			throw new Error("Missing video");
		}
		const time = Object.getOwnPropertyDescriptor(
			HTMLMediaElement.prototype,
			"currentTime"
		);
		let set = 0;
		Object.defineProperty(video, "currentTime", {
			get: () => time?.get?.call(video),
			set(value) {
				set++;
				time?.set?.call(video, value);
			},
		});
		window.checkoutPlayer.play(4000);
		await new Promise((resolve) => setTimeout(resolve, 1200));
		const running = !video.paused;
		window.checkoutPlayer.setSpeed(2);
		await new Promise((resolve) => setTimeout(resolve, 100));
		const rate = video.playbackRate;
		window.checkoutPlayer.pause();
		return { rate, running, set };
	});
	expect(moves.running).toBe(true);
	expect(moves.rate).toBe(2);
	expect(moves.set).toBeLessThan(8);
	expect((await read()).paused).toBe(true);
});

test("canvases replay as pictures, except masked, blocked and unreadable ones", async ({
	page,
}) => {
	await loadApp(page);
	await page.route("https://other.example.test/dot.svg", (route) =>
		route.fulfill({
			contentType: "image/svg+xml",
			body: '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><rect width="9" height="9" fill="red"/></svg>',
		})
	);
	await page.evaluate(async () => {
		document.body.insertAdjacentHTML(
			"afterbegin",
			`<div data-replay-unmask><canvas id="drawing"></canvas><canvas id="scene"></canvas><canvas id="opaque"></canvas><canvas id="foreign"></canvas>
			<p class="rr-mask"><canvas id="masked"></canvas></p><p data-replay-block><canvas id="blocked"></canvas></p></div>`
		);
		const find = (id: string) => {
			const canvas = document.querySelector<HTMLCanvasElement>(`#${id}`);
			if (!canvas) {
				throw new Error(`Missing ${id}`);
			}
			canvas.width = 800;
			canvas.height = 400;
			canvas.style.width = "90px";
			return canvas;
		};
		const fill = (id: string, color: string) => {
			const context = find(id).getContext("2d");
			if (context) {
				context.fillStyle = color;
				context.fillRect(0, 0, 800, 400);
			}
		};
		fill("drawing", "rgb(255,0,0)");
		fill("masked", "rgb(255,0,0)");
		fill("blocked", "rgb(255,0,0)");
		const image = new Image();
		image.src = "https://other.example.test/dot.svg";
		await image.decode();
		find("foreign").getContext("2d")?.drawImage(image, 0, 0);
		const scenes = [
			find("scene").getContext("webgl"),
			find("opaque").getContext("webgl", { alpha: false }),
		];
		let still = false;
		const draw = () => {
			for (const scene of scenes) {
				scene?.clearColor(0, 1, 0, 1);
				scene?.clear(scene.COLOR_BUFFER_BIT);
			}
			if (!still) {
				requestAnimationFrame(draw);
			}
		};
		requestAnimationFrame(draw);
		window.checkoutEvents = [];
		window.checkoutRecorder = window.replayApp.record({
			emit: (event) => window.checkoutEvents.push(event),
			canvas: window.recordCanvases({ every: 200 }),
		});
		await new Promise((resolve) => setTimeout(resolve, 500));
		still = true;
		fill("drawing", "rgb(0,0,255)");
	});
	await page.locator("button").click();
	await page.waitForTimeout(600);
	const recorded = await page.evaluate(() => {
		window.checkoutRecorder.stop();
		const root = document.createElement("div");
		document.body.replaceChildren(root);
		const events = window.checkoutEvents;
		window.checkoutPlayer = window.replayApp.createPlayer({ root, events });
		const pictures = events.filter((event) =>
			JSON.stringify(event).includes("rr_dataURL")
		);
		// Firefox on a machine without a graphics card has no WebGL.
		const drawsScene = !!document.createElement("canvas").getContext("webgl");
		return {
			drawsScene,
			early:
				(pictures[drawsScene ? 2 : 0]?.timestamp ?? 0) -
				(events[0]?.timestamp ?? 0),
			largest: Math.max(
				...pictures.map((event) => JSON.stringify(event).length)
			),
		};
	});
	const frame = page.frameLocator("iframe");
	const shown = async (id: string) => {
		const shot = await frame.locator(`#${id}`).screenshot();
		return await page.evaluate(
			async (source) => {
				const image = new Image();
				image.src = source;
				await image.decode();
				const context = document.createElement("canvas").getContext("2d");
				context?.drawImage(image, 0, 0);
				const pixel = context?.getImageData(70, 20, 1, 1).data;
				return (
					pixel && [...pixel].map((value) => Math.round(value / 255)).join("")
				);
			},
			`data:image/png;base64,${shot.toString("base64")}`
		);
	};
	const seek = (at?: number) =>
		page.evaluate((to) => {
			window.checkoutPlayer.seek(to ?? window.checkoutPlayer.duration);
		}, at);
	const empty = "1111";
	const scene = recorded.drawsScene ? "0101" : empty;
	await seek(recorded.early);
	await expect.poll(() => shown("drawing")).toBe("1001");
	await expect.poll(() => shown("scene")).toBe(scene);
	await seek();
	await expect.poll(() => shown("drawing")).toBe("0011");
	expect(await shown("scene")).toBe(scene);
	expect(await shown("opaque")).toBe(scene);
	expect(await shown("foreign")).toBe(empty);
	expect(await shown("masked")).toBe(empty);
	expect(await frame.locator("#drawing").boundingBox()).toMatchObject({
		width: 90,
		height: 45,
	});
	expect(recorded.largest).toBeLessThan(5000);
});

test("an image that isn't recorded leaves a clear space", async ({ page }) => {
	await loadApp(page);
	const image = await page.evaluate(async () => {
		document.body.insertAdjacentHTML(
			"beforeend",
			'<img id="code" width="40" height="30" src="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27/%3E">'
		);
		const events: ReplayEvent[] = [];
		window.replayApp.record({ emit: (event) => events.push(event) }).stop();
		const root = document.createElement("div");
		document.body.replaceChildren(root);
		window.replayApp.createPlayer({ root, events }).seek(0);
		const shown = root
			.querySelector("iframe")
			?.contentDocument?.querySelector<HTMLImageElement>("#code");
		await shown?.decode();
		return {
			size: [shown?.offsetWidth, shown?.offsetHeight],
			width: shown?.naturalWidth,
			recorded: JSON.stringify(events).includes("data:image/svg"),
		};
	});
	expect(image).toEqual({ size: [40, 30], width: 1, recorded: false });
});

test("a click leaves no keyboard focus ring", async ({ page }) => {
	await loadApp(page);
	await page.evaluate(() => {
		window.checkoutEvents = [];
		window.checkoutRecorder = window.replayApp.record({
			emit: (event) => window.checkoutEvents.push(event),
		});
	});
	await page.locator("button").click();
	await page.waitForTimeout(100);
	const rings = await page.evaluate(() => {
		window.checkoutRecorder.stop();
		const root = document.createElement("div");
		document.body.append(root);
		const events = window.checkoutEvents;
		const play = (shown: ReplayEvent[]) => {
			const player = window.replayApp.createPlayer({ root, events: shown });
			player.seek(player.duration);
			const button = root
				.querySelector("iframe")
				?.contentDocument?.querySelector("button");
			const ring = [
				button?.matches(":focus"),
				button?.matches(":focus-visible"),
			];
			player.destroy();
			return ring;
		};
		const tabbed = events.filter(
			(event) =>
				event.type !== 3 || event.data.source !== 2 || event.data.type === 5
		);
		return {
			clicked: play(events),
			tabbed: play(tabbed),
			live: document.querySelector("button")?.matches(":focus-visible"),
		};
	});
	expect(rings.clicked).toEqual([rings.tabbed[0], rings.live]);
	expect(rings.tabbed[1]).toBe(rings.tabbed[0]);
});

test("rewinding through idle time preserves the page until an edit is crossed", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.recordDOM({
			emit: (e) => events.push(e),
		});
		const label = document.querySelector("p");
		if (!label) {
			throw new Error("Missing status");
		}
		label.textContent = "Shipped";
		recorder.stop();
		for (const event of events) {
			event.timestamp = event.type === 3 ? 2000 : 0;
		}
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
			skipInactive: true,
		});
		player.append([
			{
				type: 3,
				timestamp: 30_000,
				data: { source: 4, width: 480, height: 640 },
			},
		]);
		const status = () =>
			document.querySelector("iframe")?.contentDocument?.querySelector("p");
		player.seek(9000);
		const shipped = status();
		player.seek(3000);
		player.seek(2000);
		const same = shipped === status();
		const current = status()?.textContent;
		player.seek(1999);
		const previous = status()?.textContent;
		player.seek(player.duration);
		const width = document.querySelector("iframe")?.width;
		player.destroy();
		return { same, current, previous, width };
	});
	expect(result).toEqual({
		same: true,
		current: "Shipped",
		previous: "Pending",
		width: "480",
	});
});

test("scrubbing pointer batches keeps both panes in place when hover changes row height", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const events: ReplayEvent[] = [];
		const pane = `<section><header></header>${"<div>Row</div>".repeat(30)}</section>`;
		document.body.innerHTML =
			"<style>section{height:80px;overflow:auto}div,header{height:20px}section:hover header{height:40px}</style>" +
			pane.repeat(2);
		const recorder = window.replayApp.record({
			emit: (event) => events.push({ ...event, timestamp: 0 }),
		});
		for (const pane of document.querySelectorAll("section")) {
			pane.dispatchEvent(new Event("scroll"));
		}
		recorder.stop();
		const [first, second] = events.flatMap((event) =>
			event.type === 3 && event.data.source === 3 ? [event.data.id] : []
		);
		if (!first || !second) {
			throw new Error("Missing scroll targets");
		}
		const scroll = (timestamp: number, id: number, y: number): ReplayEvent => ({
			type: 3,
			timestamp,
			data: { source: 3, id, x: 0, y },
		});
		events.push(
			scroll(100, first, 120),
			scroll(150, second, 180),
			scroll(200, first, 240),
			scroll(250, second, 360),
			{
				type: 3,
				timestamp: 350,
				data: {
					source: 1,
					positions: [
						{ id: first, x: 10, y: 30, timeOffset: -300 },
						{ id: second, x: 80, y: 130, timeOffset: -200 },
						{ id: first, x: 160, y: 40, timeOffset: -100 },
						{ id: second, x: 60, y: 130, timeOffset: 0 },
					],
				},
			}
		);
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
		});
		const frame = document.querySelector("iframe");
		const cursor = frame?.nextElementSibling;
		const doc = frame?.contentDocument;
		if (!frame || !cursor || !doc) {
			throw new Error("Missing replay frame");
		}
		const original = player.getNode(first);
		const samples = [350, 250, 150, 125, 200, 50, 350, 0].map((at) => {
			player.seek(at);
			const rect = cursor.getBoundingClientRect();
			const x = cursor.hasAttribute("hidden")
				? null
				: rect.x + rect.width / 2 - frame.getBoundingClientRect().x;
			const panes = Array.from(doc.querySelectorAll("section"), (node) => [
				node.scrollTop,
				node.hasAttribute("data-rr-hover"),
			]);
			return { x, panes, reused: original === player.getNode(first) };
		});
		player.destroy();
		return samples;
	});
	expect(result.map(({ x, panes }) => [x, ...panes])).toEqual([
		[60, [240, false], [360, true]],
		[160, [240, true], [360, false]],
		[80, [180, false], [180, true]],
		[62.5, [150, true], [150, false]],
		[120, [240, false], [270, true]],
		[10, [60, true], [60, false]],
		[60, [240, false], [360, true]],
		[null, [0, false], [0, false]],
	]);
	expect(result.slice(0, -1).every(({ reused }) => reused)).toBe(true);
});

test("hover can collapse and reopen panes with initial and recorded scroll offsets", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		document.body.innerHTML =
			"<style>section{height:60px;overflow:auto}section div{height:500px}button:hover~section div{display:none}</style>" +
			"<aside>View</aside><button>Collapse</button><section><div></div></section><section><div></div></section>";
		const [first, second] = document.querySelectorAll("section");
		if (!first || !second) {
			throw new Error("Missing panes");
		}
		first.scrollTop = 120;
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push({ ...event, timestamp: 0 }),
		});
		second.scrollTop = 150;
		second.dispatchEvent(new Event("scroll"));
		for (const target of document.querySelectorAll("aside,button")) {
			target.dispatchEvent(new Event("scroll"));
		}
		recorder.stop();
		const [, view, collapse] = events.flatMap((event) =>
			event.type === 3 && event.data.source === 3 ? [event.data.id] : []
		);
		if (!view || !collapse) {
			throw new Error("Missing hover targets");
		}
		events.push({
			type: 3,
			timestamp: 1500,
			data: {
				source: 1,
				positions: [
					{ id: view, x: 10, y: 10, timeOffset: -1000 },
					{ id: collapse, x: 10, y: 30, timeOffset: -500 },
					{ id: view, x: 10, y: 10, timeOffset: 0 },
				],
			},
		});
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
		});
		const doc = document.querySelector("iframe")?.contentDocument;
		const offsets = [500, 1000, 500, 1000, 1500].map((time) => {
			player.seek(time);
			return Array.from(
				doc?.querySelectorAll("section") ?? [],
				(el) => el.scrollTop
			);
		});
		player.destroy();
		return offsets;
	});
	expect(result).toEqual([
		[120, 150],
		[0, 0],
		[120, 150],
		[0, 0],
		[120, 150],
	]);
});

test("snapshots preserve form masking, shadow text and independent style changes", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const main = document.querySelector("main");
		if (!main) {
			throw new Error("Missing checkout");
		}
		main.innerHTML =
			'<textarea>private-note</textarea><select><option>Small</option><option selected>Large</option></select><video></video><div style="color:red;--old:1"></div><div style="padding:3px"></div><article __proto__="card" constructor="item">Subtotal</article><iframe></iframe>';
		const [a, b] = main.querySelectorAll("div");
		const shadow = main
			.querySelector("article")
			?.attachShadow({ mode: "open" });
		if (!a || !b || !shadow) {
			throw new Error("Missing widgets");
		}
		shadow.innerHTML =
			"<slot></slot><span>In stock</span><span contenteditable>private-name</span>";
		b.setAttribute(
			"style",
			String.raw`--icon: u\72 l("/icon\"mark?private-token");padding:3px`
		);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		if (!JSON.stringify(events).includes("/icon%22mark")) {
			throw new Error("Missing escaped image path");
		}
		a.style.cssText = "color: blue !important; --new: 2";
		b.style.cssText = "padding: 3px; --image: url(/item.png?private-code)";
		recorder.stop();
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
		});
		player.seek(player.duration);
		const doc = document.body.querySelector<HTMLIFrameElement>(
			":scope > div:last-child > iframe"
		)?.contentDocument;
		const [first, second] =
			doc?.querySelectorAll<HTMLDivElement>("main div") ?? [];
		if (!(first && second)) {
			throw new Error("Missing replayed widgets");
		}
		const snapshot = {
			light: doc?.querySelector("article")?.textContent,
			prototype: doc?.querySelector("article")?.getAttribute("__proto__"),
			constructorName: doc
				?.querySelector("article")
				?.getAttribute("constructor"),
			textarea: doc?.querySelector("textarea")?.value,
			choice: doc?.querySelector("select")?.selectedIndex,
			muted: doc?.querySelector("video")?.muted,
			shadow: doc?.querySelector("article")?.shadowRoot?.textContent,
			color: first.style.color,
			priority: first.style.getPropertyPriority("color"),
			old: first.style.getPropertyValue("--old"),
			added: first.style.getPropertyValue("--new").trim(),
			padding: second.style.padding,
			image: second.style.getPropertyValue("--image"),
			blocked: events.filter(
				(e) => e.type === 3 && e.data.source === 0 && e.data.isAttachIframe
			).length,
			leaked: JSON.stringify(events).includes("private-"),
		};
		player.destroy();
		return snapshot;
	});
	expect(result).toEqual({
		light: "Subtotal",
		prototype: "card",
		constructorName: "item",
		textarea: "********",
		choice: -1,
		muted: true,
		shadow: "In stock********",
		color: "blue",
		priority: "important",
		old: "",
		added: "2",
		padding: "3px",
		image: expect.stringContaining("item.png"),
		blocked: 0,
		leaked: false,
	});
});

test("rr-mask protects public text through edits, shadow roots and class changes", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const host = document.createElement("div");
		host.className = "item\trr-mask";
		host.innerHTML =
			'<b data-replay-unmask>private-name</b><meter value="675823" max="900000"></meter>';
		document.querySelector("main")?.append(host);
		const root = host.attachShadow({ mode: "open" });
		root.innerHTML = "<span data-replay-unmask>private-code</span>";
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			maskText: false,
			emit: (e) => events.push(e),
		});
		root.textContent = "private-edit";
		host.querySelector("meter")?.setAttribute("value", "783416");
		host.classList.add("busy");
		await Promise.resolve();
		host.classList.remove("rr-mask");
		root.textContent = "Published";
		host.textContent = "Public";
		await Promise.resolve();
		host.className = "rr-mask";
		root.textContent = "private-final";
		recorder.stop();
		return {
			file: JSON.stringify(events),
			snapshots: events.filter((e) => e.type === 2).length,
		};
	});
	expect(result.file).not.toMatch(/private-|675823|783416/);
	expect(result.file).toContain("Published");
	expect(result.file).toContain("*************");
	expect(result.snapshots).toBe(3);
});

test("text edits keep whitespace and public changes, skipping identical masks", async ({
	page,
}) => {
	await loadApp(page);
	const events = await page.evaluate(async () => {
		const price = document.createTextNode("111");
		const label = document.createTextNode("one");
		const code = document.createTextNode("abc");
		const article = document.createElement("article");
		const privateArea = document.createElement("span");
		article.setAttribute("data-replay-unmask", "");
		privateArea.className = "rr-mask";
		privateArea.append(code);
		article.append(label, privateArea);
		document.body.replaceChildren(price, article);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		price.nodeValue = "longer";
		price.nodeValue = "222";
		code.nodeValue = "xyz";
		await Promise.resolve();
		price.nodeValue = "3 3";
		label.nodeValue = "two";
		code.nodeValue = "abcd";
		await Promise.resolve();
		price.nodeValue = "4 4";
		label.nodeValue = "one";
		label.nodeValue = "two";
		recorder.stop();
		return events;
	});
	const batches = events.flatMap((e) =>
		e.type === EventType.IncrementalSnapshot &&
		e.data.source === IncrementalSource.Mutation
			? [e.data.texts.map(({ value }) => value)]
			: []
	);
	expect(batches).toEqual([["* *", "two", "****"]]);
});

test("replacing a label keeps only visible text edits and follows moved text", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		document.body.innerHTML =
			'<main data-replay-unmask><b>Paid</b><i class="rr-mask">secret</i><em></em></main>';
		const label = document.querySelector("b");
		const hidden = document.querySelector("i");
		const other = document.querySelector("em");
		if (!label || !hidden || !other) {
			throw new Error("Missing labels");
		}
		let timestamp = 0;
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push({ ...event, timestamp }),
		});
		timestamp++;
		label.textContent = "Paid";
		hidden.textContent = "hidden";
		await Promise.resolve();
		timestamp++;
		label.textContent = "Sent";
		hidden.textContent = "new code";
		await Promise.resolve();
		timestamp++;
		const sent = label.firstChild;
		if (!sent || !hidden.firstChild) {
			throw new Error("Missing text nodes");
		}
		hidden.firstChild.nodeValue = "temporary";
		hidden.replaceChildren("new name");
		label.replaceChildren("Done");
		other.append(sent);
		await Promise.resolve();
		timestamp++;
		sent.nodeValue = "Delivered";
		hidden.replaceChildren("private");
		const replaced = document.createTextNode("Closed");
		label.replaceChildren(replaced);
		replaced.remove();
		label.append(replaced);
		recorder.stop();
		const app = window.replayApp;
		const player = app.createPlayer({
			root: document.body,
			events: app.decodeReplay(app.encodeReplay(events)),
		});
		const states = [0, 2, 3, 4, 2].map((at) => {
			player.seek(at);
			return document.querySelector("iframe")?.contentDocument?.body
				.textContent;
		});
		player.destroy();
		const edits = [...app.extractTimeline(events)].flatMap((event) =>
			event.kind === "changes"
				? [[event.offsetMs, event.added, event.removed, event.text]]
				: []
		);
		return { states, edits, json: JSON.stringify(events) };
	});
	expect(result.states).toEqual([
		"Paid******",
		"Sent*** ****",
		"Done*** ****Sent",
		"Closed*******Delivered",
		"Sent*** ****",
	]);
	expect(result.json).not.toMatch(
		/secret|hidden|new code|new name|temporary|private/
	);
	expect(result.edits).toEqual([
		[2, 0, 0, 2],
		[3, 2, 1, 0],
		[4, 1, 1, 2],
	]);
});

test("display masking covers snapshots, inserted elements and attribute changes", async ({
	page,
}) => {
	await loadApp(page);
	const events = await page.evaluate(() => {
		document.body.innerHTML =
			'<meter value="675823"></meter><svg><use href="#empty"></use></svg>';
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			maskDisplayValues: true,
			maskText: false,
			emit: (event) => events.push(event),
		});
		document.querySelector("meter")?.setAttribute("value", "783416");
		document.querySelector("use")?.setAttribute("href", "#private-icon");
		document.body.insertAdjacentHTML(
			"beforeend",
			'<li value="876543">New</li>'
		);
		recorder.stop();
		return events;
	});
	const data = JSON.stringify(events.map((event) => event.data));
	expect(data).not.toMatch(/675823|783416|876543|private-icon/);
	expect(data.match(/"value":"\*{6}"/g)).toHaveLength(3);
	expect(data).toContain("#empty");
	expect(data).toContain("New");
});

test("preload candidates, unfinished CSS URLs and both SVG links respect capture privacy", async ({
	page,
}) => {
	await loadApp(page);
	const events = await page.evaluate(async () => {
		const log: ReplayEvent[] = [];
		const link = document.createElement("link");
		link.rel = "preload";
		link.as = "image";
		link.setAttribute("imagesrcset", "/accounts/737/photo?private-secret 1x");
		document.head.append(link);
		const box = document.body.appendChild(document.createElement("div"));
		box.hidden = true;
		box.setAttribute(
			"style",
			"background:url(/accounts/737/photo?private-secret"
		);
		const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
		const xlink = "http://www.w3.org/1999/xlink";
		use.setAttributeNS(xlink, "xlink:href", "#public-icon");
		document.body.append(use);
		const rec = window.replayApp.record({
			maskDisplayValues: true,
			maskPath: (path) => path.replace("737", "*"),
			emit: (e) => log.push(e),
		});
		link.setAttribute("imagesrcset", "/accounts/737/banner?private-secret 2x");
		box.setAttribute(
			"style",
			'background:url("/accounts/737/cover?private-secret'
		);
		use.setAttributeNS(xlink, "xlink:href", "#private-frag");
		await Promise.resolve();
		const icon = box.appendChild(document.createElement("i"));
		icon.setAttribute(
			"style",
			"mask-image:url('/accounts/737/icon?private-secret"
		);
		rec.stop();
		return log;
	});
	const file = encodeRecount({ kind: "replay", events });
	expect(parseRecount(file)).toEqual({ kind: "replay", events });
	expect(file).not.toMatch(
		/private-secret|private-frag|imagesrcset|accounts\/737/
	);
	expect(file).toContain("#public-icon");
	expect(file).toContain("accounts/*/photo");
	expect(file).toContain("accounts/*/icon");
});

test("a malformed CSS string cannot hide the next rule's image URL from masking", async ({
	page,
}) => {
	await loadApp(page);
	const { image, events } = await page.evaluate(() => {
		const tile = document.body.appendChild(document.createElement("article"));
		tile.hidden = true;
		const sheet = document.head.appendChild(document.createElement("style"));
		sheet.textContent =
			'.a{content:"unfinished\n}article{background-image:url(/accounts/737/photo?private-secret)}';
		const image = getComputedStyle(tile).backgroundImage;
		const events: ReplayEvent[] = [];
		window.replayApp
			.record({
				maskPath: (path) => path.replace("737", "*"),
				emit: (event) => events.push(event),
			})
			.stop();
		return { image, events };
	});
	expect(image).toContain("/accounts/737/photo?private-secret");
	const file = encodeRecount({ kind: "replay", events });
	expect(file).toContain("/accounts/*/photo");
	expect(file).not.toMatch(/private-secret|accounts\/737/);
});

test("a second edit after blur survives an identical mask without duplicating change events", async ({
	page,
}) => {
	await loadApp(page);
	await page.evaluate(() => {
		window.checkoutEvents = [];
		window.checkoutRecorder = window.replayApp.record({
			emit: (event) => window.checkoutEvents.push(event),
		});
	});
	const field = page.getByLabel("Address");
	for (const value of ["first", "other"]) {
		await field.fill(value);
		await field.blur();
	}
	const captured = await page.evaluate(() => {
		window.checkoutRecorder.stop();
		return window.checkoutEvents;
	});
	const inputs = captured.flatMap((e) =>
		e.type === EventType.IncrementalSnapshot &&
		e.data.source === IncrementalSource.Input
			? [e.data.text]
			: []
	);
	expect(inputs).toEqual(["********", "********"]);
});

test("change-only input records each finished edit on change and when hidden", async ({
	page,
}) => {
	await loadApp(page);
	await page.evaluate(() => {
		document.body.dataset.replayLabel = "checkout";
		document.addEventListener("input", () => {
			document.body.dataset.replayLabel = "checkout";
		});
		window.checkoutEvents = [];
		window.checkoutRecorder = window.replayApp.record({
			recordInputs: "change",
			emit: (event) => window.checkoutEvents.push(event),
		});
	});
	const field = page.getByLabel("Address");
	await field.pressSequentially("road");
	await field.blur();
	await field.pressSequentially("way");
	const events = await page.evaluate(() => {
		Object.defineProperty(document, "visibilityState", { value: "hidden" });
		document.dispatchEvent(new Event("visibilitychange"));
		window.checkoutRecorder.stop();
		return window.checkoutEvents;
	});
	expect(
		events.flatMap((event) =>
			event.type === EventType.IncrementalSnapshot &&
			event.data.source === IncrementalSource.Input
				? [event.data.text]
				: []
		)
	).toEqual(["********", "********"]);
	expect(JSON.stringify(events)).not.toContain("road");
});

for (const mode of [true, "change"] as const) {
	test(`controlled fields keep the source of each edit with recordInputs=${mode}`, async ({
		page,
	}) => {
		await loadApp(page);
		await page.evaluate((recordInputs) => {
			document.body.innerHTML =
				'<input data-replay-label="code"><article></article>';
			const code = document.querySelector("input");
			const message = document
				.querySelector("article")
				?.attachShadow({ mode: "open" })
				.appendChild(document.createElement("input"));
			if (!code || !message) {
				throw new Error("Missing fields");
			}
			code.oninput = () => {
				code.value = code.value.toUpperCase();
				code.dispatchEvent(new Event("change", { bubbles: true }));
			};
			message.dataset.replayLabel = "message";
			message.oninput = (event) => {
				event.stopPropagation();
				message.value = message.value.split("").join("-");
			};
			message.onkeydown = (event) => {
				if (event.key === "Enter") {
					message.remove();
				}
			};
			window.checkoutEvents = [];
			window.checkoutRecorder = window.replayApp.record({
				recordInputs,
				emit: (e) => window.checkoutEvents.push(e),
			});
		}, mode);
		const input = page.locator("input").first();
		await input.pressSequentially("abc");
		const beforeBlur = await page.evaluate(
			() =>
				window.checkoutEvents.filter((e) => e.type === 3 && e.data.source === 5)
					.length
		);
		await input.blur();
		await input.evaluate((field) => {
			if (field instanceof HTMLInputElement) {
				field.value = "xyz";
			}
		});
		const message = page.locator("input").last();
		await message.pressSequentially("hi");
		await message.press("Enter");
		const events = await page.evaluate(() => {
			window.checkoutRecorder.stop();
			return window.checkoutEvents;
		});
		const edits = [...extractTimeline(events)].flatMap((e) =>
			e.kind === "input" ? [[e.target?.label, e.userTriggered]] : []
		);
		const raw = events.flatMap((e) =>
			e.type === 3 && e.data.source === 5 ? [e.data.text] : []
		);
		expect({ beforeBlur, edits, raw }).toEqual({
			beforeBlur: mode === true ? 1 : 0,
			edits: [
				["code", true],
				["code", false],
				["message", true],
			],
			raw: ["********", "********", "********"],
		});
	});
}

test("change-only capture registers a new checkbox before its synchronous change", async ({
	page,
}) => {
	await loadApp(page);
	const events = await page.evaluate(() => {
		const log: ReplayEvent[] = [];
		const rec = window.replayApp.record({
			recordPointer: false,
			recordInputs: "change",
			emit: (e) => log.push(e),
		});
		const field = document.createElement("input");
		field.type = "checkbox";
		field.dataset.replayLabel = "save";
		document.body.append(field);
		field.click();
		rec.stop();
		return log;
	});
	expect(
		[...extractTimeline(events)].filter((e) => e.kind === "input")
	).toMatchObject([
		{ target: { label: "save" }, checked: true, userTriggered: true },
	]);
});

test("a change-only edit keeps its original context unless the field becomes private", async ({
	page,
}) => {
	await loadApp(page);
	for (const scenario of [
		"refresh",
		"shadow",
		"relabel",
		"block",
		"handler",
	] as const) {
		await page.evaluate((action) => {
			document.body.innerHTML =
				'<article data-replay-label="north"><div></div></article><article data-replay-label="south"></article><aside></aside>';
			const host = document.querySelector("div");
			if (!host) {
				throw new Error("Missing host");
			}
			const root =
				action === "shadow" ? host.attachShadow({ mode: "open" }) : host;
			root.innerHTML = '<input data-replay-label="name">';
			if (action === "handler") {
				document.addEventListener(
					"input",
					() => {
						document
							.querySelector("aside")
							?.setAttribute("data-replay-block", "");
					},
					{ capture: true, once: true }
				);
			}
			window.checkoutEvents = [];
			window.checkoutRecorder = window.replayApp.record({
				recordInputs: "change",
				emit: (event) => window.checkoutEvents.push(event),
			});
		}, scenario);
		await page.locator("input").fill("secret");
		const events = await page.evaluate(async (action) => {
			const [north, south] = document.querySelectorAll("article");
			if (!north || !south) {
				throw new Error("Missing panels");
			}
			const host = north.querySelector("div");
			if (!host) {
				throw new Error("Missing host");
			}
			if (action === "refresh") {
				document.querySelector("aside")?.setAttribute("data-replay-block", "");
				south.append(...host.childNodes);
			} else if (action === "relabel") {
				north.dataset.replayLabel = "east";
			} else if (action !== "handler") {
				if (action === "block") {
					host.className = "rr-block";
				}
				south.append(host);
			}
			await Promise.resolve();
			window.checkoutRecorder.stop();
			return window.checkoutEvents;
		}, scenario);
		expect(JSON.stringify(events)).not.toContain("secret");
		const trace = [...extractTimeline(events, { includeContext: true })];
		expect(
			trace.flatMap((e) =>
				e.kind === "input" && e.userTriggered ? [e.target?.context] : []
			),
			scenario
		).toEqual(scenario === "block" ? [] : ["north"]);
		if (scenario === "refresh" || scenario === "handler") {
			expect(
				trace.flatMap((e) =>
					e.kind === "snapshot" || e.kind === "input" ? [e.kind] : []
				)
			).toEqual(["snapshot", "input", "snapshot"]);
		}
	}
});

test("an input handler can transfer a masked edit to a recorded frame without changing its source", async ({
	page,
}) => {
	await loadApp(page);
	await page.evaluate(() => {
		for (const name of ["blur", "change"]) {
			window.addEventListener(
				name,
				(event) => event.stopImmediatePropagation(),
				true
			);
		}
	});
	for (const mode of [
		"live",
		"change",
		"blocked",
		"unrecorded",
		"opt-out",
	] as const) {
		await page.evaluate((action) => {
			document.body.innerHTML =
				'<article data-replay-label="billing"><input data-replay-label="code"></article><iframe></iframe>';
			const field = document.querySelector("input");
			const frame = document.querySelector("iframe");
			const destination = frame?.contentDocument?.body;
			if (!field || !frame || !destination) {
				throw new Error("Missing checkout frame");
			}
			frame.toggleAttribute("data-replay-block", action === "blocked");
			destination.dataset.replayLabel = "shipping";
			let active = true;
			field.oninput = (event) => {
				if (action === "change") {
					event.stopPropagation();
				}
				active = action !== "opt-out";
				destination.append(field);
			};
			window.checkoutEvents = [];
			window.checkoutRecorder = window.replayApp.record({
				recordInputs: action === "change" ? "change" : true,
				recordIframes: action !== "unrecorded",
				active: () => active,
				emit: (e) => window.checkoutEvents.push(e),
			});
		}, mode);
		await page.locator("input").focus();
		await page.keyboard.insertText("secret");
		expect(
			await page.frameLocator("iframe").locator("input").inputValue()
		).toBe("secret");
		const events = await page.evaluate(() => {
			window.checkoutRecorder.stop();
			return window.checkoutEvents;
		});
		expect(JSON.stringify(events)).not.toContain("secret");
		const trace = [...extractTimeline(events, { includeContext: true })];
		const edits = trace.flatMap((event) =>
			event.kind === "input"
				? [[event.target?.label, event.target?.context, event.userTriggered]]
				: []
		);
		expect(edits, mode).toEqual(
			mode === "live" || mode === "change" ? [["code", "billing", true]] : []
		);
	}
});

test("numeric displays and SVG references update without exposing form values or link fragments", async ({
	page,
}) => {
	await loadApp(page);
	const results = await page.evaluate(() =>
		[true, false].map((recordInputs) => {
			document.body.innerHTML =
				'<progress value="0.25"></progress><meter value="0.1"></meter><ol><li value="4"></li></ol><input value="813739"><svg><use href="#empty"></use></svg><a href="#private-start">Go</a>';
			const events: ReplayEvent[] = [];
			const { record, createPlayer, encodeReplay, decodeReplay } =
				window.replayApp;
			const recorder = record({ recordInputs, emit: (e) => events.push(e) });
			document.querySelector("progress")?.setAttribute("value", "0.75");
			document.querySelector("meter")?.setAttribute("value", "0.4");
			document.querySelector("li")?.setAttribute("value", "7");
			document.querySelector("use")?.setAttribute("href", "#full");
			document.querySelector("input")?.setAttribute("value", "921374");
			document.querySelector("a")?.setAttribute("href", "#private-end");
			recorder.stop();
			for (const e of events) {
				e.timestamp = e.type === 3 ? 100 : 0;
			}
			const file = encodeReplay(events);
			const player = createPlayer({
				root: document.body,
				events: decodeReplay(file),
			});
			const doc = document.querySelector("iframe")?.contentDocument;
			const read = () => [
				doc?.querySelector("progress")?.value,
				doc?.querySelector("meter")?.value,
				doc?.querySelector("li")?.value,
				doc?.querySelector("use")?.getAttribute("href"),
			];
			const initial = read();
			player.seek(100);
			const last = read();
			player.destroy();
			return { initial, last, leak: /813739|921374|private-/.test(file) };
		})
	);
	for (const result of results) {
		expect(result).toEqual({
			initial: [0.25, 0.1, 4, "#empty"],
			last: [0.75, 0.4, 7, "#full"],
			leak: false,
		});
	}
});

test("private text wins over public labels during capture, edits and replay", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		document.body.innerHTML =
			'<main data-replay-unmask><svg><title>secret</title></svg><div contenteditable><b data-replay-unmask>secret</b></div><span contenteditable="false">Available</span></main><p>🍒\u00A0abc</p>';
		const field = document.querySelector("b");
		if (!field?.firstChild) {
			throw new Error("Missing editable text");
		}
		const events: ReplayEvent[] = [];
		const { record, createPlayer, encodeReplay, decodeReplay } =
			window.replayApp;
		const recorder = record({ emit: (event) => events.push(event) });
		field.firstChild.nodeValue = "secret42";
		recorder.stop();
		const file = encodeReplay(events);
		const player = createPlayer({
			root: document.body,
			events: decodeReplay(file),
		});
		player.seek(player.duration);
		const doc = document.querySelector("iframe")?.contentDocument;
		const state = {
			leaked: file.includes("secret"),
			title: doc?.querySelector("title")?.textContent,
			field: doc?.querySelector("b")?.textContent,
			label: doc?.querySelector("span")?.textContent,
			text: doc?.querySelector("p")?.textContent,
		};
		player.destroy();
		return state;
	});
	expect(result).toEqual({
		leaked: false,
		title: "******",
		field: "********",
		label: "Available",
		text: "**\u00A0***",
	});
});

test("media snapshots remember current controls only when enabled", async ({
	page,
}) => {
	await loadApp(page);
	const states = await page.evaluate(() => {
		const audio = document.createElement("audio");
		document.body.append(audio);
		audio.currentTime = 8;
		audio.playbackRate = 1.5;
		audio.volume = 0.5;
		return [true, false].map((recordMedia) => {
			const events: ReplayEvent[] = [];
			window.replayApp
				.record({ recordMedia, emit: (e) => events.push(e) })
				.stop();
			const player = window.replayApp.createPlayer({
				root: document.body,
				events,
			});
			const copy = document
				.querySelector("iframe")
				?.contentDocument?.querySelector("audio");
			const result = [
				copy?.currentTime,
				copy?.playbackRate,
				copy?.volume,
				copy?.muted,
			];
			player.destroy();
			return result;
		});
	});
	expect(states).toEqual([
		[8, 1.5, 0.5, true],
		[0, 1, 1, true],
	]);
});

test("invalid imported media settings do not swallow later content", async ({
	page,
}) => {
	await loadApp(page);
	const state = await page.evaluate(() => {
		const audio = document.createElement("audio");
		document.body.prepend(audio);
		const events: ReplayEvent[] = [];
		window.replayApp.recordDOM({ emit: (e) => events.push(e) }).stop();
		const initial = events.find((e) => e.type === 2);
		function corruptMedia(node: SerializedNode) {
			if (node.type === 2 && node.tagName === "audio") {
				node.attributes = { rr_mediaVolume: 2, rr_mediaPlaybackRate: 999 };
			}
			if ("childNodes" in node) {
				node.childNodes.forEach(corruptMedia);
			}
		}
		if (!initial) {
			throw new Error("Missing recording");
		}
		corruptMedia(initial.data.node);
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
		});
		const doc = document.querySelector("iframe")?.contentDocument;
		const result = [
			doc?.querySelector("audio")?.volume,
			doc?.querySelector("p")?.textContent,
		];
		player.destroy();
		return result;
	});
	expect(state).toEqual([1, "Pending"]);
});

test("field names cannot hide a form's attributes during capture", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const form = document.createElement("form");
		form.className = "pending";
		form.innerHTML =
			'<input name="getAttribute" value="private-road"><input name="getAttributeNames"><input name="hasAttributes">';
		document.body.append(form);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		form.className = "rr-block";
		form.className = "submitted";
		recorder.stop();
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
		});
		player.seek(player.duration);
		const copy = document
			.querySelector("iframe")
			?.contentDocument?.querySelector("form");
		const state = {
			className: copy?.className,
			snapshots: events.filter((e) => e.type === 2).length,
			value: copy?.querySelector("input")?.value,
			leaked: JSON.stringify(events).includes("private-road"),
		};
		player.destroy();
		return state;
	});
	expect(result).toEqual({
		className: "submitted",
		snapshots: 1,
		value: "********",
		leaked: false,
	});
});

test("form field names cannot redirect traversal or hide submits and resets", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const form = document.createElement("form");
		form.dataset.replayLabel = "delivery";
		form.onsubmit = (event) => event.preventDefault();
		const field = form.appendChild(document.createElement("input"));
		field.defaultValue = "X";
		for (const name of [
			"nodeType",
			"localName",
			"namespaceURI",
			"isConnected",
			"parentNode",
			"firstChild",
			"nextSibling",
			"shadowRoot",
			"parentElement",
			"assignedSlot",
			"append",
			"setAttribute",
			"removeAttribute",
		]) {
			form.appendChild(document.createElement("input")).name = name;
		}
		form.hidden = true;
		document.body.append(form, document.createElement("footer"));
		const events: ReplayEvent[] = [];
		const actions: string[] = [];
		const headless = window.replayApp.recordHeadless({
			emit(event) {
				if (event.kind === "submit" || event.kind === "reset") {
					actions.push(
						[event.kind, event.target?.tag, event.target?.label].join("/")
					);
				}
			},
		});
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		form.className = "edited";
		form.hidden = false;
		document.body.append(document.createElement("aside"));
		field.value = "secret";
		form.requestSubmit();
		form.reset();
		field.dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
		field.click();
		headless.stop();
		recorder.stop();
		const detached: ReplayEvent[] = [];
		const wrapper = document.body.appendChild(
			document.createElement("section")
		);
		wrapper.append(form);
		const removal = window.replayApp.recordDOM({
			emit: (e) => detached.push(e),
		});
		form.className = "rr-block";
		wrapper.remove();
		removal.stop();
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
		});
		player.seek(player.duration);
		const doc = document.querySelector("iframe")?.contentDocument;
		const state = {
			actions,
			removes: detached.flatMap((e) =>
				e.type === 3 && e.data.source === 0 ? e.data.removes : []
			).length,
			fields: doc?.querySelectorAll("form input").length,
			value: doc?.querySelector<HTMLInputElement>("form input")?.value,
			order: !!doc?.querySelector("form.edited:not([hidden]) + footer + aside"),
			hover: !!doc?.querySelector(
				"body[data-rr-hover] form[data-rr-hover] input[data-rr-hover]"
			),
			leaked: JSON.stringify(events).includes("secret"),
		};
		player.destroy();
		return state;
	});
	expect(result).toEqual({
		actions: ["submit/form/delivery", "reset/form/delivery"],
		fields: 14,
		removes: 1,
		value: "********",
		order: true,
		hover: true,
		leaked: false,
	});
});

test("forms keep layout and scroll positions when fields share DOM property names", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		document.body.innerHTML = `
			<form style="width:120px;height:48px;overflow:auto">
				<div style="width:360px;height:240px"></div>
				<input name="style"><input name="ownerDocument">
				<input name="scrollTop"><input name="scrollLeft"><input name="scrollTo">
			</form>
			<form data-replay-block style="height:61px"><input name="getBoundingClientRect"></form>
			<form><button name="remove">Remove</button></form>`;
		const form = document.forms[0];
		const discarded = document.forms[2];
		if (!form || !discarded) {
			throw new Error("Missing form");
		}
		const events: ReplayEvent[] = [];
		Element.prototype.scrollTo.call(form, 6, 12);
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		document.body.removeChild(discarded);
		form.setAttribute("style", "width:120px;height:72px;overflow:auto");
		form.append(document.createElement("button"));
		Element.prototype.scrollTo.call(form, 24, 36);
		form.dispatchEvent(new Event("scroll"));
		recorder.stop();
		const file = window.recountFormat.encodeRecount({ kind: "replay", events });
		const player = window.replayApp.createPlayer({
			root: document.body,
			events: window.replayApp.decodeReplay(file),
		});
		player.seek(player.duration);
		const doc = document.querySelector("iframe")?.contentDocument;
		const copy = doc?.forms[0];
		const blocked = doc?.forms[1];
		const state = {
			forms: doc?.forms.length,
			height: copy?.offsetHeight,
			inserted: !!copy?.querySelector("button"),
			left: copy && Reflect.get(Element.prototype, "scrollLeft", copy),
			top: copy && Reflect.get(Element.prototype, "scrollTop", copy),
			blockedHeight: blocked?.offsetHeight,
			blockedChildren: blocked?.childElementCount,
		};
		player.destroy();
		return state;
	});
	expect(result).toEqual({
		forms: 2,
		height: 72,
		inserted: true,
		left: 24,
		top: 36,
		blockedHeight: 61,
		blockedChildren: 0,
	});
});

test("identical attributes cost no events and removing an inline style removes its attribute", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const field = document.querySelector("p");
		if (!field) {
			throw new Error("Missing checkout");
		}
		field.style.color = "red";
		field.className = "loading";
		field.setAttribute("data-request", "id-123");
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.recordDOM({
			emit: (e) => events.push(e),
		});
		const before = events.length;
		field.className = "finished";
		field.className = "loading";
		field.setAttribute("style", field.style.cssText);
		await Promise.resolve();
		field.setAttribute("onclick", "secret()");
		await Promise.resolve();
		field.setAttribute("data-request", "id-456");
		await Promise.resolve();
		const unchanged = events.length - before;
		field.setAttribute("data-request", "id 789");
		field.removeAttribute("style");
		field.title = "Sent";
		field.setAttribute("__proto__", "present");
		field.className = "loading";
		document.querySelector("section")?.setAttribute("class", "private-section");
		document.querySelector("button")?.setAttribute("class", "ready");
		recorder.stop();
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
		});
		player.seek(player.duration);
		const state = document
			.querySelector("iframe")
			?.contentDocument?.querySelector("p");
		const attrs = [
			state?.hasAttribute("style"),
			state?.className,
			state?.title,
			state?.getAttribute("__proto__"),
			state?.getAttribute("data-request"),
			state?.ownerDocument.querySelector("button")?.className,
		];
		player.destroy();
		return {
			unchanged,
			attrs,
			leaked: JSON.stringify(events).includes("private-section"),
		};
	});
	expect(result).toEqual({
		unchanged: 0,
		attrs: [false, "loading", "****", "present", "** ***", "ready"],
		leaked: false,
	});
});

test("deferred attributes are not read until their turn, then record one merged change", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const box = document.querySelector("p");
		if (!box) {
			throw new Error("Missing checkout");
		}
		box.setAttribute("style", "color: red; width: 1px");
		const reads: string[] = [];
		const read = Element.prototype.getAttribute;
		Element.prototype.getAttribute = function (name: string) {
			if (this === box) {
				reads.push(name);
			}
			return read.call(this, name);
		};
		let defer = true;
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.recordDOM({
			emit: (event) => events.push(event),
			deferAttributes: () => defer,
		});
		reads.length = 0;
		const patches = () =>
			events.flatMap((event) =>
				event.type === 3 && event.data.source === 0
					? event.data.attributes.map(({ attributes }) => attributes)
					: []
			);
		for (let frame = 0; frame < 5; frame++) {
			box.style.width = `${frame}0px`;
			box.style.removeProperty("color");
			box.setAttribute("data-frame", String(frame));
			await Promise.resolve();
		}
		const whileDeferred = { patches: patches().length, reads: reads.length };
		recorder.flushAttributes(false);
		const askedAgain = patches().length;
		box.hidden = true;
		await Promise.resolve();
		const prompt = patches();
		defer = false;
		recorder.flushAttributes(false);
		const merged = patches().at(-1);
		defer = true;
		box.style.width = "7px";
		await Promise.resolve();
		recorder.stop();
		Element.prototype.getAttribute = read;
		return {
			askedAgain,
			last: patches().at(-1),
			merged,
			prompt,
			whileDeferred,
		};
	});
	expect(result).toEqual({
		askedAgain: 0,
		last: { style: { width: "7px" } },
		merged: { "data-frame": "*", style: { color: false, width: "40px" } },
		prompt: [{ hidden: "" }],
		whileDeferred: { patches: 0, reads: 0 },
	});
});

test("an element moved while its attributes wait forgets the look they started from", async ({
	page,
}) => {
	await loadApp(page);
	const last = await page.evaluate(async () => {
		const box = document.querySelector("p");
		if (!box) {
			throw new Error("Missing checkout");
		}
		let defer = true;
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.recordDOM({
			emit: (event) => events.push(event),
			deferAttributes: () => defer,
		});
		box.style.transform = "translateX(9px)";
		await Promise.resolve();
		document.body.append(box);
		await Promise.resolve();
		defer = false;
		box.style.removeProperty("transform");
		await Promise.resolve();
		recorder.stop();
		const event = events.at(-1);
		return event?.type === 3 && event.data.source === 0
			? event.data.attributes[0]?.attributes
			: undefined;
	});
	expect(last).toEqual({ style: { transform: false } });
});

test("an element that turns private while its attributes wait takes a new snapshot at once", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const box = document.querySelector("p");
		if (!box) {
			throw new Error("Missing checkout");
		}
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.recordDOM({
			emit: (event) => events.push(event),
			deferAttributes: () => true,
		});
		box.setAttribute("id", "before-private");
		await Promise.resolve();
		box.className = "rr-block";
		box.setAttribute("id", "secret-id");
		await Promise.resolve();
		recorder.stop();
		return {
			snapshots: events.filter(({ type }) => type === 2).length,
			leaked: JSON.stringify(events).includes("secret-id"),
		};
	});
	expect(result).toEqual({ leaked: false, snapshots: 2 });
});

test("an interaction can trigger a privacy snapshot without being lost or revealing a blocked target", async ({
	page,
}) => {
	await loadApp(page);
	const events = await page.evaluate(async () => {
		const button = document.createElement("button");
		button.dataset.replayLabel = "save";
		const wrapper = document.createElement("aside");
		const inner = wrapper.appendChild(document.createElement("button"));
		inner.dataset.replayLabel = "details";
		document.body.append(button, wrapper);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		wrapper.className = "rr-block";
		button.click();
		inner.click();
		await Promise.resolve();
		wrapper.className = "";
		inner.click();
		recorder.stop();
		return events;
	});
	expect(
		[...extractTimeline(events)].flatMap((e) =>
			e.kind === "click" ? [e.target?.label] : []
		)
	).toEqual(["save", "details"]);
});

test("class churn only replaces the snapshot when blocking actually changes", async ({
	page,
}) => {
	await loadApp(page);
	const snapshots = await page.evaluate(async () => {
		const product = document.querySelector("p");
		if (!product) {
			throw new Error("Missing product");
		}
		const frames: string[] = [];
		const recorder = window.replayApp.record({
			emit(event) {
				if (event.type === 2) {
					frames.push(JSON.stringify(event.data.node));
				}
			},
		});
		product.id = "private-order-id";
		product.className = "row\trr-block active";
		product.textContent = "private-order-number";
		await Promise.resolve();
		product.className = "busy rr-block";
		await Promise.resolve();
		product.className = "busy-rr-block";
		product.removeAttribute("id");
		product.textContent = "Arrived";
		recorder.stop();
		return frames;
	});
	expect(snapshots).toHaveLength(3);
	expect(snapshots[0]).toContain("Pending");
	expect(snapshots[1]).not.toContain("private-order-");
	expect(snapshots[2]).toContain("Arrived");
});

test("a visible sibling cannot expose a control blocked during a pause", async ({
	page,
}) => {
	await loadApp(page);
	const changes = await page.evaluate(async () => {
		const button = document.querySelector("button");
		const status = document.querySelector("p");
		if (!(button && status)) {
			throw new Error("Missing controls");
		}
		let active = true;
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			active: () => active,
			emit: (event) => events.push(event),
		});
		active = false;
		button.className = "rr-block";
		await Promise.resolve();
		active = true;
		status.id = "visible";
		button.id = "private";
		recorder.stop();
		return events.flatMap((event) =>
			event.type === 3 && event.data.source === 0
				? event.data.attributes.map((change) => change.attributes.id)
				: []
		);
	});
	expect(changes).toEqual(["visible"]);
});

test("an imported stylesheet from another site is loaded by the player", async ({
	page,
}) => {
	await loadApp(page);
	await page.route("https://fonts.googleapis.com/**", (route) =>
		route.fulfill({
			contentType: "text/css",
			body: route.request().url().endsWith("?family=Demo&display=swap")
				? "p { color: rgb(1, 2, 3) }"
				: "",
		})
	);
	await page.route("https://shop.example.test/css/**", (route) =>
		route.fulfill({ contentType: "text/css", body: "p { margin: 7px }" })
	);
	const result = await page.evaluate(async () => {
		const style = document.createElement("style");
		style.textContent = `@import "/css/own.css"; @import url("https://fonts.googleapis.com/css2?family=Demo&display=swap&key=private-key") screen; p { padding: 5px }`;
		const loaded = new Promise((resolve) => {
			style.onload = resolve;
		});
		document.head.append(style);
		await loaded;
		document.body.insertAdjacentHTML("beforeend", "<p>Text</p>");
		const events: ReplayEvent[] = [];
		window.replayApp.record({ emit: (event) => events.push(event) }).stop();
		const stage = document.createElement("div");
		document.body.append(stage);
		const player = window.replayApp.createPlayer({
			root: stage,
			events,
			contentSecurityPolicy:
				"default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com",
		});
		player.seek(player.duration);
		const read = () => {
			const p = stage
				.querySelector("iframe")
				?.contentDocument?.querySelector("p");
			const look = p && p.ownerDocument.defaultView?.getComputedStyle(p);
			return [look?.color, look?.marginTop, look?.paddingTop];
		};
		for (let i = 0; i < 40 && read()[0] !== "rgb(1, 2, 3)"; i++) {
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		return { look: read(), data: JSON.stringify(events) };
	});
	expect(result.look).toEqual(["rgb(1, 2, 3)", "7px", "5px"]);
	expect(result.data).not.toContain("private-key");
});

test("nested imports and late stylesheets replay offline in documents and shadows", async ({
	page,
}) => {
	const requests = await loadApp(page);
	const files = new Map([
		[
			"/css/cart.css",
			'@import "sizes.css?private-import" screen; @import "print.css" print; p { color:green }',
		],
		[
			"/css/sizes.css",
			"p { padding:11px; --icon:url(images/cart.png?private-icon) }",
		],
		["/css/print.css", "p { padding:30px }"],
	]);
	await page.route("https://shop.example.test/css/**", (route) =>
		route.fulfill({
			contentType: "text/css",
			body: files.get(new URL(route.request().url()).pathname) ?? "",
		})
	);
	const result = await page.evaluate(async () => {
		const host = document.createElement("aside");
		document.body.append(host);
		const shadow = host.attachShadow({ mode: "open" });
		shadow.innerHTML = "<p>Summary</p>";
		const initial = document.createElement("style");
		initial.textContent = '@import "/css/cart.css?private-sheet";';
		const loaded = new Promise<void>((resolve) => {
			initial.onload = () => resolve();
		});
		document.head.append(initial);
		await loaded;
		const events: ReplayEvent[] = [];
		const { record, createPlayer, encodeReplay, decodeReplay } =
			window.replayApp;
		const rec = record({ emit: (e) => events.push(e) });
		const link = document.createElement("link");
		link.rel = "stylesheet";
		link.href = "/css/cart.css?private-late";
		const ready = new Promise<void>((resolve) => {
			link.onload = () => resolve();
		});
		shadow.append(link);
		await ready;
		rec.stop();
		const file = encodeReplay(events);
		const player = createPlayer({
			root: document.body,
			events: decodeReplay(file),
		});
		player.seek(player.duration);
		const doc = document.querySelector("iframe")?.contentDocument;
		const styles = [
			doc?.querySelector("p"),
			doc?.querySelector("aside")?.shadowRoot?.querySelector("p"),
		].map((p) => {
			const style = p && doc?.defaultView?.getComputedStyle(p);
			return [
				style?.paddingTop,
				style?.color,
				style?.getPropertyValue("--icon"),
			];
		});
		player.destroy();
		return { leaks: file.includes("private-"), styles };
	});
	expect(requests).toEqual([]);
	expect(result.leaks).toBe(false);
	for (const style of result.styles) {
		expect(style).toEqual([
			"11px",
			"rgb(0, 128, 0)",
			expect.stringContaining("https://shop.example.test/css/images/cart.png"),
		]);
	}
});

async function replayStyles(page: Page, ...batches: ReplayEvent[][]) {
	return page.evaluate(
		(recordings) =>
			Promise.all(
				recordings.map(async (file) => {
					const batch = window.replayApp.decodeReplay(file);
					const root = document.createElement("div");
					document.body.append(root);
					const player = window.replayApp.createPlayer({
						root,
						events: await window.replayApp.readReplayFile(
							await window.replayApp.writeReplayFile(batch)
						),
					});
					player.seek(player.duration);
					const frame = root.querySelector("iframe");
					const node = frame?.contentDocument?.querySelector("p");
					if (!node || !frame?.contentWindow) {
						throw new Error("Missing replay");
					}
					const css = frame.contentWindow.getComputedStyle(node);
					const state = [
						css.color,
						css.paddingTop,
						css.marginTop,
						css.fontSize,
						css.lineHeight,
					];
					player.destroy();
					root.remove();
					return state;
				})
			),
		batches.map((events) => encodeRecount({ kind: "replay", events }))
	);
}

test("later style text replaces rules captured without a text node", async ({
	page,
}) => {
	await loadApp(page);
	const batches = await page.evaluate(() => {
		const style = document.createElement("style");
		document.head.append(style);
		style.sheet?.insertRule("p{color:red}");
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.recordDOM({
			emit: (e) => events.push(e),
		});
		const initial = [...events];
		style.textContent = "p{color:blue}";
		recorder.stop();
		return [initial, events];
	});
	const states = await replayStyles(page, ...batches);
	expect(states.map(([color]) => color)).toEqual([
		"rgb(255, 0, 0)",
		"rgb(0, 0, 255)",
	]);
});

test("CSSOM edits keep rule order, masking and the final state across files and snapshots", async ({
	page,
}) => {
	const requests = await loadApp(page);
	const result = await page.evaluate(async () => {
		const style = document.createElement("style");
		style.textContent = "p{padding:3px} p{color:red} p{margin:6px}";
		document.head.append(style);
		const sheet = style.sheet;
		if (!sheet) {
			throw new Error("Missing stylesheet");
		}
		sheet.insertRule("p{border-width:2px}", 0);
		sheet.insertRule("p{line-height:26px}", 1);
		const rule = sheet.cssRules[3];
		if (!(rule instanceof CSSStyleRule)) {
			throw new Error("Missing rule");
		}
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		const startup = [...events];
		rule.style.setProperty("color", "blue");
		await Promise.resolve();
		rule.style.setProperty("color", "green", "important");
		rule.style.setProperty(
			"--image",
			"url('https://shop.example.test/a.png?private-query')"
		);
		await Promise.resolve();
		const first = [...events];
		recorder.snapshot();
		const refreshed = events.slice(first.length);
		rule.style.removeProperty("color");
		rule.style.setProperty("color", "purple");
		const adopted = new CSSStyleSheet();
		adopted.replaceSync("p{font-size:21px}");
		document.adoptedStyleSheets = [adopted];
		recorder.stop();
		const afterStop = events.length;
		await Promise.resolve();
		const patch = first.findLast((e) => e.type === 3 && e.data.source === 8);
		return {
			delta:
				patch?.type === 3 &&
				patch.data.source === 8 &&
				patch.data.adds?.length === 1 &&
				!patch.data.replaceSync,
			leaked: JSON.stringify(events).includes("private-query"),
			stable: afterStop === events.length,
			batches: [startup, first, refreshed, events],
		};
	});
	expect(result.delta).toBe(true);
	expect(result.leaked).toBe(false);
	expect(result.stable).toBe(true);
	const [startup, first, fresh, final] = await replayStyles(
		page,
		...result.batches
	);
	expect(startup?.[4]).toBe("26px");
	expect(first?.slice(0, 3)).toEqual(["rgb(0, 128, 0)", "3px", "6px"]);
	expect(fresh).toEqual(first);
	expect(final?.slice(0, 4)).toEqual([
		"rgb(128, 0, 128)",
		"3px",
		"6px",
		"21px",
	]);
	expect(requests).toEqual([]);
});

test("typed dates and component state stay private while loading markers keep their styles", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		document.body.insertAdjacentHTML(
			"beforeend",
			`<style>[wire\\:loading]{display:none} user-card[variant=wide]{display:block;width:90px}</style>
			<div id="year" role="spinbutton" contenteditable tabindex="0" aria-valuenow="0"></div>
			<form id="form" wire:snapshot='{"email":"loaded@example.test"}'><i wire:loading>Saving</i></form>
			<user-card variant="slim" class="old" email="loaded@example.test"></user-card>`
		);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			maskDisplayValues: true,
			emit: (event) => events.push(event),
		});
		const year = document.querySelector("#year");
		const form = document.querySelector("#form");
		const card = document.querySelector("user-card");
		year?.setAttribute("aria-valuenow", "1985");
		form?.setAttribute("wire:snapshot", '{"email":"typed@example.test"}');
		card?.setAttribute("email", "typed@example.test");
		await Promise.resolve();
		const beforeStyle = events.length;
		card?.setAttribute("email", "again-and-longer@example.test");
		await Promise.resolve();
		const repeated = events.length - beforeStyle;
		card?.setAttribute("variant", "wide");
		card?.setAttribute("class", "new");
		recorder.stop();
		const root = document.createElement("div");
		document.body.append(root);
		const player = window.replayApp.createPlayer({ root, events });
		player.seek(player.duration);
		const replay = root.querySelector("iframe")?.contentDocument;
		const replayed = replay?.querySelector("user-card");
		const loading = replay?.querySelector("i");
		return {
			data: JSON.stringify(events),
			repeated,
			card: replayed && [
				replayed.className,
				replay?.defaultView?.getComputedStyle(replayed).width,
			],
			loading:
				loading && replay?.defaultView?.getComputedStyle(loading).display,
		};
	});
	expect(result.data).not.toMatch(/1985|example\.test"?\}|typed@|again-/);
	expect(result.data).not.toContain("loaded@");
	expect(result.data).toContain('"aria-valuenow":"****"');
	expect(result.repeated).toBe(0);
	expect(result.card).toEqual(["new", "90px"]);
	expect(result.loading).toBe("none");
});

test("a hidden value keeps its look once a stylesheet names it, and other values stay hidden", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		document.body.insertAdjacentHTML(
			"beforeend",
			`<style>[data-mode="night"]{color:rgb(1,2,3)} [data-mode=later]{color:rgb(4,5,6)} [data-tags~="hot"]{width:91px} [data-view^="grid-"]{height:33px} plan-card[tier="gold"]{display:block;width:77px}</style>
			<p id="mode" data-mode="night" data-owner="ada@example.test">Mode</p>
			<div id="parts" data-tags="secret hot" data-view="grid-secret">Parts</div>
			<plan-card tier="gold" account="acct-secret"></plan-card>
			<b id="late" data-step="second">Late</b>`
		);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		const root = document.createElement("div");
		const shown = () => {
			const player = window.replayApp.createPlayer({ root, events });
			player.seek(player.duration);
			const replay = root.querySelector("iframe")?.contentDocument;
			const style = (selector: string) => {
				const element = replay?.querySelector(selector);
				return element && replay?.defaultView?.getComputedStyle(element);
			};
			const result = {
				mode: style("#mode")?.color,
				width: style("#parts")?.width,
				height: style("#parts")?.height,
				plan: style("plan-card")?.width,
				late: style("#late")?.color,
			};
			player.destroy();
			return result;
		};
		document.querySelector("#mode")?.setAttribute("data-mode", "later");
		await Promise.resolve();
		const late = document.createElement("style");
		late.textContent = '[data-step="second"]{color:rgb(7,8,9)}';
		document.head.append(late);
		await Promise.resolve();
		const adopted = new CSSStyleSheet();
		adopted.replaceSync('[data-owner="nobody"]{color:red}');
		document.adoptedStyleSheets = [adopted];
		recorder.stop();
		root.setAttribute("data-replay-block", "");
		document.body.append(root);
		return { shown: shown(), data: JSON.stringify(events) };
	});
	expect(result.shown).toEqual({
		mode: "rgb(4, 5, 6)",
		width: "91px",
		height: "33px",
		plan: "77px",
		late: "rgb(7, 8, 9)",
	});
	expect(result.data).not.toMatch(/ada@|acct-secret|secret hot|grid-secret/);
});

test("a stylesheet adopted after the snapshot shows the values it names", async ({
	page,
}) => {
	await loadApp(page);
	const color = await page.evaluate(async () => {
		document.body.insertAdjacentHTML(
			"beforeend",
			`<section id="host" data-panel="billing">Panel</section>`
		);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		const sheet = new CSSStyleSheet();
		sheet.replaceSync('[data-panel="billing"]{color:rgb(9,8,7)}');
		document.adoptedStyleSheets = [sheet];
		await new Promise((resolve) => setTimeout(resolve));
		recorder.stop();
		const root = document.createElement("div");
		document.body.append(root);
		const player = window.replayApp.createPlayer({ root, events });
		player.seek(player.duration);
		const replay = root.querySelector("iframe")?.contentDocument;
		const host = replay?.querySelector("#host");
		return host && replay?.defaultView?.getComputedStyle(host).color;
	});
	expect(color).toBe("rgb(9, 8, 7)");
});

test("a dark page stays dark, and other meta tags are left out", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		document.head.insertAdjacentHTML(
			"beforeend",
			`<meta name="color-scheme" content="dark"><meta name="author" content="private-author">`
		);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		await Promise.resolve();
		const root = document.createElement("div");
		document.body.append(root);
		const canvasText = (doc: Document) => {
			const probe = doc.createElement("i");
			probe.style.color = "CanvasText";
			doc.body.append(probe);
			const color = doc.defaultView?.getComputedStyle(probe).color;
			probe.remove();
			return color;
		};
		const play = () => {
			const player = window.replayApp.createPlayer({ root, events });
			player.seek(player.duration);
			const replay = root.querySelector("iframe")?.contentDocument;
			const color = replay && canvasText(replay);
			player.destroy();
			return color;
		};
		const live = canvasText(document);
		const dark = play();
		document
			.querySelector('meta[name="color-scheme"]')
			?.setAttribute("content", "light");
		recorder.stop();
		return { live, dark, light: play(), data: JSON.stringify(events) };
	});
	expect(result.dark).toBe(result.live);
	expect(result.dark).not.toBe(result.light);
	expect(result.data).not.toContain("private-author");
});

test("every way a stylesheet can name a hidden value keeps its look, and none of them stops the recording", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		document.body.insertAdjacentHTML(
			"beforeend",
			`<p id="quote" data-tip='say "hi"'>1</p><p id="case" data-mode="NIGHT">2</p><p id="part-case" data-view="GRID-secret">3</p>
			<p id="exact" data-tongue="en">4</p><p id="escaped" data-note='a "b"'>7</p><p id="both" data-look="TILE-secret">8</p><p id="region" data-tongue="en-secret">5</p><plan-card id="card" tier="gold-secret">6</plan-card>`
		);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		const style = document.createElement("style");
		style.textContent = `[data-tip='say "hi"'],[data-mode="night" i],[data-view^="grid-" i],[data-tongue|=en],[data-note="a \\"\\62\\""],[data-look^="tile" i],plan-card[tier^="gold-"]{color:rgb(1,2,3)}`;
		style.textContent += '[data-look^="TILE"]{margin:0}';
		document.head.append(style);
		await Promise.resolve();
		document.querySelector("#quote")?.append(document.createElement("hr"));
		recorder.stop();
		const root = document.createElement("div");
		document.body.append(root);
		const player = window.replayApp.createPlayer({ root, events });
		player.seek(player.duration);
		const replay = root.querySelector("iframe")?.contentDocument;
		const colors = [
			"quote",
			"case",
			"part-case",
			"exact",
			"escaped",
			"both",
			"region",
			"card",
		].map((id) => {
			const element = replay?.querySelector(`#${id}`);
			return element && replay?.defaultView?.getComputedStyle(element).color;
		});
		return { colors, data: JSON.stringify(events) };
	});
	expect(result.colors).toEqual(Array(8).fill("rgb(1, 2, 3)"));
	expect(result.data).toContain('"tagName":"hr"');
	expect(result.data).not.toMatch(/-secret/);
});

test("a canvas that moves or is recorded again keeps its picture", async ({
	page,
}) => {
	await loadApp(page);
	const ids = await page.evaluate(async () => {
		document.body.insertAdjacentHTML(
			"afterbegin",
			'<div data-replay-unmask><canvas width="40" height="40"></canvas><section></section></div>'
		);
		const canvas = document.querySelector("canvas");
		const context = canvas?.getContext("2d");
		if (!canvas || !context) {
			throw new Error("Missing canvas");
		}
		context.fillStyle = "red";
		context.fillRect(0, 0, 40, 40);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
			canvas: window.recordCanvases({ every: 50, atMost: 50 }),
		});
		const pictures = () =>
			events.flatMap((event) =>
				event.type === 3 && event.data.source === 0
					? event.data.attributes
							.filter(({ attributes }) => attributes.rr_dataURL)
							.map(({ id }) => id)
					: []
			);
		const until = async (count: number) => {
			for (let i = 0; i < 60 && pictures().length < count; i++) {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
		};
		await until(1);
		document.querySelector("section")?.append(canvas);
		await until(2);
		recorder.snapshot();
		await until(3);
		await new Promise((resolve) => setTimeout(resolve, 300));
		recorder.stop();
		return pictures();
	});
	expect(ids).toHaveLength(3);
	expect(new Set(ids).size).toBe(3);
});

test("a stylesheet meant for dark visitors is answered for the visitor, not the viewer", async ({
	page,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await loadApp(page);
	await page.evaluate(() => {
		document.head.insertAdjacentHTML(
			"beforeend",
			'<style media="(prefers-color-scheme: dark)">p{color:rgb(1,2,3)}</style><style media="(prefers-color-scheme: light)">p{color:rgb(4,5,6)}</style>'
		);
		document.body.insertAdjacentHTML("beforeend", "<p>Text</p>");
		window.checkoutEvents = [];
		window.replayApp
			.record({ emit: (event) => window.checkoutEvents.push(event) })
			.stop();
	});
	await page.emulateMedia({ colorScheme: "light" });
	const color = await page.evaluate(() => {
		const root = document.createElement("div");
		document.body.append(root);
		const player = window.replayApp.createPlayer({
			root,
			events: window.checkoutEvents,
		});
		player.seek(player.duration);
		const p = root.querySelector("iframe")?.contentDocument?.querySelector("p");
		return p && p.ownerDocument.defaultView?.getComputedStyle(p).color;
	});
	expect(color).toBe("rgb(1, 2, 3)");
});

test("an import inside an imported stylesheet still loads, after the layers named before it", async ({
	page,
}) => {
	await loadApp(page);
	await page.route("https://fonts.googleapis.com/**", (route) =>
		route.fulfill({ contentType: "text/css", body: "p{color:rgb(1,2,3)}" })
	);
	await page.route("https://shop.example.test/css/**", (route) =>
		route.fulfill({
			contentType: "text/css",
			body: '@import url("https://fonts.googleapis.com/css2?family=Demo"); p{margin:7px}',
		})
	);
	const css = await page.evaluate(async () => {
		const style = document.createElement("style");
		style.textContent =
			'@layer base, theme; @import "/css/own.css"; p{padding:5px}';
		const loaded = new Promise((resolve) => {
			style.onload = resolve;
		});
		document.head.append(style);
		await loaded;
		const events: ReplayEvent[] = [];
		window.replayApp.record({ emit: (event) => events.push(event) }).stop();
		return JSON.stringify(events).match(/@layer base.*?padding/)?.[0];
	});
	expect(css).toMatch(
		/^@layer base, theme;\\n@import url\(.*family=Demo.*\) all;\\n@media all\{p \{ margin: 7px; \}\}\\np \{ padding$/
	);
});

test("attributes that wait are flushed and shown as the recording has them", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const box = document.querySelector("p");
		if (!box) {
			throw new Error("Missing checkout");
		}
		box.id = "a";
		box.setAttribute("data-mode", "day");
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.recordDOM({
			emit: (event) => events.push(event),
			deferAttributes: () => true,
		});
		const last = (key: string) =>
			events
				.flatMap((event) =>
					event.type === 3 && event.data.source === 0
						? event.data.attributes.map(({ attributes }) => attributes[key])
						: []
				)
				.findLast((value) => value !== undefined);
		box.id = "b";
		await Promise.resolve();
		box.id = "c";
		recorder.flushAttributes();
		const flushed = last("id");
		await Promise.resolve();
		box.id = "b";
		await Promise.resolve();
		recorder.flushAttributes();
		const back = last("id");
		box.setAttribute("data-mode", "night");
		await Promise.resolve();
		const style = document.createElement("style");
		style.textContent = '[data-mode="night"]{color:red}';
		document.head.append(style);
		await Promise.resolve();
		const waiting = last("data-mode");
		recorder.flushAttributes();
		const shown = last("data-mode");
		recorder.stop();
		return { flushed, back, waiting, shown };
	});
	expect(result).toEqual({
		flushed: "c",
		back: "b",
		waiting: undefined,
		shown: "night",
	});
});

test("animations the page paused stay put, and resuming moves none of them", async ({
	page,
}) => {
	await loadApp(page);
	const times = await page.evaluate(() => {
		document.body.insertAdjacentHTML(
			"beforeend",
			"<style>@keyframes fade{to{opacity:0}} .run,.hold{animation:fade 10s linear both} .hold{animation-play-state:paused}</style><p class='run'></p><p class='hold'></p><p class='late'></p>"
		);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		const late = document.querySelector<HTMLElement>(".late");
		if (late) {
			late.style.animation = "fade 10s linear both";
		}
		recorder.stop();
		for (const event of events) {
			event.timestamp = event.type === 3 ? 5000 : 0;
		}
		events.push({
			type: 5,
			timestamp: 9000,
			data: { tag: "end", payload: 0 },
		});
		const root = document.createElement("div");
		document.body.append(root);
		const player = window.replayApp.createPlayer({ root, events });
		const find = (name: string) =>
			root
				.querySelector("iframe")
				?.contentDocument?.querySelector(name)
				?.getAnimations()[0];
		const read = () =>
			[".run", ".hold", ".late"].map((name) =>
				Math.round(Number(find(name)?.currentTime))
			);
		player.seek(5500);
		const sought = read();
		const run = find(".run");
		if (run) {
			run.currentTime = 2000;
		}
		player.play(5500);
		player.pause();
		const resumed = read();
		player.destroy();
		return { sought, resumed };
	});
	expect(times.sought).toEqual([5500, 0, 500]);
	expect(times.resumed[0]).toBeLessThan(2500);
});

test("a color-scheme meta that turns into another one hides its text", async ({
	page,
}) => {
	await loadApp(page);
	const data = await page.evaluate(() => {
		document.head.insertAdjacentHTML(
			"beforeend",
			'<meta name="color-scheme" content="light dark">'
		);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		const meta = document.querySelector('meta[name="color-scheme"]');
		meta?.setAttribute("name", "author");
		meta?.setAttribute("content", "Ada Private");
		recorder.stop();
		return JSON.stringify(events);
	});
	expect(data).toContain("light dark");
	expect(data).not.toContain("Private");
});

for (const [visitor, viewer] of [
	["dark", "light"],
	["light", "dark"],
] as const) {
	test(`a visitor's ${visitor} page replays ${visitor} to a viewer who prefers ${viewer}`, async ({
		page,
	}) => {
		await page.emulateMedia({ colorScheme: visitor, reducedMotion: "reduce" });
		await loadApp(page);
		await page.evaluate(() => {
			document.head.insertAdjacentHTML(
				"beforeend",
				`<style>
					:root { color-scheme: light dark }
					#a { color: light-dark(rgb(1, 1, 1), rgb(2, 2, 2)) }
					@media (prefers-color-scheme: dark) { #b { color: rgb(2, 2, 2) } }
					@media not all and (prefers-color-scheme: dark) { #b { color: rgb(1, 1, 1) } }
					@media screen and (prefers-reduced-motion: no-preference) { #c { color: rgb(3, 3, 3) } }
					@media (hover) and (pointer: fine) { @media (prefers-reduced-motion) { #c { color: rgb(4, 4, 4) } } }
				</style>`
			);
			document.body.insertAdjacentHTML(
				"beforeend",
				`<i id="a">a</i><i id="b">b</i><i id="c">c</i>`
			);
			const events: ReplayEvent[] = [];
			Object.assign(window, { events });
			const recorder = window.replayApp.record({
				emit: (event) => events.push(event),
			});
			const sheet = document.styleSheets[document.styleSheets.length - 1];
			sheet?.insertRule(
				"@media (prefers-color-scheme: dark) { #b { top: 2px } }",
				sheet.cssRules.length
			);
			Object.assign(window, { recorder });
		});
		const colors = (played: boolean) =>
			page.evaluate((played) => {
				const { events } = window as unknown as { events: ReplayEvent[] };
				let root: Document | null | undefined = document;
				if (played) {
					const stage = document.createElement("div");
					document.body.append(stage);
					const player = window.replayApp.createPlayer({ root: stage, events });
					player.seek(player.duration);
					root = stage.querySelector("iframe")?.contentDocument;
				}
				return ["#a", "#b", "#c"].map((id) => {
					const element = root?.querySelector(id);
					const style = element && root?.defaultView?.getComputedStyle(element);
					return `${style?.color} ${style?.top}`;
				});
			}, played);
		const live = await colors(false);
		await page.evaluate(() => Promise.resolve());
		const hover = await page.evaluate(() => matchMedia("(hover)").matches);
		expect(live[2]).toContain(hover ? "rgb(4, 4, 4)" : "rgb");
		await page.evaluate(() =>
			(window as unknown as { recorder: { stop: () => void } }).recorder.stop()
		);
		await page.emulateMedia({
			colorScheme: viewer,
			reducedMotion: "no-preference",
		});
		expect(await colors(true)).toEqual(live);
	});
}

test("a page that turns dark while it is recorded turns dark in the replay", async ({
	page,
}) => {
	await page.emulateMedia({ colorScheme: "light" });
	await loadApp(page);
	await page.evaluate(() => {
		document.head.insertAdjacentHTML(
			"beforeend",
			"<style>@media (prefers-color-scheme: dark) { body { color: rgb(2, 2, 2) } }</style>"
		);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		Object.assign(window, { events, recorder });
	});
	await page.waitForTimeout(100);
	await page.emulateMedia({ colorScheme: "dark" });
	await page.waitForTimeout(100);
	await page.emulateMedia({ colorScheme: "light" });
	const result = await page.evaluate(() => {
		const { events } = window as unknown as { events: ReplayEvent[] };
		const stage = document.createElement("div");
		document.body.append(stage);
		const player = window.replayApp.createPlayer({ root: stage, events });
		const snapshots = events.filter(({ type }) => type === 2);
		const colorAt = (time: number) => {
			player.seek(time - (events[0]?.timestamp ?? 0));
			const replay = stage.querySelector("iframe")?.contentDocument;
			return replay && replay.defaultView?.getComputedStyle(replay.body).color;
		};
		return [1, 0, 1].map((index) => colorAt(snapshots[index]?.timestamp ?? 0));
	});
	expect(result[0]).toBe("rgb(2, 2, 2)");
	expect(result[1]).not.toBe("rgb(2, 2, 2)");
	expect(result[2]).toBe("rgb(2, 2, 2)");
});

test("responsive pictures replay the source the browser chose", async ({
	page,
}) => {
	await loadApp(page);
	await page.route("**/pictures/**", (route) =>
		route.fulfill({
			contentType: "image/svg+xml",
			body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>',
		})
	);
	const sources = await page.evaluate(async () => {
		document.body.insertAdjacentHTML(
			"beforeend",
			`<picture><source srcset="/pictures/wide.svg"><img id="chosen" src="/pictures/narrow.svg"></picture>
			<img id="bare" srcset="/pictures/bare.svg 1x">
			<img id="next" src="/_next/image/?url=%2Fpictures%2Fnext.svg&w=64">`
		);
		const image = (id: string) =>
			document.querySelector<HTMLImageElement>(`#${id}`);
		await Promise.all([image("chosen")?.decode(), image("bare")?.decode()]);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		const late = image("bare");
		if (late) {
			const loaded = new Promise<void>((resolve) =>
				late.addEventListener("load", () => {
					if (late.currentSrc.endsWith("later.svg")) {
						resolve();
					}
				})
			);
			late.srcset = "/pictures/later.svg 1x";
			await loaded;
		}
		recorder.stop();
		const root = document.createElement("div");
		document.body.append(root);
		const player = window.replayApp.createPlayer({ root, events });
		player.seek(player.duration);
		const replay = root.querySelector("iframe")?.contentDocument;
		return ["chosen", "bare", "next"].map(
			(id) =>
				new URL(
					replay?.querySelector(`#${id}`)?.getAttribute("src") ?? "missing:",
					location.href
				).pathname
		);
	});
	expect(sources).toEqual([
		"/pictures/wide.svg",
		"/pictures/later.svg",
		"/pictures/next.svg",
	]);
});

test("a page returns to its scroll position once late pictures give it room", async ({
	page,
}) => {
	await loadApp(page);
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/tall.svg*", async (route) => {
		if (route.request().url().endsWith("?late")) {
			await held;
		}
		await route.fulfill({
			contentType: "image/svg+xml",
			headers: { "Cache-Control": "no-store" },
			body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4000"/>',
		});
	});
	await page.evaluate(async () => {
		document.body.insertAdjacentHTML(
			"beforeend",
			'<div id="list" style="height:200px;overflow:auto"><img src="/tall.svg"></div><img src="/tall.svg">'
		);
		await Promise.all([...document.images].map((image) => image.decode()));
		const list = document.querySelector("#list");
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		list?.scrollTo(0, 900);
		window.scrollTo(0, 1500);
		await new Promise((resolve) => setTimeout(resolve, 400));
		recorder.stop();
		for (const event of events) {
			const json = JSON.stringify(event).replaceAll(
				"/tall.svg",
				"/tall.svg?late"
			);
			Object.assign(event, JSON.parse(json));
		}
		const root = document.createElement("div");
		root.id = "late";
		document.body.prepend(root);
		const player = window.replayApp.createPlayer({
			root,
			events,
			contentSecurityPolicy:
				"default-src 'none'; style-src 'unsafe-inline'; img-src *",
		});
		player.seek(player.duration);
	});
	const offsets = () =>
		page.evaluate(() => {
			const view = document.querySelector<HTMLIFrameElement>("#late iframe");
			return [
				view?.contentDocument?.querySelector("#list")?.scrollTop,
				view?.contentWindow?.scrollY,
			];
		});
	expect(await offsets()).not.toEqual([900, 1500]);
	release();
	await expect.poll(offsets).toEqual([900, 1500]);
});

test("popovers replay open and closed, in snapshots, edits, shadow roots and rewinds", async ({
	page,
}) => {
	await loadApp(page);
	const states = await page.evaluate(async () => {
		document.body.insertAdjacentHTML(
			"beforeend",
			`<div id="menu" popover>Menu</div><div id="child" popover>Child</div>
			<dialog id="dialog"><div id="hint" popover="manual">Hint</div></dialog><article></article>`
		);
		const shadow = document
			.querySelector("article")
			?.attachShadow({ mode: "open" });
		if (!shadow) {
			throw new Error("Missing shadow root");
		}
		shadow.innerHTML = '<div id="inner" popover="manual">Inner</div>';
		const find = (scope: ParentNode, id: string) => {
			const node = scope.querySelector<HTMLElement>(`#${id}`);
			if (!node) {
				throw new Error(`Missing ${id}`);
			}
			return node;
		};
		const menu = find(document, "menu");
		const inner = find(shadow, "inner");
		const dialog = document.querySelector<HTMLDialogElement>("#dialog");
		dialog?.showModal();
		find(document, "hint").showPopover();
		const events: ReplayEvent[] = [];
		let step = 0;
		const recorder = window.replayApp.record({
			emit: (event) => events.push({ ...event, timestamp: step * 100 }),
		});
		const settle = () => new Promise((done) => setTimeout(done, 50));
		await settle();
		step = 1;
		menu.showPopover();
		inner.showPopover();
		await settle();
		step = 2;
		menu.hidePopover();
		inner.hidePopover();
		await settle();
		step = 3;
		const added = document.createElement("div");
		added.id = "added";
		added.popover = "manual";
		document.body.append(added);
		added.showPopover();
		await settle();
		recorder.stop();
		const root = document.createElement("div");
		document.body.append(root);
		const player = window.replayApp.createPlayer({ root, events });
		const read = (at: number) => {
			player.seek(at);
			const doc = root.querySelector("iframe")?.contentDocument;
			const scope = doc?.querySelector("article")?.shadowRoot;
			const open = [
				...(doc?.querySelectorAll(":popover-open") ?? []),
				...(scope?.querySelectorAll(":popover-open") ?? []),
			];
			return open.map((node) => node.id);
		};
		return [0, 100, 200, 300, 100].map(read);
	});
	expect(states).toEqual([
		["hint"],
		["menu", "hint", "inner"],
		["hint"],
		["hint", "added"],
		["menu", "hint", "inner"],
	]);
});

test("Google Fonts stylesheets load only when the embedder's policy allows them", async ({
	page,
}) => {
	await loadApp(page);
	const requests: string[] = [];
	await page.route("https://fonts.googleapis.com/**", (route) => {
		requests.push(route.request().url());
		return route.fulfill({
			contentType: "text/css",
			body: "p{letter-spacing:7px}",
		});
	});
	const spacing = await page.evaluate(async () => {
		const link = document.createElement("link");
		link.rel = "stylesheet";
		link.href =
			"https://fonts.googleapis.com/css2?family=Inter:wght@400&display=swap&user=secret";
		const loaded = new Promise((done) => link.addEventListener("load", done));
		document.head.append(link);
		await loaded;
		const events: ReplayEvent[] = [];
		window.replayApp
			.recordDOM({ emit: (event) => events.push({ ...event, timestamp: 0 }) })
			.stop();
		const results = [];
		for (const contentSecurityPolicy of [
			"default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com",
			undefined,
		]) {
			const root = document.createElement("div");
			document.body.append(root);
			const player = window.replayApp.createPlayer({
				root,
				events,
				contentSecurityPolicy,
			});
			await new Promise((done) => setTimeout(done, 300));
			const doc = root.querySelector("iframe")?.contentDocument;
			const text = doc?.querySelector("p");
			results.push(
				text && doc?.defaultView?.getComputedStyle(text).letterSpacing
			);
			player.destroy();
			root.remove();
		}
		return results;
	});
	expect(spacing).toEqual(["7px", "normal"]);
	expect(requests.at(-1)).toBe(
		"https://fonts.googleapis.com/css2?family=Inter:wght@400&display=swap"
	);
	expect(requests).toHaveLength(2);
});

test("assigning a rule's style properties replays, and reading them records nothing", async ({
	page,
}) => {
	const requests = await loadApp(page);
	const result = await page.evaluate(async () => {
		const style = document.createElement("style");
		style.textContent = "p{color:red;padding:3px} @media all{p{margin:1px}}";
		document.head.append(style);
		const [rule, group] = style.sheet?.cssRules ?? [];
		const nested = group instanceof CSSMediaRule && group.cssRules[0];
		if (!(rule instanceof CSSStyleRule && nested instanceof CSSStyleRule)) {
			throw new Error("Missing rules");
		}
		// Prototype.js replaces Array.from with one that ignores the mapper.
		Reflect.set(Array, "from", (values: Iterable<unknown>) => [...values]);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		const opening = events.length;
		const read = rule.style.color;
		await Promise.resolve();
		const afterRead = events.length;
		rule.style.color = "rgb(9, 9, 9)";
		await Promise.resolve();
		const first = [...events];
		nested.style.margin = "6px";
		rule.style.padding = "8px";
		recorder.stop();
		return { read, quiet: afterRead === opening, batches: [first, events] };
	});
	expect(result.read).toBe("red");
	expect(result.quiet).toBe(true);
	const [first, final] = await replayStyles(page, ...result.batches);
	expect(first?.slice(0, 3)).toEqual(["rgb(9, 9, 9)", "3px", "1px"]);
	expect(final?.slice(0, 3)).toEqual(["rgb(9, 9, 9)", "8px", "6px"]);
	expect(requests).toEqual([]);
});

test("split HTML and SVG styles keep their live rules through a new snapshot", async ({
	page,
}) => {
	await loadApp(page);
	const batches = await page.evaluate(async () => {
		const html = document.createElement("style");
		html.append("p{padding:2px}", "p{margin:3px}");
		document.head.append(html);
		const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		const style = document.createElementNS(
			"http://www.w3.org/2000/svg",
			"style"
		);
		style.textContent = "p{font-size:12px}";
		svg.append(style);
		document.body.append(svg);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		if (!html.sheet || !style.sheet || !html.lastChild) {
			throw new Error("Missing stylesheets");
		}
		html.sheet.insertRule("p{color:red}", 0);
		style.sheet.insertRule("p{line-height:22px}", 0);
		const before = events.splice(0);
		recorder.snapshot();
		const fresh = [...events];
		const padding = html.sheet.cssRules[1];
		const size = style.sheet.cssRules[1];
		if (!(padding instanceof CSSStyleRule) || !(size instanceof CSSStyleRule)) {
			throw new Error("Missing rules");
		}
		padding.style.setProperty("padding", "5px");
		size.style.setProperty("font-size", "15px");
		await Promise.resolve();
		const updated = [...events];
		html.lastChild.nodeValue = "p{margin:9px;color:green}";
		style.append("p{line-height:26px}");
		recorder.stop();
		return [before, fresh, updated, events];
	});
	const states = await replayStyles(page, ...batches);
	expect(states[0]).toEqual(["rgb(255, 0, 0)", "2px", "3px", "12px", "22px"]);
	expect(states[1]).toEqual(states[0]);
	expect(states[2]).toEqual(["rgb(255, 0, 0)", "5px", "3px", "15px", "22px"]);
	expect(states[3]).toEqual(["rgb(0, 128, 0)", "2px", "9px", "12px", "26px"]);
});

test("abort discards pending stylesheet edits and adoptions", async ({
	page,
}) => {
	await loadApp(page);
	const afterAbort = await page.evaluate(async () => {
		const controller = new AbortController();
		const sheet = new CSSStyleSheet();
		sheet.replaceSync("p{color:red}");
		const events: ReplayEvent[] = [];
		window.replayApp.record({
			emit: (e) => events.push(e),
			signal: controller.signal,
		});
		const count = events.length;
		document.adoptedStyleSheets = [sheet];
		sheet.replaceSync("p{color:green}");
		controller.abort();
		await Promise.resolve();
		return events.length - count;
	});
	expect(afterAbort).toBe(0);
});

test("stylesheet reads settle across snapshots and concurrent recorders", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const host = document.body.appendChild(document.createElement("div"));
		const root = host.attachShadow({ mode: "open" });
		const sheet = new CSSStyleSheet();
		sheet.replaceSync("span { color: red }");
		root.adoptedStyleSheets = [sheet];
		const controller = new AbortController();
		const enqueue = window.queueMicrotask;
		let queued = 0;
		window.queueMicrotask = (task) => {
			queued++;
			enqueue(task);
		};
		try {
			const events: ReplayEvent[] = [];
			const start = () =>
				window.replayApp.record({
					emit: (event) => events.push(event),
					signal: controller.signal,
				});
			const adoptions = () =>
				events.filter((e) => e.type === 3 && e.data.source === 15).length;
			const recorder = start();
			recorder.snapshot();
			recorder.stop();
			const initial = queued;
			const captured = adoptions();
			start();
			start();
			const before = adoptions();
			document.adoptedStyleSheets.push(sheet);
			await Promise.resolve();
			const afterEdit = queued;
			await Promise.resolve();
			return {
				initial,
				captured,
				edits: adoptions() - before,
				idle: queued - afterEdit,
			};
		} finally {
			controller.abort();
			window.queueMicrotask = enqueue;
		}
	});
	expect(result).toEqual({ initial: 0, captured: 2, edits: 2, idle: 0 });
});

test("stylesheet edits inside an adoption callback reach playback", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const first = new CSSStyleSheet();
		const second = new CSSStyleSheet();
		first.replaceSync("p{color:red}");
		second.replaceSync("p{color:rgb(12,34,56)}");
		const events: ReplayEvent[] = [];
		const counts: number[] = [];
		const recorder = window.replayApp.record({
			emit(event) {
				events.push(event);
				if (event.type === 3 && event.data.source === 15) {
					counts.push(event.data.styleIds.length);
					if (counts.length === 1) {
						document.adoptedStyleSheets.push(second);
					}
				}
			},
		});
		document.adoptedStyleSheets.push(first);
		await Promise.resolve();
		await Promise.resolve();
		const beforeStop = counts.slice();
		recorder.stop();
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
		});
		player.seek(player.duration);
		const doc = document.querySelector("iframe")?.contentDocument;
		const label = doc?.querySelector("p");
		const color = label && doc?.defaultView?.getComputedStyle(label).color;
		player.destroy();
		return { beforeStop, counts, color };
	});
	expect(result).toEqual({
		beforeStop: [1, 2],
		counts: [1, 2],
		color: "rgb(12, 34, 56)",
	});
});

test("stopping inside a stylesheet callback drains each pending root once", async ({
	page,
}) => {
	await loadApp(page);
	const ids = await page.evaluate(async () => {
		const shadow = document.body
			.appendChild(document.createElement("div"))
			.attachShadow({ mode: "open" });
		const sheet = new CSSStyleSheet();
		sheet.replaceSync("button{color:blue}");
		const seen: number[] = [];
		const recorder = window.replayApp.record({
			emit(event) {
				if (event.type === 3 && event.data.source === 15) {
					seen.push(event.data.id);
					if (seen.length === 1) {
						recorder.stop();
					}
				}
			},
		});
		document.adoptedStyleSheets.push(sheet);
		shadow.adoptedStyleSheets.push(sheet);
		await Promise.resolve();
		return seen;
	});
	expect(ids).toHaveLength(2);
	expect(new Set(ids).size).toBe(2);
});

test("in-place stylesheet edits apply to both roots and release the browser hooks", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		document.body.innerHTML = "<span>One</span><article></article>";
		const shadow = document
			.querySelector("article")
			?.attachShadow({ mode: "open" });
		if (!shadow) {
			throw new Error("Missing host");
		}
		shadow.innerHTML = "<span>Two</span>";
		const sheet = new CSSStyleSheet();
		sheet.replaceSync("span{color:rgb(12,34,56)}");
		const other = new CSSStyleSheet();
		other.replaceSync("span{color:rgb(65,43,21)}");
		const hooks = () =>
			[Document.prototype, ShadowRoot.prototype].flatMap((proto) => {
				const property = Object.getOwnPropertyDescriptor(
					proto,
					"adoptedStyleSheets"
				);
				return [property?.get, property?.set];
			});
		const original = hooks();
		const events: ReplayEvent[] = [];
		const rec = window.replayApp.record({ emit: (e) => events.push(e) });
		const abort = new AbortController();
		const second: ReplayEvent[] = [];
		window.replayApp.record({
			emit: (e) => second.push(e),
			signal: abort.signal,
		});
		for (const root of [document, shadow]) {
			root.adoptedStyleSheets.push(sheet);
		}
		await Promise.resolve();
		const first = events.slice();
		sheet.insertRule("span{padding-top:7px}", 1);
		await Promise.resolve();
		const edited = events.slice();
		for (const root of [document, shadow]) {
			root.adoptedStyleSheets.splice(0, 1, other);
		}
		abort.abort();
		rec.stop();
		const released = hooks().every((fn, i) => fn === original[i]);
		const results = [first, edited, second, events].map((log) => {
			const player = window.replayApp.createPlayer({
				root: document.body,
				events: log,
			});
			player.seek(player.duration);
			const doc = document.querySelector("iframe")?.contentDocument;
			const styles = [doc, doc?.querySelector("article")?.shadowRoot].map(
				(root) => {
					const el = root?.querySelector("span");
					const style = el && doc?.defaultView?.getComputedStyle(el);
					return [style?.color, style?.paddingTop];
				}
			);
			player.destroy();
			return styles;
		});
		return { results, released };
	});
	const original = ["rgb(12, 34, 56)", "0px"];
	const edited = ["rgb(12, 34, 56)", "7px"];
	const replaced = ["rgb(65, 43, 21)", "0px"];
	expect(result).toEqual({
		released: true,
		results: [original, edited, edited, replaced].map((values) => [
			values,
			values,
		]),
	});
});

test("a moved shadow tree follows stylesheet edits in its new document", async ({
	page,
}) => {
	await loadApp(page);
	const results = await page.evaluate(async () => {
		const app = window.replayApp;
		const colors = [];
		const expected = [];
		for (const move of ["immediate", "delayed", "remove-frame"]) {
			const frame = document.body.appendChild(document.createElement("iframe"));
			const child = frame.contentDocument;
			if (!child) {
				throw new Error("Missing frame");
			}
			const [from, to] =
				move === "remove-frame" ? [child, document] : [document, child];
			if (!from.defaultView || !to.defaultView) {
				throw new Error("Missing window");
			}
			const host = from.body.appendChild(from.createElement("article"));
			const root = host.attachShadow({ mode: "open" });
			const pay = root.appendChild(from.createElement("button"));
			pay.textContent = "Pay";
			const getter = () =>
				Object.getOwnPropertyDescriptor(
					Object.getPrototypeOf(root),
					"adoptedStyleSheets"
				)?.get;
			const original = getter();
			const old = new from.defaultView.CSSStyleSheet();
			old.replaceSync("button{color:red}");
			root.adoptedStyleSheets = [old];
			const next = new to.defaultView.CSSStyleSheet();
			next.replaceSync("button{color:blue}");
			const events: ReplayEvent[] = [];
			const recorder = app.record({
				recordIframes: true,
				emit: (event) => events.push({ ...event, timestamp: events.length }),
			});
			to.body.append(host);
			if (move === "remove-frame") {
				frame.remove();
			}
			if (move !== "immediate") {
				await Promise.resolve();
			}
			root.adoptedStyleSheets = [next];
			await Promise.resolve();
			next.replaceSync("button{color:green}");
			await Promise.resolve();
			const green = events.length - 1;
			const first = to.defaultView.getComputedStyle(pay).color;
			old.replaceSync("button{color:purple}");
			await Promise.resolve();
			next.insertRule("button{color:orange}", 1);
			expected.push(first, to.defaultView.getComputedStyle(pay).color, first);
			recorder.stop();
			if (getter() !== original) {
				throw new Error("Leaked adoptedStyleSheets observer");
			}
			const stage = document.body.appendChild(document.createElement("div"));
			const player = app.createPlayer({ root: stage, events });
			for (const time of [green, player.duration, green]) {
				player.seek(time);
				const top = stage.querySelector("iframe")?.contentDocument;
				const doc =
					to === document ? top : top?.querySelector("iframe")?.contentDocument;
				const button = doc
					?.querySelector("article")
					?.shadowRoot?.querySelector("button");
				colors.push(button && doc?.defaultView?.getComputedStyle(button).color);
			}
			player.destroy();
			stage.remove();
			host.remove();
			frame.remove();
		}
		return { colors, expected };
	});
	expect(results.colors).toEqual(results.expected);
	expect(new Set(results.colors)).toEqual(
		new Set(["rgb(0, 128, 0)", "rgb(255, 165, 0)"])
	);
});

test("reusing a shared sheet sends one definition and keeps every copy current", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const sheet = new CSSStyleSheet();
		sheet.replaceSync("span { color: red }");
		for (let i = 0; i < 10; i++) {
			const host = document.createElement("article");
			const root = host.attachShadow({ mode: "open" });
			root.innerHTML = "<span>Ready</span>";
			root.adoptedStyleSheets = [sheet];
			document.body.append(host);
		}
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		const first = document.querySelector("article");
		if (!first) {
			throw new Error("Missing component");
		}
		document.body.append(first);
		sheet.insertRule("span { padding: 9px }", 1);
		recorder.stop();
		const saved = await window.replayApp.writeReplayFile(events);
		const player = window.replayApp.createPlayer({
			root: document.body,
			events: await window.replayApp.readReplayFile(saved),
		});
		player.seek(player.duration);
		const doc = document.querySelector("iframe")?.contentDocument;
		const styles = Array.from(
			doc?.querySelectorAll("article") ?? [],
			(host) => {
				const span = host.shadowRoot?.querySelector("span");
				const style = span && doc?.defaultView?.getComputedStyle(span);
				return [style?.color, style?.paddingTop];
			}
		);
		player.destroy();
		const definitions = events.flatMap((e) =>
			e.type === 3 && e.data.source === 15 ? (e.data.styles ?? []) : []
		);
		return { styles, definitions: definitions.length };
	});
	expect(result.styles).toEqual(
		Array.from({ length: 10 }, () => ["rgb(255, 0, 0)", "9px"])
	);
	expect(result.definitions).toBe(1);
});

test("a detached shadow host gets the latest shared stylesheet when reattached", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const sheet = new CSSStyleSheet();
		sheet.replaceSync("span { color: red }");
		function badge() {
			const host = document.createElement("article");
			const root = host.attachShadow({ mode: "open" });
			root.innerHTML = "<span>Ready</span>";
			root.adoptedStyleSheets = [sheet];
			document.body.append(host);
			return host;
		}
		const first = badge();
		const second = badge();
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		first.remove();
		second.remove();
		await Promise.resolve();
		sheet.replaceSync("span { color: red } span { color: blue }");
		await Promise.resolve();
		document.body.append(first);
		await Promise.resolve();
		const playerRoot = document.createElement("div");
		sheet.insertRule("span { padding: 7px }");
		recorder.stop();
		document.body.append(playerRoot);
		const player = window.replayApp.createPlayer({ root: playerRoot, events });
		player.seek(player.duration);
		const frame = playerRoot.querySelector("iframe");
		const span = frame?.contentDocument
			?.querySelector("article")
			?.shadowRoot?.querySelector("span");
		if (!span) {
			throw new Error("Missing reattached badge");
		}
		const style = frame?.contentWindow?.getComputedStyle(span);
		const state = { color: style?.color, padding: style?.paddingTop };
		player.destroy();
		return state;
	});
	expect(result).toEqual({ color: "rgb(0, 0, 255)", padding: "7px" });
});

for (const { scale, expected } of [
	{ scale: "none", expected: [64, 119] },
	{ scale: "scale(0.5, 2)", expected: [44.5, 188] },
]) {
	test(`pointer coordinates include nested frame borders and transforms (${scale})`, async ({
		page,
	}) => {
		await loadApp(page);
		const position = await page.evaluate((transform) => {
			function embed(doc: Document) {
				const frame = doc.createElement("iframe");
				frame.style.cssText =
					"position:absolute;left:25px;top:50px;border:2px solid";
				doc.body.append(frame);
				if (!frame.contentDocument) {
					throw new Error("Missing test frame");
				}
				return frame.contentDocument;
			}
			const parent = embed(document);
			const outer = document.querySelector("iframe");
			if (!outer) {
				throw new Error("Missing outer frame");
			}
			outer.style.transformOrigin = "0 0";
			outer.style.transform = transform;
			const nested = embed(parent);
			const view = nested.defaultView;
			if (!view) {
				throw new Error("Missing inner window");
			}
			const events: ReplayEvent[] = [];
			const recorder = window.replayApp.record({
				recordIframes: true,
				emit: (e) => events.push(e),
			});
			nested.body.dispatchEvent(
				new view.MouseEvent("click", {
					bubbles: true,
					clientX: 10,
					clientY: 15,
				})
			);
			const beforeRefresh = events.length;
			recorder.snapshot();
			recorder.stop();
			const root = embed(document).body;
			const player = window.replayApp.createPlayer({
				root,
				events: events.slice(0, beforeRefresh),
			});
			player.seek(player.duration);
			const pointer = root.querySelector<HTMLElement>("iframe + div");
			const frame = root.querySelector("iframe")?.getBoundingClientRect();
			const dot = pointer?.getBoundingClientRect();
			if (!frame || !dot) {
				throw new Error("Missing replay pointer");
			}
			const coordinates = [
				dot.left + dot.width / 2 - frame.left,
				dot.top + dot.height / 2 - frame.top,
			];
			player.append(events.slice(beforeRefresh));
			player.seek(player.duration);
			const hiddenAfterRefresh = pointer?.hidden;
			player.destroy();
			return { coordinates, hiddenAfterRefresh };
		}, scale);
		expect(position).toEqual({
			coordinates: expected,
			hiddenAfterRefresh: true,
		});
	});
}

test("seeking across repeat snapshots keeps the last cursor without replaying a click or borrowing a new target", async ({
	page,
}) => {
	await loadApp(page);
	const positions = await page.evaluate(() => {
		const events: ReplayEvent[] = [];
		let at = 0;
		const recorder = window.replayApp.record({
			emit: (e) => events.push({ ...e, timestamp: at }),
		});
		const button = document.querySelector("button");
		if (!button) throw new Error("Missing control");
		at = 10;
		button.dispatchEvent(
			new MouseEvent("click", { bubbles: true, clientX: 124, clientY: 32 })
		);
		button.before(document.createElement("div"));
		at = 20;
		recorder.snapshot();
		at = 30;
		recorder.snapshot();
		at = 40;
		button.dispatchEvent(
			new PointerEvent("pointermove", {
				bubbles: true,
				clientX: 255,
				clientY: 55,
			})
		);
		at = 50;
		recorder.snapshot();
		at = 60;
		history.pushState(null, "", "/finished");
		recorder.snapshot();
		recorder.stop();
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
		});
		const frame = document.querySelector("iframe");
		const cursor = frame?.nextElementSibling;
		if (!frame || !(cursor instanceof HTMLElement))
			throw new Error("Missing player");
		const path = [30, 50, 20, 0, 10, 60, 30].map((time) => {
			player.seek(time);
			if (cursor.hidden) return null;
			const rect = cursor.getBoundingClientRect();
			const origin = frame.getBoundingClientRect();
			return [
				rect.left + rect.width / 2 - origin.left,
				rect.top + rect.height / 2 - origin.top,
				!!frame.contentDocument?.querySelector("[data-rr-hover]"),
				cursor.getAnimations().length,
			];
		});
		player.destroy();
		return path;
	});
	const clickPosition = [124, 32, false, 0];
	expect(positions).toEqual([
		clickPosition,
		[255, 55, false, 0],
		clickPosition,
		null,
		[124, 32, true, 1],
		null,
		clickPosition,
	]);
});

test("appended snapshots distinguish late mouse batches from touch and resize", async ({
	page,
}) => {
	await loadApp(page);
	const markers = await page.evaluate(() => {
		const events: ReplayEvent[] = [];
		window.replayApp
			.recordDOM({
				emit: (e) => events.push({ ...e, timestamp: 0 }),
			})
			.stop();
		const snapshot = events.find((e) => e.type === 2);
		if (!snapshot) throw new Error("Missing page");
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
		});
		const frame = document.querySelector("iframe");
		const marker = frame?.nextElementSibling;
		if (!frame || !(marker instanceof HTMLElement))
			throw new Error("Missing pointer");
		const id = snapshot.data.node.id;
		const visible = [];
		for (const data of [
			{ source: 1, positions: [{ id, x: 99, y: 8, timeOffset: -25 }] },
			{ source: 6, positions: [{ id, x: 99, y: 8, timeOffset: 0 }] },
			{ source: 2, type: 9, id, x: 99, y: 8 },
			{ source: 4, width: 600, height: 500 },
		] satisfies IncrementalData[]) {
			const start = player.duration;
			const click: ReplayEvent = {
				type: 3,
				timestamp: start + 20,
				data: { source: 2, type: 2, id, x: 70, y: 80 },
			};
			player.append([click, { type: 3, timestamp: start + 30, data }]);
			player.append([{ ...snapshot, timestamp: start + 40 }]);
			player.seek(start + 40);
			const rect = marker.getBoundingClientRect();
			visible.push(
				marker.hidden
					? null
					: rect.left + rect.width / 2 - frame.getBoundingClientRect().left
			);
		}
		const start = player.duration;
		player.append([
			{ ...snapshot, timestamp: start + 10 },
			{
				type: 3,
				timestamp: start + 20,
				data: { source: 1, positions: [{ id, x: 101, y: 7, timeOffset: -40 }] },
			},
			{ ...snapshot, timestamp: start + 30 },
		]);
		for (const offset of [15, 30]) {
			player.seek(start + offset);
			visible.push(marker.hidden ? null : marker.getBoundingClientRect().x);
		}
		player.destroy();
		return visible;
	});
	expect(markers).toEqual([70, null, null, null, null, null]);
});

test("cursor and scroll follow playback time across edits, seeks, and idle gaps", async ({
	page,
}) => {
	await loadApp(page);
	const positions = await page.evaluate(async () => {
		const events: ReplayEvent[] = [];
		const pane = document.createElement("section");
		pane.style.cssText = "height:50px;overflow:auto";
		pane.innerHTML = '<div style="height:2000px"></div>';
		document.body.append(pane);
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		pane.dispatchEvent(new Event("scroll"));
		recorder.stop();
		const scroll = events.findLast(
			(event) => event.type === 3 && event.data.source === 3
		);
		if (scroll?.type !== 3 || scroll.data.source !== 3) {
			throw new Error("Missing scroll target");
		}
		const id = scroll.data.id;
		const move = (
			timestamp: number,
			x: number,
			timeOffset = 0
		): ReplayEvent => ({
			type: 3,
			timestamp,
			data: { source: 1, positions: [{ id, x, y: 20, timeOffset }] },
		});
		const track: ReplayEvent[] = [
			...events.map((event) => ({ ...event, timestamp: 0 })),
			move(0, 10),
			{
				type: 3,
				timestamp: 15,
				data: {
					source: 0,
					texts: [],
					attributes: [{ id, attributes: { class: "moving" } }],
					adds: [],
					removes: [],
				},
			},
			move(65, 110, -15),
			{
				type: 3,
				timestamp: 75,
				data: { source: 2, type: 2, id, x: 110, y: 20 },
			},
			{ type: 3, timestamp: 100, data: { source: 3, id, x: 0, y: 200 } },
			move(2000, 510),
			{
				type: 3,
				timestamp: 2025,
				data: { source: 2, type: 2, id, x: 520, y: 20 },
			},
			move(2050, 710),
		];
		const player = window.replayApp.createPlayer({
			root: document.body,
			events: await window.replayApp.readReplayFile(
				await window.replayApp.writeReplayFile(track)
			),
		});
		const frame = document.querySelector("iframe");
		const dot = frame?.nextElementSibling;
		if (!frame || !dot) {
			throw new Error("Missing player");
		}
		const results = [
			0, 25, 35, 25, 50, 75, 100, 700, 2000, 2015, 2025, 2030, 2050,
		].map((t) => {
			player.seek(t);
			const bounds = dot.getBoundingClientRect();
			const pointerX = Math.round(
				bounds.left + bounds.width / 2 - frame.getBoundingClientRect().left
			);
			return [
				pointerX,
				frame.contentDocument?.querySelector("body > section")?.scrollTop,
			];
		});
		player.destroy();
		return results;
	});
	expect(positions).toEqual([
		[10, 0],
		[60, 50],
		[80, 70],
		[60, 50],
		[110, 100],
		[110, 150],
		[110, 200],
		[110, 200],
		[510, 200],
		[510, 200],
		[520, 200],
		[520, 200],
		[710, 200],
	]);
});

test("lone scrolls glide in and land on the recorded offset at the recorded time", async ({
	page,
}) => {
	await loadApp(page);
	const offsets = await page.evaluate(async () => {
		const events: ReplayEvent[] = [];
		const panes = ["first", "second"].map((name) => {
			const pane = document.createElement("section");
			pane.className = name;
			pane.style.cssText = "height:50px;overflow:auto";
			pane.innerHTML = '<div style="height:2000px"></div>';
			document.body.append(pane);
			return pane;
		});
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		for (const pane of panes) {
			pane.dispatchEvent(new Event("scroll"));
		}
		recorder.stop();
		const [first, second] = events.flatMap((event) =>
			event.type === 3 && event.data.source === 3 ? [event.data.id] : []
		);
		if (first === undefined || second === undefined) {
			throw new Error("Missing scroll targets");
		}
		const scroll = (timestamp: number, id: number, y: number): ReplayEvent => ({
			type: 3,
			timestamp,
			data: { source: 3, id, x: 0, y },
		});
		const track: ReplayEvent[] = [
			...events
				.filter(
					(event) =>
						!(
							event.type === 3 &&
							event.data.source === 3 &&
							event.data.id === second
						)
				)
				.map((event) => ({ ...event, timestamp: 0 })),
			scroll(400, second, 200),
			scroll(1000, first, 320),
			scroll(1000, second, 520),
		];
		const player = window.replayApp.createPlayer({
			root: document.body,
			events: track,
		});
		const doc = document.querySelector("iframe")?.contentDocument;
		const results = [
			0, 100, 250, 400, 700, 850, 925, 1000, 850, 600, 850, 700,
		].map((t) => {
			player.seek(t);
			return [".first", ".second"].map((selector) =>
				Math.round(doc?.querySelector(selector)?.scrollTop ?? -1)
			);
		});
		player.destroy();
		return results;
	});
	expect(offsets).toEqual([
		[0, 0],
		[0, 0],
		[0, 100],
		[0, 200],
		[0, 200],
		[160, 360],
		[270, 470],
		[320, 520],
		[160, 360],
		[0, 200],
		[160, 360],
		[0, 200],
	]);
});

test("delayed pointer batches straddle edits without moving the edits or crossing snapshots", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const initial: ReplayEvent[] = [];
		window.replayApp
			.recordDOM({ emit: (e) => initial.push({ ...e, timestamp: 0 }) })
			.stop();
		const snapshot = initial.find((e) => e.type === 2);
		if (!snapshot) {
			throw new Error("Missing snapshot");
		}
		function buttonId(node: SerializedNode): number | undefined {
			if (node.type === 2 && node.tagName === "button") {
				return node.id;
			}
			if ("childNodes" in node) {
				for (const child of node.childNodes) {
					const id = buttonId(child);
					if (id !== undefined) {
						return id;
					}
				}
			}
			return undefined;
		}
		const id = buttonId(snapshot.data.node);
		if (!id) {
			throw new Error("No button");
		}
		const edit: ReplayEvent = {
			type: 3,
			timestamp: 150,
			data: {
				source: 0,
				adds: [],
				removes: [],
				texts: [],
				attributes: [{ id, attributes: { class: "updated" } }],
			},
		};
		const batch: ReplayEvent = {
			type: 3,
			timestamp: 200,
			data: {
				source: 1,
				positions: [
					{ id, x: 10, y: 10, timeOffset: -100 },
					{ id, x: 110, y: 10, timeOffset: 0 },
				],
			},
		};
		const root = document.createElement("div");
		document.body.append(root);
		const observations = [];
		for (const stream of [false, true]) {
			const player = window.replayApp.createPlayer({
				root,
				skipInactive: true,
				events: stream ? [...initial, edit] : [...initial, edit, batch],
			});
			if (stream) {
				player.seek(150);
				player.append(
					window.replayApp.decodeReplay(window.replayApp.encodeReplay([batch]))
				);
			}
			const frame = root.querySelector("iframe");
			const dot = frame?.nextElementSibling;
			if (!frame || !dot) {
				throw new Error("No player");
			}
			const read = (t: number) => {
				player.seek(t);
				const box = dot.getBoundingClientRect();
				return [
					Math.round(
						box.left + box.width / 2 - frame.getBoundingClientRect().left
					),
					frame.contentDocument?.querySelector("button")?.className,
				];
			};
			const positions = [100, 125, 150, 175, 200, 125].map(read);
			player.append([
				{ ...snapshot, timestamp: 260 },
				{ ...batch, timestamp: 300 },
			]);
			observations.push([...positions, read(225), read(260), read(300)]);
			player.destroy();
		}
		return observations;
	});
	const positions = [
		[10, ""],
		[35, ""],
		[60, "updated"],
		[85, "updated"],
		[110, "updated"],
		[35, ""],
		[110, "updated"],
		[10, ""],
		[110, ""],
	];
	expect(result).toEqual([positions, positions]);
});

test("keyboard and scripted clicks keep the target without moving the pointer to the origin", async ({
	page,
}) => {
	await loadApp(page);
	await page.evaluate(() => {
		document.body.innerHTML =
			'<button data-replay-label="corner" style="position:fixed;top:0;left:0;border-radius:0">Menu</button><button style="margin:64px" data-replay-label="apply">Apply</button>';
		window.checkoutEvents = [];
		window.timeline = [];
		window.checkoutRecorder = window.replayApp.record({
			emit: (event) => window.checkoutEvents.push(event),
		});
		window.activityRecorder = window.replayApp.recordHeadless({
			emit: (event) => window.timeline.push(event),
		});
	});
	await page.mouse.click(0, 0);
	await page.mouse.move(342, 213);
	const apply = page.getByText("Apply");
	await apply.press("Enter");
	await apply.press("Space");
	const result = await page.evaluate(() => {
		document.querySelectorAll("button")[1]?.click();
		window.checkoutRecorder.stop();
		window.activityRecorder.stop();
		const { createPlayer, extractTimeline, encodeReplay, decodeReplay } =
			window.replayApp;
		const events = decodeReplay(encodeReplay(window.checkoutEvents));
		const clicks = (trace: Iterable<TimelineEvent>) =>
			[...trace].flatMap((e) =>
				e.kind === "click" ? [[e.target?.label, e.x ?? null, e.y ?? null]] : []
			);
		const player = createPlayer({ root: document.body, events });
		player.seek(player.duration);
		const frame = document.querySelector("iframe");
		const dot = frame?.nextElementSibling?.getBoundingClientRect();
		if (!frame || !dot) {
			throw new Error("Missing pointer");
		}
		const bounds = frame.getBoundingClientRect();
		player.destroy();
		return {
			saved: clicks(extractTimeline(events)),
			live: clicks(window.timeline),
			point: [
				dot.left + dot.width / 2 - bounds.left,
				dot.top + dot.height / 2 - bounds.top,
			],
		};
	});
	const clicks = [
		["corner", 0, 0],
		["apply", null, null],
		["apply", null, null],
		["apply", null, null],
	];
	expect(result).toEqual({ saved: clicks, live: clicks, point: [342, 213] });
});

test("batched moves keep their timing and cross controls smoothly without hovering early", async ({
	page,
}) => {
	await loadApp(page);
	await page.clock.install({ time: 1_800_000_000_000 });
	await page.clock.pauseAt(1_800_000_010_000);
	await page.evaluate(() => {
		window.checkoutEvents = [];
		window.checkoutRecorder = window.replayApp.record({
			emit: (event) => window.checkoutEvents.push(event),
		});
	});
	for (const [i, tag] of ["button", "p", "main", "button"].entries()) {
		await page
			.locator(tag)
			.dispatchEvent("pointermove", { clientX: 10 + i * 50, clientY: 20 });
		await page.clock.runFor(50);
	}
	const result = await page.evaluate(() => {
		document.querySelector("button")?.click();
		window.checkoutRecorder.stop();
		const { createPlayer, extractTimeline, encodeReplay, decodeReplay } =
			window.replayApp;
		const events = decodeReplay(encodeReplay(window.checkoutEvents));
		const actions = [...extractTimeline(events, { recordMovement: true })];
		const player = createPlayer({ root: document.body, events });
		const frame = document.querySelector("iframe");
		const dot = frame?.nextElementSibling;
		if (!frame || !dot) {
			throw new Error("Missing pointer");
		}
		const path = [25, 50, 75, 125, 150, 75].map((at) => {
			player.seek(at);
			const rect = dot.getBoundingClientRect();
			return [
				rect.left + rect.width / 2 - frame.getBoundingClientRect().left,
				frame.contentDocument
					?.querySelector("button")
					?.hasAttribute("data-rr-hover"),
			];
		});
		player.destroy();
		return {
			path,
			batches: events.flatMap((event) =>
				event.type === 3 && event.data.source === 1
					? [event.data.positions.length]
					: []
			),
			times: actions
				.filter((item) => item.kind === "move" || item.kind === "click")
				.map((item) => item.offsetMs),
		};
	});
	expect(result.batches).toEqual([1, 3]);
	expect(result.times).toEqual([0, 50, 100, 150, 200]);
	expect(result.path).toEqual([
		[35, true],
		[60, false],
		[85, false],
		[135, false],
		[160, true],
		[85, false],
	]);
});

test("queued movement respects privacy, source changes and page exit", async ({
	page,
}) => {
	await loadApp(page);
	await page.clock.install({ time: 1_800_000_000_000 });
	await page.clock.pauseAt(1_800_000_010_000);
	await page.evaluate(() => {
		window.checkoutEvents = [];
		window.checkoutRecorder = window.replayApp.record({
			emit: (event) => window.checkoutEvents.push(event),
		});
	});
	for (const [i, tag] of ["main", "p", "button", "main"].entries()) {
		await page.locator(tag).dispatchEvent("pointermove", { clientX: i + 1 });
		await page.clock.runFor(50);
	}
	const moves = await page.evaluate(() => {
		document.querySelector("p")?.remove();
		document.querySelector("button")?.setAttribute("data-replay-block", "");
		document.querySelector("main")?.dispatchEvent(
			new PointerEvent("pointermove", {
				clientX: 5,
				pointerType: "touch",
				bubbles: true,
			})
		);
		window.dispatchEvent(new Event("pagehide"));
		window.checkoutRecorder.stop();
		return window.checkoutEvents.flatMap(({ data }) =>
			"positions" in data
				? data.positions.map((point) => [data.source, point.x])
				: []
		);
	});
	expect(moves).toEqual([
		[1, 1],
		[1, 2],
		[1, 4],
		[6, 5],
	]);
});

test("a hover menu can disappear before the final pointer sample is due", async ({
	page,
}) => {
	await loadApp(page);
	await page.clock.install({ time: 1_800_000_000_000 });
	await page.clock.pauseAt(1_800_000_010_000);
	const path = await page.evaluate(async () => {
		const events: ReplayEvent[] = [];
		const menu = document.createElement("nav");
		document.body.append(menu);
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		for (const clientX of [10, 30]) {
			menu.dispatchEvent(
				new PointerEvent("pointermove", { bubbles: true, clientX })
			);
		}
		menu.remove();
		await Promise.resolve();
		recorder.stop();
		return events.flatMap(({ data }) =>
			"positions" in data ? data.positions.map(({ x }) => x) : []
		);
	});
	expect(path).toEqual([10, 30]);
});

test("snapshot preserves outstanding moves and a frame change starts a new path", async ({
	page,
}) => {
	await loadApp(page);
	await page.clock.install({ time: 1_800_000_000_000 });
	await page.clock.pauseAt(1_800_000_010_000);
	await page.evaluate(() => {
		const frame = document.createElement("iframe");
		frame.style.cssText = "position:absolute;left:200px;top:0;border:0";
		document.body.append(frame);
		window.checkoutEvents = [];
		window.checkoutRecorder = window.replayApp.record({
			recordIframes: true,
			emit: (event) => window.checkoutEvents.push(event),
		});
	});
	await page.locator("button").dispatchEvent("pointermove", { clientX: 10 });
	await page.clock.runFor(50);
	await page.locator("button").dispatchEvent("pointermove", { clientX: 60 });
	await page.clock.runFor(50);
	await page.evaluate(() => window.checkoutRecorder.snapshot());
	await page.locator("button").dispatchEvent("pointermove", { clientX: 100 });
	await page.clock.runFor(50);
	await page
		.frameLocator("iframe")
		.locator("body")
		.dispatchEvent("pointermove", { clientX: 50 });
	const result = await page.evaluate(() => {
		window.checkoutRecorder.stop();
		const events = window.checkoutEvents;
		const moves = [
			...window.replayApp.extractTimeline(events, { recordMovement: true }),
		].flatMap((action) => (action.kind === "move" ? [action.offsetMs] : []));
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
		});
		const dot = document.querySelector("iframe + div > iframe + div");
		if (!dot || !dot.previousElementSibling) {
			throw new Error("Missing cursor");
		}
		const left = dot.previousElementSibling.getBoundingClientRect().left;
		const path = [125, 150].map((at) => {
			player.seek(at);
			const rect = dot.getBoundingClientRect();
			return rect.left + rect.width / 2 - left;
		});
		player.destroy();
		return { moves, path };
	});
	expect(result).toEqual({ moves: [0, 50, 100, 150], path: [100, 250] });
});

test("a visibility change releases deferred panes without waiting for a paint", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		const pane = document.createElement("aside");
		pane.style.cssText = "overflow:auto;height:40px";
		pane.innerHTML = '<div style="height:200px"></div>';
		document.body.append(pane);
		pane.scrollTop = 78;
		await Promise.resolve();
		document.dispatchEvent(new Event("visibilitychange"));
		const positions = events.flatMap((event) =>
			event.type === 3 && event.data.source === 3 ? [event.data.y] : []
		);
		pane.remove();
		recorder.stop();
		return positions;
	});
	expect(result).toEqual([78]);
});

test("insertion batches defer scroll reads and retain offsets through moves and an immediate stop", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		let reads = 0;
		for (let i = 0; i < 100; i++) {
			const row = document.createElement("article");
			Object.defineProperty(row, "scrollTop", {
				get() {
					reads++;
					return Reflect.get(Element.prototype, "scrollTop", this);
				},
			});
			document.body.append(row);
			await Promise.resolve();
		}
		const beforeLayout = reads;
		const main = document.querySelector("main");
		if (!main) {
			throw new Error("Missing host");
		}
		function pane() {
			const node = document.createElement("aside");
			node.style.cssText = "overflow:auto;width:80px;height:50px";
			node.innerHTML = '<div style="height:300px;width:400px"></div>';
			document.body.append(node);
			return node;
		}
		const moved = pane();
		const removed = pane();
		removed.scrollTop = 100;
		await Promise.resolve();
		removed.remove();
		main.append(moved);
		moved.scrollTo(12, 52);
		await Promise.resolve();
		pane().scrollTo(25, 65);
		recorder.stop();
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
		});
		player.seek(player.duration);
		const doc = document.querySelector("iframe")?.contentDocument;
		const offsets = Array.from(doc?.querySelectorAll("aside") ?? [], (pane) => [
			pane.scrollLeft,
			pane.scrollTop,
		]);
		const rows = doc?.querySelectorAll("article").length;
		player.destroy();
		return {
			beforeLayout,
			offsets,
			rows,
			scrolls: events.flatMap((event) =>
				event.type === 3 && event.data.source === 3 ? [event.data.y] : []
			),
		};
	});
	expect(result).toEqual({
		beforeLayout: 0,
		rows: 100,
		offsets: [
			[12, 52],
			[25, 65],
		],
		scrolls: [52, 65],
	});
});

test("late samples correct a previewed pointer without replacing the page at a time tie", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const initial: ReplayEvent[] = [];
		window.replayApp
			.recordDOM({ emit: (e) => initial.push({ ...e, timestamp: 0 }) })
			.stop();
		const pointer = (
			timestamp: number,
			id: number,
			x: number,
			timeOffset = 0
		): ReplayEvent => ({
			type: 3,
			timestamp,
			data: { source: 1, positions: [{ id, x, y: 15, timeOffset }] },
		});
		const player = window.replayApp.createPlayer({
			root: document.body,
			events: [
				...initial,
				pointer(0, 3, 10),
				pointer(100, 3, 110),
				pointer(200, 3, 210),
			],
		});
		const frame = document.querySelector("iframe");
		const original = frame?.contentDocument?.body;
		const dot = frame?.nextElementSibling;
		if (!dot || !original) {
			throw new Error("Missing replay");
		}
		const x = () => dot.getBoundingClientRect().left;
		player.seek(50);
		const interpolated = x();
		player.append([pointer(200, 3, 160, -50)]);
		const unchanged = x();
		player.append([pointer(200, 4, 80, -110)]);
		const corrected = x();
		player.seek(0);
		player.append([pointer(250, 3, 30, -250)]);
		const result = {
			interpolated,
			unchanged,
			corrected,
			same: original === frame?.contentDocument?.body,
		};
		player.destroy();
		return result;
	});
	expect(result.same).toBe(true);
	expect(result.unchanged).toBe(result.interpolated);
	expect(result.interpolated - result.corrected).toBeCloseTo(
		50 - (70 * 50) / 90,
		1
	);
});

test("a queued scroll never reads positions from a later consent gap", async ({
	page,
}) => {
	await loadApp(page);
	await page.clock.install({ time: 1_800_000_000_000 });
	await page.clock.pauseAt(1_800_000_010_000);
	const result = await page.evaluate(() => {
		let allowed = true;
		const pane = document.body.appendChild(document.createElement("section"));
		pane.style.cssText = "height:50px;overflow:auto";
		pane.innerHTML = '<div style="height:1000px"></div>';
		const saved: ReplayEvent[] = [];
		const live: TimelineEvent[] = [];
		const visual = window.replayApp.record({
			active: () => allowed,
			emit: (e) => saved.push(e),
		});
		const headless = window.replayApp.recordHeadless({
			active: () => allowed,
			emit: (e) => live.push(e),
		});
		for (const y of [10, 20, 900]) {
			allowed = y !== 900;
			pane.scrollTop = y;
			pane.dispatchEvent(new Event("scroll"));
		}
		allowed = true;
		visual.stop();
		headless.stop();
		return { live, saved };
	});
	for (const timeline of [result.live, [...extractTimeline(result.saved)]]) {
		expect(timeline.flatMap((e) => (e.kind === "scroll" ? [e.y] : []))).toEqual(
			[10, 20]
		);
	}
});

test("stopping saves the last pointer and every scrolled pane, aborting discards pending motion", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		function pane() {
			const target = document.createElement("section");
			target.className = "pane";
			target.style.cssText = "height:50px;overflow:auto";
			target.innerHTML = '<div style="height:1000px"></div>';
			document.body.append(target);
			return target;
		}
		const a = pane();
		const b = pane();
		function scroll(target: HTMLElement, top: number) {
			target.scrollTop = top;
			target.dispatchEvent(new Event("scroll"));
		}
		const move = (x: number) =>
			a.dispatchEvent(
				new PointerEvent("pointermove", { clientX: x, bubbles: true })
			);
		const events: ReplayEvent[] = [];
		const rec = window.replayApp.record({ emit: (e) => events.push(e) });
		scroll(a, 10);
		scroll(b, 40);
		scroll(a, 80);
		move(10);
		move(90);
		rec.stop();
		for (const event of events) {
			event.timestamp = 0;
		}
		const player = window.replayApp.createPlayer({
			root: document.body,
			events: window.replayApp.decodeReplay(
				window.replayApp.encodeReplay(events)
			),
		});
		player.seek(player.duration);
		const frame = document.querySelector("iframe");
		const panes = Array.from(
			frame?.contentDocument?.querySelectorAll(".pane") ?? [],
			(el) => el.scrollTop
		);
		const future: ReplayEvent[] = [];
		for (const event of events) {
			if (
				event.type === 3 &&
				event.data.source === 3 &&
				[80, 40].includes(event.data.y)
			) {
				future.push({
					...event,
					timestamp: 100,
					data: { ...event.data, y: event.data.y + 100 },
				});
			}
		}
		player.append(future);
		player.seek(player.duration - 50);
		const halfway = Array.from(
			frame?.contentDocument?.querySelectorAll(".pane") ?? [],
			(el) => el.scrollTop
		);
		const lastMove = events.findLast(
			(event) => event.type === 3 && event.data.source === 1
		);
		const x =
			lastMove?.type === 3 && lastMove.data.source === 1
				? lastMove.data.positions.at(-1)?.x
				: null;
		player.destroy();
		const controller = new AbortController();
		const discard = window.replayApp.record({
			signal: controller.signal,
			emit: (e) => events.push(e),
		});
		scroll(a, 25);
		move(25);
		scroll(b, 99);
		move(99);
		const count = events.length;
		controller.abort();
		discard.stop();
		return { panes, halfway, x, afterAbort: events.length - count };
	});
	expect(result).toEqual({
		panes: [80, 40],
		halfway: [130, 90],
		x: 90,
		afterAbort: 0,
	});
});

test("replay files remain readable when native gzip is unavailable", async ({
	page,
}) => {
	await loadApp(page);
	const state = await page.evaluate(async () => {
		const events: ReplayEvent[] = [];
		window.replayApp.recordDOM({ emit: (e) => events.push(e) }).stop();
		Reflect.deleteProperty(window, "CompressionStream");
		Reflect.deleteProperty(window, "DecompressionStream");
		const file = await window.replayApp.writeReplayFile(events);
		const restored = await window.replayApp.readReplayFile(file);
		return { type: file.type, events, restored };
	});
	expect(state.type).toBe("application/json");
	expect(state.restored).toEqual(state.events);
});

test.describe("rrweb 2.4.0 recordings", () => {
	test.beforeEach(async ({ page }) => {
		await loadApp(page);
		await page.evaluate((files) => {
			window.inspectReplay = (name, offsets, read) => {
				const root = document.createElement("div");
				document.body.append(root);
				const { createPlayer, decodeReplay, encodeReplay } = window.replayApp;
				const events: ReplayEvent[] = JSON.parse(files[name]);
				const player = createPlayer({
					root,
					events: decodeReplay(encodeReplay(events)),
				});
				try {
					return offsets.map((offset) => {
						player.seek(offset);
						const doc = root.querySelector("iframe")?.contentDocument;
						if (!doc) {
							throw new Error("Missing playback document");
						}
						return read(doc);
					});
				} finally {
					player.destroy();
					root.remove();
				}
			};
		}, fixtures.recordings);
	});

	test("streaming every event and seeking a complete file restore the same page", async ({
		page,
	}) => {
		const mismatches = await page.evaluate((recordings) => {
			const { createPlayer, decodeReplay, encodeReplay } = window.replayApp;
			const root = document.createElement("div");
			document.body.append(root);
			function state(player: ReplayPlayer) {
				const doc = root.querySelector("iframe")?.contentDocument;
				if (!doc?.body) {
					throw new Error("Missing playback document");
				}
				return JSON.stringify([
					player.currentTime,
					doc.documentElement.outerHTML,
					Array.from(doc.styleSheets, (s) =>
						Array.from(s.cssRules, (r) => r.cssText)
					),
					Array.from(
						doc.querySelectorAll("input,textarea,select"),
						(field) => "value" in field && field.value
					),
					Array.from(
						doc.querySelectorAll("iframe"),
						(f) => f.contentDocument?.documentElement.outerHTML
					),
					Array.from(
						doc.querySelectorAll("*"),
						(el) => el.shadowRoot?.innerHTML
					).filter(Boolean),
				]);
			}
			const differences = [];
			for (const [name, json] of Object.entries(recordings)) {
				const events: ReplayEvent[] = JSON.parse(json);
				const full = createPlayer({ root, events });
				full.seek(full.duration);
				const expected = state(full);
				full.destroy();
				const streamed = createPlayer({ root, events: [], skipInactive: true });
				for (const event of events) {
					streamed.append(decodeReplay(encodeReplay([event])));
					streamed.seek(streamed.duration);
				}
				if (state(streamed) !== expected) {
					differences.push([name, "streamed"]);
				}
				streamed.seek(0);
				streamed.seek(streamed.duration);
				if (state(streamed) !== expected) {
					differences.push([name, "rewound"]);
				}
				streamed.destroy();
			}
			root.remove();
			return differences;
		}, fixtures.recordings);
		expect(mismatches).toEqual([]);
	});

	test("media time follows play, pause, snapshot and rewind without loading a video", async ({
		page,
	}) => {
		const states = await page.evaluate(() => {
			const times = (doc: Document) => {
				const video = doc.querySelector("video");
				if (!video || video.currentSrc || !video.muted) {
					throw new Error("Expected a muted offline player");
				}
				return Number(video.currentTime.toFixed(2));
			};
			return [
				window.inspectReplay(
					"video-playback",
					[6500, 21_000, 22_000, 6500],
					times
				),
				window.inspectReplay(
					"video-playback-on-full-snapshot",
					[6500, 3500, 6500],
					times
				),
			];
		});
		expect(states).toEqual([
			[5, 20.09, 20.09, 5],
			[6.37, 3.37, 6.37],
		]);
	});

	test("embedded canvas images paint inside frames without fetching external content", async ({
		page,
	}) => {
		await page.evaluate((file) => {
			const events: ReplayEvent[] = JSON.parse(file);
			window.checkoutPlayer = window.replayApp.createPlayer({
				root: document.body,
				events,
			});
			window.checkoutPlayer.seek(550);
		}, fixtures.recordings["canvas-in-iframe"]);
		const canvases = page
			.frameLocator("iframe")
			.frameLocator("iframe")
			.locator("canvas");
		await expect
			.poll(async () => {
				const shots = await Promise.all(
					(await canvases.all()).map((canvas) => canvas.screenshot())
				);
				return await page.evaluate(
					(sources) =>
						Promise.all(
							sources.map(async (source) => {
								const image = new Image();
								image.src = source;
								await image.decode();
								const context = document
									.createElement("canvas")
									.getContext("2d");
								context?.drawImage(image, 0, 0);
								const [first, ...rest] = new Uint32Array(
									context?.getImageData(0, 0, 10, 10).data.buffer ??
										new ArrayBuffer(0)
								);
								return rest.some((pixel) => pixel !== first);
							})
						),
					shots.map(
						(shot) => `data:image/png;base64,${shot.toString("base64")}`
					)
				);
			})
			.toEqual([false, true]);
		await page.evaluate(() => window.checkoutPlayer.destroy());
	});

	test("WebGL commands remain inert while subsequent DOM edits still play", async ({
		page,
	}) => {
		const state = await page.evaluate((file) => {
			const events: ReplayEvent[] = JSON.parse(file);
			const player = window.replayApp.createPlayer({
				root: document.body,
				events,
			});
			player.seek(player.duration);
			const doc = document.querySelector("iframe")?.contentDocument;
			const canvas = doc?.querySelector("canvas");
			const pixel = canvas?.getContext("2d")?.getImageData(0, 0, 1, 1).data[3];
			player.append([
				{
					timestamp: events.at(-1)?.timestamp ?? 0,
					type: 3,
					data: {
						source: 0,
						adds: [],
						removes: [],
						texts: [],
						attributes: [{ id: 16, attributes: { width: "320" } }],
					},
				},
			]);
			const result = [
				canvas?.width,
				canvas?.height,
				pixel,
				doc?.scripts.length,
			];
			player.destroy();
			return result;
		}, fixtures.recordings.webgl);
		expect(state).toEqual([320, 100, 0, 0]);
	});

	test("dialogs keep top-layer state across mode changes, additions and rewinds", async ({
		page,
	}) => {
		const states = await page.evaluate(() =>
			window.inspectReplay(
				"dialog-playback",
				[132, 1500, 2000, 2500, 2600, 2700, 3000, 3500, 4000, 2000],
				(doc) => [
					doc.querySelectorAll("dialog[open]").length,
					doc.querySelectorAll("dialog:modal").length,
				]
			)
		);
		expect(states).toEqual([
			[0, 0],
			[1, 0],
			[0, 0],
			[1, 1],
			[1, 0],
			[1, 1],
			[1, 0],
			[1, 1],
			[2, 2],
			[0, 0],
		]);
	});

	test("pointer down and frame-to-shadow transitions update hover", async ({
		page,
	}) => {
		const result = await page.evaluate(() => {
			const background = window.inspectReplay("hover", [110, 20], (doc) => {
				const target = doc.querySelector("div");
				return (
					target && doc.defaultView?.getComputedStyle(target).backgroundColor
				);
			});
			const route = window.inspectReplay(
				"iframe-shadowdom-hover",
				[550, 1050, 1550],
				(doc) => {
					const frame = doc.querySelector("iframe")?.contentDocument;
					return [
						frame?.querySelector("span")?.hasAttribute("data-rr-hover"),
						frame
							?.querySelector("div")
							?.shadowRoot?.querySelector("div")
							?.hasAttribute("data-rr-hover"),
					];
				}
			);
			return { background, route };
		});
		expect(result.background).toEqual(["rgb(255, 215, 0)", "rgba(0, 0, 0, 0)"]);
		expect(result.route).toEqual([
			[true, false],
			[false, true],
			[true, false],
		]);
	});

	test("seeks restore nested pages, shadow trees, selections and scroll positions", async ({
		page,
	}) => {
		const state = await page.evaluate(() => {
			const read = window.inspectReplay;
			return {
				order: read("ordering", [31, 21, 31], (d) => d.body.textContent),
				selection: read("selection", [360, 410], (d) => {
					const r = d.getSelection()?.getRangeAt(0);
					return [r?.startOffset, r?.endOffset];
				}),
				scroll: read("scroll", [550, 1050, 1550, 2050], (d) => [
					d.querySelector("#container")?.scrollTop ?? null,
					d.defaultView?.scrollY,
				]),
				nested: read(
					"scroll-with-parent-styles",
					[550, 1050, 2050],
					(d) => d.querySelector(".container")?.scrollTop ?? null
				),
				frames: read("iframe", [250, 550, 1050, 1550, 2050, 2550], (d) => {
					const frames = d.querySelectorAll("iframe");
					const inner = frames[1]?.contentDocument?.querySelectorAll("iframe");
					const fourth = inner?.[1]?.contentDocument;
					return [
						frames.length,
						inner?.length ?? 0,
						fourth?.title ?? "",
						!!fourth?.querySelector("iframe"),
					];
				}),
				shadow: read("shadow-dom", [550, 1050], (d) => {
					const root = d.querySelector("body > div")?.shadowRoot;
					return [
						root?.querySelector("span")?.textContent,
						root?.querySelector("div")?.shadowRoot?.querySelector("span")
							?.textContent ?? null,
					];
				}),
				replacement: read("document-replacement", [110, 510], (d) => [
					d.documentElement.lang,
					!!d.head,
					!!d.body,
					!!d.doctype,
				]),
			};
		});
		expect(state).toEqual({
			order: ["Final - correct", "Initial", "Final - correct"],
			selection: [
				[5, 15],
				[11, 6],
			],
			scroll: [
				[0, 0],
				[2500, 0],
				[2500, 250],
				[null, 0],
			],
			nested: [0, 800, null],
			frames: [
				[0, 0, "", false],
				[1, 0, "", false],
				[2, 2, "", false],
				[2, 2, "iframe 4", false],
				[2, 2, "iframe 4", true],
				[2, 2, "", false],
			],
			shadow: [
				["shadow dom one", null],
				["shadow dom one", "shadow dom two"],
			],
			replacement: [
				["en", true, true, true],
				["", true, true, true],
			],
		});
	});

	test("a removal with no matching node remains usable on the next replay", async ({
		page,
	}) => {
		const result = await page.evaluate((source) => {
			const { createPlayer } = window.replayApp;
			const events: ReplayEvent[] = JSON.parse(source);
			const root = document.createElement("div");
			document.body.append(root);
			const missing = createPlayer({
				root,
				events: events.filter((_, index) => index !== 2),
			});
			missing.seek(1000);
			missing.destroy();
			const full = createPlayer({ root, events });
			const visible = [150, 1000, 50, 150, 1000].map((at) => {
				full.seek(at);
				return !!root
					.querySelector("iframe")
					?.contentDocument?.querySelector("#modal");
			});
			full.destroy();
			root.remove();
			return { visible, unchanged: JSON.stringify(events) === source };
		}, fixtures.recordings["remove-node"]);
		expect(result).toEqual({
			visible: [true, false, false, true, false],
			unchanged: true,
		});
	});

	test("form edits preserve field titles and never turn on autocomplete", async ({
		page,
	}) => {
		const states = await page.evaluate(() =>
			window.inspectReplay("autocomplete-mutation", [150, 250, 350], (d) =>
				Array.from(
					d.querySelectorAll<HTMLElement>("form,input,textarea"),
					(el) => [el.getAttribute("autocomplete"), el.title]
				)
			)
		);
		expect(states).toEqual([
			[
				["off", ""],
				["off", ""],
				["off", ""],
			],
			[
				["on", ""],
				["off", "updated"],
				["off", "updated"],
			],
			[
				[null, ""],
				["off", "updated"],
				["off", "updated"],
			],
		]);
	});

	test("restores text fields while keeping dropdown choices private", async ({
		page,
	}) => {
		const state = await page.evaluate(() => ({
			value: window.inspectReplay(
				"bad-textarea",
				[100],
				(d) => d.querySelector("textarea")?.value
			),
			fields: window.inspectReplay(
				"input",
				[1050, 1550, 2050, 2550, 3050, 3550, 4050],
				(d) => [
					d.querySelector("select")?.selectedIndex ?? null,
					d.querySelector("input")?.value ?? null,
				]
			),
		}));
		expect(state.value).toEqual(["this value is used for replay"]);
		expect(state.fields).toEqual([
			[-1, null],
			[-1, null],
			[-1, null],
			[-1, ""],
			[-1, "test input"],
			[null, "test input"],
			[null, null],
		]);
	});

	test("stylesheet replacement, nested rules and old conflicting style text", async ({
		page,
	}) => {
		const state = await page.evaluate(() => {
			const read = window.inspectReplay;
			const css = (doc: Document, selector: string) => {
				const node = doc.querySelector(selector);
				return node && doc.defaultView?.getComputedStyle(node);
			};
			const rules = (d: Document) =>
				Array.from(d.styleSheets, (sheet) =>
					Array.from(sheet.cssRules, (r) => r.cssText).join(" ")
				).join(" ");
			return {
				bad: read("bad-style", [1, 1000], (d) => [
					css(d, "#one")?.color,
					css(d, "#two")?.color,
				]),
				missing: read(
					"style-declaration-missing-rule",
					[500],
					(d) => css(d, ".existing")?.color
				),
				custom: read(
					"custom-element-define-class",
					[200],
					(d) => css(d, "custom-element")?.display
				),
				add: read("style-sheet-rule-events", [1500, 3000, 3500], (d) => [
					rules(d).includes(".css-added-at-1000-"),
					rules(d).includes(".css-added-at-3100"),
				]),
				text: read("style-sheet-text-mutation", [1600, 2100, 2600, 3100], (d) =>
					[1000, 2000, 3000].filter((n) =>
						rules(d).includes(`.css-added-at-${n}`)
					)
				),
				nested: read(
					"nested-style-declaration",
					[250, 350, 450, 550, 650],
					(d) => [
						css(d, ".test-nested")?.backgroundColor,
						css(d, ".test-second")?.fontWeight,
						css(d, ".test-deep")?.backgroundColor,
					]
				),
			};
		});
		expect(state.bad).toEqual([
			["rgb(255, 0, 0)", "rgb(255, 0, 0)"],
			["rgb(255, 255, 0)", "rgb(255, 255, 0)"],
		]);
		expect(state.missing).toEqual(["rgb(0, 0, 255)"]);
		expect(state.custom).toEqual(["block"]);
		expect(state.add).toEqual([
			[true, false],
			[false, false],
			[false, true],
		]);
		expect(state.text).toEqual([[], [2000], [], [3000]]);
		expect(state.nested[0]?.[0]).toBe("rgb(255, 0, 0)");
		expect(state.nested[1]?.[1]).toBe("700");
		expect(state.nested[3]?.[2]).toBe("rgb(128, 0, 128)");
		expect(state.nested[4]?.[2]).toBe("rgba(0, 0, 0, 0)");
	});

	test("shared styles survive edits and clear on empty replacement", async ({
		page,
	}) => {
		const state = await page.evaluate(() => {
			const read = window.inspectReplay;
			const count = (d: Document) => d.adoptedStyleSheets[0]?.cssRules.length;
			return {
				empty: read("emptyReplaceEvents", [250, 350], count),
				sync: read("emptyReplaceSyncEvents", [250, 350], count),
				changes: read(
					"adopted-style-sheet-modification",
					[280, 330, 430, 530, 630],
					(d) => [
						count(d),
						d.querySelector("iframe")?.contentDocument?.adoptedStyleSheets[0]
							?.cssRules.length,
						d.adoptedStyleSheets[0]?.cssRules[0]?.cssText ?? "",
					]
				),
				colors: read("adopted-style-sheet", [600], (d) =>
					[
						d.querySelector("div"),
						d.querySelector("#shadow-host1")?.shadowRoot?.querySelector("span"),
						d.querySelector("iframe")?.contentDocument?.querySelector("h1"),
						d.querySelector("#shadow-host2")?.shadowRoot?.querySelector("span"),
					].map(
						(el) => el?.ownerDocument.defaultView?.getComputedStyle(el).color
					)
				),
			};
		});
		expect(state.empty).toEqual([1, 0]);
		expect(state.sync).toEqual([1, 0]);
		expect(state.changes).toEqual([
			[0, 0, ""],
			[1, 1, "div { color: yellow; }"],
			[1, 1, "div { display: inline; }"],
			[1, 2, "div { color: green; }"],
			[2, 1, "div { color: green; }"],
		]);
		expect(state.colors).toEqual([
			[
				"rgb(255, 255, 0)",
				"rgb(255, 0, 0)",
				"rgb(0, 0, 255)",
				"rgb(0, 128, 0)",
			],
		]);
	});
});
test("returning to a radio keeps the choice within its form and masks values", async ({
	page,
}) => {
	await loadApp(page);
	await page.evaluate(() => {
		document.body.innerHTML =
			'<form><input type="radio" name="tier" value="private-A"><input type="radio" name="tier" value="private-B"></form><form><input type="radio" name="tier" checked></form>';
		window.checkoutEvents = [];
		window.checkoutRecorder = window.replayApp.record({
			emit: (e) => window.checkoutEvents.push(e),
		});
	});
	const radios = page.getByRole("radio");
	for (const i of [0, 1, 0]) {
		await radios.nth(i).click();
	}
	const state = await page.evaluate(() => {
		window.checkoutRecorder.stop();
		const { checkoutEvents: events } = window;
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
		});
		player.seek(player.duration);
		const doc = document.querySelector("iframe")?.contentDocument;
		const checked = Array.from(
			doc?.querySelectorAll("input") ?? [],
			(el) => el.checked
		);
		player.destroy();
		return { checked, leaked: JSON.stringify(events).includes("private-") };
	});
	expect(state).toEqual({ checked: [true, false, true], leaked: false });
});

test("reset restores masked fields on immediate stop and respects cancellation", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		document.body.innerHTML =
			'<form id="order"><input name="elements" value="X"><input type="checkbox" checked></form><textarea form="order">default</textarea>';
		const form = document.forms[0];
		const field = document.querySelector("input");
		const box = document.querySelector<HTMLInputElement>("[type=checkbox]");
		const notes = document.querySelector("textarea");
		if (!form || !field || !box || !notes) {
			throw new Error("Missing form");
		}
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		field.value = "secret";
		box.checked = false;
		notes.value = "private-address";
		const before = events.length;
		form.addEventListener("reset", (event) => event.preventDefault(), {
			once: true,
		});
		form.reset();
		await Promise.resolve();
		const canceled = events.length - before;
		form.reset();
		recorder.stop();
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
		});
		player.seek(player.duration);
		const doc = document.querySelector("iframe")?.contentDocument;
		const state = [
			doc?.querySelector("input")?.value,
			doc?.querySelector<HTMLInputElement>("[type=checkbox]")?.checked,
			doc?.querySelector("textarea")?.value,
		];
		player.destroy();
		return {
			canceled,
			state,
			leaked: /secret|private-address|default/.test(JSON.stringify(events)),
		};
	});
	expect(result).toEqual({
		canceled: 0,
		state: ["********", true, "********"],
		leaked: false,
	});
});

test("removing options cannot cause playback to invent a choice", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		document.body.innerHTML =
			"<select><option>A</option><option>B</option><option selected>C</option></select>";
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		document.querySelector("option")?.remove();
		recorder.stop();
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
		});
		player.seek(player.duration);
		const select = document
			.querySelector("iframe")
			?.contentDocument?.querySelector("select");
		const state = [select?.length, select?.selectedIndex];
		player.destroy();
		return state;
	});
	expect(result).toEqual([2, -1]);
});

test("moving out of a shadow root preserves later edits and works on stop", async ({
	page,
}) => {
	await loadApp(page);
	const states = await page.evaluate(async () => {
		const results = [];
		for (const stopNow of [true, false]) {
			document.body.innerHTML = "<article></article><aside></aside>";
			const shadow = document
				.querySelector("article")
				?.attachShadow({ mode: "open" });
			const dest = document.querySelector("aside");
			if (!shadow || !dest) {
				throw new Error("Missing containers");
			}
			const badge = document.createElement("b");
			badge.textContent = "Ready";
			shadow.append(badge);
			const events: ReplayEvent[] = [];
			const recorder = window.replayApp.record({
				maskText: false,
				emit: (e) => events.push(e),
			});
			document.body.classList.toggle("shipping");
			dest.append(badge);
			if (!stopNow) {
				await Promise.resolve();
			}
			badge.textContent = "Done";
			recorder.stop();
			const player = window.replayApp.createPlayer({
				root: document.body,
				events,
			});
			player.seek(player.duration);
			const doc = document.querySelector("iframe")?.contentDocument;
			results.push([
				doc?.querySelector("article")?.shadowRoot?.textContent,
				doc?.querySelector("aside")?.textContent,
			]);
			player.destroy();
		}
		return results;
	});
	expect(states).toEqual([
		["", "Done"],
		["", "Done"],
	]);
});

test("a frame and its parent can exchange text and controls before observers run", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const app = window.replayApp;
		const results = [];
		for (const immediate of [true, false]) {
			document.body.innerHTML =
				'<aside data-replay-label="cart">Pending</aside><iframe></iframe>';
			const parent = document.querySelector("aside");
			const child = document.querySelector("iframe")?.contentDocument;
			if (!child || !parent?.firstChild) {
				throw new Error("Missing cart");
			}
			child.body.innerHTML =
				'<button data-replay-label="checkout">Pay</button><p>Waiting</p>';
			const button = child.querySelector("button");
			const status = child.querySelector("p");
			if (!button || !status?.firstChild) {
				throw new Error("Missing checkout");
			}
			const events: ReplayEvent[] = [];
			const recorder = app.record({
				recordIframes: true,
				maskText: false,
				emit: (event) => events.push(event),
			});
			const text = parent.firstChild;
			const discarded = status.firstChild;
			status.textContent = "Order ";
			document.adoptNode(discarded).nodeValue = "Order ";
			status.append(text);
			parent.append(button);
			if (!immediate) {
				await Promise.resolve();
			}
			button.textContent = "Continue";
			text.nodeValue = "Confirmed";
			button.click();
			recorder.stop();
			const root = document.body.appendChild(document.createElement("main"));
			const player = app.createPlayer({
				root,
				events: app.decodeReplay(app.encodeReplay(events)),
			});
			player.seek(player.duration);
			const doc = root.querySelector("iframe")?.contentDocument;
			const click = [
				...app.extractTimeline(events, { includeContext: true }),
			].find((event) => event.kind === "click");
			results.push([
				doc?.querySelector("aside")?.textContent,
				doc?.querySelector("iframe")?.contentDocument?.body.textContent,
				click?.target?.context,
				click?.target?.label,
			]);
			player.destroy();
		}
		return results;
	});
	expect(result).toEqual([
		["Continue", "Order Confirmed", "cart", "checkout"],
		["Continue", "Order Confirmed", "cart", "checkout"],
	]);
});

test("a shadow control in an adopted host follows the frame when its parent scrolls", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		document.body.innerHTML =
			'<iframe style="position:absolute;top:150px;border:0"></iframe><footer style="height:2400px"></footer>';
		const child = document.querySelector("iframe")?.contentDocument;
		if (!child) {
			throw new Error("Missing frame");
		}
		const host = child.body.appendChild(document.createElement("article"));
		const app = window.replayApp;
		const events: ReplayEvent[] = [];
		const recorder = app.record({
			recordIframes: true,
			emit: (e) => events.push({ ...e, timestamp: 0 }),
		});
		const root = host.attachShadow({ mode: "open" });
		root.innerHTML = '<button data-replay-label="pay">Pay</button>';
		await Promise.resolve();
		root.querySelector("button")?.dispatchEvent(
			new MouseEvent("click", {
				bubbles: true,
				composed: true,
				clientX: 20,
				clientY: 20,
			})
		);
		recorder.stop();
		const snapshot = events.find((e) => e.type === 2);
		if (!snapshot) {
			throw new Error("Missing snapshot");
		}
		const id = snapshot.data.node.id;
		events.push(
			{ type: 3, timestamp: 100, data: { source: 3, id, x: 0, y: 50 } },
			{ type: 3, timestamp: 700, data: { source: 3, id, x: 0, y: 100 } }
		);
		const stage = document.body.appendChild(document.createElement("main"));
		const player = app.createPlayer({ root: stage, events });
		const frame = stage.querySelector("iframe");
		const cursor = frame?.nextElementSibling;
		if (!frame || !cursor) {
			throw new Error("Missing player");
		}
		const positions = [700, 100, 700].map((at) => {
			player.seek(at);
			const rect = cursor.getBoundingClientRect();
			return rect.top + rect.height / 2 - frame.getBoundingClientRect().top;
		});
		const button = frame.contentDocument
			?.querySelector("iframe")
			?.contentDocument?.querySelector("article")
			?.shadowRoot?.querySelector("button");
		const label = button?.getAttribute("data-replay-label");
		const click = [...app.extractTimeline(events)].find(
			(e) => e.kind === "click"
		);
		player.destroy();
		return { label, target: click?.target?.label, positions };
	});
	expect(result).toEqual({
		label: "pay",
		target: "pay",
		positions: [70, 120, 70],
	});
});

test("modal state and an existing selection survive an independent snapshot", async ({
	page,
}) => {
	await loadApp(page);
	const states = await page.evaluate(async () => {
		const dialog = document.createElement("dialog");
		dialog.innerHTML = "<p data-replay-unmask>Confirm delivery</p>";
		document.body.append(dialog);
		const text = dialog.firstElementChild?.firstChild;
		if (!text) {
			throw new Error("Missing dialog text");
		}
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		dialog.showModal();
		await Promise.resolve();
		const opened = events.splice(0);
		document.getSelection()?.setBaseAndExtent(text, 8, text, 16);
		recorder.snapshot();
		const fresh = [...events];
		dialog.close();
		recorder.stop();
		return [opened, fresh, events].map((batch) => {
			const player = window.replayApp.createPlayer({
				root: document.body,
				events: batch,
			});
			player.seek(player.duration);
			const doc = document.querySelector("iframe")?.contentDocument;
			const state = {
				modal: doc?.querySelector("dialog")?.matches(":modal"),
				selection: doc?.getSelection()?.toString(),
			};
			player.destroy();
			return state;
		});
	});
	expect(states[0]?.modal).toBe(true);
	expect(states[1]).toEqual({ modal: true, selection: "delivery" });
	expect(states[2]?.modal).toBe(false);
});

test("new shadow trees capture synchronous edits and early styles without another snapshot", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const first = document.createElement("article");
		const second = document.createElement("article");
		document.querySelector("main")?.append(first, second);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		const style = new CSSStyleSheet();
		style.replaceSync("b {color:green}");
		const root = first.attachShadow({ mode: "open" });
		root.adoptedStyleSheets = [style];
		await Promise.resolve();
		root.innerHTML = "<b>Ready</b><i data-replay-block>private-name</i>";
		await Promise.resolve();
		second.attachShadow({ mode: "open" }).textContent = "Shipped";
		recorder.stop();
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
		});
		player.seek(player.duration);
		const doc = document.querySelector("iframe")?.contentDocument;
		const [a, b] = doc?.querySelectorAll("article") ?? [];
		const badge = a?.shadowRoot?.querySelector("b");
		const result = {
			snapshots: events.filter((e) => e.type === 2).length,
			color: badge && doc?.defaultView?.getComputedStyle(badge).color,
			first: badge?.textContent,
			last: b?.shadowRoot?.textContent,
			leak: JSON.stringify(events).includes("private-name"),
		};
		player.destroy();
		return result;
	});
	expect(result).toEqual({
		snapshots: 1,
		color: "rgb(0, 128, 0)",
		first: "Ready",
		last: "Shipped",
		leak: false,
	});
});

test("CSS edits inside a group survive deletion, stop and late recording", async ({
	page,
}) => {
	await loadApp(page);
	const batches = await page.evaluate(async () => {
		const style = document.createElement("style");
		style.textContent = "@media all {p{padding:3px}}";
		document.head.append(style);
		const group = style.sheet?.cssRules[0];
		if (!(group instanceof CSSMediaRule)) {
			throw new Error("Missing group");
		}
		group.insertRule("p{padding:7px}", 1);
		const live: ReplayEvent[] = [];
		window.replayApp
			.record({ recordStyles: "live", emit: (e) => live.push(e) })
			.stop();
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		group.insertRule("p{padding:12px}", 2);
		await Promise.resolve();
		const inserted = [...events];
		group.deleteRule(2);
		recorder.stop();
		return [live, inserted, events];
	});
	const states = await replayStyles(page, ...batches);
	expect(states.map((state) => state[1])).toEqual(["7px", "12px", "7px"]);
});

test("hover on a descendant opens the menu without rewriting class names or CSS strings", async ({
	page,
}) => {
	await loadApp(page);
	const states = await page.evaluate(async () => {
		const style = document.createElement("style");
		style.textContent =
			'@media all {aside {display:none} nav:hover aside {display:block} [id="a:hover"] {padding:7px} .a\\:hover {margin:3px}}';
		document.head.append(style);
		const nav = document.createElement("nav");
		nav.innerHTML =
			'<button>Menu</button><aside id="a:hover" class="a:hover">Options</aside>';
		document.body.append(nav);
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		nav.firstElementChild?.dispatchEvent(
			new PointerEvent("pointermove", {
				bubbles: true,
				clientX: 10,
				clientY: 10,
			})
		);
		nav.className = "open";
		await Promise.resolve();
		const over = [...events];
		document.body.dispatchEvent(
			new PointerEvent("pointermove", {
				bubbles: true,
				clientX: 40,
				clientY: 50,
			})
		);
		recorder.stop();
		return [over, events].map((batch) => {
			const player = window.replayApp.createPlayer({
				root: document.body,
				events: batch,
			});
			player.seek(player.duration);
			const doc = document.querySelector("iframe")?.contentDocument;
			const aside = doc?.querySelector("aside");
			const css = aside && doc?.defaultView?.getComputedStyle(aside);
			const state = [
				css?.display,
				css?.paddingTop,
				css?.marginTop,
				doc?.querySelector("nav")?.className,
			];
			player.destroy();
			return state;
		});
	});
	expect(states).toEqual([
		["block", "7px", "3px", "open"],
		["none", "7px", "3px", "open"],
	]);
});

test("headless checkout explains failures and retries without reading field values or recording the DOM", async ({
	page,
}) => {
	const requests = await loadApp(page);
	await page.evaluate(() => {
		document.body.innerHTML =
			'<form data-replay-label="checkout"><input type="email" aria-label="Email" required data-replay-label="email"><button data-replay-label="place-order"><span>Order</span></button><select><option>First</option><option data-replay-label="private-choice">private-value</option></select></form><main>private-cart</main>';
		const form = document.querySelector("form");
		const field = document.querySelector("input");
		if (!form || !field) {
			throw new Error("Missing checkout");
		}
		form.addEventListener("submit", (e) => {
			e.preventDefault();
			history.pushState(
				{ order: "private-payload" },
				"",
				"/order/private-number?token=private-query#private-hash"
			);
			history.replaceState(null, "", "?key=private-key");
		});
		window.timeline = [];
		const observer = window.MutationObserver;
		Reflect.deleteProperty(window, "MutationObserver");
		try {
			window.activityRecorder = window.replayApp.recordHeadless({
				maskPath: (path) => path.replace("private-number", ":order"),
				emit: (event) => window.timeline.push(event),
			});
		} finally {
			window.MutationObserver = observer;
		}
		const cart = document.querySelector("main");
		if (cart) {
			cart.innerHTML = "<div>private-new-row</div>".repeat(1500);
		}
	});
	await page.getByText("Order", { exact: true }).click();
	await page.getByLabel("Email").pressSequentially("private-name@example.test");
	await page.locator("select").selectOption({ index: 1 });
	await page.getByText("Order", { exact: true }).click();
	const events = await page.evaluate(() => {
		const field = document.querySelector("input");
		if (!field) {
			throw new Error("Missing input");
		}
		let reads = 0;
		Object.defineProperty(field, "value", {
			get() {
				reads++;
				return "private-read";
			},
			configurable: true,
		});
		field.dispatchEvent(new Event("change", { bubbles: true }));
		window.dispatchEvent(
			new ErrorEvent("error", {
				message: "private-exception",
				filename: "private-link",
			})
		);
		window.dispatchEvent(new Event("offline"));
		window.dispatchEvent(new Event("online"));
		window.activityRecorder.stop();
		return { log: window.timeline, reads };
	});
	expect(events.reads).toBe(0);
	expect(requests).toEqual([]);
	const { log } = events;
	const saved = encodeRecount({ kind: "timeline", events: log });
	expect(parseRecount(saved).events).toEqual(log);
	expect(JSON.stringify(log)).not.toMatch(
		/private-|childNodes|snapshot|changes|selectedIndex|textContent/
	);
	expect(log.filter((e) => e.kind === "page").map((e) => e.url)).toEqual([
		"https://shop.example.test/checkout",
		"https://shop.example.test/order/:order",
	]);
	const clicks = log.filter((e) => e.kind === "click");
	expect(clicks).toHaveLength(2);
	expect(clicks[0]).toMatchObject({
		userTriggered: true,
		target: { label: "place-order", tag: "button" },
	});
	expect(clicks[1]?.nodeId).toBe(clicks[0]?.nodeId);
	expect(log.filter((e) => e.kind === "input" && e.userTriggered)).toHaveLength(
		2
	);
	expect(
		log.filter((e) => ["invalid", "submit"].includes(e.kind))
	).toMatchObject([
		{
			kind: "invalid",
			reason: "valueMissing",
			target: { type: "email", label: "email" },
		},
		{ kind: "submit", target: { tag: "form", label: "checkout" } },
	]);
	expect(log.filter((e) => e.kind === "move")).toHaveLength(0);
	expect(
		log.filter((event) => event.kind === "error" || event.kind === "connection")
	).toMatchObject([
		{ category: "exception" },
		{ online: false },
		{ online: true },
	]);
});

test("agents can separate a retry from hidden notices and previous frame history", async ({
	page,
}) => {
	await loadApp(page);
	const events = await page.evaluate(async () => {
		const panel = document.body.appendChild(document.createElement("div"));
		const message = document.body.appendChild(document.createElement("p"));
		message.role = "status";
		message.dataset.replayLabel = "old";
		const saved: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			recordIframes: true,
			emit: (e) => saved.push(e),
		});
		message.role = "alert";
		message.dataset.replayLabel = "timeout";
		message.textContent = "private-details";
		await Promise.resolve();
		message.role = "status";
		message.dataset.replayLabel = "pending";
		panel.innerHTML = `
			<aside hidden><p role="alert" data-replay-label="declined"></p></aside>
			<p aria-hidden="true" role="status" data-replay-label="refund-issued"></p>
			<div role="status" data-replay-label=""></div>
			<button data-replay-label="private-action"></button>
			<iframe></iframe>`;
		const doc = panel.querySelector("iframe")?.contentDocument;
		const aside = panel.querySelector("aside");
		if (!doc || !aside) {
			throw new Error("Missing history");
		}
		doc.body.innerHTML =
			'<p role="status" data-replay-label="old-history"></p>';
		await Promise.resolve();
		recorder.snapshot();
		aside.hidden = false;
		message.dataset.replayLabel = "pending";
		recorder.stop();
		return window.replayApp.decodeReplay(window.replayApp.encodeReplay(saved));
	});
	expect(JSON.stringify(events)).toContain("old-history");
	expect(JSON.stringify([...extractTimeline(events)])).not.toContain("notices");
	const trace = [...extractTimeline(events, { includeNotices: true })];
	expect(JSON.stringify(trace)).not.toMatch(/private-|old|refund-issued/);
	expect(
		trace.flatMap((e) => (e.kind === "changes" ? (e.notices ?? []) : []))
	).toMatchObject([
		{ role: "alert", label: "timeout" },
		{ role: "status", label: "pending" },
		{ role: "alert", label: "declined" },
	]);
	expect(
		parseRecount(encodeRecount({ kind: "timeline", events: trace }))
	).toEqual({ kind: "timeline", events: trace });
});

test("identical controls and out-of-order notices retain their labeled section", async ({
	page,
}) => {
	await loadApp(page);
	const { events, live } = await page.evaluate(async () => {
		const events: ReplayEvent[] = [];
		const live: TimelineEvent[] = [];
		const panels = ["north", "west"].map((label) => {
			const panel = document.body.appendChild(
				document.createElement("article")
			);
			panel.dataset.replayLabel = label;
			const root = panel.attachShadow({ mode: "open" });
			const button = root.appendChild(document.createElement("button"));
			button.dataset.replayLabel = "export";
			const icon = button.appendChild(document.createElement("span"));
			const status = root.appendChild(document.createElement("p"));
			status.role = "status";
			return { panel, icon, status };
		});
		const [a, b] = panels;
		if (!a || !b) throw new Error("Missing panels");
		const visual = window.replayApp.record({
			emit: (event) => events.push(event),
		});
		const headless = window.replayApp.recordHeadless({
			includeContext: true,
			emit: (event) => live.push(event),
		});
		a.icon.click();
		b.icon.click();
		b.status.dataset.replayLabel = "ready";
		await Promise.resolve();
		visual.snapshot();
		a.status.dataset.replayLabel = "failed";
		await Promise.resolve();
		a.panel.dataset.replayLabel = "south";
		a.icon.click();
		a.status.dataset.replayLabel = "queued";
		visual.stop();
		headless.stop();
		return { events, live };
	});
	const trace = [
		...extractTimeline(events, { includeNotices: true, includeContext: true }),
	];
	for (const log of [live, trace]) {
		expect(
			log
				.filter((e) => e.kind === "click")
				.map((e) => [e.target?.context, e.target?.label])
		).toEqual([
			["north", "export"],
			["west", "export"],
			["south", "export"],
		]);
		expect(
			parseRecount(encodeRecount({ kind: "timeline", events: log }))
		).toEqual({ kind: "timeline", events: log });
	}
	expect(
		trace.flatMap((e) =>
			e.kind === "changes"
				? (e.notices?.map((n) => [n.context, n.label]) ?? [])
				: []
		)
	).toEqual([
		["west", "ready"],
		["north", "failed"],
		["south", "queued"],
	]);
	expect(
		JSON.stringify([...extractTimeline(events, { includeNotices: true })])
	).not.toMatch(/north|west|south/);
});

test("batched movement, media and scroll use the section label at capture time", async ({
	page,
}) => {
	await loadApp(page);
	await page.clock.install({ time: 1_800_000_000_000 });
	await page.clock.pauseAt(1_800_000_010_000);
	await page.evaluate(() => {
		document.body.innerHTML =
			'<article data-replay-label="north"><button>Play</button><video></video><div></div></article>';
		const pane = document.createElement("section");
		pane.dataset.replayLabel = "invoices";
		document
			.querySelector("article div")
			?.attachShadow({ mode: "open" })
			.append(pane);
		window.checkoutEvents = [];
		window.timeline = [];
		window.checkoutRecorder = window.replayApp.record({
			emit: (e) => window.checkoutEvents.push(e),
		});
		window.activityRecorder = window.replayApp.recordHeadless({
			recordMovement: true,
			includeContext: true,
			emit: (e) => window.timeline.push(e),
		});
	});
	const button = page.locator("button");
	await button.dispatchEvent("pointermove", { clientX: 10 });
	await page.clock.runFor(20);
	await button.dispatchEvent("pointermove", { clientX: 20 });
	const moveCount = () =>
		page.evaluate(
			() => window.timeline.filter((e) => e.kind === "move").length
		);
	expect(await moveCount()).toBe(1);
	await page.evaluate(() => {
		document
			.querySelector("article")
			?.setAttribute("data-replay-label", "west");
	});
	await page.clock.runFor(60);
	expect(await moveCount()).toBe(2);
	const { events, live } = await page.evaluate(async () => {
		const panel = document.querySelector("article");
		if (!panel) {
			throw new Error("Missing panel");
		}
		panel.dataset.replayLabel = "south";
		panel
			.querySelector("button")
			?.dispatchEvent(
				new PointerEvent("pointermove", { bubbles: true, clientX: 30 })
			);
		await Promise.resolve();
		panel.dataset.replayLabel = "east";
		panel.querySelector("video")?.dispatchEvent(new Event("play"));
		panel.dataset.replayLabel = "north";
		panel.querySelector("button")?.dispatchEvent(new Event("scroll"));
		panel.dataset.replayLabel = "west";
		panel.querySelector("button")?.dispatchEvent(new Event("scroll"));
		panel.dataset.replayLabel = "south";
		const pane = panel.querySelector("div")?.shadowRoot?.firstElementChild;
		if (!pane) {
			throw new Error("Missing pane");
		}
		pane.dispatchEvent(new Event("scroll"));
		pane.dispatchEvent(new Event("scroll"));
		panel.dataset.replayLabel = "east";
		window.checkoutRecorder.stop();
		window.activityRecorder.stop();
		return { events: window.checkoutEvents, live: window.timeline };
	});
	const saved = [
		...extractTimeline(events, {
			recordMovement: true,
			includeContext: true,
		}),
	];
	for (const trace of [live, saved]) {
		expect(
			trace.flatMap((e) =>
				e.kind === "move" || e.kind === "play" || e.kind === "scroll"
					? [[e.kind, e.target?.context]]
					: []
			)
		).toEqual([
			["move", "north"],
			["move", "north"],
			["move", "south"],
			["play", "east"],
			["scroll", "north"],
			["scroll", "west"],
			...(trace === saved
				? [
						["scroll", "south"],
						["scroll", "south"],
					]
				: []),
		]);
	}
});

test("unrelated list replacements keep pointer and scroll sampling intact", async ({
	page,
}) => {
	await loadApp(page);
	await page.clock.install({ time: 1_800_000_000_000 });
	await page.clock.pauseAt(1_800_000_010_000);
	const motion = await page.evaluate(async () => {
		const pane = document.body.appendChild(document.createElement("section"));
		const list = document.body.appendChild(document.createElement("aside"));
		list.append("first");
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		for (let x = 0; x < 10; x++) {
			pane.dispatchEvent(
				new PointerEvent("pointermove", { clientX: x, bubbles: true })
			);
			pane.dispatchEvent(new Event("scroll"));
			list.replaceChildren(String(x));
			list.dataset.replayLabel = String(x);
			await Promise.resolve();
		}
		recorder.stop();
		return events.flatMap((e) => {
			if (e.type !== 3) {
				return [];
			}
			if (e.data.source === 3) {
				return ["scroll"];
			}
			if (e.data.source === 1) {
				return e.data.positions.map((p) => `move ${p.x}`);
			}
			return [];
		});
	});
	expect(motion).toEqual(["move 0", "scroll", "move 9", "scroll"]);
});

test("queued samples keep their controls across relabeling, text drags and menu removal", async ({
	page,
}) => {
	await loadApp(page);
	await page.clock.install({ time: 1_800_000_000_000 });
	await page.clock.pauseAt(1_800_000_010_000);
	await page.evaluate(() => {
		document.body.innerHTML =
			'<article data-replay-label="north"><button data-replay-label="copy">Copy</button></article>';
		window.checkoutEvents = [];
		window.timeline = [];
		window.checkoutRecorder = window.replayApp.record({
			emit: (e) => window.checkoutEvents.push(e),
		});
		window.activityRecorder = window.replayApp.recordHeadless({
			recordMovement: true,
			includeContext: true,
			emit: (e) => window.timeline.push(e),
		});
		document.querySelector("button")?.dispatchEvent(new Event("scroll"));
	});
	await page.clock.runFor(20);
	await page.evaluate(() => {
		document.querySelector("button")?.dispatchEvent(new Event("scroll"));
	});
	await page.clock.runFor(10);
	await page.evaluate(() =>
		document.querySelector("article")?.setAttribute("data-replay-label", "west")
	);
	const scrollCount = () =>
		page.evaluate(
			() => window.timeline.filter((e) => e.kind === "scroll").length
		);
	expect(await scrollCount()).toBe(1);
	await page.clock.runFor(70);
	expect(await scrollCount()).toBe(2);
	await page.evaluate(() => {
		document
			.querySelector("button")
			?.firstChild?.dispatchEvent(
				new MouseEvent("drag", { bubbles: true, clientX: 2 })
			);
	});
	await page.clock.runFor(100);
	const button = page.locator("button");
	await button.dispatchEvent("pointermove", { clientX: 10 });
	await page.clock.runFor(20);
	await button.dispatchEvent("pointermove", { clientX: 30 });
	await page.evaluate(() => document.querySelector("article")?.remove());
	await page.clock.runFor(500);
	const { live, events } = await page.evaluate(() => {
		window.checkoutRecorder.stop();
		window.activityRecorder.stop();
		return { live: window.timeline, events: window.checkoutEvents };
	});
	const saved = [
		...extractTimeline(events, { includeContext: true, recordMovement: true }),
	];
	for (const trace of [saved, live]) {
		expect(
			trace.flatMap((e) =>
				e.kind === "move" || e.kind === "drag" || e.kind === "scroll"
					? [[e.kind, e.x, e.target?.tag, e.target?.label, e.target?.context]]
					: []
			)
		).toEqual([
			["scroll", 0, "button", "copy", "north"],
			["scroll", 0, "button", "copy", "north"],
			["drag", 2, "button", "copy", "west"],
			["move", 10, "button", "copy", "west"],
			["move", 30, "button", "copy", "west"],
		]);
	}
});

test("a collapsed disclosure shows summary updates but hides previous results until opened", async ({
	page,
}) => {
	await loadApp(page);
	const events = await page.evaluate(async () => {
		const panel = document.body.appendChild(document.createElement("details"));
		const summary = panel.appendChild(document.createElement("summary"));
		const current = summary.appendChild(document.createElement("span"));
		current.role = "status";
		const old = panel
			.appendChild(document.createElement("summary"))
			.appendChild(document.createElement("p"));
		old.role = "alert";
		const saved: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => saved.push(e) });
		current.dataset.replayLabel = "pending";
		old.dataset.replayLabel = "failed";
		await Promise.resolve();
		old.dataset.replayLabel = "outdated";
		await Promise.resolve();
		panel.open = true;
		await Promise.resolve();
		panel.open = false;
		current.dataset.replayLabel = "ready";
		old.dataset.replayLabel = "replaced";
		await Promise.resolve();
		summary.remove();
		await Promise.resolve();
		panel.prepend(summary);
		old.dataset.replayLabel = "stale";
		recorder.stop();
		return saved;
	});
	const trace = [...extractTimeline(events, { includeNotices: true })];
	expect(
		trace.flatMap((e) =>
			e.kind === "changes" ? (e.notices?.map((n) => n.label) ?? []) : []
		)
	).toEqual(["pending", "outdated", "ready", "replaced", "ready"]);
});

test("the timeline follows the dialogs a user opens while other decisions preload", async ({
	page,
}) => {
	await loadApp(page);
	const { saved, visible } = await page.evaluate(async () => {
		const saved: ReplayEvent[] = [];
		const visible: string[] = [];
		function panel() {
			const dialog = document.body.appendChild(
				document.createElement("dialog")
			);
			const status = dialog.appendChild(document.createElement("p"));
			status.role = "status";
			return { dialog, status };
		}
		const current = panel();
		const history = panel();
		const recorder = window.replayApp.record({ emit: (e) => saved.push(e) });
		for (const label of ["pending", "declined", "declined", "review"]) {
			current.status.dataset.replayLabel = label;
			await Promise.resolve();
			current.dialog.showModal();
			history.status.dataset.replayLabel = label + "-old";
			await Promise.resolve();
			for (const node of [current.status, history.status]) {
				if (node.getClientRects().length && node.dataset.replayLabel) {
					visible.push(node.dataset.replayLabel);
				}
			}
			current.dialog.close();
			await Promise.resolve();
		}
		recorder.stop();
		return { saved, visible };
	});
	expect(visible).toHaveLength(4);
	const trace = [...extractTimeline(saved, { includeNotices: true })];
	expect(
		trace.flatMap((e) =>
			e.kind === "changes" ? (e.notices?.map((n) => n.label) ?? []) : []
		)
	).toEqual(visible);
});

test("headless form retries in nested open roots keep validation, submission and reset separate", async ({
	page,
}) => {
	await loadApp(page);
	const log = await page.evaluate(() => {
		const host = document.body.appendChild(document.createElement("section"));
		const outer = host.attachShadow({ mode: "open" });
		const child = outer.appendChild(document.createElement("div"));
		const inner = child.attachShadow({ mode: "open" });
		inner.innerHTML =
			'<form data-replay-label="preferences"><input type="email" data-replay-label="contact" required><button>Save</button></form>';
		const form = inner.querySelector("form");
		const field = inner.querySelector("input");
		const save = inner.querySelector("button");
		if (!form || !field || !save) {
			throw new Error("Missing form");
		}
		form.onsubmit = (event) => event.preventDefault();
		const events: TimelineEvent[] = [];
		const recorder = window.replayApp.recordHeadless({
			recordPointer: false,
			emit: (event) => events.push(event),
		});
		save.click();
		for (const value of ["private-text", "private-text@example.test"]) {
			field.value = value;
			field.dispatchEvent(new Event("input", { composed: true }));
			save.click();
		}
		form.reset();
		host.className = "rr-block";
		save.click();
		host.className = "";
		const frame = document.createElement("iframe");
		frame.className = "rr-block";
		document.body.append(frame);
		frame.contentDocument?.body.append(host);
		form.reset();
		document.body.append(host);
		recorder.stop();
		save.click();
		return events;
	});
	expect(JSON.stringify(log)).not.toContain("private-text");
	expect(log.filter((e) => e.kind !== "page")).toMatchObject([
		{ kind: "invalid", reason: "valueMissing", target: { label: "contact" } },
		{ kind: "input" },
		{ kind: "invalid", reason: "typeMismatch", target: { label: "contact" } },
		{ kind: "input" },
		{ kind: "submit", target: { label: "preferences" } },
		{ kind: "reset", target: { label: "preferences" } },
	]);
});

test("timelines resolve opt-in labels at each action when a form reuses controls", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		document.body.innerHTML =
			'<label data-replay-label="alerts"><span><input type="checkbox"></span>private-text</label>';
		const label = document.querySelector("label");
		const box = document.querySelector("input");
		if (!label || !box) {
			throw new Error("Missing checkbox");
		}
		const events: ReplayEvent[] = [];
		const live: TimelineEvent[] = [];
		const headless = window.replayApp.recordHeadless({
			emit: (e) => live.push(e),
		});
		const visual = window.replayApp.record({ emit: (e) => events.push(e) });
		box.click();
		label.dataset.replayLabel = "reports";
		box.checked = false;
		box.click();
		visual.snapshot();
		box.click();
		box.dataset.replayLabel = "weekly";
		box.click();
		box.removeAttribute("data-replay-label");
		label.htmlFor = "unrelated";
		box.click();
		visual.stop();
		headless.stop();
		const saved = window.replayApp.decodeReplay(
			window.replayApp.encodeReplay(events)
		);
		return { live, offline: [...window.replayApp.extractTimeline(saved)] };
	});
	expect(JSON.stringify(result)).not.toContain("private-text");
	for (const log of [result.live, result.offline]) {
		expect(
			log.flatMap((e) => (e.kind === "click" ? [e.target?.label] : []))
		).toEqual(["alerts", "reports", "reports", "weekly", undefined]);
		expect(
			log.flatMap((e) =>
				e.kind === "input" && e.userTriggered
					? [[e.target?.label, e.checked]]
					: []
			)
		).toEqual([
			["alerts", true],
			["reports", true],
			["reports", false],
			["weekly", true],
			[undefined, false],
		]);
	}
	expect(
		result.offline.find((e) => e.kind === "input" && !e.userTriggered)
	).toMatchObject({
		target: { label: "reports" },
		checked: false,
	});
});

test("headless recording respects shadow boundaries, live blocks, consent, abort and disabled observers", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const log: TimelineEvent[] = [];
		const host = document.createElement("article");
		document.body.append(host);
		const root = host.attachShadow({ mode: "open" });
		root.innerHTML =
			'<button data-replay-label="private-button">private-title</button>';
		const button = root.querySelector("button");
		if (!button) {
			throw new Error("Missing action");
		}
		host.className = "rr-block";
		const controller = new AbortController();
		let active = true;
		const recorder = window.replayApp.recordHeadless({
			emit: (e) => log.push(e),
			signal: controller.signal,
			active: () => active,
			recordInputs: false,
			recordErrors: false,
		});
		button.click();
		host.className = "";
		host.setAttribute("data-replay-block", "");
		button.click();
		host.removeAttribute("data-replay-block");
		active = false;
		button.click();
		active = true;
		button.setAttribute("data-replay-label", "continue");
		button.click();
		document.querySelector("input")?.dispatchEvent(new Event("change"));
		window.dispatchEvent(new ErrorEvent("error"));
		controller.abort();
		button.click();
		recorder.stop();
		return log;
	});
	expect(result).toMatchObject([
		{ kind: "page" },
		{ kind: "click", target: { label: "continue" }, userTriggered: false },
	]);
});

test("headless capture preserves every checkbox toggle across a shadow boundary", async ({
	page,
}) => {
	await loadApp(page);
	const toggles = await page.evaluate(() => {
		const host = document.createElement("section");
		document.body.append(host);
		const box = document.createElement("input");
		box.type = "checkbox";
		host.attachShadow({ mode: "open" }).append(box);
		const log: TimelineEvent[] = [];
		const recorder = window.replayApp.recordHeadless({
			emit: (event) => log.push(event),
		});
		box.click();
		box.click();
		document.body.append(box);
		box.click();
		recorder.stop();
		return log.flatMap((event) =>
			event.kind === "input" ? [event.checked] : []
		);
	});
	expect(toggles).toEqual([true, false, true]);
});

test("aborting while masking a URL suppresses the event being prepared", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const controller = new AbortController();
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			signal: controller.signal,
			emit: (event) => events.push(event),
			maskPath(path) {
				controller.abort();
				return path;
			},
		});
		recorder.snapshot();
		recorder.stop();
		return { aborted: controller.signal.aborted, events };
	});
	expect(result).toEqual({ aborted: true, events: [] });
});

test("a failed consent check on an interaction stops capture and reports once", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const errors: string[] = [];
		const events: ReplayEvent[] = [];
		let failing = false;
		const recorder = window.replayApp.record({
			active() {
				if (failing) {
					throw new Error("consent unavailable");
				}
				return true;
			},
			emit: (event) => events.push(event),
			onError: (error) => errors.push(String(error)),
		});
		const initial = events.length;
		failing = true;
		document.querySelector("button")?.click();
		failing = false;
		document.querySelector("button")?.click();
		recorder.snapshot();
		recorder.stop();
		return { errors, after: events.length - initial };
	});
	expect(result).toEqual({ errors: ["Error: consent unavailable"], after: 0 });
});

test("a selection delivery failure during startup releases the field setters", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const setter = () =>
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		const original = setter();
		document.getSelection()?.selectAllChildren(document.body);
		try {
			window.replayApp
				.record({
					emit(event) {
						if (event.type === 3 && event.data.source === 14) {
							throw new Error("selection rejected");
						}
					},
				})
				.stop();
		} catch (error) {
			return { error: String(error), restored: setter() === original };
		}
		return null;
	});
	expect(result).toEqual({
		error: "Error: selection rejected",
		restored: true,
	});
});

test("a vetoed privacy refresh stops once before editing the old snapshot", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		document.body.innerHTML =
			"<section>Public</section><article><p>A</p></article>";
		const article = document.querySelector("article");
		const section = document.querySelector("section");
		if (!article || !section) {
			throw new Error("Missing panel");
		}
		const log: ReplayEvent[] = [];
		let approvals = 0;
		const errors: string[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => log.push(event),
			beforeSnapshot: () => ++approvals === 1,
			onError: (error) => errors.push(String(error)),
			maskText: false,
		});
		section.className = "rr-block";
		section.textContent = "private-after-block";
		article.firstChild?.remove();
		const next = article.appendChild(document.createElement("button"));
		next.textContent = "B";
		await Promise.resolve();
		next.textContent = "updated";
		next.click();
		section.click();
		recorder.snapshot();
		recorder.stop();
		return {
			approvals,
			errors,
			types: log.map((e) => e.type),
			leaked: JSON.stringify(log).includes("private-after-block"),
		};
	});
	expect(result).toEqual({
		approvals: 2,
		errors: [expect.stringMatching(/privacy/i)],
		types: [4, 2],
		leaked: false,
	});
});

test("a snapshot veto keeps the observer, but a failing hook releases it", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		let snapshots = 0;
		const errors: string[] = [];
		const events: number[] = [];
		const recorder = window.replayApp.recordDOM({
			beforeSnapshot() {
				if (++snapshots > 2) {
					throw new Error("quota unavailable");
				}
				return snapshots === 1;
			},
			emit: (event) => events.push(event.type),
			onError: (error) => errors.push(String(error)),
		});
		recorder.snapshot();
		document.body.append("before");
		await Promise.resolve();
		recorder.snapshot();
		document.body.append("after");
		recorder.stop();
		return { errors, events };
	});
	expect(result).toEqual({
		errors: ["Error: quota unavailable"],
		events: [4, 2, 3],
	});
});

test("a failure while recording page changes stops the recorder and reaches onError once", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const errors: string[] = [];
		const changes: ReplayEvent[] = [];
		window.replayApp.record({
			emit: (event) => {
				if (event.type === 3 && event.data.source === 0) {
					changes.push(event);
					throw new Error("queue full");
				}
			},
			onError: (error) => errors.push(String(error)),
		});
		const add = () => document.body.append(document.createElement("p"));
		add();
		await new Promise((done) => setTimeout(done, 50));
		add();
		await new Promise((done) => setTimeout(done, 50));
		return { errors, changes: changes.length };
	});
	expect(result).toEqual({ errors: ["Error: queue full"], changes: 1 });
});

test("headless and visual observers detach independently and recover after a failed emitter", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const original = History.prototype.pushState;
		const input = () =>
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		const setter = input();
		const saved: TimelineEvent[] = [];
		const failed: string[] = [];
		const first = window.replayApp.recordHeadless({
			emit: (e) => {
				if (e.kind === "click") {
					throw new Error("queue full");
				}
			},
			onError: (e) => failed.push(String(e)),
		});
		const second = window.replayApp.recordHeadless({
			emit: (e) => saved.push(e),
		});
		const inputUntouched = setter === input();
		const a = window.replayApp.record({ emit: () => {} });
		const trace: ReplayEvent[] = [];
		const b = window.replayApp.record({ emit: (e) => trace.push(e) });
		document.querySelector("button")?.click();
		first.stop();
		a.stop();
		history.pushState(null, "", "/review");
		const field = document.querySelector("input");
		if (!field) {
			throw new Error("Missing field");
		}
		field.value = "private-zip";
		field.dispatchEvent(new Event("change"));
		document.querySelector("button")?.click();
		b.stop();
		second.stop();
		history.pushState(null, "", "/ignored");
		return {
			failed,
			saved,
			inputUntouched,
			restored: original === History.prototype.pushState && input() === setter,
			visual: trace.filter((e) => e.type === 3 && e.data.source === 5),
		};
	});
	expect(result.failed).toEqual(["Error: queue full"]);
	expect(
		result.saved.filter((e) => e.kind === "page").map((e) => e.url)
	).toEqual([
		"https://shop.example.test/checkout",
		"https://shop.example.test/review",
	]);
	expect(result.saved.filter((e) => e.kind === "click")).toHaveLength(2);
	expect(result.visual).toHaveLength(1);
	expect(result.inputUntouched && result.restored).toBe(true);
	expect(JSON.stringify(result)).not.toContain("private-");
});

test("headless moves precede validation, route changes and connection events", async ({
	page,
}) => {
	await loadApp(page);
	await page.clock.install({ time: 1_800_000_000_000 });
	await page.clock.pauseAt(1_800_000_010_000);
	const trace = await page.evaluate(() => {
		const field = document.body.appendChild(document.createElement("input"));
		field.required = true;
		const events: TimelineEvent[] = [];
		const recorder = window.replayApp.recordHeadless({
			emit: (event) => events.push(event),
			recordMovement: true,
		});
		function move(x: number) {
			field.dispatchEvent(
				new PointerEvent("pointermove", { bubbles: true, clientX: x })
			);
		}
		move(1);
		move(2);
		field.checkValidity();
		move(3);
		history.pushState(null, "", "/verify");
		move(4);
		window.dispatchEvent(new Event("offline"));
		recorder.stop();
		return events.map((e) => (e.kind === "move" ? e.x : e.kind));
	});
	expect(trace).toEqual(["page", 1, 2, "invalid", 3, "page", 4, "connection"]);
});

test("a scroll callback can flush a newer offset without rewinding another pane", async ({
	page,
}) => {
	await loadApp(page);
	await page.clock.install({ time: 1_800_000_000_000 });
	await page.clock.pauseAt(1_800_000_010_000);
	const trace = await page.evaluate(() => {
		function pane(label: string) {
			const el = document.body.appendChild(document.createElement("section"));
			el.dataset.replayLabel = label;
			el.style.cssText = "height:20px;overflow:auto";
			el.innerHTML = '<div style="height:400px"></div>';
			return el;
		}
		const first = pane("first");
		const second = pane("second");
		const third = pane("third");
		const log: string[] = [];
		function scroll(el: HTMLElement, y: number) {
			el.scrollTop = y;
			el.dispatchEvent(new Event("scroll"));
		}
		const recorder = window.replayApp.recordHeadless({
			emit(event) {
				if (event.kind === "scroll") {
					log.push(`${event.target?.label} ${event.y}`);
					if (event.target?.label === "first" && event.y >= 100) {
						scroll(second, 200);
						if (event.y === 100) {
							window.dispatchEvent(new Event("offline"));
						}
					}
					if (event.target?.label === "third" && event.y === 150) {
						scroll(second, 300);
						window.dispatchEvent(new Event("offline"));
					}
				} else if (event.kind === "connection") {
					log.push(event.kind);
				}
			},
		});
		scroll(first, 10);
		for (const y of [100, 150]) {
			scroll(first, y);
			scroll(second, y);
			scroll(third, y);
			document.dispatchEvent(new Event("visibilitychange"));
		}
		recorder.stop();
		return log;
	});
	expect(trace).toEqual([
		"first 10",
		"first 100",
		"second 200",
		"third 100",
		"connection",
		"first 150",
		"second 200",
		"third 150",
		"second 300",
		"connection",
	]);
});

test("headless movement drains at stop and drops samples after abort or blocking", async ({
	page,
}) => {
	await loadApp(page);
	await page.clock.install();
	await page.clock.pauseAt(new Date(Date.now() + 60_000));
	const result = await page.evaluate(() => {
		const target = document.querySelector("button");
		if (!target) {
			throw new Error("Missing target");
		}
		function run(
			button: HTMLButtonElement,
			action: "stop" | "abort" | "block"
		) {
			const log: TimelineEvent[] = [];
			const c = new AbortController();
			const rec = window.replayApp.recordHeadless({
				emit: (e) => log.push(e),
				recordMovement: true,
				signal: c.signal,
			});
			for (const x of [11, 21, 31]) {
				button.dispatchEvent(
					new PointerEvent("pointermove", { clientX: x, bubbles: true })
				);
			}
			if (action === "abort") {
				c.abort();
			}
			if (action === "block") {
				button.classList.add("rr-block");
			}
			rec.stop();
			rec.stop();
			return log.filter((e) => e.kind === "move").map((e) => e.x);
		}
		return [run(target, "stop"), run(target, "abort"), run(target, "block")];
	});
	expect(result).toEqual([[11, 31], [11], [11]]);
});

test("frame controls created by the parent keep clicks, movement and input", async ({
	page,
}) => {
	await loadApp(page);
	await page.evaluate(() => {
		const frame = document.body.appendChild(document.createElement("iframe"));
		const doc = frame.contentDocument;
		if (!doc) {
			throw new Error("Missing frame");
		}
		const group = document.createElement("section");
		group.innerHTML =
			'<input data-replay-label="previous"><button data-replay-label="reserve"><span>Reserve</span></button>';
		doc.body.append(group);
		window.checkoutEvents = [];
		window.checkoutRecorder = window.replayApp.record({
			recordIframes: true,
			emit: (e) => window.checkoutEvents.push(e),
		});
		const input = group.querySelector("input");
		if (!input) {
			throw new Error("Missing quantity");
		}
		input.dataset.replayLabel = "amount";
		input.value = "private-autofill";
	});
	const widget = page.frameLocator("iframe");
	await widget.locator("input").fill("private-value");
	await widget.locator("span").click();
	const events = await page.evaluate(() => {
		window.checkoutRecorder.stop();
		return window.checkoutEvents;
	});
	expect(JSON.stringify(events)).not.toMatch(/private-value|private-autofill/);
	const actions = [...extractTimeline(events, { recordMovement: true })];
	expect(
		actions.filter((e) => e.kind === "input" || e.kind === "click")
	).toMatchObject([
		{ kind: "input", target: { label: "amount" }, userTriggered: false },
		{ kind: "input", target: { label: "amount" }, userTriggered: true },
		{ kind: "click", target: { label: "reserve" } },
	]);
	expect(
		actions.some((e) => e.kind === "move" && e.target?.label === "reserve")
	).toBe(true);
});

test("closing an embedded form commits pending edits, motion and scroll only while allowed", async ({
	page,
}) => {
	await loadApp(page);
	await page.clock.install({ time: 1_800_000_000_000 });
	await page.clock.pauseAt(1_800_000_010_000);
	for (const action of ["remove", "block", "opt-out"] as const) {
		await page.evaluate(() => {
			document.body.innerHTML = "<aside><iframe></iframe></aside>";
			const frame = document.querySelector("iframe")?.contentDocument;
			if (!frame) {
				throw new Error("Missing checkout");
			}
			frame.body.innerHTML = "<iframe></iframe>";
			const doc = frame.querySelector("iframe")?.contentDocument;
			if (!doc) {
				throw new Error("Missing frame");
			}
			doc.body.innerHTML =
				'<section data-replay-label="shipping"><input data-replay-label="address"><button data-replay-label="confirm">Save</button></section>';
			window.checkoutEvents = [];
			window.checkoutRecorder = window.replayApp.record({
				recordInputs: "change",
				recordIframes: true,
				active: () => !document.body.hasAttribute("data-denied"),
				emit: (e) => window.checkoutEvents.push(e),
			});
		});
		await page
			.frameLocator("iframe")
			.frameLocator("iframe")
			.locator("input")
			.fill("private-address");
		const events = await page.evaluate((action) => {
			const panel = document.querySelector("aside");
			const button = panel
				?.querySelector("iframe")
				?.contentDocument?.querySelector("iframe")
				?.contentDocument?.querySelector("button");
			if (!panel || !button) {
				throw new Error("Missing embedded form");
			}
			for (const x of [1, 2, 3]) {
				button.dispatchEvent(
					new PointerEvent("pointermove", { bubbles: true, clientX: x })
				);
				button.dispatchEvent(new Event("scroll"));
			}
			if (action === "block") {
				panel.className = "rr-block";
			}
			document.body.toggleAttribute("data-denied", action === "opt-out");
			panel.remove();
			window.checkoutRecorder.stop();
			document.body.removeAttribute("data-denied");
			return window.checkoutEvents;
		}, action);
		expect(JSON.stringify(events)).not.toContain("private-address");
		const entries = [
			...extractTimeline(events, {
				includeContext: true,
				recordMovement: true,
			}),
		];
		const actions = entries.flatMap((e) => {
			if (e.kind !== "move" && e.kind !== "input" && e.kind !== "scroll") {
				return [];
			}
			return [
				[
					e.kind,
					e.target?.label,
					e.target?.context,
					e.kind === "move" ? e.x : 0,
				],
			];
		});
		const first = [
			["move", "confirm", "shipping", 1],
			["scroll", "confirm", "shipping", 0],
		];
		expect(actions).toEqual(
			action === "remove"
				? [
						...first,
						["move", "confirm", "shipping", 3],
						["scroll", "confirm", "shipping", 0],
						["input", "address", "shipping", 0],
					]
				: first
		);
	}
});

test("private regions cover nested frame documents, edits and interactions", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(async () => {
		const host = document.createElement("section");
		host.className = "rr-mask";
		document.body.append(host);
		function frame(parent: Element) {
			const el = parent.ownerDocument.createElement("iframe");
			parent.append(el);
			if (!el.contentDocument) {
				throw new Error("Missing frame");
			}
			return el.contentDocument.body;
		}
		const inner = frame(frame(host));
		inner.innerHTML =
			'<button data-replay-unmask>private-order</button><meter value="71694"></meter>';
		const button = inner.querySelector("button");
		const meter = inner.querySelector("meter");
		if (!button?.firstChild || !meter) {
			throw new Error("Missing controls");
		}
		const events: ReplayEvent[] = [];
		let active = true;
		const recorder = window.replayApp.record({
			recordIframes: true,
			maskText: false,
			active: () => active,
			emit: (event) => events.push(event),
		});
		button.firstChild.nodeValue = "private-update";
		meter.setAttribute("value", "73591");
		await Promise.resolve();
		active = false;
		host.className = "rr-block";
		await Promise.resolve();
		active = true;
		button.id = "private-id";
		button.click();
		await Promise.resolve();
		button.removeAttribute("id");
		meter.removeAttribute("value");
		host.className = "";
		button.textContent = "Continue";
		await Promise.resolve();
		button.click();
		recorder.stop();
		return {
			capture: JSON.stringify(events),
			clicks: [...window.replayApp.replayActions(events)].filter(
				(event) => event.kind === "click"
			).length,
		};
	});
	expect(result.capture).toContain("*************");
	expect(result.capture).toContain("Continue");
	expect(result.capture).not.toMatch(/private-|71694|73591/);
	expect(result.clicks).toBe(1);
});

test("a frame can cross origins and return without leaking content or raising page errors", async ({
	page,
}) => {
	await loadApp(page);
	await page.route("**/frame/*", (route) => {
		const { hostname, pathname } = new URL(route.request().url());
		const content = hostname === "embed.example.test" ? "private" : pathname;
		return route.fulfill({
			contentType: "text/html",
			body: `<p>Page ${content}</p>`,
		});
	});
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	const result = await page.evaluate(async () => {
		const frame = document.createElement("iframe");
		function navigate(url: string) {
			return new Promise<void>((resolve) => {
				frame.addEventListener("load", () => resolve(), { once: true });
				frame.src = url;
			});
		}
		const first = navigate("/frame/start");
		document.body.append(frame);
		await first;
		const nested = frame.contentDocument?.createElement("iframe");
		if (!nested) {
			throw new Error("Missing outer frame");
		}
		nested.ownerDocument.body.append(nested);
		const field = nested.contentDocument?.createElement("input");
		if (!field) {
			throw new Error("Missing inner frame");
		}
		const input: object = Object.getPrototypeOf(field);
		const setter = () => Object.getOwnPropertyDescriptor(input, "value")?.set;
		const original = setter();
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({
			emit: (event) => events.push(event),
			recordIframes: true,
			frameMessages: { ready: "ready", snapshot: "read" },
			maskText: false,
		});
		const start = events.length - 1;
		const watching = setter() !== original;
		await navigate("https://embed.example.test/frame/other");
		const released = setter() === original;
		const away = events.length - 1;
		await navigate("/frame/return");
		recorder.stop();
		for (const [i, event] of events.entries()) {
			event.timestamp = i;
		}
		const root = document.createElement("aside");
		document.body.append(root);
		const player = window.replayApp.createPlayer({ root, events });
		const pages = [start, away, player.duration].map((time) => {
			player.seek(time);
			const doc = root.querySelector("iframe")?.contentDocument;
			return doc?.querySelector("iframe")?.contentDocument?.querySelector("p")
				?.textContent;
		});
		player.destroy();
		return {
			pages,
			watching,
			released,
			leaked: JSON.stringify(events).includes("Page private"),
		};
	});
	expect(result.watching).toBe(true);
	expect(result.released).toBe(true);
	expect(result.leaked).toBe(false);
	expect(errors).toEqual([]);
	expect(result.pages).toEqual([
		"Page /frame/start",
		undefined,
		"Page /frame/return",
	]);
});

test("a cooperating frame keeps sibling order, CSS declarations and action targets when its IDs collide with the host", async ({
	page,
}) => {
	await loadApp(page);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	const result = await page.evaluate(async () => {
		const frame = document.createElement("iframe");
		frame.sandbox.add("allow-scripts");
		const child: ReplayEvent[] = [
			{
				type: 2,
				timestamp: 1,
				data: {
					initialOffset: { top: 0, left: 0 },
					node: {
						type: 0,
						id: 1,
						childNodes: [
							{
								type: 2,
								id: 2,
								tagName: "html",
								childNodes: [
									{
										type: 2,
										id: 3,
										tagName: "body",
										childNodes: [
											{
												type: 2,
												id: 4,
												tagName: "style",
												attributes: { _cssText: "button { color: red }" },
												childNodes: [],
											},
											{ type: 2, id: 5, tagName: "span", childNodes: [] },
											{ type: 2, id: 6, tagName: "label", childNodes: [] },
										],
									},
								],
							},
						],
					},
				},
			},
			{
				type: 3,
				timestamp: 2,
				data: {
					source: 0,
					removes: [],
					texts: [],
					attributes: [],
					adds: [
						{
							parentId: 3,
							previousId: 5,
							nextId: null,
							node: {
								type: 2,
								id: 7,
								tagName: "button",
								attributes: { "data-replay-label": "confirm" },
								childNodes: [],
							},
						},
					],
				},
			},
			{
				type: 3,
				timestamp: 3,
				data: {
					source: 13,
					id: 4,
					index: [0],
					set: { property: "color", value: "blue" },
				},
			},
			{
				type: 3,
				timestamp: 4,
				data: {
					source: 13,
					id: 4,
					index: [0],
					set: {
						property: "--icon",
						value: "url(https://shop.example.test/logo?private-key)",
					},
				},
			},
			{ type: 3, timestamp: 5, data: { source: 2, id: 7, type: 2 } },
		];
		frame.className = "rr-mask";
		frame.srcdoc = `<script>
			let requests = 0;
			addEventListener("message", e => {
				if (e.data.type === "count") e.ports[0].postMessage(requests);
				if (e.data.type === "wake") parent.postMessage({ type: "ready" }, "*");
				if (e.data.type !== "read") return;
				requests++;
				for (const item of ${JSON.stringify(child)}) e.ports[0].postMessage(item);
			});
		</script>`;
		const loaded = new Promise<void>((resolve) =>
			frame.addEventListener("load", () => resolve(), { once: true })
		);
		document.body.append(frame);
		await loaded;
		const events: ReplayEvent[] = [];
		let active = true;
		let complete = Promise.withResolvers<void>();
		const recorder = window.replayApp.record({
			active: () => active,
			recordIframes: true,
			frameMessages: { ready: "ready", snapshot: "read" },
			emit: (e) => {
				events.push(e);
				if (e.type === 3 && e.data.source === 2) {
					complete.resolve();
				}
			},
		});
		function requests() {
			const { port1, port2 } = new MessageChannel();
			return new Promise<number>((resolve) => {
				port1.onmessage = (event) => {
					port1.close();
					resolve(event.data);
				};
				frame.contentWindow?.postMessage({ type: "count" }, "*", [port2]);
			});
		}
		const requestsWhileMasked = await requests();
		frame.className = "";
		await complete.promise;
		active = false;
		await new Promise<void>((resolve) => {
			function ready(event: MessageEvent) {
				if (
					event.source === frame.contentWindow &&
					event.data?.type === "ready"
				) {
					window.removeEventListener("message", ready);
					resolve();
				}
			}
			window.addEventListener("message", ready);
			frame.contentWindow?.postMessage({ type: "wake" }, "*");
		});
		const requestsAfterPause = await requests();
		active = true;
		complete = Promise.withResolvers<void>();
		recorder.snapshot();
		await complete.promise;
		const requestsAfterResume = await requests();
		recorder.stop();
		const root = document.createElement("aside");
		document.body.append(root);
		const player = window.replayApp.createPlayer({ root, events });
		player.seek(player.duration);
		const click = [...window.replayApp.extractTimeline(events)].findLast(
			(e) => e.kind === "click"
		);
		const button = click && player.getNode(click.nodeId);
		const state =
			button?.nodeType === 1 && button.ownerDocument?.querySelector("button");
		const value = state && {
			requestsWhileMasked,
			requestsAfterPause,
			requestsAfterResume,
			target: click?.target,
			sibling: state.nextElementSibling?.localName,
			color: getComputedStyle(state).color,
			leak: JSON.stringify(events).includes("private-"),
		};
		player.destroy();
		return value;
	});
	expect(result).toMatchObject({
		requestsWhileMasked: 0,
		requestsAfterPause: 1,
		requestsAfterResume: 2,
		target: { label: "confirm" },
		sibling: "label",
		color: "rgb(0, 0, 255)",
		leak: false,
	});
	expect(errors).toEqual([]);
});

test("a bad selection reports an error and the next event still renders", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.recordDOM({
			emit: (event) => events.push(event),
		});
		const text = document.querySelector("p")?.firstChild;
		if (!text) {
			throw new Error("Missing status");
		}
		text.nodeValue = "Confirmed";
		recorder.stop();
		const edit = events.find((event) => event.type === 3);
		const id = edit?.data.source === 0 && edit.data.texts[0]?.id;
		if (!id || !edit) {
			throw new Error("Missing edit");
		}
		events.splice(events.indexOf(edit), 0, {
			type: 3,
			timestamp: edit.timestamp,
			data: {
				source: 14,
				ranges: [{ start: id, startOffset: 999, end: id, endOffset: 999 }],
			},
		});
		const errors: unknown[] = [];
		const player = window.replayApp.createPlayer({
			root: document.body,
			events,
			onError: (error) => errors.push(error),
		});
		player.seek(player.duration);
		const status = player.getNode(id)?.nodeValue;
		player.destroy();
		return { errors: errors.length, status };
	});
	expect(result).toEqual({ errors: 1, status: "Confirmed" });
});

test("headless recording restores route context when consent resumes and stops if consent changes during delivery", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const log: TimelineEvent[] = [];
		let active = false;
		const recorder = window.replayApp.recordHeadless({
			active: () => active,
			emit: (e) => {
				log.push(e);
				if (e.kind === "page" && e.url.endsWith("/complete")) {
					active = false;
				}
			},
		});
		const button = document.querySelector("button");
		if (!button) {
			throw new Error("Missing button");
		}
		button.click();
		history.pushState(null, "", "/review");
		active = true;
		button.click();
		active = false;
		history.replaceState(null, "", "/complete");
		active = true;
		button.click();
		recorder.stop();
		return log;
	});
	expect(result).toMatchObject([
		{ kind: "page", url: "https://shop.example.test/review" },
		{ kind: "click" },
		{ kind: "page", url: "https://shop.example.test/complete" },
	]);
});

test("SVG paint and split styles keep local references and drop URL credentials", async ({
	page,
}) => {
	await loadApp(page);
	const results = await page.evaluate(async () => {
		const { record, recordDOM, createPlayer, encodeReplay, decodeReplay } =
			window.replayApp;
		const states = [];
		for (const mode of ["full", "dom", "off"]) {
			document.body.innerHTML =
				'<svg><rect fill="url(/users/42/paint.svg?private-fill#t)" filter="url(#:local:)"/></svg><p>Text</p>';
			const rect = document.querySelector("rect");
			if (!rect) throw Error("Missing paint");
			const style = document.body.appendChild(document.createElement("style"));
			const tail = document.createTextNode(
				"l(/users/42/a?private-photo);color:red}"
			);
			style.append("p{background-image:ur", tail);
			const events: ReplayEvent[] = [];
			const options = {
				maskDisplayValues: true,
				maskPath: (s: string) => s.replace("/42/", "/*/"),
				emit: (e: ReplayEvent) => events.push(e),
			};
			const rec =
				mode === "dom"
					? recordDOM(options)
					: record({ ...options, recordStyles: mode === "full" });
			rect.setAttribute("stroke", "url('/users/42/stroke?private-stroke')");
			tail.data = "l(/users/42/b?private-edit);color:blue}";
			const late = document.body.appendChild(document.createElement("style"));
			late.textContent = "p{padding:1px}";
			await Promise.resolve();
			late.append(
				"p{background-image:url(/users/42/x",
				"?private-late);padding:7px}"
			);
			await Promise.resolve();
			style.textContent = "p{color:green}";
			rec.stop();
			const saved = encodeReplay(events);
			const root = document.createElement("div");
			document.body.appendChild(root);
			const player = createPlayer({ root, events: decodeReplay(saved) });
			player.seek(player.duration);
			const doc = root.querySelector("iframe")?.contentDocument;
			const p = doc?.querySelector("p");
			if (!p || !doc?.defaultView) throw Error("Missing paragraph");
			const css = doc.defaultView.getComputedStyle(p);
			states.push({
				private: /private-|\/42\//.test(saved),
				local: doc.querySelector("rect")?.getAttribute("filter"),
				stroke: doc.querySelector("rect")?.getAttribute("stroke"),
				color: css.color,
				padding: css.paddingTop,
				background: css.backgroundImage,
			});
			player.destroy();
		}
		return states;
	});
	for (const state of results)
		expect(state).toEqual({
			private: false,
			local: "url(#:local:)",
			stroke: "url('https://shop.example.test/users/*/stroke')",
			color: "rgb(0, 128, 0)",
			padding: "7px",
			background: 'url("https://shop.example.test/users/*/x")',
		});
});

test("initial snapshot callbacks can replace controls without losing subsequent clicks", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const events: ReplayEvent[] = [];
		const { record, createPlayer, extractTimeline } = window.replayApp;
		const main = document.querySelector("main");
		if (!main) throw Error("Missing checkout");
		const recorder = record({
			emit(e) {
				events.push(e);
				if (e.type === 2)
					main.innerHTML = '<button data-replay-label="pay">Pay</button>';
			},
		});
		main.querySelector("button")?.click();
		recorder.stop();
		const root = document.body.appendChild(document.createElement("aside"));
		const player = createPlayer({ root, events });
		player.seek(player.duration);
		const button = root
			.querySelector("iframe")
			?.contentDocument?.querySelector("button")?.textContent;
		player.destroy();
		return {
			button,
			label: [...extractTimeline(events)].find((e) => e.kind === "click")
				?.target?.label,
		};
	});
	expect(result).toEqual({ button: "Pay", label: "pay" });
});

test("native form edits update masked playback and release the original methods", async ({
	page,
}) => {
	await loadApp(page);
	const result = await page.evaluate(() => {
		const { record, createPlayer } = window.replayApp;
		const area = document.body.appendChild(document.createElement("textarea"));
		const coupon = document.querySelector("input");
		if (!coupon) throw Error("Missing coupon");
		coupon.value = "abc";
		area.value = "hello";
		const quantity = document.body.appendChild(document.createElement("input"));
		quantity.type = "number";
		quantity.value = "9";
		const price = quantity.cloneNode();
		if (!(price instanceof HTMLInputElement)) throw Error("Missing price");
		document.body.appendChild(price);
		const original = quantity.stepUp;
		const evs: ReplayEvent[] = [];
		const rec = record({ recordInputs: "change", emit: (e) => evs.push(e) });
		coupon.setRangeText("secret", 0, 3);
		area.setRangeText("xy", 0, 5);
		quantity.stepUp();
		price.valueAsNumber = 125;
		rec.stop();
		const root = document.body.appendChild(document.createElement("aside"));
		const player = createPlayer({ root, events: evs });
		player.seek(player.duration);
		const doc = root.querySelector("iframe")?.contentDocument;
		if (!doc) throw Error("Missing replay");
		const values = [
			...doc.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
				"input,textarea"
			),
		].map((f) => (f.type === "number" ? f.placeholder : f.value));
		player.destroy();
		return {
			values,
			private: JSON.stringify(evs).includes("secret"),
			restored: quantity.stepUp === original,
		};
	});
	expect(result).toEqual({
		values: ["********", "********", "********", "********"],
		private: false,
		restored: true,
	});
});

test("a focused field reused across orders keeps each edit and its notice", async ({
	page,
}) => {
	await loadApp(page);
	await page.evaluate(() => {
		document.body.innerHTML =
			'<section data-replay-label="east"><input data-replay-label="code"><p role="status "></p></section>';
		window.timeline = [];
		window.checkoutEvents = [];
		window.activityRecorder = window.replayApp.recordHeadless({
			includeContext: true,
			emit: (e) => {
				if (e.kind === "input" && e.target) e.target.label = "redacted";
				window.timeline.push(e);
			},
		});
		window.checkoutRecorder = window.replayApp.record({
			recordInputs: "change",
			emit: (e) => window.checkoutEvents.push(e),
		});
	});
	const field = page.locator("input");
	await field.pressSequentially("ab");
	await field.evaluate((el) => {
		const parent = el.parentElement;
		if (!(el instanceof HTMLInputElement) || !parent)
			throw Error("Missing input");
		el.value = "";
		parent.dataset.replayLabel = "west";
	});
	await field.pressSequentially("cd");
	const { live, saved } = await page.evaluate(() => {
		const p = document.querySelector("p");
		if (!p) throw Error("Missing feedback");
		p.dataset.replayLabel = "saved";
		window.checkoutRecorder.snapshot();
		window.activityRecorder.stop();
		window.checkoutRecorder.stop();
		return { live: window.timeline, saved: window.checkoutEvents };
	});
	const visual = [
		...extractTimeline(saved, { includeContext: true, includeNotices: true }),
	];
	for (const trace of [visual, live])
		expect(
			trace.flatMap((e) =>
				e.kind === "input" && e.userTriggered ? [e.target?.context] : []
			)
		).toEqual(["east", "west"]);
	expect(
		visual.flatMap((e) => (e.kind === "changes" ? (e.notices ?? []) : []))
	).toMatchObject([{ context: "west", label: "saved", role: "status" }]);
});

for (const recordInputs of [true, "change"] as const) {
	test(`what a visitor types leaves the same recording whatever its length with recordInputs=${recordInputs}`, async ({
		page,
	}) => {
		async function recordTyping(card: string, note: string, tag: string) {
			await loadApp(page);
			await page.evaluate(async (mode) => {
				document.body.innerHTML = `<style>input, textarea, #editor, #rewritten, iframe { width: 40px; height: 20px; overflow: auto }</style>
					<input id="card"><input id="cvc" type="password"><textarea id="note"></textarea>
					<div id="editor" contenteditable><p>x</p></div><promo-code value="x"></promo-code>
					<div id="rewritten" contenteditable>x</div>
					<iframe srcdoc="<p>x</p>"></iframe><iframe id="filled" srcdoc="<body contenteditable>x"></iframe>`;
				// React keeps a field's attribute or text in step with what is typed.
				document.addEventListener("input", ({ target }) => {
					if (
						target instanceof HTMLInputElement ||
						target instanceof HTMLTextAreaElement
					) {
						target.defaultValue = target.value;
					} else if (target instanceof Element && target.id === "rewritten") {
						target.textContent = `${target.textContent}`;
						getSelection()?.selectAllChildren(target);
						getSelection()?.collapseToEnd();
					}
				});
				const [frame, ...others] = document.querySelectorAll("iframe");
				await Promise.all(
					[frame, ...others].map(
						(each) =>
							new Promise((resolve) =>
								each?.addEventListener("load", resolve, { once: true })
							)
					)
				);
				if (frame?.contentDocument) {
					frame.contentDocument.designMode = "on";
				}
				window.checkoutEvents = [];
				window.checkoutRecorder = window.replayApp.record({
					maskText: false,
					recordIframes: true,
					recordInputs: mode,
					recordPointer: false,
					emit: (event) => window.checkoutEvents.push(event),
				});
			}, recordInputs);
			const editable = page.frameLocator("iframe >> nth=0").locator("p");
			const filled = page.frameLocator("#filled").locator("body");
			for (const [field, text] of [
				[page.locator("#card"), card],
				[page.locator("#cvc"), card],
				[page.locator("#note"), note],
				[page.locator("#editor p"), note],
				[page.locator("#rewritten"), note],
				[editable, note],
				[filled, note],
			] as const) {
				await field.click();
				await page.keyboard.type(text);
			}
			await page.evaluate((code) => {
				document.querySelector("promo-code")?.setAttribute("value", code);
			}, tag);
			await page.evaluate(
				() =>
					new Promise((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(resolve))
					)
			);
			return page.evaluate(() => {
				window.checkoutRecorder.snapshot();
				window.checkoutRecorder.stop();
				return window.checkoutEvents.map(({ type, data }) =>
					JSON.stringify({ type, data })
				);
			});
		}
		const short = await recordTyping("42", "hi", "A1");
		const long = await recordTyping(
			"4242424242424242",
			"leave it by the door",
			"SPRING25"
		);
		expect(long).toEqual(short);
		expect(long.join()).toContain("********");
		expect(long.join()).not.toMatch(/4242|door|SPRING/);
	});
}

test("playback shows a field as empty when the browser says so without its value", async ({
	page,
}) => {
	await loadApp(page);
	const shown = await page.evaluate(() => {
		document.body.innerHTML = `<input placeholder="Code"><input required><input><input value=""><input value="Paris">
			<textarea placeholder="Note"></textarea><input required disabled><input type="submit" value="Pay now"><aside></aside>`;
		const fields = [
			...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
				"input,textarea"
			),
		];
		const events: ReplayEvent[] = [];
		const recorder = window.replayApp.record({ emit: (e) => events.push(e) });
		const root = document.querySelector("aside");
		if (!root) {
			throw new Error("Missing playback root");
		}
		const player = window.replayApp.createPlayer({ root, events: [] });
		const read = () => {
			player.append(events.splice(0));
			player.seek(player.duration);
			const doc = root.querySelector("iframe")?.contentDocument;
			return [
				...(doc?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
					"input,textarea"
				) ?? []),
			].map((field) => field.value);
		};
		const before = read();
		for (const field of fields.slice(0, 3)) {
			field.value = "typed";
		}
		const filled = read();
		for (const field of fields.slice(0, 3)) {
			field.value = "";
		}
		const cleared = read();
		recorder.stop();
		player.destroy();
		return { before, filled, cleared };
	});
	const mask = "********";
	const rest = ["", mask, "", "", "*******"];
	expect(shown).toEqual({
		before: ["", "", "", ...rest],
		filled: [mask, mask, mask, ...rest],
		// Nothing tells that the third one, with no placeholder and not required, was emptied.
		cleared: ["", "", mask, ...rest],
	});
});

test("typing shows as activity once a second, and a click's answer always shows", async ({
	page,
}) => {
	await loadApp(page);
	await page.evaluate(() => {
		document.body.innerHTML =
			"<div contenteditable><p>Draft</p></div><button>Rewrite</button><input type=checkbox>";
		document.querySelector("button")?.addEventListener("click", () => {
			const text = document.querySelector("p")?.firstChild;
			if (text) {
				text.nodeValue = "Rewritten";
			}
		});
		window.checkoutEvents = [];
		window.checkoutRecorder = window.replayApp.record({
			emit: (event) => window.checkoutEvents.push(event),
		});
	});
	const recorded = () =>
		page.evaluate(() =>
			window.checkoutEvents.flatMap((event): (boolean | string | null)[] => {
				if (event.type !== 3) {
					return [];
				}
				return event.data.source === 0
					? event.data.texts.map(({ value }) => value)
					: event.data.source === 5
						? [event.data.isChecked]
						: [];
			})
		);
	const mask = "********";
	await page.locator("p").click();
	await page.keyboard.type("abc");
	expect(await recorded()).toEqual([mask]);
	await page.waitForTimeout(1000);
	await page.keyboard.type("def");
	expect(await recorded()).toEqual([mask, mask]);
	await page.getByRole("button").click();
	expect(await recorded()).toEqual([mask, mask, mask]);
	for (let press = 0; press < 3; press++) {
		await page.getByRole("checkbox").click();
	}
	expect(await recorded()).toEqual([mask, mask, mask, true, false, true]);
	await page.evaluate(() => window.checkoutRecorder.stop());
});
