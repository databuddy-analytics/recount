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

export type MaskPath = (pathname: string) => string;

interface ReplayPrivacyOptions {
	base?: string;
	maskPath?: MaskPath;
	maskDisplayValues?: boolean;
	attributeTargets?: ReadonlyMap<number, Element>;
}

const TEXT_ATTRIBUTES = new Set([
	"alt",
	"aria-description",
	"aria-label",
	"aria-placeholder",
	"aria-roledescription",
	"aria-valuetext",
	"content",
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

export function maskInput(value: string): string {
	return "*".repeat(value.length);
}

export function maskText(text: string): string {
	return WHITESPACE.test(text)
		? text.replace(NON_WHITESPACE, "*")
		: maskInput(text);
}

function masksText(key: string): boolean {
	return (
		TEXT_ATTRIBUTES.has(key) ||
		(key.startsWith("data-") &&
			!key.startsWith("data-replay-") &&
			!STYLING_DATA_ATTRIBUTES.has(key.slice(5)))
	);
}

export function unchangedAttribute(
	key: string,
	old: string | null | undefined,
	value: string | null
) {
	if (old === value) {
		return key !== "open";
	}
	return (
		value !== null &&
		old?.length === value.length &&
		masksText(key) &&
		maskText(old) === maskText(value)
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
	{ maskPath, base, maskDisplayValues }: ReplayPrivacyOptions,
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
			if (key === "value") {
				if (
					maskDisplayValues ||
					!isNumericDisplay(tag) ||
					!Number.isFinite(Number(value))
				) {
					input[name] = maskInput(value);
				}
			} else if (masksText(key)) {
				input[name] = maskText(value);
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
						target?.localName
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
				clean.data.text = maskInput(clean.data.text);
			}
		}
		return clean;
	} catch {
		return undefined;
	}
}
