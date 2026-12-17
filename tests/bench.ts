import { deepStrictEqual, ok } from "node:assert";
import { cpus } from "node:os";
import { fileURLToPath } from "node:url";
import {
	brotliCompressSync,
	brotliDecompressSync,
	constants,
	deflateRawSync,
	gunzipSync,
	gzipSync,
	inflateRawSync,
	zstdCompressSync,
	zstdDecompressSync,
} from "node:zlib";
import { chromium, type Page } from "@playwright/test";
import { decodeReplay, encodeReplay } from "../src/codec";
import {
	EventType,
	IncrementalSource,
	NodeType,
	type ReplayEvent,
	type SerializedNode,
} from "../src/events";
import { extractTimeline } from "../src/headless";
import fixtures from "./rrweb.json" with { type: "json" };
import { catalogEvents, motionEvents } from "./workloads";

declare global {
	interface Window {
		workload: () => void;
		recount: typeof import("../src/record").record;
		rrweb: typeof import("rrweb-record-baseline").record;
		player: typeof import("../src/player").createPlayer;
		rrwebPlayer: typeof import("rrweb-replay-baseline").Replayer;
	}
}

function gzipBytes(text: string) {
	return gzipSync(text, { level: 9 }).length;
}

function compare(baseline: number, recount: number) {
	return {
		baseline: Number(baseline.toFixed(3)),
		recount: Number(recount.toFixed(3)),
		saved: baseline ? `${(100 * (1 - recount / baseline)).toFixed(1)}%` : "—",
		ratio: recount ? `${(baseline / recount).toFixed(2)}×` : "—",
	};
}

function storage(streams: ReplayEvent[][]) {
	const totals = {
		events: 0,
		json: 0,
		recount: 0,
		jsonGzip: 0,
		recountGzip: 0,
	};
	for (const events of streams) {
		const json = JSON.stringify(events);
		const packed = encodeReplay(events);
		deepStrictEqual(decodeReplay(packed), JSON.parse(json));
		totals.events += events.length;
		totals.json += Buffer.byteLength(json);
		totals.recount += Buffer.byteLength(packed);
		totals.jsonGzip += gzipBytes(json);
		totals.recountGzip += gzipBytes(packed);
	}
	const { events, json, recount, jsonGzip, recountGzip } = totals;
	return { events, json, packed: recount, ...compare(jsonGzip, recountGzip) };
}

async function bundle(module: string, symbol: string) {
	const entry = `${import.meta.dir}/consumer.js`;
	const result = await Bun.build({
		entrypoints: [entry],
		files: {
			[entry]: `import { ${symbol} } from ${JSON.stringify(module)}; window.entry = ${symbol};`,
		},
		target: "browser",
		format: "iife",
		minify: true,
	});
	const [script] = result.outputs;
	if (!result.success || !script || result.outputs.length !== 1) {
		throw new AggregateError(result.logs, `Could not bundle ${module}`);
	}
	return script.text();
}

async function startup(page: Page, rows: number) {
	await page.setContent(
		`<!doctype html><main>${Array.from(
			{ length: rows },
			(_, i) =>
				`<article class="item"><span>Product ${i}</span><button data-id="${i}">Add</button></article>`
		).join("")}</main>`
	);
	return page.evaluate(
		({ rows, fullSnapshot }) => {
			function countRows(node: SerializedNode): number {
				if (!("childNodes" in node)) {
					return 0;
				}
				const row = "tagName" in node && node.tagName === "article";
				return node.childNodes.reduce(
					(n, child) => n + countRows(child),
					Number(row)
				);
			}
			const times: { recount: number[]; rrweb: number[] } = {
				recount: [],
				rrweb: [],
			};
			const order = ["recount", "rrweb"] as const;
			for (let round = -5; round < 101; round++) {
				for (const name of round % 2 ? order : order.toReversed()) {
					let snapshot: SerializedNode | undefined;
					const emit = (event: ReplayEvent) => {
						if (event.type === fullSnapshot) {
							snapshot = event.data.node;
						}
					};
					const start = performance.now();
					const stop =
						name === "recount"
							? window.recount({ emit, maskText: false }).stop
							: window.rrweb({ emit, maskAllInputs: true });
					const elapsed = performance.now() - start;
					if (!stop || !snapshot) {
						throw new Error(`${name} did not capture a snapshot`);
					}
					stop();
					if (round === -5 && countRows(snapshot) !== rows) {
						throw new Error(`${name} missed rows in the snapshot`);
					}
					if (round >= 0) {
						times[name].push(elapsed);
					}
				}
			}
			return times;
		},
		{ rows, fullSnapshot: EventType.FullSnapshot }
	);
}

async function snapshotHeap(page: Page, recorder: "rrweb" | "recount") {
	const count = 32;
	const snapshots = await page.evaluateHandle(
		({ recorder, count, fullSnapshot }) => {
			const held: SerializedNode[] = [];
			const emit = (event: ReplayEvent) => {
				if (event.type === fullSnapshot) held.push(event.data.node);
			};
			for (let i = 0; i <= count; i++) {
				const stop =
					recorder === "recount"
						? window.recount({ emit, maskText: false }).stop
						: window.rrweb({ emit, maskAllInputs: true });
				if (!stop) throw new Error(`${recorder} did not start`);
				stop();
			}
			// rrweb's mirror keeps the last snapshot alive after stop().
			held.pop();
			if (held.length !== count || new Set(held).size !== count) {
				throw new Error(
					`${recorder} did not return ${count} distinct snapshots`
				);
			}
			return held;
		},
		{ recorder, count, fullSnapshot: EventType.FullSnapshot }
	);
	const session = await page.context().newCDPSession(page);
	async function heap() {
		await session.send("HeapProfiler.collectGarbage");
		return (await session.send("Runtime.getHeapUsage")).usedSize;
	}
	try {
		const retained = await heap();
		await snapshots.evaluate((held) => {
			held.length = 0;
		});
		const bytes = retained - (await heap());
		ok(bytes > 0, `Could not measure the ${recorder} snapshots`);
		return Math.round(bytes / count);
	} finally {
		await snapshots.dispose();
		await session.detach();
	}
}

function percentiles(samples: number[]) {
	samples.sort((a, b) => a - b);
	const at = (p: number) => {
		const sample = samples[Math.ceil(samples.length * p) - 1];
		ok(sample !== undefined);
		return sample;
	};
	return { median: at(0.5), p95: at(0.95) };
}

function compareTimes(times: Record<"rrweb" | "recount", number[]>) {
	const rrweb = percentiles(times.rrweb);
	const recount = percentiles(times.recount);
	console.table({
		median: compare(rrweb.median, recount.median),
		p95: compare(rrweb.p95, recount.p95),
	});
}

async function updates(page: Page, layout: "end" | "each") {
	await page.setContent(`<!doctype html><style>
		body { margin: 0 }
		article { height: 32px; display: flex; align-items: center }
		span { width: 140px }
		strong { width: 72px }
		button:hover { background: coral }
	</style><main></main>`);
	return page.evaluate(
		async ({ incremental, mutation, layout }) => {
			const product = (id: number) =>
				`<article class="item"><span>Product ${id}</span><strong>$${20 + (id % 80)}</strong><button>Add</button></article>`;
			const catalog = Array.from({ length: 1000 }, (_, i) => product(i)).join(
				""
			);
			const times: Record<"none" | "rrweb" | "recount", number[]> = {
				none: [],
				rrweb: [],
				recount: [],
			};
			const recordings = { rrweb: "", recount: "" };
			const main = document.querySelector("main");
			if (!main) {
				throw new Error("Missing catalog");
			}
			const order = ["none", "rrweb", "recount"] as const;
			for (let round = -6; round < 60; round++) {
				const start = (round + 6) % order.length;
				const rotated = [...order.slice(start), ...order.slice(0, start)];
				for (const name of round % 2 ? rotated : rotated.toReversed()) {
					main.innerHTML = catalog;
					const rows = Array.from(main.querySelectorAll("article"), (row) => {
						const price = row.querySelector("strong")?.firstChild;
						const button = row.querySelector("button");
						if (!price || !button) {
							throw new Error("Incomplete product row");
						}
						return { row, price, button };
					});
					const events: ReplayEvent[] = [];
					const emit = (event: ReplayEvent) => events.push(event);
					main.getBoundingClientRect();
					let stop: (() => void) | undefined;
					if (name === "recount") {
						stop = window.recount({ emit, maskText: false }).stop;
					} else if (name === "rrweb") {
						stop = window.rrweb({ emit, maskAllInputs: true });
					}
					const before = performance.now();
					for (const [id, { price, button, row }] of rows.entries()) {
						if (id % 10 === 9) {
							row.outerHTML = product(id + rows.length);
							await Promise.resolve();
							if (layout === "each") {
								main.getBoundingClientRect();
							}
						} else {
							price.nodeValue = `$${10 + (id % 80)}`;
							button.setAttribute("aria-disabled", "true");
						}
					}
					if (layout === "end") {
						main.getBoundingClientRect();
					}
					const delivered = events.length;
					stop?.();
					const elapsed = performance.now() - before;
					if (round >= 0) {
						times[name].push(elapsed);
					}
					if (name === "none") {
						continue;
					}
					const changes = events.flatMap((event) =>
						event.type === incremental && event.data.source === mutation
							? [event.data]
							: []
					);
					if (
						!stop ||
						events.length !== delivered ||
						changes.length !== rows.length / 10 ||
						changes.some(
							(batch, index) =>
								batch.texts.length !== 9 ||
								batch.texts.some(
									({ value }, row) =>
										value !== `$${10 + ((10 * index + row) % 80)}`
								) ||
								batch.attributes.length !== 9 ||
								batch.attributes.some(
									({ attributes }) => attributes["aria-disabled"] !== "true"
								) ||
								batch.removes.length !== 1 ||
								!batch.adds.some(
									({ node }) => "tagName" in node && node.tagName === "article"
								)
						)
					) {
						throw new Error(
							`${name} did not record every update within the timing window`
						);
					}
					recordings[name] ||= JSON.stringify(events);
				}
			}
			return { times, recordings };
		},
		{
			incremental: EventType.IncrementalSnapshot,
			mutation: IncrementalSource.Mutation,
			layout,
		}
	);
}

async function maskedPrices(page: Page, property: "data" | "textContent") {
	await page.goto("https://bench.test/");
	await loadScript(page, "recount");
	await loadScript(page, "rrweb");
	await loadScript(page, "player");
	await page.setContent('<!doctype html><main class="rr-mask"></main>');
	const results = await page.evaluate(
		async ({ property, incremental, mutation }) => {
			const main = document.querySelector("main");
			if (!main) {
				throw new Error("Missing prices");
			}
			const price = (i: number, tick: number) =>
				`$${((9900 + i * 2 + tick) / 100).toFixed(2)}`;
			const results = [];
			for (const recorder of ["rrweb", "recount"]) {
				main.replaceChildren();
				const prices = Array.from({ length: 100 }, (_, i) => {
					const span = document.createElement("span");
					main.append(span);
					const text = span.appendChild(document.createTextNode(price(i, 0)));
					return { text, span };
				});
				const events: ReplayEvent[] = [];
				const playback: ReplayEvent[] = [];
				let edits = 0;
				let tick = 0;
				function emit(event: ReplayEvent) {
					events.push(event);
					playback.push({ ...event, timestamp: tick });
					if (event.type === incremental && event.data.source === mutation) {
						edits += event.data.texts.length + event.data.adds.length;
					}
				}
				const stop =
					recorder === "rrweb"
						? window.rrweb({ emit, maskAllInputs: true })
						: window.recount({ emit }).stop;
				if (!stop) {
					throw new Error(`${recorder} did not start`);
				}
				for (tick = 1; tick <= 60; tick++) {
					prices.forEach(({ text, span }, i) => {
						if (property === "data") {
							text.data = price(i, tick);
						} else {
							span.textContent = price(i, tick);
						}
					});
					await Promise.resolve();
				}
				stop();
				const player = window.player({ root: document.body, events: playback });
				const doc = document.querySelector("iframe")?.contentDocument;
				for (let at = 0; at <= 60; at++) {
					player.seek(at);
					const labels = doc?.querySelectorAll("main span");
					if (
						labels?.length !== prices.length ||
						[...labels].some(
							(label, i) =>
								label.textContent !== "*".repeat(price(i, at).length)
						)
					) {
						throw new Error(
							`${recorder} recorded the wrong price mask at tick ${at}`
						);
					}
				}
				player.destroy();
				results.push({ recorder, edits, json: JSON.stringify(events) });
			}
			return results;
		},
		{
			property,
			incremental: EventType.IncrementalSnapshot,
			mutation: IncrementalSource.Mutation,
		}
	);
	console.log(
		`100 masked prices × 60 ticks via ${property} · raw JSON and default gzip bytes`
	);
	console.table(
		results.map(({ recorder, edits, json }) => ({
			recorder,
			edits,
			bytes: Buffer.byteLength(json),
			gzip: gzipSync(json).length,
		}))
	);
}

const scripts = {
	recount: await bundle("../dist/record.js", "record"),
	rrweb: await bundle(
		fileURLToPath(import.meta.resolve("rrweb-record-baseline")),
		"record"
	),
	player: await bundle("../dist/player.js", "createPlayer"),
	rrwebPlayer: await bundle(
		fileURLToPath(import.meta.resolve("rrweb-replay-baseline")),
		"Replayer"
	),
	dom: await bundle("../dist/dom.js", "recordDOM"),
	headless: await bundle("../dist/headless.js", "recordHeadless"),
	timeline: await bundle("../dist/headless.js", "extractTimeline"),
	actions: await bundle("../dist/events.js", "replayActions"),
};

function loadScript(page: Page, name: keyof typeof scripts) {
	return page.addScriptTag({
		content: `${scripts[name]}\nwindow.${name} = window.entry;`,
	});
}

function medianMs(run: () => unknown) {
	const samples: number[] = [];
	for (let i = -5; i < 31; i++) {
		const start = performance.now();
		run();
		const elapsed = performance.now() - start;
		if (i >= 0) {
			samples.push(elapsed);
		}
	}
	return percentiles(samples).median.toFixed(3);
}

function compression(rrweb: string, recount: string) {
	const events: ReplayEvent[] = JSON.parse(recount);
	const packed = encodeReplay(events);
	deepStrictEqual(decodeReplay(packed), events);
	const timeline = () => Array.from(extractTimeline(events));
	deepStrictEqual(
		Array.from(extractTimeline(decodeReplay(packed))),
		timeline()
	);
	console.log(
		"Catalog · median ms in Bun · trees and events already in memory"
	);
	console.table({
		pack: medianMs(() => encodeReplay(events)),
		unpack: medianMs(() => decodeReplay(packed)),
		timeline: medianMs(timeline),
	});

	const input = Buffer.from(packed);
	function measure(
		encode: (data: Buffer) => Buffer,
		decode: (data: Buffer) => Buffer
	) {
		function checked(data: Buffer) {
			const compressed = encode(data);
			deepStrictEqual(decode(compressed), data);
			return compressed;
		}
		const compressed = checked(input);
		return {
			rrweb: checked(Buffer.from(rrweb)).length,
			recount: checked(Buffer.from(recount)).length,
			packed: compressed.length,
			compress: medianMs(() => encode(input)),
			decompress: medianMs(() => decode(compressed)),
		};
	}
	function brotli(quality: number) {
		return measure(
			(data) =>
				brotliCompressSync(data, {
					params: { [constants.BROTLI_PARAM_QUALITY]: quality },
				}),
			brotliDecompressSync
		);
	}
	function zstd(level: number) {
		return measure(
			(data) =>
				zstdCompressSync(data, {
					params: { [constants.ZSTD_c_compressionLevel]: level },
				}),
			zstdDecompressSync
		);
	}
	console.log(
		"Catalog · bytes · median compression and decompression ms on packed data"
	);
	console.table({
		raw: {
			rrweb: Buffer.byteLength(rrweb),
			recount: Buffer.byteLength(recount),
			packed: input.length,
		},
		gzip: measure(gzipSync, gunzipSync),
		deflateRaw: measure(deflateRawSync, inflateRawSync),
		brotli4: brotli(4),
		brotli10: brotli(10),
		brotli11: brotli(11),
		zstd1: zstd(1),
		zstd3: zstd(3),
	});
}

function scrubCatalog(events: ReplayEvent[]) {
	const snapshot = events.find(
		(event) => event.type === EventType.FullSnapshot
	);
	ok(snapshot);
	const buttons: number[] = [];
	function visit(node: SerializedNode) {
		if (node.type === NodeType.Element && node.tagName === "button") {
			buttons.push(node.id);
		}
		if ("childNodes" in node) {
			node.childNodes.forEach(visit);
		}
	}
	visit(snapshot.data.node);
	const track = events.slice(0, events.indexOf(snapshot) + 1);
	for (const [i, id] of buttons.slice(0, 100).entries()) {
		const timestamp = snapshot.timestamp + i * 50;
		const type = EventType.IncrementalSnapshot;
		track.push({
			type,
			timestamp,
			data: {
				source: IncrementalSource.MouseMove,
				positions: [
					{ id, x: 225 + (i % 15), y: i % 2 ? 48 : 16, timeOffset: 0 },
				],
			},
		});
		if (i % 2 === 0) {
			track.push({
				type,
				timestamp,
				data: {
					source: IncrementalSource.Scroll,
					id: snapshot.data.node.id,
					x: 0,
					y: 32 * i,
				},
			});
		}
	}
	return track;
}

async function playback(page: Page, recording: string, scrub: boolean) {
	await page.goto("https://bench.test/");
	await loadScript(page, "player");
	await loadScript(page, "rrwebPlayer");
	const catalog: ReplayEvent[] = JSON.parse(recording);
	for (const [index, event] of catalog.entries()) {
		event.timestamp = 100 + Math.max(0, index - 1) * 50;
	}
	const args = {
		source: JSON.stringify(scrub ? scrubCatalog(catalog) : catalog),
		scrub,
	};
	const times = await page.evaluate(async ({ source, scrub }) => {
		const events: ReplayEvent[] = JSON.parse(source);
		const offsets = scrub
			? [4400, 1200, 3800, 300, 4700, 500, 2200, 1400]
			: [0, 1250, 2500, 3750, 4999, 500, 4250, 1500];
		const left = document.createElement("div");
		const right = document.createElement("div");
		document.body.append(left, right);
		const rrweb = new window.rrwebPlayer(
			events.map((event) => JSON.stringify(event)),
			{
				root: left,
				unpackFn: JSON.parse,
				mouseTail: false,
				triggerFocus: false,
				skipInactive: false,
			}
		);
		const recount = window.player({ root: right, events });
		const times: Record<"rrweb" | "recount", number[]> = {
			rrweb: [],
			recount: [],
		};
		const players = [
			{
				root: left,
				seek: (at: number) => rrweb.pause(at + 1),
				samples: times.rrweb,
			},
			{ root: right, seek: recount.seek, samples: times.recount },
		];
		try {
			await new Promise((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(resolve))
			);
			for (const { root, seek } of players) {
				const frame = root.querySelector("iframe");
				if (!frame) {
					throw new Error("Missing replay frame");
				}
				for (const at of offsets) {
					seek(at);
					const doc = frame.contentDocument;
					const updates = scrub ? 0 : Math.floor(at / 50);
					if (
						doc?.querySelectorAll("article").length !== 1000 ||
						doc.querySelectorAll('[aria-disabled="true"]').length !==
							updates * 9 ||
						doc.querySelector("strong")?.textContent !==
							(updates ? "$10" : "$20")
					) {
						throw new Error(`Incorrect catalog after seeking to ${at} ms`);
					}
					if (scrub) {
						const row = at / 50;
						const button = doc.querySelectorAll("button")[row];
						const mouse = root.querySelector<HTMLElement>(".replayer-mouse");
						const point = frame.nextElementSibling?.getBoundingClientRect();
						const rect = frame.getBoundingClientRect();
						const x = mouse
							? Number.parseFloat(mouse.style.left)
							: point && point.x + point.width / 2 - rect.x;
						const y = mouse
							? Number.parseFloat(mouse.style.top)
							: point && point.y + point.height / 2 - rect.y;
						if (
							x !== 225 + (row % 15) ||
							y !== 16 ||
							doc.defaultView?.scrollY !== 32 * row ||
							!button ||
							doc.elementFromPoint(x, y) !== button ||
							getComputedStyle(button).backgroundColor !== "rgb(255, 127, 80)"
						) {
							throw new Error(
								`Incorrect pointer, scroll or hover after seeking to ${at} ms`
							);
						}
					}
				}
			}
			for (let round = -2; round < 15; round++) {
				for (const { root, seek, samples } of players.reverse()) {
					const doc = root.querySelector("iframe")?.contentDocument;
					if (!doc) {
						throw new Error("Missing replay document");
					}
					const start = performance.now();
					for (const at of offsets) {
						seek(at);
						if (scrub) {
							doc.body.getBoundingClientRect();
						}
					}
					const elapsed = performance.now() - start;
					if (round >= 0) {
						samples.push(elapsed);
					}
				}
			}
			return times;
		} finally {
			rrweb.destroy();
			recount.destroy();
		}
	}, args);
	console.log(
		scrub
			? "8 seeks through cursor and scroll samples · ms including layout"
			: "8 seeks on the same rrweb catalog recording · synchronous ms"
	);
	compareTimes(times);
}

async function mutationBench(page: Page, directory: string) {
	const fixtures = new Bun.Glob("benchmark-dom-mutation*.html");
	const files = [...fixtures.scanSync({ cwd: directory })].sort();
	ok(files.length, "Expected the rrweb test/html directory");
	const results = [];
	for (const file of files) {
		const html = await Bun.file(`${directory}/${file}`).text();
		const times: Record<"rrweb" | "recount", number[]> = {
			rrweb: [],
			recount: [],
		};
		const order = ["rrweb", "recount"] as const;
		for (let round = -1; round < 7; round++) {
			for (const name of round % 2 ? order : order.toReversed()) {
				await page.goto("about:blank");
				await page.setContent(html);
				await loadScript(page, name);
				const time = await page.evaluate(
					async ({ name, incremental, mutation }) => {
						const events: ReplayEvent[] = [];
						const emit = (event: ReplayEvent) => events.push(event);
						const stop =
							name === "recount"
								? window.recount({ emit, maskText: false }).stop
								: window.rrweb({ emit, maskAllInputs: true });
						if (!stop) {
							throw new Error(`${name} did not start`);
						}
						const start = performance.now();
						window.workload();
						await Promise.resolve();
						document.body.getBoundingClientRect();
						stop();
						const elapsed = performance.now() - start;
						const nodes: SerializedNode[] = [];
						let updated = 0;
						for (const event of events) {
							if (
								event.type !== incremental ||
								event.data.source !== mutation
							) {
								continue;
							}
							for (const add of event.data.adds) {
								nodes.push(add.node);
							}
							for (const edit of event.data.attributes) {
								if (edit.attributes.class === "foo") {
									updated++;
								}
							}
						}
						let added = 0;
						for (const node of nodes) {
							if ("tagName" in node && node.tagName === "div") {
								added++;
							}
							if ("childNodes" in node) {
								for (const child of node.childNodes) {
									nodes.push(child);
								}
							}
						}
						const total = document.querySelectorAll("div").length;
						if (
							!total ||
							added + updated !== total ||
							updated !== document.querySelectorAll("div.foo").length
						) {
							throw new Error(
								`${name} captured ${added} insertions and ${updated} updates for ${total} elements`
							);
						}
						return elapsed;
					},
					{
						name,
						incremental: EventType.IncrementalSnapshot,
						mutation: IncrementalSource.Mutation,
					}
				);
				if (round >= 0) {
					times[name].push(time);
				}
			}
		}
		results.push({
			file,
			...compare(
				percentiles(times.rrweb).median,
				percentiles(times.recount).median
			),
		});
	}
	console.log(
		"rrweb DOM workloads · median ms including layout and stop · baseline is rrweb"
	);
	console.table(results);
}

console.log(
	"Browser JavaScript in bytes · baseline is rrweb · ratio is baseline ÷ Recount"
);
console.table({
	recorder: compare(
		Buffer.byteLength(scripts.rrweb),
		Buffer.byteLength(scripts.recount)
	),
	recorderGzip: compare(gzipBytes(scripts.rrweb), gzipBytes(scripts.recount)),
	player: compare(
		Buffer.byteLength(scripts.rrwebPlayer),
		Buffer.byteLength(scripts.player)
	),
	playerGzip: compare(
		gzipBytes(scripts.rrwebPlayer),
		gzipBytes(scripts.player)
	),
});
console.table(
	(["dom", "headless", "timeline", "actions"] as const).map((entry) => {
		const js = scripts[entry];
		return { entry, minified: Buffer.byteLength(js), gzip: gzipBytes(js) };
	})
);
console.log(
	"Storage in bytes · baseline is gzipped JSON · savings and ratios use gzip"
);
console.table({
	fixtures: storage(
		Object.values(fixtures.recordings).map((json) => JSON.parse(json))
	),
	catalog: storage([catalogEvents()]),
	motion: storage([motionEvents()]),
});

const browser = await chromium.launch();
try {
	console.log(
		`${cpus()[0]?.model}, Bun ${Bun.version}, Chromium ${browser.version()}`
	);
	const page = await browser.newPage();
	await page.route("**/*", (route) =>
		route.fulfill({
			contentType: "text/html",
			headers: {
				"Cross-Origin-Opener-Policy": "same-origin",
				"Cross-Origin-Embedder-Policy": "require-corp",
			},
			body: "<!doctype html>",
		})
	);
	await page.goto("https://bench.test/");
	ok(
		await page.evaluate(() => crossOriginIsolated),
		"High-resolution timing requires an isolated page"
	);
	await loadScript(page, "recount");
	await loadScript(page, "rrweb");
	console.log(
		"100 batches · 900 prices, 900 stock flags and 100 product replacements · ms"
	);
	let catalog = "";
	for (const layout of ["end", "each"] as const) {
		const { times, recordings } = await updates(page, layout);
		if (layout === "end") {
			catalog = recordings.rrweb;
			compression(recordings.rrweb, recordings.recount);
		}
		console.log(
			layout === "end"
				? "Measure layout once at the end"
				: "Measure layout after each batch"
		);
		console.table(
			(["none", "rrweb", "recount"] as const).map((recorder) => {
				const { median, p95 } = percentiles(times[recorder]);
				return { recorder, median: median.toFixed(3), p95: p95.toFixed(3) };
			})
		);
	}
	for (const rows of [100, 1000, 5000]) {
		console.log(`Startup in ms · ${rows} rows · baseline is rrweb`);
		compareTimes(await startup(page, rows));
		if (rows === 1000) {
			console.log(
				"Retained JS heap per full snapshot · 1,000 products · bytes"
			);
			console.table({
				snapshot: compare(
					await snapshotHeap(page, "rrweb"),
					await snapshotHeap(page, "recount")
				),
			});
		}
	}
	await maskedPrices(page, "data");
	const directory = process.argv[2];
	if (directory) {
		await mutationBench(page, directory);
	}
	await playback(page, catalog, false);
	await playback(page, catalog, true);
	await maskedPrices(page, "textContent");
} finally {
	await browser.close();
}
