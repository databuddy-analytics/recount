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
	await page.setContent("<!doctype html><main></main>");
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

async function maskedPrices(page: Page) {
	await page.goto("https://bench.test/");
	await loadScript(page, "recount");
	await loadScript(page, "rrweb");
	await page.setContent('<!doctype html><main class="rr-mask"></main>');
	const results = await page.evaluate(
		async ({ snapshot, text, incremental, mutation }) => {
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
					return span.appendChild(document.createTextNode(price(i, 0)));
				});
				const events: ReplayEvent[] = [];
				const masks = new Map<number, string | null>();
				let edits = 0;
				function read(node: SerializedNode) {
					if (node.type === text) {
						masks.set(node.id, node.textContent);
					} else if ("childNodes" in node) {
						node.childNodes.forEach(read);
					}
				}
				function emit(event: ReplayEvent) {
					events.push(event);
					if (event.type === snapshot) {
						read(event.data.node);
					} else if (
						event.type === incremental &&
						event.data.source === mutation
					) {
						for (const { id, value } of event.data.texts) {
							masks.set(id, value);
							edits++;
						}
					}
				}
				const stop =
					recorder === "rrweb"
						? window.rrweb({ emit, maskAllInputs: true })
						: window.recount({ emit }).stop;
				if (!stop) {
					throw new Error(`${recorder} did not start`);
				}
				for (let tick = 0; tick <= 60; tick++) {
					if (tick) {
						prices.forEach((node, i) => {
							node.data = price(i, tick);
						});
						await Promise.resolve();
					}
					if (
						masks.size !== prices.length ||
						[...masks.values()].some(
							(value, i) => value !== "*".repeat(price(i, tick).length)
						)
					) {
						throw new Error(
							`${recorder} recorded the wrong price mask at tick ${tick}`
						);
					}
				}
				stop();
				results.push({ recorder, edits, json: JSON.stringify(events) });
			}
			return results;
		},
		{
			snapshot: EventType.FullSnapshot,
			text: NodeType.Text,
			incremental: EventType.IncrementalSnapshot,
			mutation: IncrementalSource.Mutation,
		}
	);
	console.log("100 masked prices × 60 ticks · raw JSON and default gzip bytes");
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

async function playback(page: Page, recording: string) {
	await page.goto("https://bench.test/");
	await loadScript(page, "player");
	await loadScript(page, "rrwebPlayer");
	const times = await page.evaluate(async (events: ReplayEvent[]) => {
		for (const [index, event] of events.entries()) {
			event.timestamp = 100 + Math.max(0, index - 1) * 50;
		}
		const offsets = [0, 1250, 2500, 3750, 4999, 500, 4250, 1500];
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
				for (const at of offsets) {
					seek(at);
					const doc = root.querySelector("iframe")?.contentDocument;
					if (
						doc?.querySelectorAll("article").length !== 1000 ||
						doc.querySelectorAll('[aria-disabled="true"]').length !==
							Math.floor(at / 50) * 9 ||
						doc.querySelector("strong")?.textContent !==
							(at < 50 ? "$20" : "$10")
					) {
						throw new Error(`Incorrect catalog after seeking to ${at} ms`);
					}
				}
			}
			for (let round = -2; round < 15; round++) {
				for (const { seek, samples } of players.reverse()) {
					const start = performance.now();
					for (const at of offsets) {
						seek(at);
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
	}, JSON.parse(recording));
	console.log("8 seeks on the same rrweb catalog recording · synchronous ms");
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
	}
	await maskedPrices(page);
	const directory = process.argv[2];
	if (directory) {
		await mutationBench(page, directory);
	}
	await playback(page, catalog);
} finally {
	await browser.close();
}
