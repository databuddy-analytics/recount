import type { Movement } from "./actions";
import type { ActionTarget } from "./timeline";
import {
	type Field,
	incrementalEvent,
	inEditable,
	isElement,
	isField,
	isNode,
	isTag,
	observeMethod,
	observeSetter,
	onAbort,
	scrollPosition,
} from "./observers";
import {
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
import {
	createRepeatFinder,
	hidesScroll,
	markEdited,
	maskEditable,
	maskField,
} from "./privacy";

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
	onAbort(signal, () => clearTimeout(timer));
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
/** Milliseconds a video may lag behind what was recorded of it. */
const LATE_START = 300;
const media = {
	play: MEDIA_PLAY,
	playing: MEDIA_PLAY,
	pause: MEDIA_PAUSE,
	seeked: MEDIA_SEEKED,
	volumechange: MEDIA_VOLUME_CHANGE,
	ratechange: MEDIA_RATE_CHANGE,
} as const;

interface PointerSample {
	target: Node;
	control?: ActionTarget;
	id: number;
	source: Movement["source"];
	x: number;
	y: number;
	trusted: boolean;
	at: number;
}

type Affected = (node: Node) => boolean;
export type NodeLookup = (
	node: Node,
	mode?: "flush" | "queued" | "commit"
) => number | undefined;

interface Capture {
	view: Window & typeof globalThis;
	options: AddEventListenerOptions & { signal: AbortSignal };
	idFor: NodeLookup;
	controlFor?: (node: Node) => ActionTarget | undefined;
	send: (
		data: IncrementalData,
		control?: ActionTarget,
		trusted?: boolean
	) => void;
	motion?: ReturnType<typeof batchMotion>;
}

function observeInputs(
	{ view, options, idFor, send }: Capture,
	onChange: boolean
) {
	const { signal } = options;
	const lastInput = new WeakMap<Element, InputData>();
	const edits = createRepeatFinder();
	let pending: { field: Element; data: InputData } | undefined;
	let typing: Event | undefined;
	let fallback: number | undefined;

	function publish(field: Element, data: InputData, typed = false) {
		const last = lastInput.get(field);
		if (!typed) {
			edits.forget(field);
		} else if (
			edits.repeats(
				field,
				[data.text, data.isChecked, data.userTriggered].join()
			)
		) {
			return;
		}
		if (
			!typed &&
			last?.id === data.id &&
			last.text === data.text &&
			last.isChecked === data.isChecked &&
			last.userTriggered === data.userTriggered &&
			!(data.isChecked && isTag(field, "input") && field.type === "radio")
		) {
			return;
		}
		lastInput.set(field, data);
		send(data);
	}
	function commit() {
		const edit = pending;
		pending = undefined;
		if (
			edit &&
			!edit.field.classList.contains("rr-ignore") &&
			idFor(edit.field, "commit") === edit.data.id
		) {
			publish(edit.field, edit.data, true);
		}
	}
	function finishInput() {
		clearTimeout(fallback);
		typing = undefined;
		if (!onChange) {
			commit();
		}
	}
	function input(target: object, userTriggered = false, event?: Event) {
		const field = isTag(target, "option") ? target.closest("select") : target;
		if (!isField(field)) {
			return;
		}
		markEdited(field);
		record(field, userTriggered, event);
	}
	function record(field: Field, userTriggered = false, event?: Event) {
		if (event) {
			pending = undefined;
		} else if (pending?.field === field) {
			if (userTriggered) {
				return commit();
			}
			if (typing?.eventPhase) {
				if (
					!field.classList.contains("rr-ignore") &&
					idFor(field, "queued") === pending.data.id
				) {
					pending.data.text = maskField(field);
					pending.data.isChecked = isTag(field, "input") && field.checked;
				}
				return;
			}
			commit();
		}
		if (field.classList.contains("rr-ignore")) {
			return;
		}
		const id = idFor(field, "flush");
		if (id === undefined || id < 0) {
			return;
		}
		const data: InputData = {
			source: SOURCE_INPUT,
			id,
			text: isTag(field, "select") ? "" : maskField(field),
			isChecked: isTag(field, "input") && field.checked,
			userTriggered,
		};
		if (event && !signal.aborted) {
			typing = event;
			pending = { field, data };
			fallback = window.setTimeout(finishInput, 0);
		} else {
			publish(field, data);
		}
	}
	onAbort(signal, () => clearTimeout(fallback));
	if (onChange) {
		view.addEventListener(
			"blur",
			(event) => {
				if (pending && event.composedPath()[0] === pending.field) {
					commit();
				}
			},
			options
		);
	}
	view.addEventListener(
		"focus",
		(event) => {
			const field = event.composedPath()[0];
			if (isField(field)) {
				lastInput.delete(field);
				edits.forget(field);
			}
		},
		options
	);
	view.addEventListener(
		"input",
		(event) => {
			const field = event.composedPath()[0];
			if (
				event.isTrusted &&
				(isTag(field, "textarea") ||
					(isTag(field, "input") && field.type !== "radio"))
			) {
				finishInput();
				if (pending && pending.field !== field) {
					commit();
				}
				input(field, true, event);
			}
		},
		options
	);
	view.addEventListener(
		"input",
		(event) => {
			if (typing === event) {
				finishInput();
			}
		},
		{ signal }
	);

	const resets = new Map<Event, HTMLFormElement>();
	function flushResets() {
		for (const [event, form] of resets) {
			if (!event.defaultPrevented && !signal.aborted) {
				const fields = Reflect.get(
					view.HTMLFormElement.prototype,
					"elements",
					form
				);
				for (const field of fields) {
					if (isField(field)) {
						markEdited(field, false);
						record(field);
					}
				}
			}
		}
		resets.clear();
	}
	function watch(root: Document | ShadowRoot, local: AbortSignal) {
		const listen = { ...options, signal: local };
		root.addEventListener(
			"reset",
			(event) => {
				if (isTag(event.target, "form")) {
					if (!resets.size) {
						queueMicrotask(flushResets);
					}
					resets.set(event, event.target);
				}
			},
			listen
		);
		const source = root === view.document ? view : root;
		source.addEventListener(
			"change",
			(event) => {
				const field = event.composedPath()[0];
				if (isNode(field) && field.getRootNode() === root) {
					input(field, event.isTrusted);
				}
			},
			listen
		);
	}
	function drain() {
		flushResets();
		commit();
	}
	function commitMoved(affected: Affected) {
		if (pending && affected(pending.field)) {
			commit();
		}
	}
	const field = view.HTMLInputElement.prototype;
	for (const name of ["checked", "valueAsDate", "valueAsNumber"]) {
		observeSetter(field, name, input, signal);
	}
	for (const proto of [field, view.HTMLTextAreaElement.prototype]) {
		observeSetter(proto, "value", input, signal);
		observeMethod(proto, "setRangeText", (target) => input(target), signal);
	}
	for (const name of ["stepUp", "stepDown"]) {
		observeMethod(field, name, (target) => input(target), signal);
	}
	observeSetter(view.HTMLSelectElement.prototype, "value", input, signal);
	observeSetter(
		view.HTMLSelectElement.prototype,
		"selectedIndex",
		input,
		signal
	);
	observeSetter(view.HTMLOptionElement.prototype, "selected", input, signal);
	return { watch, drain, commitMoved };
}

function sampleMotion(
	signal: AbortSignal,
	consume: (sample: PointerSample) => void,
	batch?: { samples: PointerSample[]; flush: () => void }
) {
	let pending: PointerSample | undefined;
	let previousSource: Movement["source"] | undefined;
	const movement = sampleChanges(pointerInterval, signal, () => {
		const sample = pending;
		pending = undefined;
		if (sample) {
			consume(sample);
		}
	});
	function flush(affected?: Affected) {
		if (
			affected &&
			!(pending && affected(pending.target)) &&
			!batch?.samples.some((sample) => affected(sample.target))
		) {
			return;
		}
		movement.flush();
		batch?.flush();
	}
	return {
		add(sample: PointerSample) {
			if (batch && sample.source !== previousSource) {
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
	idFor: NodeLookup,
	send: (data: Movement, timestamp: number) => void
) {
	const samples: PointerSample[] = [];
	const batch = sampleChanges(500, signal, () => {
		const timestamp = Date.now();
		const positions: Movement["positions"] = [];
		const first = samples[0];
		for (const { x, y, id, target, at } of samples) {
			if (idFor(target, "queued") === id) {
				positions.push({ id, x, y, timeOffset: at - timestamp });
			}
		}
		samples.length = 0;
		if (first && positions.length) {
			send({ source: first.source, positions }, timestamp);
		}
	});
	return sampleMotion(
		signal,
		(sample) => {
			samples.push(sample);
			batch.schedule();
		},
		{ samples, flush: batch.flush }
	);
}

function hasCoordinates(
	event: Event
): event is Event & Pick<MouseEvent, "clientX" | "clientY"> {
	return (
		!("pointerId" in event && event.pointerId === -1) &&
		"clientX" in event &&
		"clientY" in event &&
		Number.isFinite(event.clientX) &&
		Number.isFinite(event.clientY)
	);
}

function observePointer(
	{ view, options, idFor, send, motion, controlFor }: Capture,
	recordMovement: boolean
) {
	const doc = view.document;
	const targetNode = (event: Event) => {
		const target = event.composedPath()[0];
		if (isTag(target, "option")) {
			return target.closest("select");
		}
		return isNode(target) ? target : null;
	};
	function sendPoint({ x, y, id, source, control, trusted }: PointerSample) {
		send(
			{ source, positions: [{ id, x, y, timeOffset: 0 }] },
			control,
			trusted
		);
	}
	const movement =
		motion ??
		sampleMotion(options.signal, (sample) => {
			if (idFor(sample.target, "queued") === sample.id) {
				sendPoint(sample);
			}
		});
	for (const [name, action] of Object.entries(interactions)) {
		doc.addEventListener(
			name,
			(event) => {
				movement.flush();
				const target = targetNode(event);
				const id = target ? idFor(target, "flush") : undefined;
				if (
					!target ||
					id === undefined ||
					(id < 0 && (event.isTrusted || action !== MOUSE_CLICK))
				) {
					return;
				}
				const point = hasCoordinates(event) ? event : undefined;
				const pointer =
					point && "pointerType" in point ? point.pointerType : undefined;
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
					controlFor?.(target),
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
		const id = idFor(target, "flush");
		if (id === undefined || id < 0) {
			return;
		}
		const source =
			event.type === "drag"
				? SOURCE_DRAG
				: "pointerType" in event && event.pointerType === "touch"
					? SOURCE_TOUCH_MOVE
					: SOURCE_MOUSE_MOVE;
		const sample: PointerSample = {
			target,
			control: controlFor?.(target),
			id,
			source,
			x: event.clientX,
			y: event.clientY,
			trusted: event.isTrusted,
			at: Date.now(),
		};
		if (options.signal.aborted) {
			sendPoint(sample);
		} else {
			movement.add(sample);
		}
	};
	if (recordMovement) {
		doc.addEventListener("pointermove", move, options);
		doc.addEventListener("drag", move, options);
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
		// A cursor's position in typed text would tell its length, so it moves to an end of the mask.
		const offsetIn = (node: Node, offset: number) =>
			offset && node.nodeType === 3 && inEditable(node)
				? maskEditable(node.nodeValue ?? "").length
				: offset;
		const ranges: SelectionRange[] = [];
		for (let i = 0; i < selection.rangeCount; i++) {
			const range = selection.getRangeAt(i);
			const start = idFor(range.startContainer);
			const end = idFor(range.endContainer);
			if (start !== undefined && end !== undefined && start >= 0 && end >= 0) {
				ranges.push({
					start,
					end,
					startOffset: offsetIn(range.startContainer, range.startOffset),
					endOffset: offsetIn(range.endContainer, range.endOffset),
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
	idFor: NodeLookup,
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
	const send = (data: IncrementalData, timestamp?: number) =>
		emit(incrementalEvent(data, timestamp));

	const capture: Capture = {
		view,
		options,
		idFor,
		send(data) {
			capture.motion?.flush();
			send(data);
		},
	};
	if (root === doc && config.recordPointer !== false) {
		capture.motion = batchMotion(signal, capture.idFor, send);
	}
	const inputs =
		root !== doc || config.recordInputs === false
			? undefined
			: observeInputs(capture, config.recordInputs === "change");
	return {
		...observeActivity(root, capture, config, inputs ? [inputs.drain] : []),
		inputs,
	};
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
	const { view, options, idFor, controlFor, send } = capture;
	const { signal } = options;
	const doc = view.document;
	const flushPointer =
		root === doc && config.recordPointer !== false
			? observePointer(capture, config.recordMovement !== false)
			: undefined;
	let flushScroll: ((affected?: Affected) => void) | undefined;
	function flushMotion(affected?: Affected) {
		flushPointer?.(affected);
		flushScroll?.(affected);
	}
	function drain() {
		flushMotion();
		for (const flush of drains) {
			flush();
		}
	}
	if (config.recordScroll !== false) {
		const pending = new Map<
			Node,
			{ id: number; x: number; y: number; control?: ActionTarget }
		>();
		const scroll = sampleChanges(scrollInterval, signal, () => {
			flushPointer?.();
			const targets = [...pending.keys()];
			for (const target of targets) {
				const sample = pending.get(target);
				if (!sample) {
					continue;
				}
				pending.delete(target);
				const { id, x, y, control } = sample;
				if (idFor(target, "queued") === id) {
					send({ source: SOURCE_SCROLL, id, x, y }, control);
				}
			}
		});
		flushScroll = (affected) => {
			if (!affected) {
				return scroll.flush();
			}
			for (const target of pending.keys()) {
				if (affected(target)) {
					return scroll.flush();
				}
			}
		};
		root.addEventListener(
			"scroll",
			(event) => {
				const target = event.target;
				if (!isNode(target) || hidesScroll(target)) {
					return;
				}
				const id = idFor(target, "flush");
				if (id === undefined || id < 0) {
					return;
				}
				const offset =
					target === doc
						? { x: view.scrollX, y: view.scrollY }
						: isElement(target)
							? scrollPosition(target)
							: undefined;
				if (!offset) {
					return;
				}
				pending.set(target, { id, ...offset, control: controlFor?.(target) });
				scroll.schedule();
			},
			options
		);
	}
	if (config.recordMedia !== false) {
		const reported = new WeakMap<Element, number>();
		for (const [name, type] of Object.entries(media)) {
			root.addEventListener(
				name,
				(event) => {
					const target = event.target;
					if (!isTag(target, "video") && !isTag(target, "audio")) {
						return;
					}
					const id = idFor(target, "flush");
					if (id !== undefined && id >= 0) {
						const { currentTime, volume, muted, loop, playbackRate } = target;
						const began =
							performance.now() - (currentTime * 1000) / playbackRate;
						const last = reported.get(target);
						// A video moves only once enough of it has arrived, which can be long after it was told to play.
						if (
							name === "playing" &&
							last !== undefined &&
							Math.abs(began - last) < LATE_START
						) {
							return;
						}
						reported.set(target, began);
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
							controlFor?.(target)
						);
					}
				},
				options
			);
		}
	}
	if (root !== doc) {
		return { drain, flushMotion };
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
	return { drain, flushMotion };
}
