import { EVENT_INCREMENTAL_SNAPSHOT } from "./codes";
import type { IncrementalData, ReplayEvent } from "./events";

export const BLOCK_CLASS = /(?:^|[\t\n\f\r ])rr-block(?:$|[\t\n\f\r ])/;
export const MASK_CLASS = /(?:^|[\t\n\f\r ])rr-mask(?:$|[\t\n\f\r ])/;
export const BLOCKED = "[data-replay-block],.rr-block";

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

export function isElement(node: Node): node is Element {
	return node.nodeType === 1;
}

export function sameOriginDocument(win: Window) {
	return Object.getPrototypeOf(win) === null ? null : win.document;
}

export function isShadowRoot(node: Node): node is ShadowRoot {
	return node.nodeType === 11 && "host" in node;
}
export function composedParent(node: Node): Node | null {
	if (isShadowRoot(node)) {
		return node.host;
	}
	if (node instanceof HTMLFormElement) {
		return Reflect.get(Node.prototype, "parentNode", node);
	}
	return node.parentNode;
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

function observeProperty(
	target: object,
	key: string,
	slot: "set" | "value",
	listener: Listener,
	signal: AbortSignal
) {
	const descriptor = Object.getOwnPropertyDescriptor(target, key);
	if (
		signal.aborted ||
		!descriptor ||
		!(slot === "set" ? descriptor.configurable : descriptor.writable)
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
		lifetime.addEventListener(
			"abort",
			() => {
				listeners.delete(callback);
				if (
					!listeners.size &&
					Object.getOwnPropertyDescriptor(target, key)?.[slot] === wrapped
				) {
					Reflect.defineProperty(target, key, { [slot]: method });
				}
			},
			{ once: true }
		);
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
