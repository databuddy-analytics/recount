import {
	EVENT_FULL_SNAPSHOT,
	EVENT_INCREMENTAL_SNAPSHOT,
	EVENT_META,
	SOURCE_INPUT,
	SOURCE_MUTATION,
	SOURCE_STYLE_DECLARATION,
} from "./codes";
import type {
	AttributeMutation,
	Attributes,
	ReplayEvent,
	SerializedNode,
	StyleChange,
} from "./events";
import { inEditable, isTag, localName, nodeProperty } from "./observers";
import type { StyledValues } from "./selectors";

export type MaskPath = (pathname: string) => string;

interface ReplayPrivacyOptions {
	base?: string;
	maskPath?: MaskPath;
	maskDisplayValues?: boolean;
	styled?: StyledValues;
	attributeTargets?: ReadonlyMap<number, Element>;
}

const TEXT_ATTRIBUTES = new Set([
	"alt",
	"aria-description",
	"aria-label",
	"aria-placeholder",
	"aria-roledescription",
	"aria-valuenow",
	"aria-valuetext",
	"content",
	"download",
	"label",
	"placeholder",
	"summary",
	"title",
]);
const STYLING_DATA_ATTRIBUTES = new Set([
	"active",
	"align",
	"checked",
	"closed",
	"disabled",
	"expanded",
	"focus",
	"headlessui-state",
	"highlighted",
	"hover",
	"motion",
	"open",
	"orientation",
	"placeholder",
	"pressed",
	"selected",
	"side",
	"size",
	"slot",
	"state",
	"swipe",
	"theme",
	"variant",
]);
const COMPONENT_ATTRIBUTES = new Set([
	"appearance",
	"class",
	"color",
	"dir",
	"direction",
	"height",
	"hidden",
	"href",
	"id",
	"kind",
	"lang",
	"layout",
	"loading",
	"mode",
	"part",
	"placement",
	"popover",
	"position",
	"rel",
	"role",
	"shape",
	"src",
	"style",
	"tabindex",
	"type",
	"value",
	"width",
]);
const STANDARD_PREFIX = /^(?:aria-|data-|rr_)/;
const FRAMEWORK_ATTRIBUTE = /^(?:@|(?:hx|ng|v|x)-|(?!xml|xlink:)[^:]*:)/;
const URL_ATTRIBUTES = new Set([
	"action",
	"background",
	"cite",
	"data",
	"formaction",
	"href",
	"poster",
	"rr_src",
	"src",
	"xlink:href",
]);
const STYLE_ATTRIBUTES = new Set([
	"clip-path",
	"color-profile",
	"cursor",
	"fill",
	"filter",
	"marker",
	"marker-end",
	"marker-mid",
	"marker-start",
	"mask",
	"offset-path",
	"shape-inside",
	"shape-outside",
	"stroke",
	"style",
]);
const LOCAL_RESOURCE = /^#[a-zA-Z_:][\w.:-]*$/;
const IMAGE_OPTIMIZER = /\/_(?:next|vercel)\/image\/?$/;
const COLOR_SCHEME = /^\s*(?:(?:normal|light|dark|only)(?:\s+|$))*$/i;
const WHITESPACE = /\s/;
const NON_WHITESPACE = /\S/g;
const CSS_RESOURCE = /(?:url|image-set)\(|\\[a-z\d-]/i;
const CSS_ESCAPE =
	/\\(?:([\da-f]{1,6})(?:\r\n|[\t\n\f\r ])?|\r\n?|[\n\f]|(.))/gis;

function decodeCss(value: string) {
	if (!value.includes("\\")) {
		return value;
	}
	return value.replace(CSS_ESCAPE, (_, hex: string, char: string) => {
		if (!hex) {
			return char ?? "";
		}
		const code = Number.parseInt(hex, 16);
		return !code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
			? "\ufffd"
			: String.fromCodePoint(code);
	});
}

/** Stands for anything someone typed. One size, so it says nothing about what is behind it. */
export const FIELD_MASK = "********";
const UNTYPED_INPUTS = new Set([
	"button",
	"checkbox",
	"image",
	"radio",
	"reset",
	"submit",
]);
const edited = new WeakSet<Element>();

export function isTypedField(
	node: object | null | undefined
): node is HTMLInputElement | HTMLTextAreaElement {
	return (
		isTag(node, "textarea") ||
		(isTag(node, "input") && !UNTYPED_INPUTS.has(node.type))
	);
}

/** A field or an editor scrolls as far as what is typed in it is long. */
export function hidesScroll(node: Node) {
	const parent = nodeProperty(node, "parentNode");
	const doc = [node, parent].find(
		(candidate) =>
			candidate && nodeProperty(candidate, "nodeType") === DOCUMENT_NODE_TYPE
	);
	// An editor that fills a frame is its body, and the frame's document scrolls instead.
	const body = doc && Reflect.get(Document.prototype, "body", doc);
	return isTypedField(node) || inEditable(body ?? node);
}

export function markEdited(field: Element, changed = true) {
	if (changed) {
		edited.add(field);
	} else {
		edited.delete(field);
	}
}

/**
 * Whether a field is filled, asked of the browser without reading the value. An edited field without a
 * placeholder or `required` counts as filled, because nothing else tells that it was emptied.
 */
export function maskField(field: Element): string {
	const matches = (selector: string) =>
		Element.prototype.matches.call(field, selector);
	if (isTypedField(field)) {
		if (
			matches(":placeholder-shown") ||
			(field.willValidate && field.validity.valueMissing)
		) {
			return "";
		}
		if (
			edited.has(field) ||
			(field.required && field.willValidate) ||
			(isTag(field, "textarea") && field.firstChild) ||
			matches('[placeholder]:not([placeholder=""])')
		) {
			return FIELD_MASK;
		}
	}
	return matches('[value]:not([value=""])') ? FIELD_MASK : "";
}

const REPEATED_EDIT_MS = 1000;
const DOCUMENT_NODE_TYPE = 9;

/**
 * Edits of a masked text all look the same, so their number would tell its length. One a second still
 * shows that someone is typing.
 */
export function createRepeatFinder() {
	let kept = new WeakMap<Node, { text: string; at: number }>();
	return {
		repeats(node: Node, text: string) {
			const last = kept.get(node);
			const at = Date.now();
			if (last?.text === text && at - last.at < REPEATED_EDIT_MS) {
				return true;
			}
			kept.set(node, { text, at });
			return false;
		},
		/** A page that rewrites a text on every key puts a new node in its place. */
		replace(node: Node, replacement: Node) {
			const last = kept.get(node);
			if (last) {
				kept.set(replacement, last);
			}
		},
		forget(node: Node) {
			kept.delete(node);
		},
		/** The first edit after a click can be the page's answer to it. */
		reset() {
			kept = new WeakMap();
		},
	};
}

/** Text in an editable area, where the page's own text and typed text can't be told apart. */
export function maskEditable(text: string): string {
	return text.trim() ? FIELD_MASK : text;
}

export function maskText(text: string): string {
	return WHITESPACE.test(text)
		? text.replace(NON_WHITESPACE, "*")
		: "*".repeat(text.length);
}

function masksText(key: string): boolean {
	return (
		TEXT_ATTRIBUTES.has(key) ||
		(key.startsWith("data-") &&
			!key.startsWith("data-replay-") &&
			!STYLING_DATA_ATTRIBUTES.has(key.slice(5)))
	);
}

function holdsAppState(key: string, value: string, tag?: string): boolean {
	return (
		value !== "true" &&
		value !== "false" &&
		!masksText(key) &&
		(FRAMEWORK_ATTRIBUTE.test(key) ||
			(!!tag?.includes("-") &&
				!COMPONENT_ATTRIBUTES.has(key) &&
				!STYLING_DATA_ATTRIBUTES.has(key) &&
				!STANDARD_PREFIX.test(key)))
	);
}

/** Whether an attribute can be written hidden, on a custom element if nowhere else. */
export function canHideAttribute(key: string): boolean {
	return key.startsWith("data-")
		? masksText(key)
		: key !== "value" && !masksText(key) && holdsAppState(key, "", "x-");
}

/** How an attribute whose value is hidden is written, or nothing when its value isn't hidden. */
export function hiddenAttribute(
	key: string,
	value: string,
	tag: string | undefined,
	styled?: StyledValues
): string | undefined {
	if (tag === "meta" && key === "content" && COLOR_SCHEME.test(value)) {
		return;
	}
	if (masksText(key)) {
		return (
			(key.startsWith("data-") ? styled?.keep(key, value) : undefined) ??
			maskText(value)
		);
	}
	if (holdsAppState(key, value, tag)) {
		return styled?.keep(key, value) ?? "";
	}
	return undefined;
}

export function unchangedAttribute(
	key: string,
	old: string | null | undefined,
	value: string | null,
	tag: string,
	styled?: StyledValues
) {
	if (old === value) {
		return key !== "open";
	}
	if (value === null || old == null) {
		return false;
	}
	const hidden = hiddenAttribute(key, value, tag, styled);
	return (
		hidden !== undefined && hidden === hiddenAttribute(key, old, tag, styled)
	);
}

export function cleanReplayUrl(
	value: string,
	maskPath?: MaskPath,
	base?: string
) {
	if (!value) {
		return "";
	}
	try {
		const relative = !base && value.startsWith("/") && !value.startsWith("//");
		const url = new URL(value, relative ? "https://relative.invalid" : base);
		if (
			(url.protocol !== "http:" && url.protocol !== "https:") ||
			(relative && url.origin !== "https://relative.invalid")
		) {
			return "";
		}
		const image = IMAGE_OPTIMIZER.test(url.pathname)
			? url.searchParams.get("url")
			: null;
		if (image) {
			return cleanReplayUrl(image, maskPath, relative ? undefined : url.href);
		}
		if (url.hostname === "fonts.googleapis.com") {
			const fonts = url.search.match(/[?&](?:family|display)=[^&]*/g) ?? [];
			return url.origin + url.pathname + fonts.join("").replace(/^&/, "?");
		}
		const path = maskPath ? maskPath(url.pathname) : url.pathname;
		return (relative ? "" : url.origin) + path;
	} catch {
		return "";
	}
}

export function cleanStyleUrls(
	style: string,
	maskPath?: MaskPath,
	base?: string
): string {
	if (!CSS_RESOURCE.test(style)) {
		return style;
	}
	const tokens =
		/\/\*.*?\*\/|"((?:[^"\\\r\n\f]|\\(?:\r\n|.))*)"?|'((?:[^'\\\r\n\f]|\\(?:\r\n|.))*)'?|((?:[-\w]|\\(?:[\da-f]{1,6}(?:\r\n|[\t\n\f\r ])?|.))+)(\()?|[()]/gis;
	const bare = /(?:[^"'()\\]|\\.)*(?=\)|\\?$)/sy;
	const resources: boolean[] = [];
	let output = "";
	let cursor = 0;
	function replace(start: number, end: number, quote = "") {
		const url = decodeCss(style.slice(start, end).trim());
		if (url.startsWith("data:image/") || LOCAL_RESOURCE.test(url)) {
			return;
		}
		const clean = cleanReplayUrl(url, maskPath, base);
		const escape = quote === "'" ? /['\\]/g : quote ? /["\\]/g : /['"()\\\s]/g;
		output += style.slice(cursor, start) + clean.replace(escape, "\\$&");
		cursor = end;
	}
	for (let match = tokens.exec(style); match; match = tokens.exec(style)) {
		const [token, double, single, name, open] = match;
		const quoted = double ?? single;
		if (name && open) {
			const fn = decodeCss(name).toLowerCase();
			if (fn === "url") {
				bare.lastIndex = tokens.lastIndex;
				if (bare.test(style)) {
					replace(tokens.lastIndex, bare.lastIndex);
					tokens.lastIndex = bare.lastIndex + 1;
					continue;
				}
			}
			resources.push(
				fn === "url" || fn === "image-set" || fn === "-webkit-image-set"
			);
		} else if (token === "(") {
			resources.push(false);
		} else if (token === ")") {
			resources.pop();
		} else if (quoted !== undefined && resources[resources.length - 1]) {
			replace(match.index + 1, match.index + 1 + quoted.length, token[0]);
		}
	}
	return output + style.slice(cursor);
}

function cleanStyleObject(
	style: StyleChange,
	maskPath?: MaskPath,
	base?: string
): void {
	for (const [property, value] of Object.entries(style)) {
		if (typeof value === "string") {
			style[property] = cleanStyleUrls(value, maskPath, base);
		} else if (Array.isArray(value)) {
			style[property] = [cleanStyleUrls(value[0], maskPath, base), value[1]];
		}
	}
}

export function isNumericDisplay(tag: string | undefined) {
	return tag === "progress" || tag === "meter" || tag === "li";
}

export function ignoredAttribute(key: string) {
	return (
		key === "srcdoc" ||
		key === "selected" ||
		key === "srcset" ||
		key === "imagesrcset" ||
		key === "ping" ||
		key.startsWith("on")
	);
}

function cleanAttributes(
	input: Attributes | AttributeMutation["attributes"],
	{ maskPath, base, maskDisplayValues, styled }: ReplayPrivacyOptions,
	svg = false,
	tag?: string
): boolean {
	let retained = false;
	for (const name of Object.keys(input)) {
		if (name === "class" || name === "id") {
			retained = true;
			continue;
		}
		const value = input[name];
		const key = name.toLowerCase();
		if (ignoredAttribute(key)) {
			Reflect.deleteProperty(input, name);
			continue;
		}
		retained = true;
		if (typeof value === "string") {
			const hidden =
				key === "value" ? undefined : hiddenAttribute(key, value, tag, styled);
			if (key === "value") {
				if (
					maskDisplayValues ||
					!isNumericDisplay(tag) ||
					!Number.isFinite(Number(value))
				) {
					input[name] = tag?.includes("-")
						? value && FIELD_MASK
						: "*".repeat(value.length);
				}
			} else if (hidden !== undefined) {
				input[name] = hidden;
			} else if (URL_ATTRIBUTES.has(key)) {
				if (
					((svg && key === "href") ||
						(key === "xlink:href" && (svg || !maskDisplayValues))) &&
					LOCAL_RESOURCE.test(value)
				) {
					continue;
				}
				input[name] = cleanReplayUrl(value, maskPath, base);
			} else if (STYLE_ATTRIBUTES.has(key)) {
				input[name] = cleanStyleUrls(value, maskPath, base);
			}
		} else if (key === "style" && value && typeof value === "object") {
			cleanStyleObject(value, maskPath, base);
		}
	}
	return retained;
}

function cleanNode(root: SerializedNode, options: ReplayPrivacyOptions): void {
	const stack = [root];
	for (let node = stack.pop(); node; node = stack.pop()) {
		if ("attributes" in node && node.attributes) {
			cleanAttributes(node.attributes, options, node.isSVG, node.tagName);
		}
		if ("childNodes" in node) {
			for (const child of node.childNodes) {
				stack.push(child);
			}
		}
	}
}

export function cleanRecorderEvent(
	clean: ReplayEvent,
	options: ReplayPrivacyOptions = {}
): ReplayEvent | undefined {
	try {
		if (clean.type === EVENT_META) {
			clean.data.href = cleanReplayUrl(clean.data.href, options.maskPath);
		} else if (clean.type === EVENT_FULL_SNAPSHOT) {
			cleanNode(clean.data.node, options);
		} else if (clean.type === EVENT_INCREMENTAL_SNAPSHOT) {
			if (clean.data.source === SOURCE_MUTATION) {
				for (const add of clean.data.adds) {
					cleanNode(add.node, options);
				}
				clean.data.attributes = clean.data.attributes.filter((change) => {
					const target = options.attributeTargets?.get(change.id);
					return cleanAttributes(
						change.attributes,
						options,
						target?.namespaceURI === "http://www.w3.org/2000/svg",
						target && localName(target)
					);
				});
			} else if (
				clean.data.source === SOURCE_STYLE_DECLARATION &&
				clean.data.set?.value
			) {
				clean.data.set.value = cleanStyleUrls(
					clean.data.set.value,
					options.maskPath,
					options.base
				);
			} else if (clean.data.source === SOURCE_INPUT) {
				clean.data.text &&= FIELD_MASK;
			}
		}
		return clean;
	} catch {
		return undefined;
	}
}
