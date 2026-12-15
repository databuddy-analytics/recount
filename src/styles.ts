import {
	EVENT_INCREMENTAL_SNAPSHOT,
	SOURCE_ADOPTED_STYLE_SHEET,
	SOURCE_STYLE_SHEET_RULE,
} from "./codes";
import {
	CSS_IMPORT,
	isImportRule,
	isStyleElement,
	rules,
	sheetText,
} from "./capture";
import type { IncrementalData, ReplayEvent } from "./events";
import { observeMethod, observeSetter } from "./observers";
import { cleanStyleUrls, type MaskPath } from "./privacy";

type RulePatch = Pick<
	Extract<IncrementalData, { source: typeof SOURCE_STYLE_SHEET_RULE }>,
	"adds" | "removes"
>;
type Root = Document | ShadowRoot;
export type DocumentStyles = ReturnType<typeof observeStyles>;

export function styleObserver(maskPath?: MaskPath) {
	const edited = new WeakSet<Node>();
	return { edited, observe: observeStyles.bind(null, edited, maskPath) };
}

function observeStyles(
	edited: WeakSet<Node>,
	maskPath: MaskPath | undefined,
	doc: Document,
	idFor: (node: Node) => number | undefined,
	emit: (event: ReplayEvent) => void,
	nextId: () => number,
	signal: AbortSignal
) {
	const win = doc.defaultView;
	const sheets = new WeakMap<CSSStyleSheet, number>();
	const owners = new WeakMap<CSSStyleSheet, Set<Root>>();
	const adopted = new WeakMap<Root, CSSStyleSheet[]>();
	function forget(root: Root) {
		for (const sheet of adopted.get(root) ?? []) {
			owners.get(sheet)?.delete(root);
		}
		adopted.delete(root);
	}
	function adopt(root: Root) {
		const id = idFor(root);
		if (
			id === undefined ||
			id < 0 ||
			signal.aborted ||
			!root.adoptedStyleSheets
		) {
			return;
		}
		const previous = adopted.get(root);
		const current = [...root.adoptedStyleSheets];
		if (!previous && !current.length) {
			return;
		}
		if (
			previous?.length === current.length &&
			previous.every((s, i) => current[i] === s)
		) {
			return;
		}
		forget(root);
		adopted.set(root, current);
		const styles = [];
		const styleIds = [];
		for (const sheet of current) {
			const roots = owners.get(sheet) ?? new Set<Root>();
			const styleId = sheets.get(sheet) ?? nextId();
			if (!roots.size) {
				sheets.set(sheet, styleId);
				owners.set(sheet, roots);
				styles.push({
					styleId,
					rules: rules(sheet, maskPath)?.map((rule) => ({ rule })) ?? [],
				});
			}
			roots.add(root);
			styleIds.push(styleId);
		}
		emit({
			type: EVENT_INCREMENTAL_SNAPSHOT,
			timestamp: Date.now(),
			data: {
				source: SOURCE_ADOPTED_STYLE_SHEET,
				id,
				styles: styles.length ? styles : undefined,
				styleIds,
			},
		});
	}
	function sheetTarget(
		sheet: CSSStyleSheet
	): { id: number } | { styleId: number } | undefined {
		if (sheet.ownerNode) {
			const id = idFor(sheet.ownerNode);
			if (id !== undefined && id > 0) {
				return { id };
			}
			return;
		}
		const styleId = sheets.get(sheet);
		if (styleId === undefined) {
			return;
		}
		for (const root of owners.get(sheet) ?? []) {
			if (
				idFor(root) !== undefined &&
				root.adoptedStyleSheets.includes(sheet)
			) {
				return { styleId };
			}
		}
		return undefined;
	}
	const pending = new Map<CSSStyleSheet, CSSRule | undefined>();
	const assignments = new Set<Root>();
	function beginEdit(sheet: CSSStyleSheet) {
		const owner = sheet.ownerNode;
		if (!owner || edited.has(owner)) {
			return true;
		}
		edited.add(owner);
		return !owner.firstChild;
	}
	function ruleAddition(sheet: CSSStyleSheet, index: number, css: string) {
		return {
			index,
			rule: cleanStyleUrls(css, maskPath, sheet.href ?? doc.baseURI),
		};
	}
	function emitSheetChange(
		sheet: CSSStyleSheet,
		owner: NonNullable<ReturnType<typeof sheetTarget>>,
		patch?: RulePatch
	) {
		if (patch && beginEdit(sheet)) {
			emit({
				type: EVENT_INCREMENTAL_SNAPSHOT,
				timestamp: Date.now(),
				data: { source: SOURCE_STYLE_SHEET_RULE, ...owner, ...patch },
			});
			return;
		}
		const replaceSync = sheetText(sheet, maskPath);
		if (replaceSync !== undefined) {
			emit({
				type: EVENT_INCREMENTAL_SNAPSHOT,
				timestamp: Date.now(),
				data: { source: SOURCE_STYLE_SHEET_RULE, ...owner, replaceSync },
			});
		}
	}
	function flush() {
		if (signal.aborted) {
			return;
		}
		for (const root of assignments) {
			adopt(root);
		}
		assignments.clear();
		for (const [sheet, rule] of pending) {
			const node = sheet.ownerNode;
			if (!node) {
				adopt(doc);
				for (const root of owners.get(sheet) ?? []) {
					adopt(root);
				}
			}
			const owner = sheetTarget(sheet);
			if (!owner) {
				continue;
			}
			const index =
				rule && !rule.parentRule
					? Array.prototype.indexOf.call(sheet.cssRules, rule)
					: -1;
			emitSheetChange(
				sheet,
				owner,
				rule && index >= 0
					? {
							removes: [{ index }],
							adds: [ruleAddition(sheet, index, rule.cssText)],
						}
					: undefined
			);
		}
		pending.clear();
	}
	function queueSheetChange(sheet: CSSStyleSheet | null, rule?: CSSRule) {
		if (!sheet || signal.aborted) {
			return;
		}
		if (sheet.parentStyleSheet) {
			queueSheetChange(sheet.parentStyleSheet);
			return;
		}
		if (!pending.size) {
			queueMicrotask(flush);
		}
		const single =
			beginEdit(sheet) && (!pending.has(sheet) || pending.get(sheet) === rule);
		pending.set(sheet, single ? rule : undefined);
	}
	function syncText(node: Node | null) {
		if (
			isStyleElement(node, win) &&
			(edited.has(node) || CSS_IMPORT.test(node.textContent ?? ""))
		) {
			queueSheetChange(node.sheet);
			return true;
		}
		return false;
	}
	function watch(root: Root, local: AbortSignal) {
		adopt(root);
		if (!win) {
			return;
		}
		const loaded = ({ target }: Event) => {
			if (
				target instanceof win.HTMLLinkElement ||
				(isStyleElement(target, win) &&
					target.sheet &&
					Array.prototype.some.call(target.sheet.cssRules, isImportRule))
			) {
				queueSheetChange(target.sheet);
			}
		};
		root.addEventListener("load", loaded, { capture: true, signal: local });
		root.addEventListener("error", loaded, { capture: true, signal: local });
	}
	if (win) {
		for (const proto of [win.Document.prototype, win.ShadowRoot.prototype]) {
			observeSetter(
				proto,
				"adoptedStyleSheets",
				(root) => {
					if (root instanceof win.Document || root instanceof win.ShadowRoot) {
						if (!assignments.size) {
							queueMicrotask(flush);
						}
						assignments.add(root);
					}
				},
				signal
			);
		}
		for (const method of [
			"insertRule",
			"deleteRule",
			"replaceSync",
			"replace",
			"addRule",
			"removeRule",
		]) {
			observeMethod(
				win.CSSStyleSheet.prototype,
				method,
				(sheet, result, args) => {
					if (!(sheet instanceof win.CSSStyleSheet)) {
						return;
					}
					const owner = sheetTarget(sheet);
					if (owner && !pending.has(sheet)) {
						if (
							method === "insertRule" &&
							typeof result === "number" &&
							typeof args[0] === "string" &&
							!isImportRule(sheet.cssRules[result])
						) {
							emitSheetChange(sheet, owner, {
								adds: [ruleAddition(sheet, result, args[0])],
							});
							return;
						}
						if (method === "deleteRule" && typeof args[0] === "number") {
							emitSheetChange(sheet, owner, { removes: [{ index: args[0] }] });
							return;
						}
					}
					if (result instanceof win.Promise) {
						result.then(
							() => queueSheetChange(sheet),
							() => undefined
						);
					} else {
						queueSheetChange(sheet);
					}
				},
				signal
			);
		}
		if (win.CSSGroupingRule) {
			for (const method of ["insertRule", "deleteRule"]) {
				observeMethod(
					win.CSSGroupingRule.prototype,
					method,
					(group) => {
						if (group instanceof win.CSSGroupingRule) {
							queueSheetChange(group.parentStyleSheet, group);
						}
					},
					signal
				);
			}
		}
		for (const method of ["setProperty", "removeProperty"]) {
			observeMethod(
				win.CSSStyleDeclaration.prototype,
				method,
				(style) => {
					if (style instanceof win.CSSStyleDeclaration && style.parentRule) {
						queueSheetChange(
							style.parentRule.parentStyleSheet,
							style.parentRule
						);
					}
				},
				signal
			);
		}
	}
	return { watch, forget, flush, syncText };
}
