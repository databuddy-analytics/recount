import { catalogEvents, motionEvents, snapshot } from "./workloads";
import { describe, expect, test } from "bun:test";
import { extractTimeline, recordHeadless } from "../src/headless";
import fixtures from "./rrweb.json" with { type: "json" };
import {
	decodeReplay,
	encodeReplay,
	readReplayFile,
	writeReplayFile,
} from "../src/codec";
import {
	type ReplayEvent,
	type SerializedNode,
	type MutationData,
	EventType,
	IncrementalSource,
	NodeType,
	replayActions,
} from "../src/events";

for (const [name, json] of Object.entries(fixtures.recordings)) {
	test(`rrweb 2.4.0 survives compact file storage — ${name}`, async () => {
		const events: ReplayEvent[] = JSON.parse(json);
		expect(await readReplayFile(await writeReplayFile(events))).toEqual(
			JSON.parse(json)
		);
	});
}

test("actions keep the player clock and source indexes without exposing recorded content", async () => {
	const events: ReplayEvent[] = [
		{
			timestamp: 1000,
			type: 4,
			data: { href: "https://private.example", width: 600, height: 400 },
		},
		{
			timestamp: 1050,
			type: 3,
			data: { source: 1, positions: [{ id: 12, x: 1, y: 5, timeOffset: 10 }] },
		},
		{ timestamp: 1052, type: 3, data: { source: 2, type: 2, id: 12 } },
		{ timestamp: 1052, type: 3, data: { source: 2, type: 5, id: 13 } },
		{
			timestamp: 1100,
			type: 3,
			data: {
				source: 5,
				id: 13,
				text: "sensitive",
				isChecked: true,
				userTriggered: false,
			},
		},
		{
			timestamp: 1130,
			type: 5,
			data: { tag: "private", payload: "sensitive" },
		},
		{ timestamp: 1110, type: 3, data: { source: 7, type: 0, id: 14 } },
	];
	const file = await writeReplayFile(events);
	const actions = [...replayActions(await readReplayFile(file))];
	expect(actions).toEqual([
		{ index: 2, offsetMs: 60, kind: "click", nodeId: 12 },
		{ index: 3, offsetMs: 60, kind: "focus", nodeId: 13 },
		{
			index: 4,
			offsetMs: 100,
			kind: "input",
			nodeId: 13,
			userTriggered: false,
		},
		{ index: 6, offsetMs: 130, kind: "play", nodeId: 14 },
	]);
	expect([...replayActions([])]).toEqual([]);
	let chunks = 0;
	function* readChunks() {
		for (let i = 0; i < events.length; i += 2) {
			chunks++;
			yield* decodeReplay(encodeReplay(events.slice(i, i + 2)));
		}
	}
	const stream = replayActions(readChunks());
	expect(stream.next().value).toEqual(actions[0]);
	expect(chunks).toBe(2);
	expect([...stream]).toEqual(actions.slice(1));
});

function sampleEvents(): ReplayEvent[] {
	const node: SerializedNode = {
		type: NodeType.Document,
		id: 1,
		compatMode: "CSS1Compat",
		childNodes: [
			{
				type: NodeType.DocumentType,
				id: 2,
				name: "html",
				publicId: "",
				systemId: "",
			},
			{
				type: NodeType.Element,
				id: 3,
				tagName: "div",
				attributes: { title: "***" },
				childNodes: [
					{ type: NodeType.Text, id: 4, textContent: "😎 مرحبا" },
					{ type: NodeType.Text, id: 6, textContent: "empty gap" },
					{
						type: NodeType.Element,
						id: 7,
						tagName: "svg",
						attributes: { viewBox: "0 0 30 30" },
						isSVG: true,
						rootId: 1,
						childNodes: [],
					},
					{
						type: NodeType.Element,
						id: 10,
						tagName: "article",
						attributes: {},
						isShadowHost: true,
						childNodes: [
							{ type: NodeType.Text, id: 11, textContent: "", isShadow: true },
							{
								type: NodeType.Text,
								id: 12,
								textContent: "p{color:red}",
								isStyle: true,
							},
							{ type: NodeType.Comment, id: 13, textContent: "Note" },
							{ type: NodeType.CDATA, id: 14, textContent: "data" },
						],
					},
				],
			},
		],
	};
	return [
		snapshot(node),
		{
			type: 3,
			timestamp: 120,
			data: {
				source: IncrementalSource.Mutation,
				isAttachIframe: true,
				texts: [
					{ id: 6, value: "edited" },
					{ id: 4, value: null },
				],
				attributes: [
					{
						id: 7,
						attributes: {
							style: { color: ["blue", "important"], padding: false },
						},
					},
					{ id: 3, attributes: { class: null } },
				],
				adds: [
					{
						parentId: 3,
						nextId: null,
						previousId: null,
						node: { type: 0, id: 55, childNodes: [] },
					},
					{
						parentId: 3,
						nextId: 6,
						node: { type: 3, id: 34, textContent: "Before" },
					},
				],
				removes: [{ id: 11, parentId: 10, isShadow: true }],
			},
		},
		{
			type: 3,
			timestamp: 114,
			data: {
				source: 1,
				positions: [{ id: 2, x: 12.5, y: -0.75, timeOffset: 0 }],
			},
		},
		{ type: 3, timestamp: 125, data: { source: 3, id: 3, x: 0, y: 200 } },
		{
			type: 3,
			timestamp: 134,
			data: { source: 1, positions: [{ id: 3, x: 7.5, y: 3, timeOffset: 0 }] },
		},
		{
			type: 3,
			timestamp: 138,
			data: {
				source: 6,
				positions: [
					{ id: 2, x: 4, y: 2, timeOffset: -20 },
					{ id: 3, x: 8, y: 4, timeOffset: -2 },
				],
			},
		},
		{
			type: 5,
			timestamp: 165,
			data: {
				tag: "test",
				payload: { id: 8, values: [null, ["div", {}]], nested: { source: 0 } },
			},
		},
		{
			type: 3,
			timestamp: 169,
			data: { source: 12, positions: [{ id: 2, x: 0, y: 0, timeOffset: 0 }] },
		},
		{ type: 3, timestamp: 176, data: { source: 3, id: 3, x: -17.5, y: 12.25 } },
		{
			type: 3,
			timestamp: 177,
			data: { source: 5, id: 19, text: "********", isChecked: false },
		},
		snapshot(node),
	];
}

describe("compact replay files", () => {
	test("keeps valid references when their difference cannot be represented safely", async () => {
		const events: ReplayEvent[] = [
			{
				type: 3,
				timestamp: 1,
				data: {
					source: 0,
					texts: [
						{ id: Number.MAX_SAFE_INTEGER, value: "Label 1" },
						{ id: -1, value: "Label 2" },
					],
					attributes: [],
					adds: [],
					removes: [],
				},
			},
			{
				type: 3,
				timestamp: 2,
				data: {
					source: 0,
					texts: [],
					attributes: [
						{ id: -1, attributes: { class: null } },
						{ id: Number.MAX_SAFE_INTEGER, attributes: { class: "on" } },
					],
					adds: [],
					removes: [],
				},
			},
		];
		const file = await writeReplayFile(events);
		expect(file.type).toBe("application/gzip");
		expect(await readReplayFile(file)).toEqual(events);
	});
	test("preserves numbered text and sibling references across additions, moves and chunk boundaries", () => {
		const labels = [
			"Étage 9",
			"Étage 10",
			"Étage 002",
			"Étage 0",
			"1",
			"9007199254740993",
			"4",
			"٤",
			"Row 4\n",
			"Row 5\n",
			"£4.08",
			"£4.10",
			"£4.11",
		];
		const previous = {
			parentId: 1,
			nextId: -1,
			previousId: null,
			node: { type: NodeType.Text, id: 508, textContent: "Card 7" },
			extra: 123,
		};
		const events: ReplayEvent[] = [
			snapshot({
				type: 0,
				id: 1,
				childNodes: labels.map((textContent, i) => ({
					type: 3,
					id: i + 2,
					textContent,
				})),
			}),
			{
				type: 3,
				timestamp: 97,
				data: {
					source: 0,
					attributes: [],
					texts: [
						{ id: 2, value: "£4.12" },
						{ id: 3, value: null },
						{ id: 4, value: "Card 8" },
					],
					adds: [
						{
							parentId: 1,
							nextId: null,
							node: { type: 3, id: 501, textContent: "Card 9" },
						},
						previous,
						{
							parentId: 1,
							nextId: 501,
							node: {
								type: 2,
								id: 412,
								tagName: "li",
								attributes: {},
								childNodes: [{ type: 3, id: 413, textContent: "Card 10" }],
							},
						},
						{
							parentId: 1,
							nextId: -1,
							node: {
								type: 2,
								id: 600,
								tagName: "br",
								attributes: {},
								childNodes: [],
							},
						},
					],
					removes: [
						{ id: 8, parentId: 1 },
						{ id: 6, parentId: 1, isShadow: true },
						{ id: 5, parentId: 1 },
					],
				},
			},
		];
		expect(decodeReplay(encodeReplay(events))).toEqual(events);
		expect(decodeReplay(encodeReplay(events.slice(1)))).toEqual(
			events.slice(1)
		);
	});

	test("reduces gzipped motion even with intervening clicks and changes in direction", () => {
		const events = motionEvents();
		const packed = encodeReplay(events);
		const json = JSON.stringify(events);
		expect(decodeReplay(packed)).toEqual(JSON.parse(json));
		expect(Bun.gzipSync(packed).length).toBeLessThan(Bun.gzipSync(json).length);
	});
	test("preserves every JSON field, backdated clocks, skipped ids, frame and shadow flags", async () => {
		const events = sampleEvents();
		const source = JSON.stringify(events);
		expect(decodeReplay(encodeReplay(events))).toEqual(events);
		expect(await readReplayFile(await writeReplayFile(events))).toEqual(events);
		await expect(readReplayFile(new Blob([source]))).rejects.toThrow(TypeError);
		expect(JSON.stringify(events)).toBe(source);
		for (let i = 0; i <= events.length; i++) {
			expect([
				...decodeReplay(encodeReplay(events.slice(0, i))),
				...decodeReplay(encodeReplay(events.slice(i))),
			]).toEqual(events);
		}
	});
	test("retains page metadata, nonstandard doctypes and explicit scroll data", () => {
		const meta = { href: "/orders", width: 720, height: 480, scale: 2 };
		const offset = { left: 0, top: 0, zoom: 1 };
		const node: SerializedNode = {
			type: NodeType.Document,
			id: 40,
			rootId: 1,
			childNodes: [
				{
					type: NodeType.DocumentType,
					id: 41,
					name: "html",
					publicId: "legacy",
					systemId: "",
				},
				{
					type: NodeType.DocumentType,
					id: 42,
					name: "svg",
					publicId: "",
					systemId: "",
				},
			],
		};
		const events: ReplayEvent[] = [
			{ type: EventType.Meta, timestamp: 10, data: meta },
			{
				type: EventType.FullSnapshot,
				timestamp: 11,
				data: { node, initialOffset: offset },
			},
			snapshot({ type: NodeType.Document, id: 1, childNodes: [] }),
		];
		expect(decodeReplay(encodeReplay(events))).toEqual(events);
	});
	test("preserves the stream when a viewport size is not finite", () => {
		const events: ReplayEvent[] = [
			{
				type: EventType.Meta,
				timestamp: 10,
				data: { href: "/orders", width: Number.NaN, height: 480 },
			},
			snapshot({ type: NodeType.Document, id: 1, childNodes: [] }),
		];
		expect(decodeReplay(encodeReplay(events))).toEqual(
			JSON.parse(JSON.stringify(events))
		);
	});
	test("leaves extension data intact and keeps the clock aligned after literal events", () => {
		const data = {
			source: IncrementalSource.Scroll,
			x: 123,
			y: 2,
			id: 3,
			extra: "retain",
			positions: [{ timeOffset: 5000 }],
		};
		const extension = {
			type: EventType.IncrementalSnapshot,
			timestamp: 989,
			data,
			delay: 237,
		} as const;
		const events: ReplayEvent[] = [
			extension,
			{ type: 3, timestamp: 991, data },
			{ type: 3, timestamp: 1000, data: { source: 3, x: 1, y: 0, id: 2 } },
		];
		const decoded = decodeReplay(encodeReplay(events));
		expect(decoded).toEqual(events);
		for (const recordMovement of [true, false]) {
			const actions = [...extractTimeline(decoded, { recordMovement })];
			expect(actions.map(({ kind, offsetMs }) => [kind, offsetMs])).toEqual([
				["scroll", 0],
				["scroll", 2],
				["scroll", 11],
			]);
		}
	});
	test("preserves fractional motion when a delta cannot represent the next number exactly", () => {
		const events: ReplayEvent[] = [1e12, 0.123456789, -1.025].map(
			(x, index) => ({
				type: 3,
				timestamp: index,
				data: { source: 3, x, y: x + 1, id: 4 },
			})
		);
		expect(decodeReplay(encodeReplay(events))).toEqual(events);
	});
	test("makes repeated DOM and update batches smaller even when both are gzipped", async () => {
		const events = catalogEvents();
		const json = JSON.stringify(events);
		const encoded = encodeReplay(events);
		expect(encoded.length).toBeLessThan(json.length);
		expect(Bun.gzipSync(encoded).length).toBeLessThan(
			Bun.gzipSync(json).length
		);
		const file = await writeReplayFile(events);
		expect(await readReplayFile(file)).toEqual(events);
	});
	test("rejects unsupported, truncated and malformed chunks without affecting later reads", async () => {
		for (const invalid of [
			"{",
			"null",
			"[]",
			'{"kind":"replay","events":null}',
			'{"kind":"replay","events":[0]}',
			'{"kind":"replay","events":[],"motion":[[1],[2],[3],[4]]}',
			'{"kind":"replay","events":[0],"motion":[[1],[2],[3],[]]}',
			'{"kind":"replay","events":[0],"motion":[[1],[2],[null],[4]]}',
			'{"kind":"replay","events":[0,0],"motion":[[1],[2],[3],[4]]}',
			'{"kind":"replay","events":[[0,0,[[1,1]],[]]]}',
			'{"kind":"replay","events":[[0,0,[[9007199254740991,"a"],[1,"b"]],[]]]}',
			'{"kind":"replay","events":[[0,0,[],[],[],[[1,2],["3",2]]]]}',
			'{"kind":"replay","events":[[0,0,[],[],[[1,1,null]],[]]]}',
			'{"kind":"replay","events":[[0,0,[],[],[],[[null,1]]]]}',
			'{"kind":"replay","events":[null]}',
			'{"kind":"replay","events":[[0,"/",800]]}',
			'{"kind":"replay","events":[[0,"/",true,600]]}',
			'{"kind":"replay","events":[[0,-1,[1,[]],null]]}',
			'{"kind":"replay","events":[[0,-1,[2.5]]]}',
			'{"kind":"replay","events":[[0,-1,[1,null]]]}',
			'{"kind":"replay","events":[[0,-1,[1,[],1]]]}',
			'{"kind":"replay","events":[[3,-1]]}',
			'{"kind":"replay","events":[[0,99,1,2,3]]}',
			'{"kind":"replay","events":[[1,0,[[1]],[]]]}',
			'{"kind":"replay","events":[[0,3,1,0,1]]}',
			'{"kind":"replay","events":[[0,1,null]]}',
			'{"kind":"replay","events":[[0,6,[[2,5,7]]]]}',
			'{"kind":"replay","events":[[0,12,[[2,5,7,null]]]]}',
			'{"kind":"replay","events":[[0,3,[[2,5,7,0]]]]}',
		]) {
			expect(() => decodeReplay(invalid)).toThrow();
		}
		await expect(
			readReplayFile(new Blob([new Uint8Array([31, 139, 8, 0])]))
		).rejects.toThrow();
		expect(decodeReplay(encodeReplay([]))).toEqual([]);
	});
});

test("an agent reads every upstream stream without a window or document", () => {
	const emitted: unknown[] = [];
	const recorder = recordHeadless({ emit: (e) => emitted.push(e) });
	recorder.stop();
	expect(emitted).toBeEmpty();
	for (const json of Object.values(fixtures.recordings)) {
		const events: ReplayEvent[] = JSON.parse(json);
		const timeline = [...extractTimeline(events, { recordMovement: true })];
		expect(timeline.some((e) => e.kind === "snapshot")).toBe(true);
		const actions = new Map(timeline.map((e) => [e.index, e]));
		for (const action of replayActions(events)) {
			expect(actions.get(action.index)).toMatchObject(action);
		}
	}
});

test("the timeline resolves a control at the instant of a click, with no text or payloads", async () => {
	const events: ReplayEvent[] = [
		{
			type: 4,
			timestamp: 100,
			data: {
				href: "https://private-login:private-pass@shop.example/bag/42?private-code#private-hash",
				width: 800,
				height: 600,
			},
		},
		snapshot({
			id: 1,
			type: 0,
			childNodes: [
				{
					id: 2,
					type: 2,
					tagName: "button",
					attributes: {
						"data-replay-label": "review",
						id: "private-order",
						"aria-label": "private-title",
						"aria-expanded": "false",
					},
					childNodes: [
						{
							id: 3,
							type: 2,
							tagName: "span",
							childNodes: [{ id: 4, type: 3, textContent: "private-text" }],
						},
					],
				},
			],
		}),
		{ type: 3, timestamp: 101, data: { source: 2, type: 2, id: 3 } },
		{
			type: 3,
			timestamp: 101,
			data: {
				source: 0,
				adds: [],
				removes: [],
				texts: [{ id: 4, value: "private-update" }],
				attributes: [
					{
						id: 2,
						attributes: {
							"aria-expanded": "true",
							"data-replay-label": "confirm",
						},
					},
				],
			},
		},
		{ type: 3, timestamp: 101, data: { source: 2, type: 2, id: 3 } },
		{
			type: 3,
			timestamp: 101,
			data: {
				source: 0,
				adds: [],
				removes: [{ id: 2, parentId: 1 }],
				texts: [],
				attributes: [],
			},
		},
		{ type: 3, timestamp: 101, data: { source: 2, type: 2, id: 3 } },
		snapshot({
			type: 2,
			id: 3,
			tagName: "input",
			attributes: {
				type: "password",
				name: "private-user",
				value: "private-password",
			},
			childNodes: [],
		}),
		{
			type: 3,
			timestamp: 102,
			data: {
				source: 5,
				id: 3,
				text: "private-typed",
				isChecked: false,
				userTriggered: true,
			},
		},
		{
			type: 5,
			timestamp: 103,
			data: { tag: "private-tag", payload: { address: "private-address" } },
		},
	];
	const replay = await readReplayFile(await writeReplayFile(events));
	const trace = [
		...extractTimeline(replay.values(), {
			maskPath: (path) => path.replace(/\d+/, "[id]"),
		}),
	];
	expect(trace[0]).toMatchObject({ url: "https://shop.example/bag/[id]" });
	expect(trace.filter((e) => e.kind === "click").map((e) => e.target)).toEqual([
		{ tag: "button", type: "submit", label: "review", expanded: false },
		{ tag: "button", type: "submit", label: "confirm", expanded: true },
		undefined,
	]);
	expect(trace.at(-1)).toMatchObject({
		kind: "input",
		nodeId: 3,
		target: { tag: "input", type: "password" },
		userTriggered: true,
		offsetMs: 2,
	});
	expect(JSON.stringify(trace)).not.toContain("private-");
	expect(replay).toEqual(events);
});

test("the timeline follows HTML input and button types when reading form actions", () => {
	function control(tagName: string, type: string) {
		return snapshot({
			id: 1,
			type: 2,
			tagName,
			attributes: { type },
			childNodes: [],
		});
	}
	const click: ReplayEvent = {
		type: 3,
		timestamp: 101,
		data: { source: 2, type: 2, id: 1 },
	};
	function input(isChecked: boolean): ReplayEvent {
		return {
			type: 3,
			timestamp: 101,
			data: { source: 5, id: 1, text: "", isChecked },
		};
	}
	const trace = [
		...extractTimeline([
			control("input", "CHECKBOX"),
			input(true),
			input(false),
			control("input", "RaDiO"),
			input(true),
			control("input", "chec\u212Abox"),
			click,
			control("button", "BUTTON"),
			click,
			control("button", "email"),
			click,
		]),
	];
	expect(trace.filter((event) => event.kind !== "snapshot")).toMatchObject([
		{ kind: "input", target: { type: "checkbox" }, checked: true },
		{ kind: "input", target: { type: "checkbox" }, checked: false },
		{ kind: "input", target: { type: "radio" }, checked: true },
		{ kind: "click", target: { type: "text" } },
		{ kind: "click", target: { type: "button" } },
		{ kind: "click", target: { type: "submit" } },
	]);
});

function mutation(data: Partial<MutationData>, timestamp = 101): ReplayEvent {
	return {
		type: 3,
		timestamp,
		data: {
			source: 0,
			adds: [],
			removes: [],
			texts: [],
			attributes: [],
			...data,
		},
	};
}

test("the first summary follows text anchors and previous-sibling insertions", () => {
	function summary(id: number, label: string): SerializedNode {
		return {
			id,
			type: 2,
			tagName: "summary",
			childNodes: [],
			attributes: { role: "status", "data-replay-label": label },
		};
	}
	const events = [
		snapshot({
			type: 2,
			tagName: "details",
			id: 1,
			childNodes: [{ type: 3, id: 2, textContent: " " }, summary(3, "history")],
		}),
		mutation({
			adds: [
				{
					parentId: 1,
					previousId: 2,
					nextId: null,
					node: summary(4, "latest"),
				},
			],
		}),
		mutation({
			removes: [
				{ parentId: 1, id: 2 },
				{ parentId: 1, id: 4 },
			],
		}),
		mutation({
			removes: [{ parentId: 1, id: 3 }],
			adds: [
				{ parentId: 1, nextId: 6, node: summary(5, "ready") },
				{ parentId: 1, previousId: 5, nextId: null, node: summary(6, "old") },
			],
		}),
	];
	const notices = [
		...extractTimeline(events, { includeNotices: true }),
	].flatMap((e) =>
		e.kind === "changes" ? (e.notices?.map((n) => n.label) ?? []) : []
	);
	expect(notices).toEqual(["latest", "history", "ready"]);
});

test("cyclic notice ancestry rejects the recording instead of guessing visibility", () => {
	const loop = mutation({
		adds: [1, 2].map((id) => ({
			parentId: 3 - id,
			nextId: null,
			node: {
				type: 2,
				tagName: "div",
				id,
				attributes: { role: "status", "data-replay-label": "pending" },
				childNodes: [],
			},
		})),
	});
	expect(() =>
		Array.from(extractTimeline([loop], { includeNotices: true }))
	).toThrow(TypeError);
});

test("a timeline honors blocked ancestors added out of order and expires the entire subtree on removal", () => {
	const action: ReplayEvent = {
		type: 3,
		timestamp: 101,
		data: { source: 2, type: 2, id: 3 },
	};
	const events = [
		snapshot({ type: 0, id: 1, childNodes: [] }),
		mutation({
			adds: [
				{
					parentId: 2,
					nextId: null,
					node: {
						id: 3,
						type: 2,
						tagName: "button",
						attributes: { role: "status", "data-replay-label": "public" },
						childNodes: [{ type: 3, id: 4, textContent: "not a label" }],
					},
				},
				{
					parentId: 1,
					nextId: null,
					node: {
						id: 2,
						type: 2,
						tagName: "div",
						attributes: { class: "container rr-block" },
						childNodes: [],
					},
				},
			],
		}),
		action,
		mutation({
			attributes: [{ id: 2, attributes: { class: null } }],
		}),
		action,
		mutation({
			attributes: [{ id: 2, attributes: { "data-replay-block": "" } }],
		}),
		action,
		mutation({ removes: [{ id: 2, parentId: 1 }] }),
		action,
	];
	const trace = [...extractTimeline(events, { includeNotices: true })];
	expect(trace.some((e) => e.kind === "changes" && e.notices)).toBe(false);
	expect(
		trace
			.filter((e) => e.kind === "click")
			.map((e) => [e.index, e.target?.label])
	).toEqual([
		[4, "public"],
		[8, undefined],
	]);
	const drag: ReplayEvent = {
		type: 3,
		timestamp: 101,
		data: { source: 12, positions: [{ id: 4, x: 30, y: 5, timeOffset: 0 }] },
	};
	const moves = extractTimeline(
		events.map((e) => (e === action ? drag : e)),
		{ recordMovement: true }
	);
	expect(
		Array.from(moves).flatMap((e) =>
			e.kind === "drag" ? [[e.index, e.target?.label]] : []
		)
	).toEqual([
		[4, "public"],
		[8, undefined],
	]);
});

test("frame navigation drops stale targets and keeps parent labels and notices out", () => {
	const attach = (id: number, label?: string) =>
		mutation(
			{
				isAttachIframe: true,
				adds: [
					{
						parentId: 2,
						nextId: null,
						node: {
							id,
							type: 0,
							childNodes: [
								{
									type: 2,
									id: id + 1,
									tagName: "button",
									attributes: label ? { "data-replay-label": label } : {},
									childNodes: [],
								},
							],
						},
					},
				],
			},
			100 + id
		);
	const click = (id: number): ReplayEvent => ({
		type: 3,
		timestamp: 110,
		data: { source: 2, type: 2, id },
	});
	const events = [
		snapshot({
			type: 2,
			tagName: "label",
			id: 1,
			attributes: { role: "status", "data-replay-label": "stale" },
			childNodes: [
				{
					type: 2,
					id: 2,
					tagName: "iframe",
					attributes: { "data-replay-label": "outer" },
					childNodes: [],
				},
			],
		}),
		attach(3, "authorize"),
		click(4),
		attach(11, "confirm"),
		click(4),
		click(12),
		attach(15),
		click(16),
	];
	const trace = [
		...extractTimeline(events, { includeNotices: true, includeContext: true }),
	];
	expect(trace.some((e) => e.kind === "click" && e.target?.context)).toBe(
		false
	);
	expect(trace.some((e) => e.kind === "changes" && e.notices)).toBe(false);
	expect(trace.at(-1)).toMatchObject({
		kind: "click",
		target: { tag: "button" },
	});
	const labels = trace.flatMap((event) =>
		event.kind === "click" ? [event.target?.label] : []
	);
	expect(labels).toEqual(["authorize", undefined, "confirm", undefined]);
});

test("archived motion uses per-point offsets, preserves the action clock and stays opt-in", () => {
	const events: ReplayEvent[] = [
		snapshot({ type: 0, id: 1, childNodes: [] }),
		{
			type: 3,
			timestamp: 200,
			data: {
				source: 1,
				positions: [
					{ id: 3, x: 5, y: 7, timeOffset: -25 },
					{ id: 3, x: 9, y: 11, timeOffset: 10 },
				],
			},
		},
		{ type: 3, timestamp: 201, data: { source: 2, id: 3, type: 2 } },
		{ type: 3, timestamp: 205, data: { source: 3, id: 1, x: 0, y: 80 } },
		{
			type: 3,
			timestamp: 220,
			data: {
				source: 14,
				ranges: [{ start: 1, end: 3, startOffset: 5, endOffset: 22 }],
			},
		},
		{
			type: 3,
			timestamp: 230,
			data: { source: 7, id: 4, type: 0, currentTime: 3, muted: true },
		},
	];
	const timeline = [...extractTimeline(events, { recordMovement: true })];
	expect(
		timeline.filter((e) => e.kind === "move").map((e) => e.offsetMs)
	).toEqual([75, 110]);
	expect([...extractTimeline(events)]).toMatchObject([
		{ kind: "snapshot" },
		{ kind: "click", offsetMs: 110 },
		{ kind: "scroll", y: 80 },
		{ kind: "selection", ranges: 1 },
		{ kind: "play", currentTime: 3, muted: true },
	]);
});
