import {
	EVENT_FULL_SNAPSHOT,
	EVENT_INCREMENTAL_SNAPSHOT,
	EVENT_META,
	NODE_DOCUMENT,
	NODE_DOCUMENT_TYPE,
	NODE_ELEMENT,
	NODE_TEXT,
	SOURCE_DRAG,
	SOURCE_MOUSE_MOVE,
	SOURCE_MUTATION,
	SOURCE_SCROLL,
	SOURCE_TOUCH_MOVE,
	SNAPSHOT,
	INCREMENTAL,
} from "./codes";
import type {
	Attributes,
	IncrementalData,
	AttributeMutation,
	MutationData,
	ReplayEvent,
	SerializedNode,
} from "./events";

type Branch = Extract<SerializedNode, { childNodes: SerializedNode[] }>;
type PackedNode =
	| string
	| number
	| [doctypeId: number]
	| [documentId: number, children: PackedNode[]]
	| Exclude<SerializedNode, Branch>
	| [tag: string, attributes: Attributes, children?: PackedNode[]]
	| [tag: string, children?: PackedNode[]]
	| [node: Branch, children: PackedNode[]];
type Add =
	| (Omit<MutationData["adds"][number], "node"> & { node: PackedNode })
	| [
			idDelta: number,
			parentId: number,
			nextDelta: number | null,
			node: PackedNode,
	  ];
type Remove =
	| MutationData["removes"][number]
	| [idDelta: number, parentId: number];
type PointerSource =
	| typeof SOURCE_MOUSE_MOVE
	| typeof SOURCE_DRAG
	| typeof SOURCE_TOUCH_MOVE;
type Motion = PointerSource | typeof SOURCE_SCROLL;
type PackedPoint = [id: number, x: number, y: number, timeOffset: number];
type MotionColumns = [
	sources: Motion[],
	ids: number[],
	dx: number[],
	dy: number[],
];
type PackedMutation = [
	number,
	typeof SOURCE_MUTATION,
	[number, string | number | null][],
	[number, AttributeMutation["attributes"]][],
	Add[]?,
	Remove[]?,
	true?,
];
type PackedEvent =
	| ReplayEvent
	| [dt: number, href: string, width: number, height: number]
	| [number, typeof INCREMENTAL, IncrementalData]
	| [number, typeof SNAPSHOT, PackedNode, { left: number; top: number }?]
	| [number, PointerSource, PackedPoint[]]
	| PackedMutation;

export interface ReplayFile {
	kind: "replay";
	events: (PackedEvent | number)[];
	motion?: MotionColumns;
}

function hasFieldCount(value: object, count: number) {
	return (
		Object.keys(value).length === count ||
		Object.values(value).filter((item) => item !== undefined).length === count
	);
}

function isSafeInteger(value: unknown): value is number {
	return Number.isSafeInteger(value);
}

function canPackEdits(edits: readonly { id: number }[]) {
	let previous = 0;
	for (const edit of edits) {
		if (
			!hasFieldCount(edit, 2) ||
			!isSafeInteger(edit.id) ||
			!isSafeInteger(edit.id - previous)
		) {
			return false;
		}
		previous = edit.id;
	}
	return true;
}

function isFiniteNumber(value: unknown): value is number {
	return Number.isFinite(value);
}

function invalid(): never {
	throw new TypeError("Invalid replay data");
}

interface Counter {
	prefix?: string;
	value: number;
}

const SUFFIX = /(?:^|\D)(0|[1-9]\d*)$/;
function packText(counter: Counter, text: string) {
	if (!/\d$/.test(text)) {
		return text;
	}
	const digits = SUFFIX.exec(text)?.[1];
	if (!digits) {
		return text;
	}
	const value = Number(digits);
	if (!isSafeInteger(value)) {
		return text;
	}
	const prefix = text.slice(0, -digits.length);
	const delta = value - counter.value;
	const result =
		prefix === counter.prefix && String(delta).length < text.length + 2
			? delta
			: text;
	counter.prefix = prefix;
	counter.value = value;
	return result;
}

function unpackText(counter: Counter, text: string | number) {
	if (typeof text === "string") {
		packText(counter, text);
		return text;
	}
	if (counter.prefix === undefined || !isSafeInteger(text)) {
		invalid();
	}
	counter.value += text;
	if (!isSafeInteger(counter.value) || counter.value < 0) {
		invalid();
	}
	return counter.prefix + counter.value;
}

function packTree(root: SerializedNode, counter: Counter, start = 0) {
	let id = start;
	function visit(node: SerializedNode): PackedNode {
		const sequential = node.id === id + 1;
		id = node.id;
		if (sequential && node.type === NODE_TEXT && hasFieldCount(node, 3)) {
			return packText(counter, node.textContent);
		}
		if (
			node.type === NODE_DOCUMENT_TYPE &&
			node.name === "html" &&
			node.publicId === "" &&
			node.systemId === "" &&
			hasFieldCount(node, 5)
		) {
			return [node.id];
		}
		if (!("childNodes" in node)) {
			return node;
		}
		if (node.type === NODE_DOCUMENT && hasFieldCount(node, 3)) {
			return [node.id, node.childNodes.map(visit)];
		}
		if (
			sequential &&
			node.type === NODE_ELEMENT &&
			node.attributes &&
			hasFieldCount(node, 5)
		) {
			const { tagName, attributes, childNodes } = node;
			const children = childNodes.length ? childNodes.map(visit) : undefined;
			if (!Object.keys(attributes).length) {
				return children ? [tagName, children] : [tagName];
			}
			return children ? [tagName, attributes, children] : [tagName, attributes];
		}
		return [{ ...node, childNodes: [] }, node.childNodes.map(visit)];
	}
	return visit(root);
}

function unpackTree(root: PackedNode, counter: Counter, start = 0) {
	let id = start;
	function nextId() {
		if (!isSafeInteger(++id)) {
			invalid();
		}
		return id;
	}
	function visit(node: PackedNode): SerializedNode {
		if (typeof node === "string" || typeof node === "number") {
			return {
				type: NODE_TEXT,
				textContent: unpackText(counter, node),
				id: nextId(),
			};
		}
		if (!Array.isArray(node)) {
			if (!node || !isSafeInteger(node.id) || "childNodes" in node) {
				invalid();
			}
			id = node.id;
			return node;
		}
		if (typeof node[0] === "number") {
			if (!isSafeInteger(node[0])) {
				invalid();
			}
			id = node[0];
			if (node.length === 1) {
				return {
					type: NODE_DOCUMENT_TYPE,
					id,
					name: "html",
					publicId: "",
					systemId: "",
				};
			}
			if (node.length !== 2 || !Array.isArray(node[1])) {
				invalid();
			}
			return { type: NODE_DOCUMENT, id, childNodes: node[1].map(visit) };
		}
		if (typeof node[0] === "string") {
			const [tagName, attrs, nested] = node;
			const bare = attrs === undefined || Array.isArray(attrs);
			const attributes = bare ? {} : attrs;
			const children = Array.isArray(attrs) ? attrs : nested;
			if (
				!attributes ||
				typeof attributes !== "object" ||
				(bare && node.length > 2) ||
				node.length > 3 ||
				(node.length === 3 && !Array.isArray(children))
			) {
				invalid();
			}
			const current = nextId();
			return {
				type: NODE_ELEMENT,
				tagName,
				attributes,
				childNodes: children?.map(visit) ?? [],
				id: current,
			};
		}
		const [branch, children] = node;
		if (
			!branch ||
			!isSafeInteger(branch.id) ||
			!Array.isArray(branch.childNodes) ||
			branch.childNodes.length !== 0 ||
			!Array.isArray(children) ||
			node.length !== 2 ||
			(branch.type !== NODE_DOCUMENT && branch.type !== NODE_ELEMENT)
		) {
			invalid();
		}
		id = branch.id;
		return { ...branch, childNodes: children.map(visit) };
	}
	return visit(root);
}

function packMutation(
	dt: number,
	data: MutationData,
	counter: Counter
): PackedMutation {
	let textId = 0;
	let attrId = 0;
	const row: PackedMutation = [
		dt,
		data.source,
		data.texts.map(({ id, value }) => {
			const diff = id - textId;
			textId = id;
			return [diff, value === null ? null : packText(counter, value)];
		}),
		data.attributes.map(({ id, attributes }) => {
			const diff = id - attrId;
			attrId = id;
			return [diff, attributes];
		}),
	];
	if (data.adds.length || data.removes.length || data.isAttachIframe) {
		let added = 0;
		let removed = 0;
		row.push(
			data.adds.map((add): Add => {
				const { node, parentId, nextId } = add;
				if (
					!hasFieldCount(add, 3) ||
					!isSafeInteger(node.id - added) ||
					(nextId !== null && !isSafeInteger(nextId - added))
				) {
					return { ...add, node: packTree(node, counter) };
				}
				const delta = node.id - added;
				const next = nextId === null ? null : nextId - added;
				added = node.id;
				return [delta, parentId, next, packTree(node, counter, added - 1)];
			}),
			data.removes.map((remove): Remove => {
				if (!hasFieldCount(remove, 2) || !isSafeInteger(remove.id - removed)) {
					return remove;
				}
				const delta = remove.id - removed;
				removed = remove.id;
				return [delta, remove.parentId];
			})
		);
		if (data.isAttachIframe) {
			row.push(true);
		}
	}
	return row;
}

function restoreId(previous: number, delta: number) {
	const id = previous + delta;
	if (!isSafeInteger(delta) || !isSafeInteger(id)) {
		invalid();
	}
	return id;
}

function unpackMutation(row: PackedMutation, counter: Counter) {
	let textId = 0;
	let attrId = 0;
	let added = 0;
	let removed = 0;
	const [, source, texts, attributes, adds, removes, attach] = row;
	if (
		!Array.isArray(texts) ||
		!Array.isArray(attributes) ||
		(row.length !== 4 &&
			(row.length < 6 ||
				row.length > 7 ||
				!Array.isArray(adds) ||
				!Array.isArray(removes) ||
				(row.length === 7 && attach !== true)))
	) {
		invalid();
	}
	const data: MutationData = {
		source,
		texts: texts.map((edit) => {
			if (!Array.isArray(edit) || edit.length !== 2) {
				invalid();
			}
			const [delta, value] = edit;
			textId = restoreId(textId, delta);
			return {
				id: textId,
				value: value === null ? null : unpackText(counter, value),
			};
		}),
		attributes: attributes.map((edit) => {
			if (!Array.isArray(edit) || edit.length !== 2) {
				invalid();
			}
			const [delta, attrs] = edit;
			attrId = restoreId(attrId, delta);
			if (!attrs || typeof attrs !== "object" || Array.isArray(attrs)) {
				invalid();
			}
			return { id: attrId, attributes: attrs };
		}),
		adds:
			adds?.map((add) => {
				if (!Array.isArray(add)) {
					return { ...add, node: unpackTree(add.node, counter) };
				}
				const [delta, parentId, next, root] = add;
				if (add.length !== 4 || !isSafeInteger(parentId)) {
					invalid();
				}
				const nextId = next === null ? null : restoreId(added, next);
				added = restoreId(added, delta);
				const node = unpackTree(root, counter, added - 1);
				if (node.id !== added) {
					invalid();
				}
				return { parentId, nextId, node };
			}) ?? [],
		removes:
			removes?.map((remove) => {
				if (!Array.isArray(remove)) {
					return remove;
				}
				if (remove.length !== 2 || !isSafeInteger(remove[1])) {
					invalid();
				}
				removed = restoreId(removed, remove[0]);
				return { id: removed, parentId: remove[1] };
			}) ?? [],
	};
	if (attach) {
		data.isAttachIframe = true;
	}
	return data;
}

function isPointerSource(source: unknown): source is PointerSource {
	return (
		source === SOURCE_MOUSE_MOVE ||
		source === SOURCE_DRAG ||
		source === SOURCE_TOUCH_MOVE
	);
}

export function encodeReplay(events: readonly ReplayEvent[]): string {
	let time = 0;
	const counter: Counter = { value: 0 };
	const points = new Map<Motion, { x: number; y: number }>();
	const columns: MotionColumns = [[], [], [], []];
	const [sources, ids, dxs, dys] = columns;
	function pack(event: ReplayEvent): PackedEvent | number {
		const dt = event.timestamp - time;
		const exact = time + dt === event.timestamp;
		time = event.timestamp;
		if (!exact || !hasFieldCount(event, 3)) {
			return event;
		}
		if (event.type === EVENT_META && hasFieldCount(event.data, 3)) {
			const { href, width, height } = event.data;
			return typeof href === "string" &&
				isFiniteNumber(width) &&
				isFiniteNumber(height)
				? [dt, href, width, height]
				: event;
		}
		if (event.type === EVENT_FULL_SNAPSHOT && hasFieldCount(event.data, 2)) {
			const tree = packTree(event.data.node, counter);
			const offset = event.data.initialOffset;
			return offset.left === 0 && offset.top === 0 && hasFieldCount(offset, 2)
				? [dt, SNAPSHOT, tree]
				: [dt, SNAPSHOT, tree, offset];
		}
		if (event.type !== EVENT_INCREMENTAL_SNAPSHOT) {
			return event;
		}
		const data = event.data;
		if (data.source === SOURCE_MUTATION) {
			if (
				!hasFieldCount(data, data.isAttachIframe ? 6 : 5) ||
				!canPackEdits(data.texts) ||
				!canPackEdits(data.attributes)
			) {
				return event;
			}
			return packMutation(dt, data, counter);
		}
		let point: { id: number; x: number; y: number };
		if (data.source === SOURCE_SCROLL) {
			if (!hasFieldCount(data, 4)) {
				return [dt, INCREMENTAL, data];
			}
			point = data;
		} else {
			if (
				!("positions" in data) ||
				!isPointerSource(data.source) ||
				!hasFieldCount(data, 2)
			) {
				return [dt, INCREMENTAL, data];
			}
			const { positions } = data;
			const [first] = positions;
			if (!positions.every((sample) => hasFieldCount(sample, 4))) {
				return [dt, INCREMENTAL, data];
			}
			if (positions.length !== 1 || first?.timeOffset !== 0) {
				return [
					dt,
					data.source,
					positions.map(({ id, x, y, timeOffset }): PackedPoint => [
						id,
						x,
						y,
						timeOffset,
					]),
				];
			}
			point = first;
		}
		const last = points.get(data.source);
		const x = last?.x ?? 0;
		const y = last?.y ?? 0;
		const dx = point.x - x;
		const dy = point.y - y;
		if (x + dx !== point.x || y + dy !== point.y) {
			return [dt, INCREMENTAL, data];
		}
		points.set(data.source, point);
		sources.push(data.source);
		ids.push(point.id);
		dxs.push(dx);
		dys.push(dy);
		return dt;
	}
	const rows = events.map(pack);
	return JSON.stringify({
		kind: "replay",
		events: rows,
		motion: sources.length ? columns : undefined,
	} satisfies ReplayFile);
}

function isReplayFile(file: unknown): file is ReplayFile {
	return (
		typeof file === "object" &&
		file !== null &&
		"kind" in file &&
		file.kind === "replay" &&
		"events" in file &&
		Array.isArray(file.events) &&
		Object.keys(file).every(
			(key) => key === "kind" || key === "events" || key === "motion"
		)
	);
}

export function decodeReplay(source: string | ReplayFile): ReplayEvent[] {
	const file: unknown =
		typeof source === "string" ? JSON.parse(source) : source;
	if (!isReplayFile(file)) {
		invalid();
	}
	const { events: rows, motion: columns } = file;
	if (
		columns !== undefined &&
		(!Array.isArray(columns) ||
			columns.length !== 4 ||
			!columns.every((c) => Array.isArray(c) && c.length === columns[0].length))
	) {
		invalid();
	}
	const counter: Counter = { value: 0 };
	const events: ReplayEvent[] = [];
	let time = 0;
	const points = new Map<Motion, { x: number; y: number }>();
	function advanceClock(dt: number) {
		time += dt;
		if (!isFiniteNumber(dt) || !isFiniteNumber(time)) {
			invalid();
		}
		return time;
	}
	let motionIndex = 0;
	function unpackMotion(timestamp: number): ReplayEvent {
		if (!columns) {
			invalid();
		}
		const [sources, ids, dxs, dys] = columns;
		const source = sources[motionIndex];
		const id = ids[motionIndex];
		const dx = dxs[motionIndex];
		const dy = dys[motionIndex];
		motionIndex++;
		if (
			(source !== SOURCE_SCROLL && !isPointerSource(source)) ||
			!isSafeInteger(id) ||
			!isFiniteNumber(dx) ||
			!isFiniteNumber(dy)
		) {
			invalid();
		}
		const last = points.get(source);
		const point = { id, x: (last?.x ?? 0) + dx, y: (last?.y ?? 0) + dy };
		if (!isFiniteNumber(point.x) || !isFiniteNumber(point.y)) {
			invalid();
		}
		points.set(source, point);
		return {
			type: EVENT_INCREMENTAL_SNAPSHOT,
			timestamp,
			data:
				source === SOURCE_SCROLL
					? { source, ...point }
					: { source, positions: [{ ...point, timeOffset: 0 }] },
		};
	}
	function unpack(row: PackedEvent): ReplayEvent {
		if (!Array.isArray(row)) {
			if (
				!row ||
				!isFiniteNumber(row.timestamp) ||
				!Number.isInteger(row.type) ||
				!row.data ||
				typeof row.data !== "object"
			) {
				invalid();
			}
			time = row.timestamp;
			return row;
		}
		const timestamp = advanceClock(row[0]);
		if (typeof row[1] === "string") {
			const [, href, width, height] = row;
			if (
				row.length !== 4 ||
				!isFiniteNumber(width) ||
				!isFiniteNumber(height)
			) {
				invalid();
			}
			return { type: EVENT_META, timestamp, data: { href, width, height } };
		}
		const type = EVENT_INCREMENTAL_SNAPSHOT;
		if (row[1] === INCREMENTAL) {
			if (row.length !== 3 || !isSafeInteger(row[2]?.source)) {
				invalid();
			}
			return { type, timestamp, data: row[2] };
		}
		if (row[1] === SNAPSHOT) {
			const initialOffset = row.length === 3 ? { left: 0, top: 0 } : row[3];
			if (
				(row.length !== 3 && row.length !== 4) ||
				!isFiniteNumber(initialOffset?.left) ||
				!isFiniteNumber(initialOffset?.top)
			) {
				invalid();
			}
			return {
				type: EVENT_FULL_SNAPSHOT,
				timestamp,
				data: { node: unpackTree(row[2], counter), initialOffset },
			};
		}
		if (row[1] === SOURCE_MUTATION) {
			return { type, timestamp, data: unpackMutation(row, counter) };
		}
		const [, source, samples] = row;
		if (
			!isPointerSource(source) ||
			row.length !== 3 ||
			!Array.isArray(samples)
		) {
			invalid();
		}
		const positions = samples.map((point) => {
			if (!Array.isArray(point) || point.length !== 4) {
				invalid();
			}
			const [id, x, y, timeOffset] = point;
			if (
				!isSafeInteger(id) ||
				!isFiniteNumber(x) ||
				!isFiniteNumber(y) ||
				!isFiniteNumber(timeOffset)
			) {
				invalid();
			}
			return { id, x, y, timeOffset };
		});
		return { type, timestamp, data: { source, positions } };
	}
	for (const row of rows) {
		events.push(
			typeof row === "number" ? unpackMotion(advanceClock(row)) : unpack(row)
		);
	}
	if (columns && motionIndex !== columns[0].length) {
		invalid();
	}
	return events;
}

export async function writeReplayFile(
	events: readonly ReplayEvent[]
): Promise<Blob> {
	const blob = new Blob([encodeReplay(events)], { type: "application/json" });
	if (
		typeof CompressionStream === "undefined" ||
		typeof DecompressionStream === "undefined"
	) {
		return blob;
	}
	const gzip = await new Response(
		blob.stream().pipeThrough(new CompressionStream("gzip"))
	).blob();
	return gzip.slice(0, gzip.size, "application/gzip");
}

export async function readReplayFile(file: Blob): Promise<ReplayEvent[]> {
	const header = new Uint8Array(await file.slice(0, 2).arrayBuffer());
	if (header[0] !== 31 || header[1] !== 139) {
		return decodeReplay(await file.text());
	}
	if (typeof DecompressionStream === "undefined") {
		throw new Error(
			"Gzip decompression is unavailable. Decompress the replay before reading it."
		);
	}
	return decodeReplay(
		await new Response(
			file.stream().pipeThrough(new DecompressionStream("gzip"))
		).text()
	);
}
