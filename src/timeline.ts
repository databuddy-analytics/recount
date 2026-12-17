import { BLOCK_CLASS } from "./observers";
import {
	discreteAction,
	isMovement,
	type Movement,
	type MediaKind,
	type PointerKind,
	replayClock,
} from "./actions";
import {
	type reasons,
	EVENT_FULL_SNAPSHOT,
	EVENT_INCREMENTAL_SNAPSHOT,
	EVENT_META,
	NODE_DOCUMENT,
	NODE_ELEMENT,
	SOURCE_DRAG,
	SOURCE_INPUT,
	SOURCE_MEDIA_INTERACTION,
	SOURCE_MOUSE_INTERACTION,
	SOURCE_MUTATION,
	SOURCE_SCROLL,
	SOURCE_SELECTION,
	SOURCE_TOUCH_MOVE,
	SOURCE_VIEWPORT_RESIZE,
} from "./codes";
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
	includeNotices?: boolean;
	includeContext?: boolean;
}

interface Notice {
	nodeId: number;
	role: "alert" | "status";
	label: string;
	context?: string;
}

export interface ActionTarget {
	tag: string;
	role?: string;
	type?: string;
	label?: string;
	context?: string;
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
	"for",
	"data-replay-label",
	"disabled",
	"aria-disabled",
	"aria-expanded",
	"aria-invalid",
] as const;
type Attribute = (typeof attributes)[number];
const targetAttributes: ReadonlySet<string> = new Set(attributes);

export function describeTarget(
	name: string,
	read: (name: Attribute) => unknown,
	wrappingLabel: () => unknown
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
	let label = read("data-replay-label");
	if (
		label == null &&
		(tag === "input" ||
			tag === "select" ||
			tag === "textarea" ||
			tag === "button")
	) {
		label = wrappingLabel();
	}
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

function addContext<T>(
	target: ActionTarget | Notice,
	node: T,
	parent: (node: T) => T | null | undefined,
	describe: (node: T) => ActionTarget | undefined,
	cache?: Map<T, string | undefined>
) {
	const path: T[] | undefined = cache && [];
	let context: string | undefined;
	for (let owner = parent(node); owner; owner = parent(owner)) {
		if (cache?.has(owner)) {
			context = cache.get(owner);
			break;
		}
		path?.push(owner);
		const ancestor = describe(owner);
		if (ancestor?.label && ancestor.tag !== "label") {
			context = ancestor.label;
			break;
		}
	}
	path?.forEach((entry) => cache?.set(entry, context));
	if (context && context !== target.label) {
		target.context = context;
	}
}

export function nearestControl<T>(
	node: T | null | undefined,
	parent: (node: T) => T | null | undefined,
	describe: (node: T) => ActionTarget | undefined,
	includeContext?: boolean
) {
	let fallback: ActionTarget | undefined;
	for (let current = node; current; current = parent(current)) {
		const target = describe(current);
		if (!target) {
			continue;
		}
		if (target.role || target.label || controls.has(target.tag)) {
			if (includeContext) {
				addContext(target, current, parent, describe);
			}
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
			notices?: Notice[];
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
	if (data.source === SOURCE_VIEWPORT_RESIZE) {
		return { kind: "resize", width: data.width, height: data.height };
	}
	if (data.source === SOURCE_SCROLL) {
		return { kind: "scroll", nodeId: data.id, target, x: data.x, y: data.y };
	}
	if (data.source === SOURCE_SELECTION) {
		return { kind: "selection", ranges: data.ranges.length };
	}

	const action = discreteAction(data);
	if (!action) {
		return;
	}
	if (action.kind === "input") {
		if (
			data.source === SOURCE_INPUT &&
			(target?.type === "checkbox" || target?.type === "radio") &&
			typeof data.isChecked === "boolean"
		) {
			return { ...action, target, checked: data.isChecked };
		}
		return { ...action, target };
	}
	if (data.source === SOURCE_MOUSE_INTERACTION) {
		return {
			...action,
			target,
			userTriggered: trusted,
			x: finite(data.x),
			y: finite(data.y),
		};
	}
	if (data.source === SOURCE_MEDIA_INTERACTION) {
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
	data: Movement,
	point: (typeof data.positions)[number],
	target?: ActionTarget
): Activity {
	const kind =
		data.source === SOURCE_DRAG
			? "drag"
			: data.source === SOURCE_TOUCH_MOVE
				? "touchMove"
				: "move";
	return { kind, nodeId: point.id, x: point.x, y: point.y, target };
}

interface Entry {
	parent?: Entry;
	shadow?: boolean;
	children?: Set<number>;
	name?: string | null;
	attrs?: Record<string, unknown>;
	blocked?: boolean;
	blockClass?: boolean;
}

function wrappingLabel(entry: Entry) {
	for (
		let node = entry;
		!node.shadow && node.parent?.name;
		node = node.parent
	) {
		if (node.parent.name === "label") {
			const attrs = node.parent.attrs;
			return attrs?.for == null ? attrs?.["data-replay-label"] : undefined;
		}
	}
	return;
}

function hidesNotices({ name, attrs, parent }: Entry) {
	return (
		attrs?.hidden != null ||
		attrs?.["aria-hidden"] === "true" ||
		(name === "dialog" && attrs?.open == null) ||
		(parent?.name === "details" &&
			parent.attrs?.open == null &&
			name !== "summary")
	);
}

function parentOf(entry: Entry) {
	return entry.name ? entry.parent : undefined;
}

function targetIndex({ includeNotices, includeContext }: TimelineOptions) {
	const nodes = new Map<number, Entry>();
	const pending = includeNotices
		? { changed: new Set<number>(), revealed: new Set<number>() }
		: undefined;

	function entryFor(id: number) {
		let entry = nodes.get(id);
		if (!entry) {
			entry = {};
			nodes.set(id, entry);
		}
		return entry;
	}

	function remove(id: number) {
		nodes.get(id)?.parent?.children?.delete(id);
		const stack = [id];
		for (let key = stack.pop(); key !== undefined; key = stack.pop()) {
			const children = nodes.get(key)?.children;
			nodes.delete(key);
			if (children) {
				for (const child of children) {
					stack.push(child);
				}
			}
		}
	}

	function update(id: number, changes: Record<string, unknown>, live = true) {
		const node = nodes.get(id);
		if (!node) {
			return;
		}
		for (const name of Object.keys(changes)) {
			const value = changes[name];
			if (name === "data-replay-block") {
				node.blocked = value != null;
			} else if (name === "class") {
				node.blockClass = typeof value === "string" && BLOCK_CLASS.test(value);
			} else if (pending && name === "open" && node.name === "details") {
				node.attrs ??= {};
				if (live && value != null && node.attrs.open == null) {
					node.children?.forEach((child) => {
						if (nodes.get(child)?.name !== "summary") {
							pending.revealed.add(child);
						}
					});
				}
				node.attrs.open = value;
			} else if (
				pending &&
				(name === "hidden" ||
					name === "aria-hidden" ||
					(name === "open" && node.name === "dialog"))
			) {
				const wasHidden = live && hidesNotices(node);
				node.attrs ??= {};
				node.attrs[name] =
					name === "aria-hidden" && typeof value === "string"
						? value.toLowerCase()
						: value;
				if (wasHidden && !hidesNotices(node)) {
					pending.revealed.add(id);
				}
			} else if (targetAttributes.has(name)) {
				node.attrs ??= {};
				if (
					live &&
					pending &&
					(name === "role" || name === "data-replay-label") &&
					node.attrs[name] !== value
				) {
					pending.changed.add(id);
				}
				node.attrs[name] = value;
			}
		}
	}

	function add(node: SerializedNode, parentId?: number) {
		if (!("childNodes" in node)) {
			return;
		}
		const parent = parentId === undefined ? undefined : entryFor(parentId);
		if (node.type === NODE_DOCUMENT && parent?.children) {
			for (const id of parent.children) {
				if (nodes.get(id)?.name === null) {
					remove(id);
				}
			}
		}
		const stack = [{ node, parent }];
		for (let next = stack.pop(); next; next = stack.pop()) {
			const { node: child, parent: owner } = next;
			let entry = entryFor(child.id);
			if (entry.name !== undefined) {
				remove(child.id);
				entry = entryFor(child.id);
			}
			entry.parent = owner;
			if (child.isShadow) {
				entry.shadow = true;
			}
			entry.name = child.type === NODE_ELEMENT ? child.tagName : null;
			if (owner) {
				(owner.children ??= new Set()).add(child.id);
			}
			if (child.type === NODE_ELEMENT && child.attributes) {
				update(
					child.id,
					child.attributes,
					parentId !== undefined && node.type !== NODE_DOCUMENT
				);
			}
			for (const item of child.childNodes) {
				if ("childNodes" in item) {
					stack.push({ node: item, parent: entry });
				}
			}
		}
	}

	function describe(entry: Entry) {
		if (!entry.name) {
			return;
		}
		return describeTarget(
			entry.name,
			(key) => entry.attrs?.[key],
			() => wrappingLabel(entry)
		);
	}

	function blocked(start: Entry | undefined, visibility?: Map<Entry, boolean>) {
		const path: Entry[] | undefined = visibility && [];
		let depth = 0;
		let excluded = false;
		for (let entry = start; entry; entry = entry.parent) {
			if (++depth > nodes.size) {
				throw new TypeError("Cyclic recording hierarchy");
			}
			const known = visibility?.get(entry);
			if (known !== undefined) {
				excluded = known;
				break;
			}
			path?.push(entry);
			if (
				entry.blocked ||
				entry.blockClass ||
				(visibility && hidesNotices(entry))
			) {
				excluded = true;
				break;
			}
		}
		path?.forEach((entry) => visibility?.set(entry, excluded));
		return excluded;
	}
	function resolve(id: number) {
		const start = nodes.get(id);
		return blocked(start)
			? null
			: nearestControl(start, parentOf, describe, includeContext);
	}
	function notices() {
		if (!pending) {
			return;
		}
		const { changed, revealed } = pending;
		for (const id of revealed) {
			changed.add(id);
			nodes.get(id)?.children?.forEach((child) => revealed.add(child));
		}
		revealed.clear();
		if (!changed.size) {
			return;
		}
		const result: Notice[] = [];
		const visibility = new Map<Entry, boolean>();
		const contexts = includeContext
			? new Map<Entry, string | undefined>()
			: undefined;
		for (const nodeId of changed) {
			const node = nodes.get(nodeId);
			const role = node?.attrs?.role;
			const label = node?.attrs?.["data-replay-label"];
			if (
				(role === "alert" || role === "status") &&
				typeof label === "string" &&
				label &&
				node &&
				node.name !== "option" &&
				!blocked(node, visibility)
			) {
				const notice: Notice = { nodeId, role, label };
				if (contexts) {
					addContext(notice, node, parentOf, describe, contexts);
				}
				result.push(notice);
			}
		}
		changed.clear();
		return result.length ? result : undefined;
	}
	return { add, remove, update, resolve, notices };
}

export function* extractTimeline(
	events: Iterable<ReplayEvent>,
	options: TimelineOptions = {}
): Generator<TimelineEvent & { index: number }> {
	const clock = replayClock();
	let targets = targetIndex(options);
	let index = -1;
	for (const event of events) {
		index++;
		const offsetMs = clock.advance(event);
		if (event.type === EVENT_META) {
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
		if (event.type === EVENT_FULL_SNAPSHOT) {
			targets = targetIndex(options);
			targets.add(event.data.node);
			yield { index, offsetMs, kind: "snapshot" };
			continue;
		}
		if (event.type !== EVENT_INCREMENTAL_SNAPSHOT) {
			continue;
		}

		const { data } = event;
		if (data.source === SOURCE_MUTATION) {
			for (const { id } of data.removes) {
				targets.remove(id);
			}
			for (const { node, parentId } of data.adds) {
				targets.add(node, parentId);
			}
			for (const { id, attributes } of data.attributes) {
				targets.update(id, attributes);
			}
			const change: TimelineEvent & { index: number } = {
				index,
				offsetMs,
				kind: "changes",
				added: data.adds.length,
				removed: data.removes.length,
				text: data.texts.length,
				attributes: data.attributes.length,
			};
			const notices = targets.notices();
			if (notices) {
				change.notices = notices;
			}
			yield change;
			continue;
		}

		if (isMovement(data)) {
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
