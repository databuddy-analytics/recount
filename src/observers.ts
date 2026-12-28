import { EVENT_INCREMENTAL_SNAPSHOT } from "./codes";
import type { IncrementalData, ReplayEvent } from "./events";

export const BLOCK_CLASS = /(?:^|[\t\n\f\r ])rr-block(?:$|[\t\n\f\r ])/;
export const MASK_CLASS = /(?:^|[\t\n\f\r ])rr-mask(?:$|[\t\n\f\r ])/;
export const EDITABLE = '[contenteditable]:not([contenteditable="false"])';
/** Whether visitors can type here. Design mode makes a whole document editable without an attribute. */
export function inEditable(node: Node) {
	const doc = Reflect.get(Node.prototype, "ownerDocument", node) ?? node;
	return (
		("designMode" in doc && doc.designMode === "on") ||
		hasAncestor(node, EDITABLE)
	);
}

export const BLOCKED = "[data-replay-block],.rr-block";

export function onAbort(signal: AbortSignal | undefined, cleanup: () => void) {
	signal?.addEventListener("abort", cleanup, { once: true });
}

export function incrementalEvent(
	data: IncrementalData,
	timestamp = Date.now()
): ReplayEvent {
	return { type: EVENT_INCREMENTAL_SNAPSHOT, timestamp, data };
}

export function recordingGuard(
	config: { active?: () => boolean },
	stopped: () => boolean,
	fail: (error: unknown) => void
) {
	return () => {
		if (stopped()) {
			return false;
		}
		try {
			return (config.active?.() ?? true) && !stopped();
		} catch (error) {
			fail(error);
			return false;
		}
	};
}

function nodeType(target: { nodeType?: unknown } | null | undefined) {
	const type = target?.nodeType;
	if (typeof type === "number") {
		return type;
	}
	if (!target || !("nodeType" in target)) {
		return;
	}
	try {
		return Reflect.get(Node.prototype, "nodeType", target);
	} catch {
		return;
	}
}

export function isNode(target: object | null | undefined): target is Node {
	return nodeType(target) !== undefined;
}

export function isElement(
	target: object | null | undefined
): target is Element {
	return nodeType(target) === 1;
}

export function localName(element: Element) {
	const name = element.localName;
	return typeof name === "string"
		? name
		: Reflect.get(Element.prototype, "localName", element);
}

export function nodeProperty<K extends keyof Node>(
	node: Node,
	key: K
): Node[K] {
	return Reflect.get(Node.prototype, key, node);
}

export function inlineStyle(element: Element) {
	const win = nodeProperty(element, "ownerDocument")?.defaultView;
	if (win && element instanceof win.HTMLElement) {
		return Reflect.get(win.HTMLElement.prototype, "style", element);
	}
	return win && element instanceof win.SVGElement ? element.style : undefined;
}

export function scrollPosition(element: Element) {
	const { scrollLeft: x, scrollTop: y } = element;
	return {
		x:
			typeof x === "number"
				? x
				: Reflect.get(window.Element.prototype, "scrollLeft", element),
		y:
			typeof y === "number"
				? y
				: Reflect.get(window.Element.prototype, "scrollTop", element),
	};
}

export function isTag<K extends keyof HTMLElementTagNameMap>(
	node: object | null | undefined,
	name: K
): node is HTMLElementTagNameMap[K] {
	return (
		isElement(node) &&
		localName(node) === name &&
		Reflect.get(Element.prototype, "namespaceURI", node) ===
			"http://www.w3.org/1999/xhtml"
	);
}

export type Field = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

export function isField(node: object | null | undefined): node is Field {
	return (
		isTag(node, "input") || isTag(node, "textarea") || isTag(node, "select")
	);
}

export function sameOriginDocument(win: Window) {
	return Object.getPrototypeOf(win) === null ? null : win.document;
}

export function isShadowRoot(node: Node): node is ShadowRoot {
	return node.nodeType === 11 && "host" in node;
}
export function composedParent(node: Node): Node | null {
	return isShadowRoot(node) ? node.host : nodeProperty(node, "parentNode");
}

export function hasAncestor(node: Node, selector: string): boolean {
	let current: Node | null = node;
	while (current) {
		const el = isElement(current) ? current : current.parentElement;
		if (el && Element.prototype.closest.call(el, selector)) {
			return true;
		}
		const root: Node = Node.prototype.getRootNode.call(current);
		current = isShadowRoot(root) ? root.host : null;
	}
	return false;
}

type Listener = (receiver: object, result: unknown, args: unknown[]) => void;
const observers = new WeakMap<
	object,
	(listener: Listener, signal: AbortSignal) => void
>();

export function observeProperty(
	target: object,
	key: string,
	slot: "get" | "set" | "value",
	listener: Listener,
	signal: AbortSignal
) {
	const descriptor = Object.getOwnPropertyDescriptor(target, key);
	if (
		signal.aborted ||
		!descriptor ||
		!(slot === "value" ? descriptor.writable : descriptor.configurable)
	) {
		return;
	}
	const method = descriptor[slot];
	if (typeof method !== "function") {
		return;
	}
	const active = observers.get(method);
	if (active) {
		active(listener, signal);
		return;
	}
	const listeners = new Set<Listener>();
	const wrapped = new Proxy(method, {
		apply(original, receiver, args) {
			const result: unknown = Reflect.apply(original, receiver, args);
			for (const notify of listeners) {
				try {
					notify(receiver, result, args);
				} catch {
					continue;
				}
			}
			return result;
		},
	});
	if (!Reflect.defineProperty(target, key, { [slot]: wrapped })) {
		return;
	}
	function subscribe(callback: Listener, lifetime: AbortSignal) {
		listeners.add(callback);
		onAbort(lifetime, () => {
			listeners.delete(callback);
			if (
				!listeners.size &&
				Object.getOwnPropertyDescriptor(target, key)?.[slot] === wrapped
			) {
				Reflect.defineProperty(target, key, { [slot]: method });
			}
		});
	}
	observers.set(wrapped, subscribe);
	subscribe(listener, signal);
}

export function observeMethod(
	target: object,
	key: string,
	listener: Listener,
	signal: AbortSignal
) {
	observeProperty(target, key, "value", listener, signal);
}

export function observeSetter(
	target: object,
	key: string,
	changed: (receiver: object) => void,
	signal: AbortSignal
) {
	observeProperty(target, key, "set", (receiver) => changed(receiver), signal);
}
