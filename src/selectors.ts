/** `[data-view="grid"]` and its relatives. CSS text is public, so the values it names are too. */
const ATTRIBUTE_SELECTOR =
	/\[\s*(?:[\w-]*\|)?([a-z_][\w:-]*)\s*([~|^$*]?)=\s*(?:"([^"\\\n]*)"|'([^'\\\n]*)'|([\w-]+))\s*[is]?\s*\]/gi;
const WHITESPACE = /\s/;

interface Named {
	whole: Set<string>;
	parts: Map<string, Set<string>>;
}

export type StyledValues = ReturnType<typeof createStyledValues>;

/** Where a part can sit in a value for its selector to match. */
function placeOf(operator: string, value: string, part: string) {
	if (operator === "^") {
		return value.startsWith(part) ? 0 : -1;
	}
	if (operator === "$") {
		return value.endsWith(part) ? value.length - part.length : -1;
	}
	if (operator === "|") {
		return value.startsWith(`${part}-`) ? 0 : -1;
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
	return {
		learn(css: string) {
			if (!css.includes("[")) {
				return;
			}
			for (const match of css.matchAll(ATTRIBUTE_SELECTOR)) {
				const [, attribute = "", operator = ""] = match;
				const value = match[3] ?? match[4] ?? match[5] ?? "";
				const name = attribute.toLowerCase();
				if (!value || !canHide(name)) {
					continue;
				}
				let named = names.get(name);
				if (!named) {
					named = { whole: new Set(), parts: new Map() };
					names.set(name, named);
				}
				const known = operator
					? (named.parts.get(operator) ?? new Set<string>())
					: named.whole;
				if (known.has(value)) {
					continue;
				}
				known.add(value);
				if (operator) {
					named.parts.set(operator, known);
				}
				added.push(`[${CSS.escape(name)}${operator}="${value}"]`);
			}
		},
		/** The value, or its mask with only the named parts showing. Nothing when no stylesheet names it. */
		keep(name: string, value: string, mask?: string) {
			const named = names.get(name);
			if (!named) {
				return;
			}
			if (named.whole.has(value)) {
				return value;
			}
			if (mask === undefined || mask.length !== value.length) {
				return;
			}
			let shown = mask;
			for (const [operator, parts] of named.parts) {
				for (const part of parts) {
					const at = placeOf(operator, value, part);
					if (at >= 0) {
						shown = shown.slice(0, at) + part + shown.slice(at + part.length);
					}
				}
			}
			return shown;
		},
		/** A selector for what was named since the last call. */
		takeNew() {
			const selector = added.join(",");
			added = [];
			return selector;
		},
	};
}
