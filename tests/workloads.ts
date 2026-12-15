import {
	EventType,
	IncrementalSource,
	MouseInteractions,
	NodeType,
	type ReplayEvent,
	type SerializedNode,
} from "../src/events";

export function snapshot(node: SerializedNode): ReplayEvent {
	return {
		type: EventType.FullSnapshot,
		timestamp: 100,
		data: { node, initialOffset: { top: 17, left: 2 } },
	};
}

export function motionEvents(): ReplayEvent[] {
	const events: ReplayEvent[] = [];
	for (let i = 0; i < 600; i++) {
		const timestamp = 1_700_000_000_000 + i * 50;
		const x = Math.round(Math.sin(i / 19) * 120);
		const y = Math.round(Math.cos(i / 37) * 24);
		events.push({
			type: EventType.IncrementalSnapshot,
			timestamp,
			data: {
				source: IncrementalSource.MouseMove,
				positions: [{ id: 5, x, y, timeOffset: 0 }],
			},
		});
		if (i % 2 === 0) {
			events.push({
				type: EventType.IncrementalSnapshot,
				timestamp,
				data: { source: IncrementalSource.Scroll, id: 1, x: 0, y: i },
			});
		}
		if (i % 12 === 0) {
			events.push({
				type: EventType.IncrementalSnapshot,
				timestamp,
				data: {
					source: IncrementalSource.MouseInteraction,
					type: MouseInteractions.Click,
					id: 5,
					x,
					y,
				},
			});
		}
	}
	return events;
}

export function catalogEvents(): ReplayEvent[] {
	const nodes: SerializedNode[] = Array.from({ length: 250 }, (_, i) => ({
		type: NodeType.Element,
		tagName: "p",
		attributes: { class: "row" },
		id: 2 * i + 2,
		childNodes: [
			{ type: NodeType.Text, id: 2 * i + 3, textContent: `Product ${i}` },
		],
	}));
	return [
		snapshot({ type: NodeType.Document, id: 1, childNodes: nodes }),
		{
			type: EventType.IncrementalSnapshot,
			timestamp: 199,
			data: {
				source: IncrementalSource.Mutation,
				adds: [],
				removes: [],
				attributes: [],
				texts: nodes.map(({ id }) => ({ id: id + 1, value: "Updated" })),
			},
		},
	];
}
