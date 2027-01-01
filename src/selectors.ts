import { maskText } from "./privacy";

/** `[data-view="grid"]` and its relatives. CSS text is public, so the values it names are too. */
const ATTRIBUTE_SELECTOR =
	/\[\s*(?:[\w-]*\|)?([a-z_][\w:-]*)\s*([~|^$*]?)=\s*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|([\w-]+))\s*([is]?)\s*\]/gi;
const WHITESPACE = /\s/;

interface Named {
	whole: Set<string>;
	parts: Map<string, Set<string>>;
}

export type StyledValues = ReturnType<typeof createStyledValues>;

/** The text a CSS string stands for. */
function unescapeCss(text: string) {
	return text.replace(
		/\\(?:([\da-f]{1,6})\s?|(.))/gi,
		(_, code?: string, character = "") => {
			const point = code ? Number.parseInt(code, 16) : 0;
			return code && point <= 0x10_ff_ff
				? String.fromCodePoint(point)
				: character;
		}
	);
}

/** CSS ignores the case of A to Z only. */
function lower(text: string) {
	return text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

/** Where a part can sit in a value for its selector to match. */
function placeOf(operator: string, value: string, part: string) {
	if (operator === "^") {
		return value.startsWith(part) ? 0 : -1;
	}
	if (operator === "$") {
		return value.endsWith(part) ? value.length - part.length : -1;
	}
	if (operator === "=") {
		return value === part ? 0 : -1;
	}
	if (operator === "~") {
		let at = value.indexOf(part);
		while (at >= 0) {
			const before = value[at - 1];
			const after = value[at + part.length];
			if (
				(before === undefined || WHITESPACE.test(before)) &&
				(after === undefined || WHITESPACE.test(after))
			) {
				return at;
			}
			at = value.indexOf(part, at + 1);
		}
		return -1;
	}
	return value.indexOf(part);
}

/** Remembers which attribute values the page's stylesheets name, so a hidden one can keep its look. */
export function createStyledValues(canHide: (name: string) => boolean) {
	const names = new Map<string, Named>();
	let added: string[] = [];
	function remember(
		name: string,
		operator: string,
		value: string,
		flag: string
	) {
		let named = names.get(name);
		if (!named) {
			named = { whole: new Set(), parts: new Map() };
			names.set(name, named);
		}
		const kind = operator + flag;
		let known = named.whole;
		if (kind !== "=") {
			known = named.parts.get(kind) ?? new Set();
			named.parts.set(kind, known);
		}
		if (!known.has(value)) {
			known.add(value);
			added.push(
				`[${CSS.escape(name)}${operator}"${CSS.escape(value)}"${flag && " i"}]`
			);
		}
	}
	return {
		learn(css: string) {
			if (!css.includes("[")) {
				return;
			}
			for (const match of css.matchAll(ATTRIBUTE_SELECTOR)) {
				const [, attribute = "", operator = ""] = match;
				const value = unescapeCss(match[3] ?? match[4] ?? match[5] ?? "");
				const name = attribute.toLowerCase();
				if (!value || !canHide(name)) {
					continue;
				}
				const flag = match[6]?.toLowerCase() === "i" ? "i" : "";
				if (operator === "|") {
					remember(name, "=", value, flag);
					remember(name, "^=", `${value}-`, flag);
				} else {
					remember(name, `${operator}=`, value, flag);
				}
			}
		},
		/** The value, or its mask with only the named parts showing. Nothing when no stylesheet names any of it. */
		keep(name: string, value: string) {
			const named = names.get(name);
			if (!named) {
				return;
			}
			if (named.whole.has(value)) {
				return value;
			}
			const mask = maskText(value);
			if (mask.length !== value.length) {
				return;
			}
			let shown = mask;
			for (const [kind, parts] of named.parts) {
				const anyCase = kind.endsWith("i");
				const text = anyCase ? lower(value) : value;
				for (const part of parts) {
					const at = placeOf(
						kind.slice(0, kind.indexOf("=")) || "=",
						text,
						anyCase ? lower(part) : part
					);
					if (at >= 0) {
						shown =
							shown.slice(0, at) +
							value.slice(at, at + part.length) +
							shown.slice(at + part.length);
					}
				}
			}
			return shown === mask ? undefined : shown;
		},
		/** A selector for what was named since the last call. */
		takeNew() {
			const selector = added.join(",");
			added = [];
			return selector;
		},
	};
}
