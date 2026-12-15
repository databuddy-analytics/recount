import { deepStrictEqual, ok } from "node:assert";
import { cpus } from "node:os";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { chromium, type Page } from "@playwright/test";
import { decodeReplay, encodeReplay } from "../src/codec";
import {
	EventType,
	IncrementalSource,
	type ReplayEvent,
	type SerializedNode,
} from "../src/events";
import fixtures from "./rrweb.json" with { type: "json" };
import { catalogEvents, motionEvents } from "./workloads";

declare global {
	interface Window {
		workload: () => void;
		recount: typeof import("../src/record").record;
		rrweb: typeof import("rrweb-record-baseline").record;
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
			const bytes = { rrweb: 0, recount: 0 };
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
					if (!bytes[name]) {
						bytes[name] = new TextEncoder().encode(
							JSON.stringify(events)
						).length;
					}
				}
			}
			return { times, bytes };
		},
		{
			incremental: EventType.IncrementalSnapshot,
			mutation: IncrementalSource.Mutation,
			layout,
		}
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
};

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
				await page.addScriptTag({
					content: `${scripts[name]}\nwindow.${name} = window.entry;`,
				});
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
	(["dom", "headless", "timeline"] as const).map((entry) => {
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
	for (const name of ["recount", "rrweb"] as const) {
		await page.addScriptTag({
			content: `${scripts[name]}\nwindow.${name} = window.entry;`,
		});
	}
	console.log(
		"100 batches · 900 prices, 900 stock flags and 100 product replacements · ms"
	);
	for (const layout of ["end", "each"] as const) {
		const { times, bytes } = await updates(page, layout);
		if (layout === "end") {
			console.log(
				"Raw captured JSON · first session including the snapshot · bytes"
			);
			console.table({ catalog: compare(bytes.rrweb, bytes.recount) });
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
		const { recount, rrweb } = await startup(page, rows);
		const base = percentiles(rrweb);
		const current = percentiles(recount);
		console.log(`Startup in ms · ${rows} rows · baseline is rrweb`);
		console.table({
			median: compare(base.median, current.median),
			p95: compare(base.p95, current.p95),
		});
	}
	const directory = process.argv[2];
	if (directory) {
		await mutationBench(page, directory);
	}
} finally {
	await browser.close();
}
