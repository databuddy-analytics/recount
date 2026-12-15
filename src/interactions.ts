import { observeSetter } from "./observers";
import {
	EVENT_INCREMENTAL_SNAPSHOT,
	MEDIA_PAUSE,
	MEDIA_PLAY,
	MEDIA_RATE_CHANGE,
	MEDIA_SEEKED,
	MEDIA_VOLUME_CHANGE,
	MOUSE_BLUR,
	MOUSE_CLICK,
	MOUSE_CONTEXT_MENU,
	MOUSE_DBL_CLICK,
	MOUSE_DOWN,
	MOUSE_FOCUS,
	MOUSE_TOUCH_CANCEL,
	MOUSE_TOUCH_END,
	MOUSE_TOUCH_START,
	MOUSE_UP,
	POINTER_PEN,
	POINTER_TOUCH,
	SOURCE_DRAG,
	SOURCE_INPUT,
	SOURCE_MEDIA_INTERACTION,
	SOURCE_MOUSE_INTERACTION,
	SOURCE_MOUSE_MOVE,
	SOURCE_SCROLL,
	SOURCE_SELECTION,
	SOURCE_TOUCH_MOVE,
	SOURCE_VIEWPORT_RESIZE,
} from "./codes";
import type { RecordOptions } from "./record";
import {
	type ReplayEvent,
	type IncrementalData,
	type InputData,
	type MouseInteractions,
	pointerInterval,
	scrollInterval,
	type SelectionRange,
} from "./events";
import { maskInput } from "./privacy";

function sampleChanges(
	interval: number,
	signal: AbortSignal,
	read: () => void
) {
	let previous = Number.NEGATIVE_INFINITY;
	let timer: number | undefined;
	const capture = () => {
		timer = undefined;
		previous = performance.now();
		read();
	};
	signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
	return {
		schedule() {
			if (timer !== undefined) {
				return;
			}
			const wait = previous + interval - performance.now();
			if (wait > 0) {
				timer = window.setTimeout(capture, wait);
			} else {
				capture();
			}
		},
		flush() {
			if (timer !== undefined && !signal.aborted) {
				clearTimeout(timer);
				capture();
			}
		},
	};
}

const interactions = {
	pointerdown: MOUSE_DOWN,
	pointerup: MOUSE_UP,
	pointercancel: MOUSE_TOUCH_CANCEL,
	click: MOUSE_CLICK,
	dblclick: MOUSE_DBL_CLICK,
	contextmenu: MOUSE_CONTEXT_MENU,
	focus: MOUSE_FOCUS,
	blur: MOUSE_BLUR,
} as const;
const media = {
	play: MEDIA_PLAY,
	pause: MEDIA_PAUSE,
	seeked: MEDIA_SEEKED,
	volumechange: MEDIA_VOLUME_CHANGE,
	ratechange: MEDIA_RATE_CHANGE,
} as const;

type Motion = Extract<IncrementalData, { positions: unknown }>;
interface PointerSample {
	target: Node;
	id: number;
	source: Motion["source"];
	x: number;
	y: number;
	trusted: boolean;
	at: number;
}

interface Capture {
	view: Window & typeof globalThis;
	options: AddEventListenerOptions & { signal: AbortSignal };
	idFor: (node: Node) => number | undefined;
	send: (data: IncrementalData, target?: Node, trusted?: boolean) => void;
	motion?: ReturnType<typeof batchMotion>;
}

function flushOnHide(
	view: Window,
	options: AddEventListenerOptions,
	flush: () => void
) {
	view.addEventListener("pagehide", flush, options);
	view.addEventListener(
		"visibilitychange",
		() => {
			if (view.document.visibilityState === "hidden") {
				flush();
			}
		},
		options
	);
}

function observeInputs(
	root: Document | ShadowRoot,
	{ view, options, idFor, send }: Capture,
	onChange: boolean
) {
	const lastInput = new WeakMap<Element, InputData>();
	let pending: HTMLInputElement | HTMLTextAreaElement | undefined;
	const input = (target: object, userTriggered = false) => {
		const field =
			target instanceof view.HTMLOptionElement
				? target.closest("select")
				: target;
		if (field === pending) {
			pending = undefined;
		}
		if (
			!(
				field instanceof view.HTMLInputElement ||
				field instanceof view.HTMLTextAreaElement ||
				field instanceof view.HTMLSelectElement
			) ||
			field.classList.contains("rr-ignore")
		) {
			return;
		}
		const id = idFor(field);
		if (id === undefined || id < 0) {
			return;
		}
		const text =
			field instanceof view.HTMLSelectElement ? "" : maskInput(field.value);
		const isChecked = field instanceof view.HTMLInputElement && field.checked;
		const last = lastInput.get(field);
		if (
			last?.id === id &&
			last.text === text &&
			last.isChecked === isChecked &&
			!(isChecked && field.type === "radio") &&
			last.userTriggered === userTriggered
		) {
			return;
		}
		const data = {
			source: SOURCE_INPUT,
			id,
			text,
			isChecked,
			userTriggered,
		} as const;
		lastInput.set(field, data);
		send(data);
	};
	function commit() {
		if (pending) {
			input(pending, true);
		}
	}
	if (onChange) {
		flushOnHide(view, options, commit);
	}
	root.addEventListener(
		"input",
		(event) => {
			const field = event.composedPath()[0];
			if (
				event.isTrusted &&
				(field instanceof view.HTMLTextAreaElement ||
					(field instanceof view.HTMLInputElement && field.type !== "radio")) &&
				field.getRootNode() === root
			) {
				if (onChange) {
					pending = idFor(field) === undefined ? undefined : field;
				} else {
					input(field, true);
				}
			}
		},
		options
	);
	const resets = new Map<Event, HTMLFormElement>();
	function flushResets() {
		for (const [event, form] of resets) {
			if (!event.defaultPrevented && !options.signal.aborted) {
				const fields = Reflect.get(
					view.HTMLFormElement.prototype,
					"elements",
					form
				);
				for (const field of fields) {
					input(field);
				}
			}
		}
		resets.clear();
	}
	root.addEventListener(
		"reset",
		(event) => {
			if (event.target instanceof view.HTMLFormElement) {
				if (!resets.size) {
					queueMicrotask(flushResets);
				}
				resets.set(event, event.target);
			}
		},
		options
	);
	root.addEventListener(
		"change",
		(event) => {
			const field = event.composedPath()[0];
			if (field instanceof view.Element && field.getRootNode() === root) {
				input(field, event.isTrusted);
			}
		},
		options
	);

	function drain() {
		flushResets();
		commit();
	}
	if (root !== view.document) {
		return drain;
	}
	const { signal } = options;
	observeSetter(view.HTMLInputElement.prototype, "value", input, signal);
	observeSetter(view.HTMLInputElement.prototype, "checked", input, signal);
	observeSetter(view.HTMLTextAreaElement.prototype, "value", input, signal);
	observeSetter(view.HTMLSelectElement.prototype, "value", input, signal);
	observeSetter(
		view.HTMLSelectElement.prototype,
		"selectedIndex",
		input,
		signal
	);
	observeSetter(view.HTMLOptionElement.prototype, "selected", input, signal);
	return drain;
}

function sampleMotion(
	signal: AbortSignal,
	consume: (sample: PointerSample) => void,
	flushBatch?: () => void
) {
	let pending: PointerSample | undefined;
	let previousSource: Motion["source"] | undefined;
	const movement = sampleChanges(pointerInterval, signal, () => {
		const sample = pending;
		pending = undefined;
		if (sample) {
			consume(sample);
		}
	});
	function flush() {
		movement.flush();
		flushBatch?.();
	}
	return {
		add(sample: PointerSample) {
			if (flushBatch && sample.source !== previousSource) {
				flush();
				previousSource = sample.source;
			}
			pending = sample;
			movement.schedule();
		},
		flush,
	};
}

function batchMotion(
	signal: AbortSignal,
	idFor: Capture["idFor"],
	send: (data: Motion, timestamp: number) => void
) {
	let samples: PointerSample[] = [];
	const batch = sampleChanges(500, signal, () => {
		const timestamp = Date.now();
		const positions: Motion["positions"] = [];
		const first = samples[0];
		for (const { x, y, id, target, at } of samples) {
			if (!target.isConnected || idFor(target) === id) {
				positions.push({ id, x, y, timeOffset: at - timestamp });
			}
		}
		samples = [];
		if (first && positions.length) {
			send({ source: first.source, positions }, timestamp);
		}
	});
	return sampleMotion(
		signal,
		(sample) => {
			if (idFor(sample.target) === sample.id) {
				samples.push(sample);
				batch.schedule();
			}
		},
		batch.flush
	);
}

function observePointer(
	{ view, options, idFor, send, motion }: Capture,
	recordMovement: boolean
) {
	const doc = view.document;
	const targetNode = (event: Event) => {
		const target = event.composedPath()[0];
		if (target instanceof view.HTMLOptionElement) {
			return target.closest("select");
		}
		return target instanceof view.Node ? target : null;
	};
	const movement =
		motion ??
		sampleMotion(options.signal, (sample) => {
			if (idFor(sample.target) !== sample.id) {
				return;
			}
			const { x, y, id, source } = sample;
			send(
				{ source, positions: [{ id, x, y, timeOffset: 0 }] },
				sample.target,
				sample.trusted
			);
		});
	for (const [name, action] of Object.entries(interactions)) {
		doc.addEventListener(
			name,
			(event) => {
				movement.flush();
				const target = targetNode(event);
				const id = target ? idFor(target) : undefined;
				if (
					!target ||
					id === undefined ||
					(id < 0 && (event.isTrusted || action !== MOUSE_CLICK))
				) {
					return;
				}
				const point = event instanceof view.MouseEvent ? event : undefined;
				const pointer =
					event instanceof view.PointerEvent ? event.pointerType : undefined;
				let type: MouseInteractions = action;
				if (pointer === "touch") {
					if (action === MOUSE_DOWN) {
						type = MOUSE_TOUCH_START;
					} else if (action === MOUSE_UP) {
						type = MOUSE_TOUCH_END;
					}
				}
				send(
					{
						source: SOURCE_MOUSE_INTERACTION,
						id,
						type,
						x: point?.clientX,
						y: point?.clientY,
						pointerType:
							pointer === "pen"
								? POINTER_PEN
								: pointer === "touch"
									? POINTER_TOUCH
									: undefined,
					},
					target,
					event.isTrusted
				);
			},
			options
		);
	}
	const move = (event: PointerEvent | DragEvent) => {
		const target = targetNode(event);
		if (!target) {
			return;
		}
		const id = idFor(target);
		if (id === undefined || id < 0) {
			return;
		}
		const source =
			event instanceof view.PointerEvent
				? event.pointerType === "touch"
					? SOURCE_TOUCH_MOVE
					: SOURCE_MOUSE_MOVE
				: SOURCE_DRAG;
		movement.add({
			target,
			id,
			source,
			x: event.clientX,
			y: event.clientY,
			trusted: event.isTrusted,
			at: Date.now(),
		});
	};
	if (recordMovement) {
		doc.addEventListener("pointermove", move, options);
		doc.addEventListener("drag", move, options);
	}
	if (motion) {
		flushOnHide(view, options, motion.flush);
	}
	return movement.flush;
}

function observeSelection({ view, options, idFor, send }: Capture) {
	const doc = view.document;
	let selected = false;
	function captureSelection() {
		const selection = doc.getSelection();
		if (!selection || (!selected && selection.isCollapsed)) {
			return;
		}
		const ranges: SelectionRange[] = [];
		for (let i = 0; i < selection.rangeCount; i++) {
			const range = selection.getRangeAt(i);
			const start = idFor(range.startContainer);
			const end = idFor(range.endContainer);
			if (start !== undefined && end !== undefined && start >= 0 && end >= 0) {
				ranges.push({
					start,
					end,
					startOffset: range.startOffset,
					endOffset: range.endOffset,
				});
			}
		}
		if (!selected && ranges.length === 0) {
			return;
		}
		selected = !selection.isCollapsed && ranges.length > 0;
		send({ source: SOURCE_SELECTION, ranges });
	}
	doc.addEventListener("selectionchange", captureSelection, options);
	captureSelection();
}

export function observeInteractions(
	root: Document | ShadowRoot,
	idFor: (node: Node) => number | undefined,
	emit: (event: ReplayEvent) => void,
	signal: AbortSignal,
	config: RecordOptions
) {
	const doc = "defaultView" in root ? root : root.ownerDocument;
	const view = doc.defaultView;
	if (!view || signal.aborted) {
		return;
	}
	const options = { capture: true, passive: true, signal };
	const send = (data: IncrementalData, timestamp = Date.now()) => {
		if (!signal.aborted) {
			emit({
				type: EVENT_INCREMENTAL_SNAPSHOT,
				data,
				timestamp,
			});
		}
	};

	const capture: Capture = {
		view,
		options,
		idFor: config.active
			? (target) => (config.active?.() ? idFor(target) : undefined)
			: idFor,
		send(data) {
			capture.motion?.flush();
			send(data);
		},
	};
	if (root === doc && config.recordPointer !== false) {
		capture.motion = batchMotion(signal, capture.idFor, send);
	}
	const drains =
		config.recordInputs === false
			? []
			: [observeInputs(root, capture, config.recordInputs === "change")];
	return observeActivity(root, capture, config, drains);
}

export function observeActivity(
	root: Document | ShadowRoot,
	capture: Capture,
	config: Pick<
		RecordOptions,
		"recordPointer" | "recordMedia" | "recordScroll" | "recordSelection"
	> & { recordMovement?: boolean },
	drains: (() => void)[] = []
) {
	const { view, options, idFor, send } = capture;
	const { signal } = options;
	const doc = view.document;
	function drain() {
		for (const flush of drains) {
			flush();
		}
	}
	if (config.recordScroll !== false) {
		const pending = new Set<Node>();
		const scroll = sampleChanges(scrollInterval, signal, () => {
			for (const target of pending) {
				const id = idFor(target);
				if (id === undefined || id < 0) {
					continue;
				}
				if (target === doc) {
					send(
						{
							source: SOURCE_SCROLL,
							id,
							x: view.scrollX,
							y: view.scrollY,
						},
						target
					);
				} else if (target instanceof view.Element) {
					send(
						{
							source: SOURCE_SCROLL,
							id,
							x: target.scrollLeft,
							y: target.scrollTop,
						},
						target
					);
				}
			}
			pending.clear();
		});
		drains.push(scroll.flush);
		root.addEventListener(
			"scroll",
			(event) => {
				if (event.target instanceof view.Node) {
					pending.add(event.target);
					scroll.schedule();
				}
			},
			options
		);
	}
	if (config.recordMedia !== false) {
		for (const [name, type] of Object.entries(media)) {
			root.addEventListener(
				name,
				(event) => {
					const target = event.target;
					if (!(target instanceof view.HTMLMediaElement)) {
						return;
					}
					const id = idFor(target);
					if (id !== undefined && id >= 0) {
						const { currentTime, volume, muted, loop, playbackRate } = target;
						send(
							{
								source: SOURCE_MEDIA_INTERACTION,
								id,
								type,
								currentTime,
								volume,
								muted,
								loop,
								playbackRate,
							},
							target
						);
					}
				},
				options
			);
		}
	}
	if (root !== doc) {
		return drain;
	}

	if (config.recordPointer !== false) {
		drains.push(observePointer(capture, config.recordMovement !== false));
	}
	if (config.recordSelection !== false) {
		observeSelection(capture);
	}
	if (view === view.top) {
		const resize = sampleChanges(200, signal, () => {
			send({
				source: SOURCE_VIEWPORT_RESIZE,
				width: view.innerWidth,
				height: view.innerHeight,
			});
		});
		drains.push(resize.flush);
		view.addEventListener("resize", resize.schedule, options);
	}
	return drain;
}
