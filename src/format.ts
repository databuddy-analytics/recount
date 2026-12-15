import { valid } from "../format/schema";
import { decodeReplay, encodeReplay } from "./codec";
import { EventType } from "./codes";
import type { JsonValue, ReplayEvent } from "./events";
import type { TimelineEvent } from "./timeline";

export type { JsonValue } from "./events";

interface Timeline {
	kind: "timeline";
	events: TimelineEvent[];
}
export type Recount = { kind: "replay"; events: ReplayEvent[] } | Timeline;

function hasJsonContainers(value: JsonValue): boolean {
	if (value === null || typeof value !== "object") {
		return true;
	}
	if (typeof Reflect.get(value, "toJSON") === "function") {
		return false;
	}
	if (Array.isArray(value)) {
		return value.every(hasJsonContainers);
	}
	return (
		Object.prototype.toString.call(value) === "[object Object]" &&
		Object.values(value).every(hasJsonContainers)
	);
}

function checked<T>(operation: () => T | undefined): T {
	try {
		const result = operation();
		if (result !== undefined) {
			return result;
		}
	} catch (error) {
		if (!(
			error instanceof SyntaxError ||
			error instanceof TypeError ||
			error instanceof RangeError
		)) {
			throw error;
		}
	}
	throw new TypeError("Invalid Recount document");
}

export function parseRecount(json: string): Recount {
	return checked<Recount>(() => {
		const value: unknown = JSON.parse(json);
		if (!valid(value)) {
			return;
		}
		return value.kind === "timeline"
			? value
			: { kind: "replay", events: decodeReplay(value) };
	});
}

export function encodeRecount(document: Recount): string {
	return checked(() => {
		if (
			!valid(document) ||
			("motion" in document && document.motion !== undefined)
		) {
			return;
		}
		if (document.kind === "timeline") {
			return JSON.stringify(document);
		}
		for (const event of document.events) {
			if (typeof event !== "object" || Array.isArray(event)) {
				return;
			}
			if (
				event.type === EventType.Custom &&
				!hasJsonContainers(event.data.payload)
			) {
				return;
			}
		}
		return encodeReplay(document.events);
	});
}
