import { isMovement } from "./actions";
import { reasons } from "./codes";
import {
	BLOCKED,
	composedParent,
	hasAncestor,
	observeMethod,
} from "./observers";
import { observeActivity } from "./interactions";
import { cleanReplayUrl } from "./privacy";
import type { RecordOptions } from "./record";
import {
	activity,
	describeTarget,
	nearestControl,
	movement,
	type Signal,
	type TimelineEvent,
	type TimelineOptions,
} from "./timeline";

export {
	extractTimeline,
	type ActionTarget,
	type TimelineEvent,
	type TimelineOptions,
} from "./timeline";

export interface HeadlessOptions
	extends
		TimelineOptions,
		Pick<
			RecordOptions,
			| "active"
			| "signal"
			| "onError"
			| "recordPointer"
			| "recordScroll"
			| "recordSelection"
			| "recordMedia"
		> {
	emit: (event: TimelineEvent) => void;
	recordInputs?: boolean;
	recordErrors?: boolean;
}

function controlFor(node: Node) {
	return nearestControl(node, composedParent, (current) =>
		current instanceof Element
			? describeTarget(current.localName, (key) =>
					Element.prototype.getAttribute.call(current, key)
				)
			: undefined
	);
}

function observeForms(
	options: AddEventListenerOptions,
	idFor: (node: Node) => number | undefined,
	send: (event: Signal) => void
) {
	let editing: number | undefined;
	function handle(event: Event) {
		const field = event.composedPath()[0];
		if (
			!(field instanceof Element) ||
			Element.prototype.matches.call(field, ".rr-ignore")
		) {
			return;
		}
		if (event.type === "blur") {
			editing = undefined;
			return;
		}
		const nodeId = idFor(field);
		if (nodeId === undefined) {
			return;
		}
		const userTriggered = event.isTrusted;
		if (event.type === "submit" || event.type === "reset") {
			editing = undefined;
			send({
				kind: event.type,
				nodeId,
				target: controlFor(field),
				userTriggered,
			});
			return;
		}
		if (!(
			field instanceof HTMLInputElement ||
			field instanceof HTMLSelectElement ||
			field instanceof HTMLTextAreaElement
		)) {
			return;
		}
		if (event.type === "invalid") {
			editing = undefined;
			const reason = reasons.find((key) => field.validity[key]);
			send({
				kind: "invalid",
				nodeId,
				target: controlFor(field),
				userTriggered,
				reason,
			});
			return;
		}
		const checked =
			field instanceof HTMLInputElement &&
			(field.type === "checkbox" || field.type === "radio")
				? field.checked
				: undefined;
		const duplicate =
			editing === nodeId && (checked === undefined || event.type === "change");
		editing = event.type === "input" ? nodeId : undefined;
		if (duplicate) {
			return;
		}
		send({
			kind: "input",
			nodeId,
			target: controlFor(field),
			userTriggered,
			checked,
		});
	}
	for (const name of [
		"input",
		"change",
		"blur",
		"submit",
		"reset",
		"invalid",
	]) {
		document.addEventListener(name, handle, options);
	}
}

export function recordHeadless(config: HeadlessOptions): { stop: () => void } {
	let flush: (() => void) | undefined;
	let controller: AbortController | undefined;
	const { signal } = config;
	function disconnect() {
		flush = undefined;
		controller?.abort();
		signal?.removeEventListener("abort", disconnect);
	}
	function stop() {
		const drain = flush;
		flush = undefined;
		try {
			drain?.();
		} finally {
			disconnect();
		}
	}
	if (
		signal?.aborted ||
		typeof window === "undefined" ||
		typeof document === "undefined" ||
		typeof AbortController === "undefined"
	) {
		return { stop };
	}

	controller = new AbortController();
	const local = controller.signal;
	signal?.addEventListener("abort", disconnect, { once: true });
	const options = { signal: local, passive: true, capture: true };
	const ids = new WeakMap<Node, number>();
	let lastId = 0;
	const start = performance.now();
	function fail(error: unknown) {
		disconnect();
		if (!config.onError) {
			throw error;
		}
		config.onError(error);
	}
	let path: string | undefined;
	function active() {
		if (local.aborted) {
			return false;
		}
		try {
			return (config.active?.() ?? true) && !local.aborted;
		} catch (error) {
			fail(error);
			return false;
		}
	}
	function idFor(node: Node) {
		if (!active() || !node.isConnected || hasAncestor(node, BLOCKED)) {
			return;
		}
		let id = ids.get(node);
		if (!id) {
			id = ++lastId;
			ids.set(node, id);
		}
		return id;
	}
	function send(event: Signal) {
		if (!active()) {
			return;
		}
		if (event.kind !== "page" && path !== location.pathname) {
			recordPage();
			if (!active() || path === undefined) {
				return;
			}
		}
		try {
			config.emit({
				...event,
				offsetMs: Math.round(performance.now() - start),
			});
		} catch (error) {
			fail(error);
		}
	}
	function recordPage() {
		if (!active() || location.pathname === path) {
			return;
		}
		path = location.pathname;
		send({
			kind: "page",
			url: cleanReplayUrl(location.href, config.maskPath),
			width: innerWidth,
			height: innerHeight,
		});
	}
	try {
		recordPage();
		if (local.aborted) {
			return { stop };
		}
		window.addEventListener("popstate", recordPage, options);
		for (const name of ["pushState", "replaceState"]) {
			observeMethod(History.prototype, name, recordPage, local);
		}
		document.addEventListener(
			"visibilitychange",
			() => send({ kind: "visibility", hidden: document.hidden }),
			options
		);
		for (const name of ["online", "offline"]) {
			window.addEventListener(
				name,
				() => send({ kind: "connection", online: name === "online" }),
				options
			);
		}
		if (config.recordErrors !== false) {
			window.addEventListener(
				"error",
				(event) => {
					const target = event.target;
					if (target instanceof Element) {
						if (idFor(target) !== undefined) {
							send({
								kind: "error",
								category: "resource",
								target: controlFor(target),
							});
						}
					} else if (target === window) {
						send({ kind: "error", category: "exception" });
					}
				},
				options
			);
			window.addEventListener(
				"unhandledrejection",
				() => send({ kind: "error", category: "rejection" }),
				options
			);
		}
		if (config.recordInputs !== false) {
			observeForms(options, idFor, send);
		}
		flush = observeActivity(
			document,
			{
				view: window,
				options,
				idFor,
				send(data, node, trusted) {
					const target = node && controlFor(node);
					if (isMovement(data)) {
						for (const point of data.positions) {
							send(movement(data, point, target));
						}
						return;
					}
					const event = activity(data, target, trusted);
					if (event) {
						send(event);
					}
				},
			},
			{ ...config, recordMovement: config.recordMovement === true }
		);
	} catch (error) {
		disconnect();
		throw error;
	}
	return { stop };
}
