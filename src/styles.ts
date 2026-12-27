import { SOURCE_ADOPTED_STYLE_SHEET, SOURCE_STYLE_SHEET_RULE } from "./codes";
import { isImportRule, isStyleElement, rules, sheetText } from "./capture";
import type { IncrementalData, ReplayEvent } from "./events";
import {
	incrementalEvent,
	isTag,
	observeMethod,
	observeProperty,
	onAbort,
} from "./observers";
import { cleanStyleUrls, type MaskPath } from "./privacy";

type RulePatch = Pick<
	Extract<IncrementalData, { source: typeof SOURCE_STYLE_SHEET_RULE }>,
	"adds" | "removes" | "replaceSync"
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
	function adopt(root: Root, list = root.adoptedStyleSheets) {
		const id = idFor(root);
		if (id === undefined || id < 0 || signal.aborted || !list) {
			return;
		}
		const previous = adopted.get(root);
		if (!previous && !list.length) {
			return;
		}
		if (
			previous?.length === list.length &&
			previous.every((s, i) => list[i] === s)
		) {
			return;
		}
		forget(root);
		const current = [...list];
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
		emit(
			incrementalEvent({
				source: SOURCE_ADOPTED_STYLE_SHEET,
				id,
				styles: styles.length ? styles : undefined,
				styleIds,
			})
		);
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
	const readRules = new Map<CSSRule, string>();
	const assignments = new Map<Root, CSSStyleSheet[] | undefined>();
	let scheduled = false;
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
		if (!patch || !beginEdit(sheet)) {
			const replaceSync = sheetText(sheet, maskPath);
			if (replaceSync === undefined) {
				return;
			}
			patch = { replaceSync };
		}
		emit(
			incrementalEvent({ source: SOURCE_STYLE_SHEET_RULE, ...owner, ...patch })
		);
	}
	function schedule() {
		if (!scheduled) {
			scheduled = true;
			queueMicrotask(flush);
		}
	}
	function flush() {
		scheduled = false;
		if (signal.aborted) {
			return;
		}
		for (const [rule, css] of readRules) {
			if (rule.cssText !== css) {
				queueSheetChange(rule.parentStyleSheet, rule);
			}
		}
		readRules.clear();
		const roots = [...assignments.keys()];
		for (const root of roots) {
			const list = assignments.get(root);
			if (assignments.delete(root)) {
				adopt(root, list);
			}
		}
		const changes = [...pending.keys()];
		for (const sheet of changes) {
			const rule = pending.get(sheet);
			if (!pending.delete(sheet)) {
				continue;
			}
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
	}
	function queueSheetChange(sheet: CSSStyleSheet | null, rule?: CSSRule) {
		if (!sheet || signal.aborted) {
			return;
		}
		if (sheet.parentStyleSheet) {
			queueSheetChange(sheet.parentStyleSheet);
			return;
		}
		schedule();
		const single =
			beginEdit(sheet) && (!pending.has(sheet) || pending.get(sheet) === rule);
		pending.set(sheet, single ? rule : undefined);
	}
	const hooks = new WeakMap<object, ReturnType<typeof observeAdoptions>>();
	function observeAdoptions(proto: object) {
		const controller = new AbortController();
		const roots = new Map<object, Root>();
		function queue(target: object, list: unknown) {
			const root = roots.get(target);
			if (!root) {
				return;
			}
			schedule();
			assignments.set(root, Array.isArray(list) ? list : undefined);
		}
		for (const slot of ["get", "set"] as const) {
			observeProperty(
				proto,
				"adoptedStyleSheets",
				slot,
				queue,
				controller.signal
			);
		}
		const group = { controller, roots };
		hooks.set(proto, group);
		return group;
	}
	function watch(root: Root, local: AbortSignal) {
		if (!win) {
			return;
		}
		const proto: object =
			root === doc ? win.Document.prototype : Object.getPrototypeOf(root);
		const list = root.adoptedStyleSheets;
		const group = hooks.get(proto) ?? observeAdoptions(proto);
		group.roots.set(root, root);
		onAbort(local, () => {
			assignments.delete(root);
			forget(root);
			group.roots.delete(root);
			if (!group.roots.size) {
				group.controller.abort();
				hooks.delete(proto);
			}
		});
		adopt(root, list);
		const loaded = ({ target }: Event) => {
			if (
				isTag(target, "link") ||
				(isStyleElement(target) &&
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
		observeProperty(
			win.CSSStyleRule.prototype,
			"style",
			"get",
			(rule) => {
				if (rule instanceof win.CSSStyleRule && !readRules.has(rule)) {
					readRules.set(rule, rule.cssText);
					schedule();
				}
			},
			signal
		);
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
	return { watch, flush, queueSheetChange };
}
