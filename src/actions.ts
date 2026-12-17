import {
	type MediaInteractions,
	type MouseInteractions,
	EVENT_FULL_SNAPSHOT,
	EVENT_INCREMENTAL_SNAPSHOT,
	MEDIA_PAUSE,
	MEDIA_PLAY,
	MEDIA_RATE_CHANGE,
	MEDIA_SEEKED,
	MEDIA_VOLUME_CHANGE,
	MOUSE_BLUR,
	MOUSE_CLICK,
	MOUSE_CONTEXT_MENU,
	MOUSE_DBL_CLICK,
	MOUSE_DOWN,
	MOUSE_FOCUS,
	MOUSE_TOUCH_CANCEL,
	MOUSE_TOUCH_END,
	MOUSE_TOUCH_START,
	MOUSE_UP,
	SOURCE_DRAG,
	SOURCE_INPUT,
	SOURCE_MOUSE_MOVE,
	SOURCE_TOUCH_MOVE,
	SOURCE_MEDIA_INTERACTION,
	SOURCE_MOUSE_INTERACTION,
} from "./codes";
import type {
	IncrementalData,
	MutationData,
	ReplayEvent,
	SerializedNode,
} from "./events";

type Additions = MutationData["adds"];

function visitIds(root: SerializedNode, visit: (id: number) => void) {
	const nodes = [root];
	for (const node of nodes) {
		visit(node.id);
		if ("childNodes" in node) {
			for (const child of node.childNodes) {
				nodes.push(child);
			}
		}
	}
}

export function applyAdditions(
	adds: Additions,
	nodes: ReadonlyMap<number, unknown>,
	insert: (add: Additions[number]) => void
) {
	let index = 0;
	for (const add of adds) {
		const anchor = add.nextId ?? add.previousId;
		if (
			index + 1 < adds.length &&
			(!nodes.has(add.parentId) || (anchor && anchor > 0 && !nodes.has(anchor)))
		) {
			break;
		}
		insert(add);
		index++;
	}
	if (index === adds.length) {
		return;
	}

	const ready = adds.slice(index);
	const pending = new Map<
		number,
		{ nextId: number | null; waiting?: Additions }
	>();
	for (const { node, nextId } of ready) {
		visitIds(node, (id) =>
			pending.set(id, { nextId: id === node.id ? nextId : null })
		);
	}
	for (const add of ready) {
		const anchor = add.nextId ?? add.previousId;
		const sibling = anchor == null ? undefined : pending.get(anchor);
		const reciprocal = add.nextId == null && sibling?.nextId === add.node.id;
		const dependency =
			pending.get(add.parentId) ?? (reciprocal ? undefined : sibling);
		if (dependency) {
			(dependency.waiting ??= []).push(add);
			continue;
		}
		insert(add);
		visitIds(add.node, (id) => {
			const waiting = pending.get(id)?.waiting;
			pending.delete(id);
			if (waiting) {
				for (const item of waiting) {
					ready.push(item);
				}
			}
		});
	}
	if (pending.size) {
		throw new TypeError("Cyclic recording hierarchy");
	}
}

export type Movement = Extract<IncrementalData, { positions: unknown }>;

export function isPointerSource(source: unknown): source is Movement["source"] {
	return (
		source === SOURCE_MOUSE_MOVE ||
		source === SOURCE_DRAG ||
		source === SOURCE_TOUCH_MOVE
	);
}

export function isMovement(data: IncrementalData): data is Movement {
	return (
		"positions" in data &&
		isPointerSource(data.source) &&
		Array.isArray(data.positions)
	);
}

export const pointerActions = {
	[MOUSE_DOWN]: "pointerDown",
	[MOUSE_UP]: "pointerUp",
	[MOUSE_CLICK]: "click",
	[MOUSE_DBL_CLICK]: "doubleClick",
	[MOUSE_CONTEXT_MENU]: "contextMenu",
	[MOUSE_TOUCH_START]: "touchStart",
	[MOUSE_TOUCH_END]: "touchEnd",
	[MOUSE_TOUCH_CANCEL]: "touchCancel",
	[MOUSE_FOCUS]: "focus",
	[MOUSE_BLUR]: "blur",
} as const;
export const mediaActions = {
	[MEDIA_PLAY]: "play",
	[MEDIA_PAUSE]: "pause",
	[MEDIA_SEEKED]: "seek",
	[MEDIA_VOLUME_CHANGE]: "volumeChange",
	[MEDIA_RATE_CHANGE]: "rateChange",
} as const;

export type PointerKind = (typeof pointerActions)[MouseInteractions];
export type MediaKind = (typeof mediaActions)[MediaInteractions];
type Action = { nodeId: number } & (
	| { kind: "input"; userTriggered?: boolean }
	| { kind: PointerKind | MediaKind }
);

export type ReplayAction = Action & { index: number; offsetMs: number };

export function discreteAction(data: IncrementalData): Action | undefined {
	if (
		data.source !== SOURCE_INPUT &&
		data.source !== SOURCE_MOUSE_INTERACTION &&
		data.source !== SOURCE_MEDIA_INTERACTION
	) {
		return;
	}
	const { id: nodeId } = data;
	if (!Number.isSafeInteger(nodeId)) {
		return;
	}
	if (data.source === SOURCE_INPUT) {
		const { userTriggered } = data;
		return {
			kind: "input",
			nodeId,
			userTriggered:
				typeof userTriggered === "boolean" ? userTriggered : undefined,
		};
	}
	const kind =
		data.source === SOURCE_MOUSE_INTERACTION
			? pointerActions[data.type]
			: mediaActions[data.type];
	return typeof kind === "string" ? { kind, nodeId } : undefined;
}

export function replayClock() {
	let start: number | undefined;
	let offsetMs = 0;
	let snapshot = 0;
	function advance(event: ReplayEvent) {
		start ??= event.timestamp;
		const at = event.timestamp - start;
		offsetMs = Math.max(offsetMs, at);
		if (event.type === EVENT_FULL_SNAPSHOT) {
			snapshot = offsetMs;
		}
		if (event.type === EVENT_INCREMENTAL_SNAPSHOT && isMovement(event.data)) {
			for (const point of event.data.positions) {
				offsetMs = Math.max(offsetMs, at + (point.timeOffset || 0));
			}
		}
		return offsetMs;
	}
	function sample(timestamp: number, timeOffset: number) {
		return Math.max(
			snapshot,
			timestamp - (start ?? timestamp) + (timeOffset || 0)
		);
	}
	return { advance, sample };
}

export function* replayActions(
	events: Iterable<ReplayEvent>
): Generator<ReplayAction> {
	const clock = replayClock();
	let index = -1;
	for (const event of events) {
		index++;
		const offsetMs = clock.advance(event);
		if (event.type !== EVENT_INCREMENTAL_SNAPSHOT) {
			continue;
		}
		const action = discreteAction(event.data);
		if (action) {
			yield { index, offsetMs, ...action };
		}
	}
}
