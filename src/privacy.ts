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
const LOCAL_RESOURCE = /^#[a-zA-Z_][\w.:-]*$/;
const WHITESPACE = /\s/;
const NON_WHITESPACE = /\S/g;
const CSS_RESOURCE = /(?:url|image-set)\(/i;
const CSS_TOKEN =
	/\/\*.*?\*\/|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|url\(((?:[^"'()\\]|\\.)*)\)|(?:url|image-set)?\(|\)|\\./gis;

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
	function clean(url: string) {
		return url.startsWith("data:image/") || LOCAL_RESOURCE.test(url)
			? url
			: cleanReplayUrl(url, maskPath, base);
	}
	const resources: boolean[] = [];
	return style.replace(CSS_TOKEN, (token, bare: string | undefined) => {
		if (bare !== undefined) {
			return `url(${clean(bare.trim())})`;
		}
		const first = token[0];
		if (first === '"' || first === "'") {
			return resources[resources.length - 1]
				? first + clean(token.slice(1, -1)) + first
				: token;
		}
		if (token === ")") {
			resources.pop();
		} else if (token.endsWith("(") && first !== "\\") {
			resources.push(token !== "(");
		}
		return token;
	});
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
					((svg && key === "href") || key === "xlink:href") &&
					LOCAL_RESOURCE.test(value)
				) {
					continue;
				}
				input[name] = cleanReplayUrl(value, maskPath, base);
			} else if (key === "style") {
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
