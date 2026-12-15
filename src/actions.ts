import {
	EventType,
	IncrementalSource,
	MediaInteractions,
	MouseInteractions,
} from "./codes";
import type { IncrementalData, ReplayEvent } from "./events";

export const pointerActions = {
	[MouseInteractions.MouseDown]: "pointerDown",
	[MouseInteractions.MouseUp]: "pointerUp",
	[MouseInteractions.Click]: "click",
	[MouseInteractions.DblClick]: "doubleClick",
	[MouseInteractions.ContextMenu]: "contextMenu",
	[MouseInteractions.TouchStart]: "touchStart",
	[MouseInteractions.TouchEnd]: "touchEnd",
	[MouseInteractions.TouchCancel]: "touchCancel",
	[MouseInteractions.Focus]: "focus",
	[MouseInteractions.Blur]: "blur",
} as const;
export const mediaActions = {
	[MediaInteractions.Play]: "play",
	[MediaInteractions.Pause]: "pause",
	[MediaInteractions.Seeked]: "seek",
	[MediaInteractions.VolumeChange]: "volumeChange",
	[MediaInteractions.RateChange]: "rateChange",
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
		data.source !== IncrementalSource.Input &&
		data.source !== IncrementalSource.MouseInteraction &&
		data.source !== IncrementalSource.MediaInteraction
	) {
		return;
	}
	const { id: nodeId } = data;
	if (!Number.isSafeInteger(nodeId)) {
		return;
	}
	if (data.source === IncrementalSource.Input) {
		const { userTriggered } = data;
		return {
			kind: "input",
			nodeId,
			userTriggered:
				typeof userTriggered === "boolean" ? userTriggered : undefined,
		};
	}
	const kind =
		data.source === IncrementalSource.MouseInteraction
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
		if (event.type === EventType.FullSnapshot) {
			snapshot = offsetMs;
		}
		if (
			event.type === EventType.IncrementalSnapshot &&
			"positions" in event.data &&
			Array.isArray(event.data.positions)
		) {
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
	events: readonly ReplayEvent[]
): Generator<ReplayAction> {
	const clock = replayClock();
	for (const [index, event] of events.entries()) {
		const offsetMs = clock.advance(event);
		if (event.type !== EventType.IncrementalSnapshot) {
			continue;
		}
		const action = discreteAction(event.data);
		if (action) {
			yield { index, offsetMs, ...action };
		}
	}
}
