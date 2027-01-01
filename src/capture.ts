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
	inEditable,
	BLOCKED,
	EDITABLE,
	BLOCK_CLASS,
	MASK_CLASS,
	composedParent,
	observeMethod,
	onAbort,
	recordingGuard,
	sameOriginDocument,
} from "./observers";
import {
	EVENT_FULL_SNAPSHOT,
	EVENT_INCREMENTAL_SNAPSHOT,
	EVENT_META,
	MOUSE_CLICK,
	NODE_DOCUMENT,
	NODE_DOCUMENT_TYPE,
	NODE_ELEMENT,
	NODE_TEXT,
	SOURCE_ADOPTED_STYLE_SHEET,
	SOURCE_MOUSE_INTERACTION,
	SOURCE_MUTATION,
	SOURCE_SCROLL,
	SOURCE_STYLE_SHEET_RULE,
} from "./codes";
import type { Recorder } from "./dom";
import type {
	IncrementalData,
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
	canHideAttribute,
	cleanRecorderEvent,
	cleanReplayUrl,
	cleanStyleUrls,
	createRepeatFinder,
	hidesScroll,
	hiddenAttribute,
	ignoredAttribute,
	isNumericDisplay,
	isTypedField,
	maskEditable,
	maskField,
	maskText,
	unchangedAttribute,
	type MaskPath,
} from "./privacy";
import { createStyledValues } from "./selectors";
import type { DocumentStyles, styleObserver } from "./styles";

type Root = Document | ShadowRoot;
type NodeIds = WeakMap<Node, number>;

interface WatchedRoot {
	controller: AbortController;
	observer: MutationObserver;
	interactions?: ReturnType<typeof observeInteractions>;
}

const ATTRIBUTE_PROTOTYPE: object = Object.freeze(Object.create(null));
const PRIVATE_TAGS = ["textarea", "title"];
const PRIVATE = `${PRIVATE_TAGS.join(",")},${EDITABLE},.rr-mask`;
const UNMASK = "[data-replay-unmask]";

function protectedBy(node: Node, selector: string): boolean {
	if (!nodeProperty(node, "isConnected") || hasAncestor(node, selector)) {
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

const PROMPT_ATTRIBUTES = new Set([
	"aria-hidden",
	"aria-invalid",
	"checked",
	"contenteditable",
	"hidden",
	"open",
	"popover",
	"role",
	"type",
	"value",
]);

function mayWait(target: Element, name: string, old: string | null) {
	return !(
		PROMPT_ATTRIBUTES.has(name) ||
		name.startsWith("data-replay-") ||
		(name === "class" &&
			boundaryChanged(
				target,
				name,
				old,
				Element.prototype.getAttribute.call(target, name)
			))
	);
}

function matchesState(node: Element, state: string) {
	return (
		CSS.supports(`selector(${state})`) &&
		Element.prototype.matches.call(node, state)
	);
}

function dialogMode(node: Element) {
	return matchesState(node, ":modal") ? "modal" : "non-modal";
}

function styleChange(
	target: Element,
	previous: string,
	before: CSSStyleDeclaration
): StyleChange | undefined {
	const after = inlineStyle(target);
	if (!after) {
		return;
	}
	before.cssText = previous;
	const changes: StyleChange = {};
	for (const name of before) {
		if (!after.getPropertyValue(name)) {
			changes[name] = false;
		}
	}
	for (const name of after) {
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

function isColorScheme(node: Element) {
	return Element.prototype.matches.call(node, 'meta[name="color-scheme" i]');
}

/** What a stylesheet can ask about the visitor's device and wishes, and the player's device would answer differently. */
const VISITOR_MEDIA = [
	"(prefers-color-scheme:dark)",
	"(prefers-color-scheme:light)",
	"(prefers-reduced-motion:reduce)",
	"(hover:hover)",
	"(any-hover:hover)",
	"(pointer:fine)",
	"(pointer:coarse)",
	"(any-pointer:fine)",
	"(any-pointer:coarse)",
];

/** Keeps the empty box of a blocked element where the element was, so the page around it doesn't move. */
function placeholderStyle(node: Element) {
	const style = node.ownerDocument.defaultView?.getComputedStyle(node);
	if (!style || style.display === "none") {
		return;
	}
	const rules = ["box-sizing:border-box"];
	if (style.display.startsWith("inline")) {
		// An empty box has no text line of its own to sit on.
		const align = style.display === "inline" ? "top" : "middle";
		rules.push(
			`display:inline-block;vertical-align:${style.verticalAlign === "baseline" ? align : style.verticalAlign}`
		);
	}
	for (const name of ["float", "margin", "position", "inset", "grid-area"]) {
		const value = style.getPropertyValue(name);
		if (value && !/^(?:0px|auto|none|static)$/.test(value)) {
			rules.push(`${name}:${value}`);
		}
	}
	return rules.length > 1 ? rules.join(";") : undefined;
}

const CSS_IMPORT = /@(?:import\b|[a-z]*\\)/i;

export function isStyleElement(
	target: EventTarget | null
): target is HTMLStyleElement | SVGStyleElement {
	return isElement(target) && target.localName === "style" && "sheet" in target;
}

export function isImportRule(rule: CSSRule | undefined): rule is CSSImportRule {
	return !!rule && "styleSheet" in rule;
}

function isImportText(css: string) {
	return css.startsWith("@import");
}

function importedRules(
	rule: CSSImportRule,
	maskPath?: MaskPath,
	base?: string
) {
	const { styleSheet, media, supportsText, layerName } = rule;
	const inner = styleSheet && rules(styleSheet, maskPath);
	const query = cleanStyleUrls(media.mediaText || "all", maskPath, base);
	if (styleSheet && !inner) {
		// Another site's stylesheet can't be read, so the player may load it itself.
		const layer = layerName == null ? "" : ` layer(${layerName})`;
		const supports = supportsText ? ` supports(${supportsText})` : "";
		return [
			cleanStyleUrls(
				`@import url(${JSON.stringify(rule.href)})${layer.replace("()", "")}${supports} ${query};`,
				maskPath,
				base
			),
		];
	}
	const plain = query === "all" && !supportsText && layerName == null;
	// Browsers ignore an import inside a block.
	const kept = plain ? (inner?.filter(isImportText) ?? []) : [];
	const rest = inner?.filter((text) => !kept.includes(text)) ?? [];
	let css = `@media ${query}{${rest.join("\n")}}`;
	if (supportsText) {
		const condition = cleanStyleUrls(supportsText, maskPath, base);
		css = `@supports (${condition}){${css}}`;
	}
	if (layerName != null) {
		css = `@layer ${layerName}{${css}}`;
	}
	return [...kept, css];
}

export function rules(
	sheet: CSSStyleSheet,
	maskPath?: MaskPath
): string[] | undefined {
	try {
		const base = sheet.href ?? sheet.ownerNode?.baseURI;
		const imports: string[] = [];
		const others: string[] = [];
		for (const item of sheet.cssRules) {
			const texts = isImportRule(item)
				? importedRules(item, maskPath, base)
				: [cleanStyleUrls(item.cssText, maskPath, base)];
			for (const css of texts) {
				// Browsers ignore an import that comes after other rules, unless those only name layers.
				const leads =
					isImportText(css) || (!others.length && /^@layer [^{]*;$/.test(css));
				(leads ? imports : others).push(css);
			}
		}
		return [...imports, ...others];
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
	let drain: ReturnType<typeof observeDocument>;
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
	function snapshot(required = false) {
		if (!active()) {
			return;
		}
		try {
			if (config.beforeSnapshot?.() === false || stopped) {
				if (required === true && !stopped) {
					disconnect();
					config.onError?.(new Error("Required privacy snapshot declined"));
				}
				return;
			}
			drain?.(required === true ? "privacy" : "snapshot");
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
		onAbort(signal, disconnect);
		snapshot();
	}
	return {
		stop,
		snapshot,
		flushAttributes(all = true) {
			try {
				drain?.(all ? "attributes" : "due attributes");
			} catch (error) {
				fail(error);
			}
		},
	};
}

function observeDocument(
	config: RecordOptions,
	observers: Observers,
	signal: AbortSignal,
	active: () => boolean,
	refresh: (required?: boolean) => void,
	fail: (error: unknown) => void
):
	| ((mode?: "snapshot" | "privacy" | "attributes" | "due attributes") => void)
	| undefined {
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
	let startup: ReplayEvent[] | undefined = [];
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
		if (event.type === EVENT_INCREMENTAL_SNAPSHOT) {
			learnStyles(event.data);
		}
		try {
			const clean = cleanRecorderEvent(event, {
				styled,
				base,
				attributeTargets,
				maskDisplayValues: config.maskDisplayValues,
				maskPath: config.maskPath,
			});
			if (clean && !signal.aborted) {
				if (startup) {
					startup.push(clean);
				} else {
					config.emit(clean);
				}
			}
			revealStyled();
		} catch (error) {
			fail(error);
		}
	};
	const styled = createStyledValues(canHideAttribute);
	const sentImages = new WeakMap<Element, string>();
	let lastId = 0;
	const nextId = () => ++lastId;
	const documents = new WeakMap<Node, NodeIds>();
	function captureDocument(doc: Document) {
		const ids: NodeIds = new WeakMap();
		documents.set(doc, ids);
		return serializeNode(doc, textPolicy(doc), ids);
	}
	function idsFor(node: Node) {
		return documents.get(nodeProperty(node, "ownerDocument") ?? node);
	}
	function assignId(node: Node, ids: NodeIds) {
		const id = nextId();
		ids.set(node, id);
		return id;
	}
	const elementMethods = Element.prototype;
	const typedTexts = createRepeatFinder();
	const sentValues = new WeakMap<Element, string>();
	/** What each attribute that waits last looked like in the recording. */
	const deferred = new Map<Element, Record<string, string | null>>();

	const roots = new Map<Root, WatchedRoot>();
	function forDocument(doc: Document, visit: (state: WatchedRoot) => void) {
		for (const [root, state] of roots) {
			if (root === doc || root.ownerDocument === doc) {
				visit(state);
			}
		}
	}
	const afterCapture: (() => void)[] = [];
	const blocked = config.recordIframes ? BLOCKED : `${BLOCKED},iframe`;
	const idFor = (node: Node): number | undefined => {
		if (protectedBy(node, blocked)) {
			return;
		}
		const ids = idsFor(node);
		return ids && (ids.get(node) ?? -1);
	};
	function learnStyles(data: IncrementalData) {
		if (data.source === SOURCE_STYLE_SHEET_RULE) {
			styled.learn(data.replaceSync ?? data.replace ?? "");
			data.adds?.forEach(({ rule }) => styled.learn(rule));
		} else if (data.source === SOURCE_ADOPTED_STYLE_SHEET) {
			for (const { rules: added } of data.styles ?? []) {
				added.forEach(({ rule }) => styled.learn(rule));
			}
		}
	}
	/** A stylesheet that arrives later can name values already written as hidden. */
	function revealStyled() {
		const selector = styled.takeNew();
		if (!selector) {
			return;
		}
		const attributes: AttributeMutation[] = [];
		const targets = new Map<number, Element>();
		for (const root of roots.keys()) {
			for (const element of root.querySelectorAll(selector)) {
				const id = idFor(element);
				if (!id || id < 0) {
					continue;
				}
				const tag = localName(element);
				const shown: Record<string, string> = {};
				const waiting = deferred.get(element);
				for (const key of elementMethods.getAttributeNames.call(element)) {
					const value =
						(waiting && key in waiting
							? waiting[key]
							: elementMethods.getAttribute.call(element, key)) ?? "";
					const written = hiddenAttribute(key, value, tag);
					if (
						written !== undefined &&
						written !== hiddenAttribute(key, value, tag, styled)
					) {
						shown[key] = value;
					}
				}
				if (Object.keys(shown).length) {
					attributes.push({ id, attributes: shown });
					targets.set(id, element);
				}
			}
		}
		if (attributes.length) {
			emit(
				incrementalEvent({
					source: SOURCE_MUTATION,
					adds: [],
					removes: [],
					texts: [],
					attributes,
				}),
				undefined,
				targets
			);
		}
	}
	/** The picture the browser chose, which `srcset`, `sizes` and `<source>` decide together. */
	function chosenImage(image: HTMLImageElement) {
		const chosen =
			image.srcset || isTag(image.parentNode, "picture")
				? image.currentSrc
				: "";
		return cleanReplayUrl(chosen, config.maskPath, image.baseURI);
	}
	function flushScrolls() {
		layout?.disconnect();
		initialScrolls.clear();
		pendingScrolls.forEach((node, id) => {
			if (
				!nodeProperty(node, "isConnected") ||
				idsFor(node)?.get(node) !== id
			) {
				return;
			}
			const { x, y } = scrollPosition(node);
			if ((x || y) && idFor(node) === id && !hidesScroll(node)) {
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
				capture: captureDocument,
				isPrivate: (frame) => protectedBy(frame, PRIVATE),
				messages: config.frameMessages,
			})
		: undefined;
	const textPolicy = (node: Node) =>
		inEditable(node)
			? "typed"
			: protectedBy(node, PRIVATE)
				? "private"
				: config.maskText === false || hasAncestor(node, UNMASK)
					? "visible"
					: "masked";
	type Policy = ReturnType<typeof textPolicy>;
	const inlineStyles = observers.styles?.edited ?? new WeakSet<Node>();
	function wholeStyle(node: Element) {
		return (
			!!node.firstChild?.nextSibling ||
			inlineStyles.has(node) ||
			CSS_IMPORT.test(node.textContent ?? "")
		);
	}
	function needsSheet(node: HTMLStyleElement | SVGStyleElement) {
		if (wholeStyle(node)) {
			return true;
		}
		const sheet = node.sheet;
		if (!sheet) {
			return false;
		}
		if (!node.firstChild || config.recordStyles === "live") {
			return true;
		}
		const source = node.textContent ?? "";
		if (!observers.styles || source.includes("@")) {
			return false;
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
	function styleContent(node: HTMLStyleElement | SVGStyleElement) {
		const css = styleSource(node);
		styled.learn(css);
		return css;
	}
	function styleSource(node: HTMLStyleElement | SVGStyleElement) {
		if (node.sheet) {
			return sheetText(node.sheet, config.maskPath) ?? "";
		}
		const source = node.textContent ?? "";
		if (!CSS_IMPORT.test(source)) {
			return cleanStyleUrls(source, config.maskPath, node.baseURI);
		}
		const win = node.ownerDocument.defaultView;
		if (!win || !("replaceSync" in win.CSSStyleSheet.prototype)) {
			return "";
		}
		const sheet = new win.CSSStyleSheet();
		sheet.replaceSync(source);
		return sheetText(sheet, config.maskPath) ?? "";
	}
	function maskAs(policy: Policy, value: string) {
		if (policy === "typed") {
			return maskEditable(value);
		}
		return policy === "visible" ? value : maskText(value);
	}
	function serializeText(
		node: Node,
		policy: Policy,
		parent: string | undefined
	) {
		const value = node.nodeValue ?? "";
		if (parent === "style") {
			if (CSS_IMPORT.test(value)) {
				return "";
			}
			styled.learn(value);
			return cleanStyleUrls(value, config.maskPath, node.baseURI);
		}
		return maskAs(policy, value);
	}
	function textNode(
		node: Node,
		policy: Policy,
		ids: NodeIds,
		parent: string | undefined
	): SerializedNode {
		const text: SerializedNode = {
			type: NODE_TEXT,
			textContent: serializeText(node, policy, parent),
			id: assignId(node, ids),
		};
		if (parent === "style") {
			text.isStyle = true;
		}
		return text;
	}
	function serializeNode(
		node: Node,
		policy: Policy,
		ids: NodeIds,
		inserted = false
	): SerializedNode | undefined {
		const type = node.nodeType;
		if (type === 3) {
			return textNode(node, policy, ids, node.parentElement?.localName);
		}
		if (type === 1) {
			// It is written as it looks now, so an older look must not be compared with it later.
			deferred.delete(node as Element);
		}
		if (type === 10) {
			return {
				type: NODE_DOCUMENT_TYPE,
				name: node.nodeName,
				publicId: "",
				systemId: "",
				id: assignId(node, ids),
			};
		}
		if (type === 9 && "compatMode" in node && "doctype" in node) {
			const id = assignId(node, ids);
			const result: SerializedNode = {
				type: NODE_DOCUMENT,
				childNodes: serializeChildren(node.firstChild, policy, ids),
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
			(tagName === "meta" && !isColorScheme(node)) ||
			tagName === "template"
		) {
			return;
		}
		const id = assignId(node, ids);
		const typedField = isTypedField(node);
		const hasAttributes = elementMethods.hasAttributes.call(node);
		const attrs: Attributes = Object.create(ATTRIBUTE_PROTOTYPE);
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
			const rect = elementMethods.getBoundingClientRect.call(node);
			attrs.rr_width = `${rect.width}px`;
			attrs.rr_height = `${rect.height}px`;
			const place = placeholderStyle(node);
			if (place) {
				attrs.style = place;
			}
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
				if (!(typedField && name === "value")) {
					attrs[name] = elementMethods.getAttribute.call(node, name);
				}
			}
			if (attrs.value != null && privateDisplay(node)) {
				delete attrs.value;
			}
			if (tagName === "dialog" && attrs.open != null) {
				attrs.rr_open_mode = dialogMode(node);
			} else if (attrs.popover != null && matchesState(node, ":popover-open")) {
				attrs.rr_open_mode = "popover";
			}
		}
		if (node === document.documentElement) {
			attrs.rr_media = VISITOR_MEDIA.filter(
				(query) => matchMedia(query).matches
			).join(" ");
		}
		switch (tagName) {
			case "input":
			case "textarea":
			case "select":
				if (config.recordInputs === false) {
					delete attrs.value;
					delete attrs.checked;
					break;
				}
				if (typedField) {
					attrs.value = maskField(node);
					sentValues.set(node, attrs.value);
				}
				if (isTag(node, "input")) {
					if (node.checked) {
						attrs.checked = true;
					} else {
						delete attrs.checked;
					}
				}
				break;
			case "img":
				if (isTag(node, "img")) {
					const chosen = chosenImage(node);
					if (chosen) {
						attrs.src = chosen;
					}
					sentImages.set(node, String(attrs.src ?? ""));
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
				if (isTag(node, "link") && node.sheet) {
					const css = sheetText(node.sheet, config.maskPath);
					if (css !== undefined) {
						styled.learn(css);
						attrs._cssText = css;
					}
				}
				break;
			case "style":
				if (isStyleElement(node) && needsSheet(node)) {
					attrs._cssText = styleContent(node);
					inlineStyles.add(node);
					return result;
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
			if ((x || y) && !hidesScroll(node)) {
				if (x) {
					attrs.rr_scrollLeft = x;
				}
				if (y) {
					attrs.rr_scrollTop = y;
				}
			}
		}
		// Its value shows instead, and frameworks rewrite the text inside on every key.
		if (tagName === "textarea") {
			return result;
		}
		const form = tagName === "form";
		const root = form ? null : node.shadowRoot;
		const first = form ? nodeProperty(node, "firstChild") : node.firstChild;
		if (!first && !root) {
			return result;
		}
		let childPolicy: Policy = policy;
		if (
			hasAttributes &&
			attrs.contenteditable != null &&
			elementMethods.matches.call(node, EDITABLE)
		) {
			childPolicy = "typed";
		} else if (policy !== "private" && policy !== "typed") {
			if (
				PRIVATE_TAGS.includes(tagName) ||
				(typeof attrs.class === "string" && MASK_CLASS.test(attrs.class))
			) {
				childPolicy = "private";
			} else if (hasAttributes && attrs["data-replay-unmask"] != null) {
				childPolicy = "visible";
			}
		}
		if (first?.nodeType === 3 && !first.nextSibling) {
			result.childNodes = [textNode(first, childPolicy, ids, tagName)];
		} else {
			serializeChildren(first, childPolicy, ids, result.childNodes, inserted);
		}
		if (root) {
			result.isShadowHost = true;
			if (roots.has(root)) {
				unwatch(root);
			}
			ids.set(root, id);
			serializeChildren(
				root.firstChild,
				childPolicy,
				ids,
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
		ids: NodeIds,
		output: SerializedNode[] = [],
		inserted = false,
		isShadow = false
	) {
		let child = first;
		while (child) {
			const snap = serializeNode(child, policy, ids, inserted);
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
	function recordMutations(
		records: MutationRecord[],
		doc: Document,
		replacing = false,
		release?: "all" | "due"
	) {
		const ids = documents.get(doc);
		if (!ids || signal.aborted || !active()) {
			return;
		}
		if (roots.size > 1 && records.some((record) => record.addedNodes.length)) {
			forDocument(doc, ({ observer }) => {
				for (const record of observer.takeRecords()) {
					records.push(record);
				}
			});
		}
		const data: MutationData = {
			source: SOURCE_MUTATION,
			adds: [],
			removes: [],
			texts: [],
			attributes: [],
		};
		const adds = new Map<Node, MutationRecord>();
		const removals: MutationRecord[] = [];
		const texts = new Map<Node, string | null>();
		const changed = new Map<Element, Record<string, string | null>>();
		const stylesheet = styles.get(doc);
		let styleEdits: Set<HTMLStyleElement | SVGStyleElement> | undefined;
		function captureStyle(owner: Node | null) {
			if (!isStyleElement(owner) || !wholeStyle(owner)) {
				return false;
			}
			if (stylesheet && owner.sheet) {
				stylesheet.queueSheetChange(owner.sheet);
			} else {
				(styleEdits ??= new Set()).add(owner);
			}
			return true;
		}
		let relabeled: Set<Node> | undefined;
		records.forEach((record) => {
			const { target, attributeName: name } = record;
			if (frames && idsFor(target) !== ids) {
				return;
			}
			if (name && isElement(target)) {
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
					record.attributeNamespace === "http://www.w3.org/1999/xlink"
						? "xlink:href"
						: name;
				const attrs: Record<string, string | null> =
					changed.get(target) ?? Object.create(ATTRIBUTE_PROTOTYPE);
				if (!(key in attrs)) {
					attrs[key] =
						key === "value" && isTypedField(target)
							? (sentValues.get(target) ?? null)
							: record.oldValue;
					changed.set(target, attrs);
				}
			} else if (
				captureStyle(
					record.type === "characterData" ? target.parentNode : target
				)
			) {
				return;
			} else if (record.type === "characterData") {
				if (isTag(target.parentNode, "textarea")) {
					return;
				}
				if (!texts.has(target)) {
					texts.set(target, record.oldValue);
				}
			} else if (!isTag(target, "textarea")) {
				if (record.removedNodes.length) {
					removals.push(record);
				}
				for (const added of record.addedNodes) {
					adds.set(added, record);
				}
			}
		});
		if (release) {
			for (const [target, attributes] of deferred) {
				if (idsFor(target) === ids) {
					deferred.delete(target);
					changed.set(target, attributes);
				}
			}
		}
		function deferChanges(
			target: Element,
			id: number,
			attributes: Record<string, string | null>
		) {
			const waiting = deferred.get(target);
			const names = Object.keys(attributes).filter((name) =>
				mayWait(target, name, attributes[name] ?? null)
			);
			if (
				names.length > 0 &&
				release !== "all" &&
				config.deferAttributes?.(id)
			) {
				const kept: Record<string, string | null> =
					waiting ?? Object.create(ATTRIBUTE_PROTOTYPE);
				for (const name of names) {
					if (!(name in kept)) {
						kept[name] = attributes[name] ?? null;
					}
					Reflect.deleteProperty(attributes, name);
				}
				deferred.set(target, kept);
			} else if (waiting && names.length > 0) {
				Object.assign(attributes, waiting);
				deferred.delete(target);
			}
		}
		function inChangedSubtree(node: Node | null, labels?: Set<Node>) {
			if (!adds.size && !labels) {
				return false;
			}
			for (let current = node; current; current = composedParent(current)) {
				if (adds.has(current) || labels?.has(current)) {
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
			if (config.deferAttributes) {
				deferChanges(target, id, attributes);
			}
			const added = inChangedSubtree(target);
			const tag = localName(target);
			let patch: AttributeMutation["attributes"] | undefined;
			for (const key of Object.keys(attributes)) {
				const typedValue = key === "value" && isTypedField(target);
				const value = typedValue
					? maskField(target)
					: elementMethods.getAttribute.call(target, key);
				const old = attributes[key] ?? null;
				if (
					boundaryChanged(target, key, old, value) &&
					nodeProperty(target, "isConnected")
				) {
					needsSnapshot = true;
					return;
				}
				if (added || unchangedAttribute(key, old, value, tag, styled)) {
					Reflect.deleteProperty(attributes, key);
					continue;
				}
				if (!patch) {
					const parent = composedParent(target);
					if (
						parent && parent === visibleParent
							? elementMethods.matches.call(target, blocked)
							: idFor(target) === undefined
					) {
						continue;
					}
					visibleParent = parent;
					patch = attributes;
					data.attributes.push({ id, attributes });
				}
				if (typedValue) {
					sentValues.set(target, value ?? "");
				}
				if (key === "src" && tag === "img") {
					sentImages.set(target, value ?? "");
				}
				if (key === "data-replay-label") {
					(relabeled ??= new Set()).add(target);
				}
				if (
					tag.includes("-") ||
					tag === "meta" ||
					(!config.maskDisplayValues && (key === "href" || key === "value"))
				) {
					(attributeTargets ??= new Map()).set(id, target);
				}
				if (key === "style" && value !== null && old !== null) {
					previousStyle ??= doc.createElement("div").style;
					patch.style = styleChange(target, old, previousStyle) ?? value;
				} else {
					patch[key] = value;
					if (
						key === "open" &&
						value !== null &&
						target.localName === "dialog"
					) {
						patch.rr_open_mode = dialogMode(target);
					}
				}
			}
		});
		if (needsSnapshot) {
			if (!replacing) {
				refresh(true);
			}
			return;
		}
		if (relabeled || removals.length) {
			const affected = (node: Node) =>
				!nodeProperty(node, "isConnected") ||
				(frames && idsFor(node) !== ids) ||
				inChangedSubtree(node, relabeled);
			forDocument(doc, ({ interactions }) => {
				interactions?.flushMotion(affected);
				interactions?.inputs?.commitMoved(affected);
			});
		}
		for (const record of removals) {
			const { target, removedNodes, addedNodes } = record;
			const parentId = ids.get(target);
			if (!parentId) {
				continue;
			}
			const replacement =
				removedNodes.length === 1 && addedNodes.length === 1
					? addedNodes[0]
					: undefined;
			for (const removed of removedNodes) {
				const id = ids.get(removed);
				if (!id) {
					continue;
				}
				ids.delete(removed);
				if (
					removed.nodeType === 3 &&
					replacement?.nodeType === 3 &&
					adds.get(replacement) === record &&
					!removed.parentNode &&
					removed.ownerDocument === doc &&
					!adds.has(removed) &&
					!ids.has(replacement) &&
					replacement.parentNode === target &&
					replacement.parentElement?.localName !== "style"
				) {
					adds.delete(replacement);
					ids.set(replacement, id);
					typedTexts.replace(removed, replacement);
					texts.set(replacement, texts.get(removed) ?? removed.nodeValue);
					texts.delete(removed);
					continue;
				}
				data.removes.push({
					id,
					parentId,
					...(isShadowRoot(target) ? { isShadow: true } : {}),
				});
			}
		}
		if (data.removes.length) {
			for (const target of deferred.keys()) {
				if (!nodeProperty(target, "isConnected")) {
					deferred.delete(target);
				}
			}
			prune();
		}
		const inserted = new Set<Node>();
		const recordInsertion = (node: Node) => {
			const parent = nodeProperty(node, "parentNode");
			if (
				!parent ||
				inserted.has(node) ||
				inChangedSubtree(parent) ||
				(frames && idsFor(node) !== ids)
			) {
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
				const snapshot = serializeNode(item, policy, ids, true);
				if (!snapshot) {
					continue;
				}
				if (isShadowRoot(parent)) {
					snapshot.isShadow = true;
				}
				data.adds.push({ parentId, nextId: next, node: snapshot });
				next = snapshot.id;
			}
		};
		for (const item of adds.keys()) {
			recordInsertion(item);
		}
		styleEdits?.forEach((owner) => {
			const id = idFor(owner);
			if (id !== undefined && id > 0 && !inChangedSubtree(owner)) {
				inlineStyles.add(owner);
				data.attributes.push({
					id,
					attributes: { _cssText: styleContent(owner) },
				});
			}
		});
		texts.forEach((old, node) => {
			const id = idFor(node);
			if (!id || id < 0 || inChangedSubtree(node)) {
				return;
			}
			const policy = textPolicy(node);
			const parent = node.parentElement?.localName;
			const value = serializeText(node, policy, parent);
			if (parent !== "style") {
				if (policy === "typed") {
					if (typedTexts.repeats(node, value)) {
						return;
					}
				} else if (
					old?.length === value.length &&
					maskAs(policy, old) === value
				) {
					return;
				}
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
		const watched = roots.get(root);
		watched?.interactions?.drain();
		watched?.controller.abort();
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
		const ids = idsFor(root);
		if (!ids || roots.has(root) || signal.aborted) {
			return;
		}
		const doc = isShadowRoot(root) ? root.ownerDocument : root;
		const embedding: Element[] = [];
		for (let owner = doc; owner !== document;) {
			const frame = owner.defaultView?.frameElement;
			if (!frame) {
				return;
			}
			embedding.push(frame);
			owner = frame.ownerDocument;
		}
		const controller = new AbortController();
		const local = controller.signal;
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
		onAbort(local, () => observer.disconnect());
		root.addEventListener(
			"load",
			({ target }) => {
				if (!isTag(target, "img")) {
					return;
				}
				const chosen = chosenImage(target);
				const id = idFor(target);
				if (!chosen || !id || id < 0) {
					return;
				}
				const sent = sentImages.get(target) ?? "";
				if (cleanReplayUrl(sent, config.maskPath, doc.baseURI) === chosen) {
					return;
				}
				sentImages.set(target, chosen);
				emit(
					incrementalEvent({
						source: SOURCE_MUTATION,
						adds: [],
						removes: [],
						texts: [],
						attributes: [{ id, attributes: { src: chosen } }],
					})
				);
			},
			{ capture: true, signal: local }
		);
		root.addEventListener(
			"toggle",
			({ target }) => {
				if (
					!isElement(target) ||
					!elementMethods.hasAttribute.call(target, "popover")
				) {
					return;
				}
				const id = idFor(target);
				if (id && id > 0) {
					const open = matchesState(target, ":popover-open");
					emit(
						incrementalEvent({
							source: SOURCE_MUTATION,
							adds: [],
							removes: [],
							texts: [],
							attributes: [
								{ id, attributes: { rr_open_mode: open ? "popover" : null } },
							],
						})
					);
				}
			},
			{ capture: true, signal: local }
		);
		const watched: WatchedRoot = { controller, observer };
		const win = doc.defaultView;
		roots.set(root, watched);
		let replacement: Observers["current"];
		watched.interactions = observers.interactions?.(
			root,
			(node, mode) => {
				if (local.aborted || (config.active && !active())) {
					return;
				}
				if (mode === "queued" || mode === "commit") {
					if (embedding.some((frame) => hasAncestor(frame, blocked))) {
						return;
					}
					const owner = nodeProperty(node, "ownerDocument");
					if ((owner ?? node) === doc) {
						return hasAncestor(node, blocked) ? undefined : ids.get(node);
					}
					if (
						mode !== "commit" ||
						!owner ||
						!roots.has(owner) ||
						protectedBy(node, blocked)
					) {
						return;
					}
					return ids.get(node);
				}
				if (mode === "flush" && nodeProperty(node, "isConnected")) {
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
				if (
					event.type === EVENT_INCREMENTAL_SNAPSHOT &&
					event.data.source === SOURCE_MOUSE_INTERACTION &&
					event.data.type === MOUSE_CLICK
				) {
					typedTexts.reset();
				}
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
		roots.get(doc)?.interactions?.inputs?.watch(root, local);
		if (!isShadowRoot(root) && win) {
			if (watched.interactions) {
				const options = { capture: true, passive: true, signal: local };
				const drain = () =>
					forDocument(doc, ({ interactions }) => interactions?.drain());
				win.addEventListener("pagehide", drain, options);
				win.addEventListener(
					"visibilitychange",
					() => {
						if (doc.visibilityState === "hidden") {
							drain();
						}
					},
					options
				);
			}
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
					const root = isElement(host) && host.shadowRoot;
					if (!root || root !== result) {
						return;
					}
					const id = idFor(root.host);
					if (id && id > 0) {
						idsFor(root)?.set(root, id);
						watch(root);
					}
				},
				local
			);
			frames?.observe(win, local);
		}
		styles.get(doc)?.watch(root, local);
	}
	observers.current = { idFor, emit };
	onAbort(signal, () => {
		observers.current = undefined;
		layout?.disconnect();
		pendingScrolls.clear();
		for (const { controller } of roots.values()) {
			controller.abort();
		}
		roots.clear();
	});
	const node = captureDocument(document);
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
		data: {
			node,
			initialOffset: hidesScroll(document)
				? { top: 0, left: 0 }
				: { top: scrollY, left: scrollX },
		},
	};
	emit(snapshot, document.baseURI);
	watch(document);
	for (const query of VISITOR_MEDIA) {
		matchMedia(query).addEventListener?.("change", () => refresh(), { signal });
	}
	flushAttachments();
	for (const event of startup) {
		if (signal.aborted || !active()) {
			break;
		}
		config.emit(event);
	}
	startup = undefined;
	config.canvas?.({
		signal,
		find: () =>
			[...roots.keys()].flatMap((root) =>
				[...root.querySelectorAll("canvas")].flatMap((element) => {
					const id = textPolicy(element) === "visible" && idFor(element);
					return id && id > 0 ? [{ element, id }] : [];
				})
			),
		send: (id, picture) =>
			emit(
				incrementalEvent({
					source: SOURCE_MUTATION,
					adds: [],
					removes: [],
					texts: [],
					attributes: [{ id, attributes: { rr_dataURL: picture } }],
				})
			),
	});
	const releaseDeferred = (release: "all" | "due") => {
		for (const doc of new Set(
			[...deferred.keys()].map((node) => node.ownerDocument)
		)) {
			recordMutations([], doc, false, release);
		}
	};
	return (mode) => {
		const onlyAttributes = mode === "attributes" || mode === "due attributes";
		for (const [root, { observer, interactions }] of roots) {
			if (mode !== "privacy") {
				const records = observer.takeRecords();
				if (records.length) {
					recordMutations(
						records,
						isShadowRoot(root) ? root.ownerDocument : root,
						mode === "snapshot"
					);
				}
			}
			if (!onlyAttributes) {
				interactions?.drain();
			}
		}
		if (onlyAttributes) {
			releaseDeferred(mode === "attributes" ? "all" : "due");
		}
		if (mode) {
			return;
		}
		releaseDeferred("all");
		flushScrolls();
		for (const root of roots.keys()) {
			if (!isShadowRoot(root)) {
				styles.get(root)?.flush();
			}
		}
	};
}
