import { BLOCK_CLASS } from "./observers";
import {
	discreteAction,
	type MediaKind,
	type PointerKind,
	replayClock,
} from "./actions";
import { EventType, IncrementalSource, NodeType, type reasons } from "./codes";
import type {
	IncrementalData,
	ReplayEvent,
	SerializedNode,
	Viewport,
} from "./events";
import { cleanReplayUrl, type MaskPath } from "./privacy";

export interface TimelineOptions {
	maskPath?: MaskPath;
	recordMovement?: boolean;
}

export interface ActionTarget {
	tag: string;
	role?: string;
	type?: string;
	label?: string;
	disabled?: boolean;
	expanded?: boolean;
	invalid?: boolean;
}

const controls = new Set(
	"a audio button details input label select summary textarea video".split(" ")
);
const tags = new Set(["dialog", "form", "img", "option", ...controls]);
const roles = new Set(
	"button checkbox combobox dialog gridcell link listbox menuitem menuitemcheckbox menuitemradio option radio searchbox slider spinbutton switch tab textbox treeitem".split(
		" "
	)
);
const typeKeyword = /^[a-z-]+$/i;
const fields = new Set(
	"button checkbox color date datetime-local email file hidden image month number password radio range reset search submit tel text time url week".split(
		" "
	)
);
const attributes = [
	"role",
	"type",
	"data-replay-label",
	"disabled",
	"aria-disabled",
	"aria-expanded",
	"aria-invalid",
] as const;
type Attribute = (typeof attributes)[number];

export function describeTarget(
	name: string,
	read: (name: Attribute) => unknown
): ActionTarget {
	const tag = tags.has(name) ? name : "element";
	const target: ActionTarget = { tag };
	const role = read("role");
	if (typeof role === "string" && roles.has(role)) {
		target.role = role;
	}
	if (tag === "input" || tag === "button") {
		const raw = read("type");
		const type =
			typeof raw === "string" && typeKeyword.test(raw) ? raw.toLowerCase() : "";
		if (tag === "button") {
			target.type = type === "button" || type === "reset" ? type : "submit";
		} else {
			target.type = fields.has(type) ? type : "text";
		}
	}
	const label = read("data-replay-label");
	if (
		tag !== "option" &&
		role !== "option" &&
		typeof label === "string" &&
		label
	) {
		target.label = label;
	}
	if (read("disabled") != null || read("aria-disabled") === "true") {
		target.disabled = true;
	}
	const expanded = read("aria-expanded");
	if (expanded === "true" || expanded === "false") {
		target.expanded = expanded === "true";
	}
	if (read("aria-invalid") === "true") {
		target.invalid = true;
	}
	return target;
}

export function nearestControl<T>(
	node: T | null | undefined,
	parent: (node: T) => T | null | undefined,
	describe: (node: T) => ActionTarget | undefined
) {
	let fallback: ActionTarget | undefined;
	for (let current = node; current; current = parent(current)) {
		const target = describe(current);
		if (!target) {
			continue;
		}
		if (target.role || target.label || controls.has(target.tag)) {
			return target;
		}
		fallback ??= target;
	}
	return fallback;
}

type Targeted<K extends string> = {
	nodeId: number;
	target?: ActionTarget;
} & { [P in K]: { kind: P } }[K];
type Activity =
	| (Targeted<"input"> & { userTriggered?: boolean; checked?: boolean })
	| (Targeted<PointerKind> & {
			userTriggered?: boolean;
			x?: number;
			y?: number;
	  })
	| (Targeted<MediaKind> & {
			currentTime?: number;
			muted?: boolean;
			volume?: number;
			playbackRate?: number;
	  })
	| (Targeted<"scroll" | "move" | "touchMove" | "drag"> & {
			x: number;
			y: number;
	  })
	| { kind: "selection"; ranges: number }
	| ({ kind: "resize" } & Viewport);
export type Signal =
	| Activity
	| ({ kind: "page"; url: string } & Viewport)
	| { kind: "snapshot" }
	| {
			kind: "changes";
			added: number;
			removed: number;
			text: number;
			attributes: number;
	  }
	| (Targeted<"submit" | "reset"> & { userTriggered: boolean })
	| (Targeted<"invalid"> & {
			userTriggered: boolean;
			reason?: (typeof reasons)[number];
	  })
	| { kind: "visibility"; hidden: boolean }
	| { kind: "connection"; online: boolean }
	| {
			kind: "error";
			category: "exception" | "rejection" | "resource";
			target?: ActionTarget;
	  };
export type TimelineEvent = Signal & { offsetMs: number; index?: number };

function finite(value: number | undefined) {
	return Number.isFinite(value) ? value : undefined;
}

export function activity(
	data: IncrementalData,
	target?: ActionTarget,
	trusted?: boolean
): Activity | undefined {
	if (data.source === IncrementalSource.ViewportResize) {
		return { kind: "resize", width: data.width, height: data.height };
	}
	if (data.source === IncrementalSource.Scroll) {
		return { kind: "scroll", nodeId: data.id, target, x: data.x, y: data.y };
	}
	if (data.source === IncrementalSource.Selection) {
		return { kind: "selection", ranges: data.ranges.length };
	}

	const action = discreteAction(data);
	if (!action) {
		return;
	}
	if (action.kind === "input") {
		if (
			data.source === IncrementalSource.Input &&
			(target?.type === "checkbox" || target?.type === "radio") &&
			typeof data.isChecked === "boolean"
		) {
			return { ...action, target, checked: data.isChecked };
		}
		return { ...action, target };
	}
	if (data.source === IncrementalSource.MouseInteraction) {
		return {
			...action,
			target,
			userTriggered: trusted,
			x: finite(data.x),
			y: finite(data.y),
		};
	}
	if (data.source === IncrementalSource.MediaInteraction) {
		return {
			...action,
			target,
			currentTime: finite(data.currentTime),
			volume: finite(data.volume),
			muted: typeof data.muted === "boolean" ? data.muted : undefined,
			playbackRate: finite(data.playbackRate),
		};
	}
	return undefined;
}

export function movement(
	data: Extract<IncrementalData, { positions: unknown }>,
	point: (typeof data.positions)[number],
	target?: ActionTarget
): Activity {
	const kind =
		data.source === IncrementalSource.Drag
			? "drag"
			: data.source === IncrementalSource.TouchMove
				? "touchMove"
				: "move";
	return { kind, nodeId: point.id, x: point.x, y: point.y, target };
}

interface Entry {
	parent?: number;
	children?: Set<number>;
	name?: string;
	attrs?: Partial<Record<Attribute, unknown>>;
	blocked?: boolean;
	blockClass?: boolean;
}

function targetIndex() {
	const nodes = new Map<number, Entry>();
	function remove(id: number) {
		const pending = [id];
		for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
			const entry = nodes.get(key);
			if (!entry) {
				continue;
			}
			nodes.delete(key);
			if (entry.parent !== undefined) {
				nodes.get(entry.parent)?.children?.delete(key);
			}
			if (entry.children) {
				for (const child of entry.children) {
					pending.push(child);
				}
			}
		}
	}

	function update(id: number, changes: Record<string, unknown>) {
		const node = nodes.get(id);
		if (!node) {
			return;
		}
		if (changes["data-replay-block"] !== undefined) {
			node.blocked = changes["data-replay-block"] !== null;
		}
		if (changes.class !== undefined) {
			node.blockClass =
				typeof changes.class === "string" && BLOCK_CLASS.test(changes.class);
		}
		for (const name of attributes) {
			if (changes[name] !== undefined) {
				node.attrs ??= {};
				node.attrs[name] = changes[name];
			}
		}
	}

	function add(node: SerializedNode, parent?: number) {
		const pending = [{ node, parent }];
		for (let next = pending.pop(); next; next = pending.pop()) {
			const { node: child, parent: parentId } = next;
			if (!("childNodes" in child)) {
				continue;
			}
			const entry: Entry = {
				parent: parentId,
				name: child.type === NodeType.Element ? child.tagName : "",
			};
			const previous = nodes.get(child.id);
			if (previous?.name === undefined) {
				entry.children = previous?.children;
			} else {
				remove(child.id);
			}
			nodes.set(child.id, entry);
			if (parentId !== undefined) {
				let owner = nodes.get(parentId);
				if (!owner) {
					owner = {};
					nodes.set(parentId, owner);
				}
				(owner.children ??= new Set()).add(child.id);
			}
			if (child.type === NodeType.Element && child.attributes) {
				update(child.id, child.attributes);
			}
			for (const item of child.childNodes) {
				pending.push({ node: item, parent: child.id });
			}
		}
	}

	function parent(entry: Entry) {
		return entry.parent === undefined ? undefined : nodes.get(entry.parent);
	}
	function describe(entry: Entry) {
		return entry.name
			? describeTarget(entry.name, (key) => entry.attrs?.[key])
			: undefined;
	}
	function resolve(id: number) {
		const start = nodes.get(id);
		let depth = 0;
		for (let entry = start; entry; entry = parent(entry)) {
			if (++depth > nodes.size) {
				throw new TypeError("Cyclic recording hierarchy");
			}
			if (entry.blocked || entry.blockClass) {
				return null;
			}
		}
		return nearestControl(start, parent, describe);
	}
	return { add, remove, update, resolve };
}

export function* extractTimeline(
	events: Iterable<ReplayEvent>,
	options: TimelineOptions = {}
): Generator<TimelineEvent & { index: number }> {
	const clock = replayClock();
	let targets = targetIndex();
	let index = -1;
	for (const event of events) {
		index++;
		const offsetMs = clock.advance(event);
		if (event.type === EventType.Meta) {
			const { href, width, height } = event.data;
			yield {
				index,
				offsetMs,
				kind: "page",
				url: cleanReplayUrl(href, options.maskPath),
				width,
				height,
			};
			continue;
		}
		if (event.type === EventType.FullSnapshot) {
			targets = targetIndex();
			targets.add(event.data.node);
			yield { index, offsetMs, kind: "snapshot" };
			continue;
		}
		if (event.type !== EventType.IncrementalSnapshot) {
			continue;
		}

		const { data } = event;
		if (data.source === IncrementalSource.Mutation) {
			for (const { id } of data.removes) {
				targets.remove(id);
			}
			for (const { node, parentId } of data.adds) {
				targets.add(node, parentId);
			}
			for (const { id, attributes } of data.attributes) {
				targets.update(id, attributes);
			}
			yield {
				index,
				offsetMs,
				kind: "changes",
				added: data.adds.length,
				removed: data.removes.length,
				text: data.texts.length,
				attributes: data.attributes.length,
			};
			continue;
		}

		if ("positions" in data) {
			if (!options.recordMovement) {
				continue;
			}
			for (const point of data.positions) {
				const target = targets.resolve(point.id);
				if (target !== null) {
					yield {
						index,
						offsetMs: clock.sample(event.timestamp, point.timeOffset),
						...movement(data, point, target),
					};
				}
			}
			continue;
		}

		const target =
			"id" in data && data.id !== undefined
				? targets.resolve(data.id)
				: undefined;
		if (target === null) {
			continue;
		}
		const item = activity(data, target);
		if (item) {
			yield { index, offsetMs, ...item };
		}
	}
}
