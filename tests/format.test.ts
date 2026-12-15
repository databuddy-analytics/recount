import { expect, expectTypeOf, test } from "bun:test";
import Ajv from "ajv";
import { type Expanded, schema } from "../format/schema";
import vectors from "../format/vectors.json" with { type: "json" };
import { decodeReplay, encodeReplay } from "../src/codec";
import { type Recount, encodeRecount, parseRecount } from "../src/format";
import type { ReplayEvent } from "../src/events";
import { extractTimeline } from "../src/headless";
import fixtures from "./rrweb.json" with { type: "json" };

const conforms = new Ajv({ strict: true, ownProperties: true }).compile(schema);

test("the public document and schema agree in both directions", () => {
	expectTypeOf<Recount>().toMatchTypeOf<Expanded>();
	expectTypeOf<Expanded>().toMatchTypeOf<Recount>();
});

for (const { name, wire, events } of vectors.valid) {
	test(name, () => {
		const expected = { kind: "replay", events };
		expect(conforms(wire)).toBe(true);
		expect(conforms(expected)).toBe(true);
		const doc = parseRecount(JSON.stringify(wire));
		expect<unknown>(doc).toEqual(expected);
		expect(JSON.parse(encodeRecount(doc))).toEqual(wire);
		expect(parseRecount(JSON.stringify(expected))).toEqual(doc);
	});
}
for (const { name, wire } of vectors.invalid) {
	test(name, () => {
		expect(() => parseRecount(JSON.stringify(wire))).toThrow(TypeError);
	});
}

test("typed timeline fields survive export and cannot include visual fields", () => {
	for (const wire of vectors.timelines) {
		expect(conforms(wire)).toBe(true);
		const timeline = parseRecount(JSON.stringify(wire));
		expect<unknown>(timeline).toEqual(wire);
		expect(JSON.parse(encodeRecount(timeline))).toEqual(wire);
	}
});
test("closed shapes fail both schema validation and the reader", () => {
	for (const { name, wire } of vectors.malformed) {
		expect(conforms(wire), name).toBe(false);
		expect(() => parseRecount(JSON.stringify(wire)), name).toThrow(TypeError);
	}
});

test("every archived timeline and the supported visual subset pass independent validation", () => {
	for (const [name, json] of Object.entries(fixtures.recordings)) {
		const events: ReplayEvent[] = JSON.parse(json);
		const timeline: Recount = {
			kind: "timeline",
			events: [...extractTimeline(events, { recordMovement: true })],
		};
		const saved = encodeRecount(timeline);
		expect(conforms(JSON.parse(saved)), name).toBe(true);
		expect(parseRecount(saved), name).toEqual(timeline);
		const compact = encodeReplay(events);
		if (name === "webgl") {
			expect(() => parseRecount(compact)).toThrow(TypeError);
			expect(decodeReplay(compact)).toEqual(events);
			continue;
		}
		const visual: Recount = { kind: "replay", events };
		expect(conforms(visual), name).toBe(true);
		expect(conforms(JSON.parse(compact)), name).toBe(true);
		expect(encodeRecount(visual)).toBe(compact);
		expect(parseRecount(compact)).toEqual(visual);
	}
});

test("a replay and a timeline share one envelope and stay distinct", () => {
	const replay = encodeReplay([]);
	const timeline = encodeRecount({ kind: "timeline", events: [] });
	expect(parseRecount(replay)).toEqual({ kind: "replay", events: [] });
	expect(parseRecount(timeline)).toEqual({ kind: "timeline", events: [] });
	expect(() => decodeReplay(timeline)).toThrow(TypeError);
	expect(() => decodeReplay("[]")).toThrow(TypeError);
});

test("read failures do not echo private input", () => {
	expect(() => parseRecount("private-invalid-input")).toThrow(
		/^Invalid Recount/
	);
	expect(() => parseRecount('{"kind":"private"}')).toThrow(/^Invalid Recount/);
});

test("invalid state and excessive nesting report the same error and leave the next document readable", () => {
	const depth = 30_000;
	const nested = `${"[".repeat(depth)}0${"]".repeat(depth)}`;
	const document = `{"kind":"replay","events":[{"timestamp":0,"type":5,"data":{"tag":"app","payload":${nested}}}]}`;
	const failure = new TypeError("Invalid Recount document");
	expect(() => parseRecount(document)).toThrow(failure);
	expect(() => parseRecount('{"kind":"replay","events":[0]}')).toThrow(failure);
	expect(parseRecount(encodeReplay([]))).toEqual({
		kind: "replay",
		events: [],
	});
});

test("the writer rejects nonfinite numbers before JSON can turn them into null", () => {
	expect(() =>
		encodeRecount({
			kind: "replay",
			events: [
				{
					type: 5,
					timestamp: 3,
					data: { tag: "app", payload: { nested: [Number.NaN] } },
				},
			],
		})
	).toThrow(TypeError);
	expect(() =>
		encodeRecount({
			kind: "timeline",
			events: [{ kind: "snapshot", offsetMs: Infinity }],
		})
	).toThrow(TypeError);
});

test("non-JSON containers cannot silently lose their entries during export", () => {
	const payload = { nested: {} };
	const document: Recount = {
		kind: "replay",
		events: [
			{ type: 5, timestamp: 0, data: { tag: "example.org:stage", payload } },
		],
	};
	Object.assign(payload, { nested: new Map([["step", 1]]) });
	expect(() => encodeRecount(document)).toThrow(TypeError);
	Object.assign(payload, { nested: { step: 1 } });
	expect(parseRecount(encodeRecount(document))).toEqual(document);
});
