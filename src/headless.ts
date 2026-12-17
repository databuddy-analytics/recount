import { isMovement } from "./actions";
import { reasons } from "./codes";
import {
	BLOCKED,
	composedParent,
	hasAncestor,
	isElement,
	localName,
	isField,
	isNode,
	isShadowRoot,
	isTag,
	observeMethod,
	onAbort,
	recordingGuard,
} from "./observers";
import { type NodeLookup, observeActivity } from "./interactions";
import { cleanReplayUrl } from "./privacy";
import type { RecordOptions } from "./record";
import {
	type ActionTarget,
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
		Pick<TimelineOptions, "maskPath" | "recordMovement" | "includeContext">,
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

function describeElement(current: Node) {
	return isElement(current)
		? describeTarget(
				localName(current),
				(key) => Element.prototype.getAttribute.call(current, key),
				() =>
					Element.prototype.closest
						.call(current, "label:not([for])")
						?.getAttribute("data-replay-label")
			)
		: undefined;
}

function observeForms(
	options: AddEventListenerOptions,
	idFor: (node: Node) => number | undefined,
	controlFor: (node: Node) => ActionTarget | undefined,
	send: (event: Signal) => void
) {
	let editing: { nodeId: number; label?: string; context?: string } | undefined;
	const forms = ["input", "change", "blur", "submit", "reset", "invalid"];
	const watched = new WeakSet<ShadowRoot>();
	function discover(event: Event) {
		if (!isElement(event.target) || !event.target.shadowRoot) {
			return;
		}
		for (const node of event.composedPath()) {
			if (isNode(node) && isShadowRoot(node) && !watched.has(node)) {
				watched.add(node);
				for (const name of forms) {
					node.addEventListener(name, handle, options);
				}
			}
		}
	}
	function handle(event: Event) {
		const path = event.composedPath();
		if (event.currentTarget !== document && path.includes(document)) {
			return;
		}
		const field = path[0];
		if (
			!isElement(field) ||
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
		if (!isField(field)) {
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
			isTag(field, "input") &&
			(field.type === "checkbox" || field.type === "radio")
				? field.checked
				: undefined;
		const target = controlFor(field);
		const duplicate =
			editing?.nodeId === nodeId &&
			editing.label === target?.label &&
			editing.context === target?.context &&
			(checked === undefined || event.type === "change");
		editing =
			event.type === "input"
				? { nodeId, label: target?.label, context: target?.context }
				: undefined;
		if (duplicate) {
			return;
		}
		send({
			kind: "input",
			nodeId,
			target,
			userTriggered,
			checked,
		});
	}
	for (const name of ["click", "focus", "input"]) {
		document.addEventListener(name, discover, options);
	}
	for (const name of forms) {
		document.addEventListener(name, handle, options);
	}
}

export function recordHeadless(config: HeadlessOptions): { stop: () => void } {
	let observer: ReturnType<typeof observeActivity> | undefined;
	let controller: AbortController | undefined;
	const { signal } = config;
	function disconnect() {
		observer = undefined;
		controller?.abort();
		signal?.removeEventListener("abort", disconnect);
	}
	function stop() {
		const drain = observer?.drain;
		observer = undefined;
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
	onAbort(signal, disconnect);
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
	const active = recordingGuard(config, () => local.aborted, fail);
	function controlFor(node: Node) {
		return nearestControl(
			node,
			composedParent,
			describeElement,
			config.includeContext
		);
	}
	const idFor: NodeLookup = (node, mode) => {
		if (!active() || hasAncestor(node, BLOCKED)) {
			return;
		}
		if (mode === "queued") {
			return ids.get(node);
		}
		if (
			Node.prototype.getRootNode.call(node, { composed: true }) !== document
		) {
			return;
		}
		let id = ids.get(node);
		if (!id) {
			id = ++lastId;
			ids.set(node, id);
		}
		return id;
	};
	function send(event: Signal) {
		if (event.kind !== "scroll") {
			observer?.flushMotion();
		}
		emit(event);
	}
	function emit(event: Signal) {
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
					if (isElement(target)) {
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
			observeForms(options, idFor, controlFor, send);
		}
		observer = observeActivity(
			document,
			{
				view: window,
				options,
				idFor,
				controlFor,
				send(data, target, trusted) {
					if (isMovement(data)) {
						for (const point of data.positions) {
							emit(movement(data, point, target));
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
