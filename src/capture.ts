import {
	isElement,
	inlineStyle,
	localName,
	nodeProperty,
	scrollPosition,
	isShadowRoot,
	isTag,
	hasAncestor,
	incrementalEvent,
	BLOCKED,
	BLOCK_CLASS,
	MASK_CLASS,
	composedParent,
	observeMethod,
	recordingGuard,
	sameOriginDocument,
} from "./observers";
import {
	EVENT_FULL_SNAPSHOT,
	EVENT_INCREMENTAL_SNAPSHOT,
	EVENT_META,
	NODE_DOCUMENT,
	NODE_DOCUMENT_TYPE,
	NODE_ELEMENT,
	NODE_TEXT,
	SOURCE_MUTATION,
	SOURCE_SCROLL,
} from "./codes";
import type { Recorder } from "./dom";
import type {
	ReplayEvent,
	MutationData,
	SerializedNode,
	Attributes,
	AttributeMutation,
	StyleChange,
} from "./events";
import type { RecordOptions } from "./record";
import type { frameConnections } from "./frames";
import type { observeInteractions } from "./interactions";
import {
	cleanRecorderEvent,
	cleanStyleUrls,
	ignoredAttribute,
	isNumericDisplay,
	maskText,
	unchangedAttribute,
	type MaskPath,
} from "./privacy";
import type { DocumentStyles, styleObserver } from "./styles";

type Root = Document | ShadowRoot;

interface WatchedRoot {
	controller: AbortController;
	observer: MutationObserver;
	interactions?: ReturnType<typeof observeInteractions>;
}

const PRIVATE_TAGS = ["textarea", "title"];
const EDITABLE = '[contenteditable]:not([contenteditable="false"])';
const PRIVATE = `${PRIVATE_TAGS.join(",")},${EDITABLE},.rr-mask`;
const UNMASK = "[data-replay-unmask]";

function protectedBy(node: Node, selector: string): boolean {
	if (!node.isConnected || hasAncestor(node, selector)) {
		return true;
	}
	const owner = nodeProperty(node, "ownerDocument") ?? node;
	if (owner === document) {
		return false;
	}
	const view = "defaultView" in owner && owner.defaultView;
	if (!view || sameOriginDocument(view) !== owner) {
		return true;
	}
	const frame = view.frameElement;
	return !frame || protectedBy(frame, selector);
}

function privateDisplay(node: Element) {
	return isNumericDisplay(node.localName) && protectedBy(node, PRIVATE);
}

function boundaryChanged(
	target: Element,
	name: string,
	old: string | null,
	value: string | null
) {
	switch (name) {
		case "class": {
			const current = value ?? "";
			if (!current.includes("rr-") && !old?.includes("rr-")) {
				return false;
			}
			return (
				BLOCK_CLASS.test(old ?? "") !== BLOCK_CLASS.test(current) ||
				MASK_CLASS.test(old ?? "") !== MASK_CLASS.test(current)
			);
		}
		case "contenteditable": {
			return (
				(old !== null && old !== "false") !==
				Element.prototype.matches.call(target, EDITABLE)
			);
		}
		case "data-replay-unmask":
		case "data-replay-block": {
			return (old !== null) !== (value !== null);
		}
		default: {
			return false;
		}
	}
}

function dialogMode(node: Element) {
	return CSS.supports("selector(:modal)") && node.matches(":modal")
		? "modal"
		: "non-modal";
}

function styleChange(
	target: Element,
	previous: string | null,
	before: CSSStyleDeclaration
): StyleChange | string | null {
	const after = inlineStyle(target);
	if (!after) {
		return Element.prototype.getAttribute.call(target, "style");
	}
	before.cssText = previous ?? "";
	const changes: StyleChange = {};
	for (let i = 0; i < before.length; i++) {
		const name = before.item(i);
		if (!after.getPropertyValue(name)) {
			changes[name] = false;
		}
	}
	for (let i = 0; i < after.length; i++) {
		const name = after.item(i);
		const value = after.getPropertyValue(name);
		const priority = after.getPropertyPriority(name);
		if (
			before.getPropertyValue(name) !== value ||
			before.getPropertyPriority(name) !== priority
		) {
			changes[name] = priority ? [value, priority] : value;
		}
	}
	return changes;
}

export const CSS_IMPORT = /@(?:import\b|[a-z]*\\)/i;

export function isStyleElement(
	target: EventTarget | null
): target is HTMLStyleElement | SVGStyleElement {
	return isElement(target) && target.localName === "style" && "sheet" in target;
}

export function isImportRule(rule: CSSRule | undefined): rule is CSSImportRule {
	return !!rule && "styleSheet" in rule;
}

function importedRules(
	rule: CSSImportRule,
	maskPath?: MaskPath,
	base?: string
) {
	const { styleSheet, media, supportsText, layerName } = rule;
	const text = styleSheet && sheetText(styleSheet, maskPath);
	const query = cleanStyleUrls(media.mediaText || "all", maskPath, base);
	let css = `@media ${query}{${text ?? ""}}`;
	if (supportsText) {
		const condition = cleanStyleUrls(supportsText, maskPath, base);
		css = `@supports (${condition}){${css}}`;
	}
	if (layerName != null) {
		css = `@layer ${layerName}{${css}}`;
	}
	return css;
}

export function rules(
	sheet: CSSStyleSheet,
	maskPath?: MaskPath
): string[] | undefined {
	try {
		const base = sheet.href ?? sheet.ownerNode?.baseURI;
		return Array.from(sheet.cssRules, (item) =>
			isImportRule(item)
				? importedRules(item, maskPath, base)
				: cleanStyleUrls(item.cssText, maskPath, base)
		);
	} catch {
		return undefined;
	}
}

export function sheetText(sheet: CSSStyleSheet, maskPath?: MaskPath) {
	return rules(sheet, maskPath)?.join("\n");
}

interface Observers {
	interactions?: typeof observeInteractions;
	styles?: ReturnType<typeof styleObserver>;
	frames?: typeof frameConnections;
	current?: {
		idFor: (node: Node) => number | undefined;
		emit: (event: ReplayEvent) => void;
	};
}

export function startRecording(
	config: RecordOptions,
	observers: Observers
): Recorder {
	let current: AbortController | undefined;
	let stopped = false;
	let drain: ((replacing?: boolean) => void) | undefined;
	const { signal } = config;
	const active = recordingGuard(config, () => stopped, fail);
	function disconnect() {
		drain = undefined;
		stopped = true;
		current?.abort();
		current = undefined;
		signal?.removeEventListener("abort", disconnect);
	}
	function fail(error: unknown) {
		disconnect();
		if (!config.onError) {
			throw error;
		}
		config.onError(error);
	}
	function stop() {
		const flush = drain;
		drain = undefined;
		try {
			flush?.();
		} finally {
			disconnect();
		}
	}
	function snapshot() {
		if (!active()) {
			return;
		}
		try {
			if (config.beforeSnapshot?.() === false || stopped) {
				return;
			}
			drain?.(true);
			if (stopped) {
				return;
			}
			current?.abort();
			const controller = new AbortController();
			current = controller;
			const flush = observeDocument(
				config,
				observers,
				controller.signal,
				active,
				snapshot,
				fail
			);
			if (!controller.signal.aborted) {
				drain = flush;
			}
		} catch (error) {
			fail(error);
		}
	}
	if (
		signal?.aborted ||
		typeof document === "undefined" ||
		typeof window === "undefined" ||
		typeof MutationObserver === "undefined" ||
		typeof AbortController === "undefined"
	) {
		stopped = true;
	} else {
		signal?.addEventListener("abort", disconnect, { once: true });
		snapshot();
	}
	return { stop, snapshot };
}

function observeDocument(
	config: RecordOptions,
	observers: Observers,
	signal: AbortSignal,
	active: () => boolean,
	refresh: () => void,
	fail: (error: unknown) => void
) {
	const pendingScrolls = new Map<number, Element>();
	const initialScrolls = new Map<number, { x: number; y: number }>();
	const layout =
		observers.interactions &&
		config.recordScroll !== false &&
		typeof ResizeObserver !== "undefined"
			? new ResizeObserver(flushScrolls)
			: undefined;
	if (layout) {
		document.addEventListener("visibilitychange", flushScrolls, { signal });
	}
	const emit = (
		event: ReplayEvent,
		base?: string,
		attributeTargets?: Map<number, Element>
	) => {
		if (signal.aborted || !active()) {
			return;
		}
		if (
			event.type === EVENT_INCREMENTAL_SNAPSHOT &&
			event.data.source === SOURCE_SCROLL
		) {
			const { id, x, y } = event.data;
			pendingScrolls.delete(id);
			const initial = initialScrolls.get(id);
			if (initial) {
				initialScrolls.delete(id);
				if (initial.x === x && initial.y === y) {
					return;
				}
			}
		}
		try {
			const clean = cleanRecorderEvent(event, {
				base,
				attributeTargets,
				maskDisplayValues: config.maskDisplayValues,
				maskPath: config.maskPath,
			});
			if (clean && !signal.aborted) {
				config.emit(clean);
			}
		} catch (error) {
			fail(error);
		}
	};
	let lastId = 0;
	const nextId = () => ++lastId;
	const ids = new WeakMap<Node, number>();
	function assignId(node: Node) {
		const id = nextId();
		ids.set(node, id);
		return id;
	}
	const elementMethods = Element.prototype;

	const roots = new Map<Root, WatchedRoot>();
	const afterCapture: (() => void)[] = [];
	const blocked = config.recordIframes ? BLOCKED : `${BLOCKED},iframe`;
	const idFor = (node: Node): number | undefined => {
		if (protectedBy(node, blocked)) {
			return;
		}
		const owner = nodeProperty(node, "ownerDocument") ?? node;
		if (owner !== document && !ids.has(owner)) {
			return;
		}
		return ids.get(node) ?? -1;
	};
	function flushScrolls() {
		layout?.disconnect();
		initialScrolls.clear();
		pendingScrolls.forEach((node, id) => {
			if (!node.isConnected || ids.get(node) !== id) {
				return;
			}
			const { x, y } = scrollPosition(node);
			if ((x || y) && idFor(node) === id) {
				emit(incrementalEvent({ source: SOURCE_SCROLL, id, x, y }));
				initialScrolls.set(id, { x, y });
			}
		});
		pendingScrolls.clear();
	}
	const frames = config.recordIframes
		? observers.frames?.({
				idFor,
				nextId,
				emit,
				signal,
				active,
				watch,
				unwatch: (doc) => {
					unwatch(doc);
					prune();
				},
				flushAttachments,
				capture: (doc) => serializeNode(doc, textPolicy(doc)),
				isPrivate: (frame) => protectedBy(frame, PRIVATE),
				messages: config.frameMessages,
			})
		: undefined;
	const textPolicy = (node: Node) =>
		protectedBy(node, PRIVATE)
			? "private"
			: config.maskText === false || hasAncestor(node, UNMASK)
				? "visible"
				: "masked";
	type Policy = ReturnType<typeof textPolicy>;
	function needsSheet(node: Element, sheet: CSSStyleSheet) {
		if (
			!node.firstChild ||
			config.recordStyles === "live" ||
			observers.styles?.edited.has(node)
		) {
			return true;
		}
		const source = node.textContent ?? "";
		if (!observers.styles || source.includes("@")) {
			return CSS_IMPORT.test(source);
		}
		const count = sheet.cssRules.length;
		let start = -1;
		for (let i = 0; i < count; i++) {
			start = source.indexOf("{", start + 1);
			if (start < 0) {
				return true;
			}
		}
		return false;
	}
	function serializeText(
		node: Node,
		policy: Policy,
		parent = node.parentElement?.localName
	) {
		const value = node.nodeValue ?? "";
		if (config.recordInputs === false && parent === "textarea") {
			return "";
		}
		if (parent === "style") {
			if (CSS_IMPORT.test(value)) {
				const owner = node.parentElement;
				const win = owner?.ownerDocument.defaultView;
				if (!win || !isStyleElement(owner)) {
					return "";
				}
				let sheet = owner.sheet;
				if (
					!sheet &&
					!observers.styles &&
					"replaceSync" in win.CSSStyleSheet.prototype
				) {
					sheet = new win.CSSStyleSheet();
					sheet.replaceSync(value);
				}
				return (sheet && sheetText(sheet, config.maskPath)) ?? "";
			}
			return cleanStyleUrls(value, config.maskPath, node.baseURI);
		}
		return policy === "visible" ? value : maskText(value);
	}
	function serializeNode(
		node: Node,
		policy: Policy,
		inserted = false
	): SerializedNode | undefined {
		const type = node.nodeType;
		if (type === 3) {
			const parent = node.parentElement?.localName;
			const text: SerializedNode = {
				type: NODE_TEXT,
				textContent: serializeText(node, policy, parent),
				id: assignId(node),
			};
			if (parent === "style") {
				text.isStyle = true;
			}
			return text;
		}
		if (type === 10) {
			return {
				type: NODE_DOCUMENT_TYPE,
				name: node.nodeName,
				publicId: "",
				systemId: "",
				id: assignId(node),
			};
		}
		if (type === 9 && "compatMode" in node && "doctype" in node) {
			const id = assignId(node);
			const result: SerializedNode = {
				type: NODE_DOCUMENT,
				childNodes: serializeChildren(node.firstChild, policy),
				id,
			};
			if (node.compatMode === "BackCompat" && node.doctype) {
				result.compatMode = "BackCompat";
			} else if (node.compatMode === "CSS1Compat" && !node.doctype) {
				result.compatMode = "CSS1Compat";
			}
			return result;
		}
		if (!isElement(node)) {
			return;
		}
		const tagName = localName(node);
		if (
			tagName === "script" ||
			tagName === "noscript" ||
			tagName === "base" ||
			tagName === "meta" ||
			tagName === "template"
		) {
			return;
		}
		const id = assignId(node);
		const hasAttributes = elementMethods.hasAttributes.call(node);
		const attrs: Attributes = hasAttributes ? Object.create(null) : {};
		const result: SerializedNode = {
			type: NODE_ELEMENT,
			tagName,
			attributes: attrs,
			childNodes: [],
			id,
		};
		if (
			(hasAttributes || tagName === "iframe") &&
			elementMethods.matches.call(node, blocked)
		) {
			const rect =
				typeof node.getBoundingClientRect === "function"
					? node.getBoundingClientRect()
					: elementMethods.getBoundingClientRect.call(node);
			attrs.rr_width = `${rect.width}px`;
			attrs.rr_height = `${rect.height}px`;
			return result;
		}
		if (node.namespaceURI === "http://www.w3.org/2000/svg") {
			result.isSVG = true;
		} else if (
			tagName.includes("-") &&
			node.ownerDocument.defaultView?.customElements?.get(tagName)
		) {
			result.isCustom = true;
		}
		if (hasAttributes) {
			for (const name of elementMethods.getAttributeNames.call(node)) {
				attrs[name] = elementMethods.getAttribute.call(node, name);
			}
			if (attrs.value != null && privateDisplay(node)) {
				delete attrs.value;
			}
			if (tagName === "dialog" && attrs.open != null) {
				attrs.rr_open_mode = dialogMode(node);
			}
		}
		switch (tagName) {
			case "input":
			case "textarea":
			case "select":
				if (config.recordInputs === false) {
					delete attrs.value;
					delete attrs.checked;
				} else if (isTag(node, "input")) {
					attrs.value = node.value;
					if (node.checked) {
						attrs.checked = true;
					} else {
						delete attrs.checked;
					}
				} else if (isTag(node, "textarea")) {
					attrs.value = node.value;
				}
				break;
			case "video":
			case "audio":
				if (
					observers.interactions &&
					config.recordMedia !== false &&
					isTag(node, tagName)
				) {
					if (!node.paused) {
						attrs.rr_mediaState = "played";
					}
					if (node.currentTime) {
						attrs.rr_mediaCurrentTime = node.currentTime;
					}
					if (node.playbackRate !== 1) {
						attrs.rr_mediaPlaybackRate = node.playbackRate;
					}
					if (node.volume !== 1) {
						attrs.rr_mediaVolume = node.volume;
					}
				}
				break;
			case "link":
			case "style":
				if (
					(isTag(node, "link") || isStyleElement(node)) &&
					node.sheet &&
					(tagName === "link" || needsSheet(node, node.sheet))
				) {
					const css = sheetText(node.sheet, config.maskPath);
					if (css !== undefined) {
						attrs._cssText = css;
						if (tagName === "style") {
							observers.styles?.edited.add(node);
							return result;
						}
					}
				}
				break;
			case "iframe":
				if (frames && isTag(node, tagName)) {
					afterCapture.push(() => frames.watchFrame(node));
				}
		}
		if (inserted && layout && !document.hidden) {
			if (!pendingScrolls.size) {
				layout.observe(document.documentElement);
			}
			pendingScrolls.set(id, node);
		} else {
			const { x, y } = scrollPosition(node);
			if (x) {
				attrs.rr_scrollLeft = x;
			}
			if (y) {
				attrs.rr_scrollTop = y;
			}
		}
		const form = tagName === "form";
		const root = form ? null : node.shadowRoot;
		const first = form ? nodeProperty(node, "firstChild") : node.firstChild;
		if (!first && !root) {
			return result;
		}
		let childPolicy: Policy = policy;
		if (policy !== "private") {
			if (
				PRIVATE_TAGS.includes(tagName) ||
				(typeof attrs.class === "string" && MASK_CLASS.test(attrs.class)) ||
				(hasAttributes &&
					attrs.contenteditable != null &&
					elementMethods.matches.call(node, EDITABLE))
			) {
				childPolicy = "private";
			} else if (hasAttributes && attrs["data-replay-unmask"] != null) {
				childPolicy = "visible";
			}
		}
		serializeChildren(first, childPolicy, result.childNodes, inserted);
		if (root) {
			result.isShadowHost = true;
			if (roots.has(root)) {
				unwatch(root);
			}
			ids.set(root, id);
			serializeChildren(
				root.firstChild,
				childPolicy,
				result.childNodes,
				inserted,
				true
			);
			afterCapture.push(() => watch(root));
		}
		return result;
	}
	function serializeChildren(
		first: ChildNode | null,
		policy: Policy,
		output: SerializedNode[] = [],
		inserted = false,
		isShadow = false
	) {
		let child = first;
		while (child) {
			const snap = serializeNode(child, policy, inserted);
			if (snap) {
				if (isShadow) {
					snap.isShadow = true;
				}
				output.push(snap);
			}
			child =
				snap?.type === NODE_ELEMENT && snap.tagName === "form"
					? nodeProperty(child, "nextSibling")
					: child.nextSibling;
		}
		return output;
	}
	function flushAttachments() {
		while (afterCapture.length && !signal.aborted) {
			for (const attach of afterCapture.splice(0)) {
				attach();
			}
		}
	}
	function recordMutations(records: MutationRecord[], doc: Document) {
		if (signal.aborted || !active()) {
			return;
		}
		if (roots.size > 1 && records.some((record) => record.addedNodes.length)) {
			for (const [root, { observer }] of roots) {
				if (root === doc || root.ownerDocument === doc) {
					for (const record of observer.takeRecords()) {
						records.push(record);
					}
				}
			}
		}
		const data: MutationData = {
			source: SOURCE_MUTATION,
			adds: [],
			removes: [],
			texts: [],
			attributes: [],
		};
		const adds = new Set<Node>();
		const texts = new Map<Node, string | null>();
		const changed = new Map<Element, Record<string, string | null>>();
		const stylesheet = styles.get(doc);
		records.forEach((record) => {
			const { target, attributeName: name } = record;
			if (name && isElement(target)) {
				if (name === "data-replay-label") {
					roots.get(doc)?.interactions?.flushMotion?.();
				}
				if (
					ignoredAttribute(name) ||
					(name === "value" && privateDisplay(target)) ||
					(config.recordInputs === false &&
						(name === "value" || name === "checked") &&
						!isNumericDisplay(target.localName))
				) {
					return;
				}
				const key =
					name === "href" &&
					elementMethods.hasAttribute.call(target, "xlink:href")
						? "xlink:href"
						: name;
				const attrs = changed.get(target);
				if (!attrs) {
					changed.set(target, { [key]: record.oldValue });
				} else if (!Object.prototype.hasOwnProperty.call(attrs, key)) {
					Object.defineProperty(attrs, key, {
						value: record.oldValue,
						enumerable: true,
						configurable: true,
						writable: true,
					});
				}
			} else if (
				stylesheet?.syncText(
					record.type === "characterData" ? target.parentNode : target
				)
			) {
				return;
			} else if (record.type === "characterData") {
				if (!texts.has(target)) {
					texts.set(target, record.oldValue);
				}
			} else {
				const parentId = ids.get(target);
				for (const removed of record.removedNodes) {
					const id = ids.get(removed);
					if (id && parentId) {
						data.removes.push({
							id,
							parentId,
							...(isShadowRoot(target) ? { isShadow: true } : {}),
						});
						ids.delete(removed);
					}
				}
				for (const added of record.addedNodes) {
					adds.add(added);
				}
			}
		});
		if (data.removes.length) {
			prune();
		}
		function hasAddedAncestor(node: Node | null) {
			if (!adds.size) {
				return false;
			}
			for (let current = node; current; current = composedParent(current)) {
				if (adds.has(current)) {
					return true;
				}
			}
			return false;
		}
		let previousStyle: CSSStyleDeclaration | undefined;
		let visibleParent: Node | null = null;
		let attributeTargets: Map<number, Element> | undefined;
		let needsSnapshot = false;
		changed.forEach((attributes, target) => {
			const id = ids.get(target);
			if (!id || needsSnapshot) {
				return;
			}
			const added = hasAddedAncestor(target);
			let change: AttributeMutation | undefined;
			for (const key of Object.keys(attributes)) {
				const value = elementMethods.getAttribute.call(target, key);
				const old = attributes[key] ?? null;
				if (boundaryChanged(target, key, old, value) && target.isConnected) {
					needsSnapshot = true;
					return;
				}
				if (added || unchangedAttribute(key, old, value)) {
					Reflect.deleteProperty(attributes, key);
					continue;
				}
				if (!change) {
					const parent = composedParent(target);
					if (
						parent && parent === visibleParent
							? elementMethods.matches.call(target, blocked)
							: idFor(target) === undefined
					) {
						continue;
					}
					visibleParent = parent;
					change = { id, attributes };
					data.attributes.push(change);
				}
				if (!config.maskDisplayValues && (key === "href" || key === "value")) {
					(attributeTargets ??= new Map()).set(change.id, target);
				}
				if (key === "style" && value !== null && old !== null) {
					previousStyle ??= doc.createElement("div").style;
					change.attributes.style = styleChange(target, old, previousStyle);
				} else {
					change.attributes[key] = value;
					if (
						key === "open" &&
						value !== null &&
						target.localName === "dialog"
					) {
						change.attributes.rr_open_mode = dialogMode(target);
					}
				}
			}
		});
		if (needsSnapshot) {
			refresh();
			return;
		}
		const inserted = new Set<Node>();
		function recordInsertion(node: Node) {
			const parent = nodeProperty(node, "parentNode");
			if (!parent || inserted.has(node) || hasAddedAncestor(parent)) {
				return;
			}
			const parentId = idFor(parent);
			if (!parentId || parentId < 0) {
				return;
			}
			const policy = textPolicy(parent);
			const run: Node[] = [];
			let anchor: Node | null = node;
			while (
				anchor &&
				((adds.has(anchor) && !inserted.has(anchor)) || !ids.has(anchor))
			) {
				if (adds.has(anchor)) {
					run.push(anchor);
				}
				anchor = nodeProperty(anchor, "nextSibling");
			}
			let next = anchor ? (ids.get(anchor) ?? null) : null;
			for (const item of run.reverse()) {
				inserted.add(item);
				const snapshot = serializeNode(item, policy, true);
				if (!snapshot) {
					continue;
				}
				if (isShadowRoot(parent)) {
					snapshot.isShadow = true;
				}
				data.adds.push({ parentId, nextId: next, node: snapshot });
				next = snapshot.id;
			}
		}
		for (const item of adds) {
			recordInsertion(item);
		}
		texts.forEach((old, node) => {
			const id = idFor(node);
			if (!id || id < 0 || hasAddedAncestor(node)) {
				return;
			}
			const policy = textPolicy(node);
			const parent = node.parentElement?.localName;
			const value = serializeText(node, policy, parent);
			if (
				parent !== "style" &&
				old?.length === value.length &&
				(policy === "visible" ? old : maskText(old)) === value
			) {
				return;
			}
			data.texts.push({ id, value });
		});
		if (
			data.adds.length ||
			data.removes.length ||
			data.texts.length ||
			data.attributes.length
		) {
			emit(incrementalEvent(data), doc.baseURI, attributeTargets);
		}
		flushAttachments();
	}

	const styles = new WeakMap<Document, DocumentStyles>();
	function unwatch(root: Root) {
		styles.get(isShadowRoot(root) ? root.ownerDocument : root)?.forget(root);
		roots.get(root)?.controller.abort();
		roots.delete(root);
	}
	function prune() {
		frames?.prune();
		for (const root of roots.keys()) {
			if (idFor(root) === undefined) {
				unwatch(root);
			}
		}
	}
	function flushTarget(node: Node, doc: Document) {
		let scope: Root = doc;
		if (roots.size > 1) {
			const root = Node.prototype.getRootNode.call(node);
			if (isShadowRoot(root)) {
				flushTarget(root.host, doc);
				scope = root;
			}
		}
		const records = roots.get(scope)?.observer.takeRecords();
		if (records?.length) {
			recordMutations(records, doc);
		}
	}
	function watch(root: Root) {
		if (roots.has(root) || signal.aborted) {
			return;
		}
		const controller = new AbortController();

		const local = controller.signal;
		const doc = isShadowRoot(root) ? root.ownerDocument : root;
		const observer = new MutationObserver((records) => {
			try {
				recordMutations(records, doc);
			} catch (error) {
				fail(error);
			}
		});
		observer.observe(root, {
			subtree: true,
			childList: true,
			attributes: true,
			attributeOldValue: true,
			characterDataOldValue: true,
		});
		local.addEventListener("abort", () => observer.disconnect(), {
			once: true,
		});
		const watched: WatchedRoot = { controller, observer };
		roots.set(root, watched);
		let replacement: Observers["current"];
		watched.interactions = observers.interactions?.(
			root,
			(node, flushChanges) => {
				if (local.aborted || (config.active && !active())) {
					return;
				}
				if (flushChanges && node.isConnected) {
					try {
						flushTarget(node, nodeProperty(node, "ownerDocument") ?? doc);
						if (signal.aborted) {
							replacement = observers.current;
							return replacement?.idFor(node);
						}
					} catch (error) {
						fail(error);
						return;
					}
				}
				return local.aborted ? undefined : idFor(node);
			},
			(event) => {
				if (!local.aborted) {
					emit(event);
				} else {
					replacement?.emit(event);
				}
			},
			local,
			config
		);
		if (local.aborted) {
			return;
		}
		const win = doc.defaultView;
		if (!isShadowRoot(root) && win) {
			if (observers.styles) {
				styles.set(
					doc,
					observers.styles.observe(doc, idFor, emit, nextId, local)
				);
			}
			observeMethod(
				win.Element.prototype,
				"attachShadow",
				(host, result) => {
					if (
						host instanceof win.Element &&
						result instanceof win.ShadowRoot &&
						result.mode === "open"
					) {
						const id = idFor(host);
						if (id && id > 0) {
							ids.set(result, id);
							watch(result);
						}
					}
				},
				local
			);
			frames?.observe(win, local);
		}
		styles.get(doc)?.watch(root, local);
	}
	observers.current = { idFor, emit };
	signal.addEventListener(
		"abort",
		() => {
			observers.current = undefined;
			layout?.disconnect();
			pendingScrolls.clear();
			for (const { controller } of roots.values()) {
				controller.abort();
			}
			roots.clear();
		},
		{ once: true }
	);
	const node = serializeNode(document, textPolicy(document));
	if (!node || signal.aborted) {
		return;
	}
	const timestamp = Date.now();
	emit({
		type: EVENT_META,
		timestamp,
		data: { href: location.href, width: innerWidth, height: innerHeight },
	});
	const snapshot: ReplayEvent = {
		type: EVENT_FULL_SNAPSHOT,
		timestamp,
		data: { node, initialOffset: { top: scrollY, left: scrollX } },
	};
	emit(snapshot, document.baseURI);
	watch(document);
	flushAttachments();
	return (replacing = false) => {
		for (const [root, { observer, interactions }] of roots) {
			if (!replacing) {
				const records = observer.takeRecords();
				if (records.length) {
					recordMutations(
						records,
						isShadowRoot(root) ? root.ownerDocument : root
					);
				}
			}
			interactions?.drain();
		}
		if (replacing) {
			return;
		}
		flushScrolls();
		for (const root of roots.keys()) {
			if (!isShadowRoot(root)) {
				styles.get(root)?.flush();
			}
		}
	};
}
