import {
	EVENT_FULL_SNAPSHOT,
	EVENT_INCREMENTAL_SNAPSHOT,
	NODE_DOCUMENT,
	SOURCE_ADOPTED_STYLE_SHEET,
	SOURCE_DRAG,
	SOURCE_INPUT,
	SOURCE_MEDIA_INTERACTION,
	SOURCE_MOUSE_INTERACTION,
	SOURCE_MOUSE_MOVE,
	SOURCE_MUTATION,
	SOURCE_SCROLL,
	SOURCE_SELECTION,
	SOURCE_STYLE_DECLARATION,
	SOURCE_STYLE_SHEET_RULE,
	SOURCE_TOUCH_MOVE,
} from "./codes";
import type { ReplayEvent, SerializedNode } from "./events";
import { incrementalEvent, sameOriginDocument } from "./observers";

export interface FrameMessages {
	ready: string;
	snapshot: string;
}

function frameAttachment(parentId: number, node: SerializedNode): ReplayEvent {
	return incrementalEvent({
		source: SOURCE_MUTATION,
		isAttachIframe: true,
		adds: [{ parentId, nextId: null, node }],
		attributes: [],
		texts: [],
		removes: [],
	});
}

function createFrameReceiver(
	nextId: () => number,
	emit: (event: ReplayEvent) => void
) {
	const ids = new Map<number, number>();
	function rebaseId(id: number) {
		if (id === -1) {
			return id;
		}
		if (!Number.isSafeInteger(id) || id <= 0) {
			throw new Error("Invalid frame id");
		}
		let mapped = ids.get(id);
		if (!mapped) {
			mapped = nextId();
			ids.set(id, mapped);
		}
		return mapped;
	}
	function rebaseTree(node: SerializedNode) {
		node.id = rebaseId(node.id);
		if (node.rootId) {
			node.rootId = rebaseId(node.rootId);
		}
		if ("childNodes" in node) {
			for (const child of node.childNodes) {
				rebaseTree(child);
			}
		}
	}
	return (parentId: number, event: ReplayEvent) => {
		if (
			event.type === EVENT_FULL_SNAPSHOT &&
			event.data.node.type === NODE_DOCUMENT
		) {
			ids.clear();
			rebaseTree(event.data.node);
			emit(frameAttachment(parentId, event.data.node));
			return;
		}
		if (!ids.size || event.type !== EVENT_INCREMENTAL_SNAPSHOT) {
			return;
		}
		const data = event.data;
		switch (data.source) {
			case SOURCE_MUTATION: {
				for (const remove of data.removes) {
					remove.id = rebaseId(remove.id);
					remove.parentId = rebaseId(remove.parentId);
				}
				for (const add of data.adds) {
					add.parentId = rebaseId(add.parentId);
					if (add.previousId != null) {
						add.previousId = rebaseId(add.previousId);
					}
					if (add.nextId !== null) {
						add.nextId = rebaseId(add.nextId);
					}
					rebaseTree(add.node);
				}
				for (const item of data.attributes) {
					item.id = rebaseId(item.id);
				}
				for (const item of data.texts) {
					item.id = rebaseId(item.id);
				}
				break;
			}
			case SOURCE_MOUSE_MOVE:
			case SOURCE_TOUCH_MOVE:
			case SOURCE_DRAG: {
				for (const position of data.positions) {
					position.id = rebaseId(position.id);
				}
				break;
			}
			case SOURCE_SELECTION: {
				for (const range of data.ranges) {
					range.start = rebaseId(range.start);
					range.end = rebaseId(range.end);
				}
				break;
			}
			case SOURCE_STYLE_DECLARATION:
			case SOURCE_STYLE_SHEET_RULE: {
				if (data.id !== undefined) {
					data.id = rebaseId(data.id);
				}
				if (data.styleId !== undefined) {
					data.styleId = rebaseId(data.styleId);
				}
				break;
			}
			case SOURCE_ADOPTED_STYLE_SHEET: {
				data.id = rebaseId(data.id);
				data.styleIds = data.styleIds.map(rebaseId);
				for (const style of data.styles ?? []) {
					style.styleId = rebaseId(style.styleId);
				}
				break;
			}
			case SOURCE_INPUT:
			case SOURCE_MEDIA_INTERACTION:
			case SOURCE_MOUSE_INTERACTION:
			case SOURCE_SCROLL: {
				data.id = rebaseId(data.id);
				break;
			}
			default: {
				return;
			}
		}
		event.timestamp = Date.now();
		emit(event);
	};
}

interface FrameOptions {
	idFor: (node: Node) => number | undefined;
	nextId: () => number;
	emit: (event: ReplayEvent, base?: string) => void;
	signal: AbortSignal;
	active: () => boolean;
	watch: (doc: Document) => void;
	unwatch: (doc: Document) => void;
	flushAttachments: () => void;
	capture: (doc: Document) => SerializedNode | undefined;
	isPrivate: (frame: HTMLIFrameElement) => boolean;
	messages?: FrameMessages;
}

export function frameConnections({
	idFor,
	nextId,
	emit,
	signal,
	active,
	watch,
	unwatch,
	flushAttachments,
	capture,
	isPrivate,
	messages,
}: FrameOptions) {
	const frameDocs = new WeakMap<HTMLIFrameElement, Document | null>();
	const frames = new WeakMap<MessageEventSource, HTMLIFrameElement>();
	const ports = new Map<HTMLIFrameElement, MessagePort>();
	function closePort(frame: HTMLIFrameElement) {
		ports.get(frame)?.close();
		ports.delete(frame);
	}
	function connect(frame: HTMLIFrameElement, origin = "*") {
		closePort(frame);
		const win = frame.contentWindow;
		if (
			!messages ||
			!win ||
			signal.aborted ||
			sameOriginDocument(win) ||
			!active()
		) {
			return;
		}
		const id = idFor(frame);
		if (!id || id < 0 || isPrivate(frame)) {
			return;
		}
		frames.set(win, frame);
		const { port1, port2 } = new MessageChannel();
		const receive = createFrameReceiver(nextId, emit);
		ports.set(frame, port1);
		port1.onmessage = (event: MessageEvent<ReplayEvent>) => {
			if (
				ports.get(frame) !== port1 ||
				frame.contentWindow !== win ||
				!active() ||
				idFor(frame) !== id ||
				isPrivate(frame)
			) {
				return;
			}
			try {
				receive(id, event.data);
			} catch {
				closePort(frame);
			}
		};
		win.postMessage({ type: messages.snapshot }, origin, [port2]);
	}
	function watchFrame(frame: HTMLIFrameElement) {
		function load() {
			const old = frameDocs.get(frame);
			if (old) {
				frameDocs.set(frame, null);
				unwatch(old);
			}
			const id = idFor(frame);
			if (id === undefined || id < 0 || !active()) {
				closePort(frame);
				return;
			}
			const win = frame.contentWindow;
			if (!win) {
				return;
			}
			const doc = sameOriginDocument(win);
			frameDocs.set(frame, doc);
			if (!doc) {
				if (old || ports.has(frame)) {
					emit(
						frameAttachment(id, {
							type: NODE_DOCUMENT,
							id: nextId(),
							childNodes: [],
						})
					);
				}
				connect(frame);
				return;
			}
			closePort(frame);
			const snap = capture(doc);
			if (snap) {
				emit(frameAttachment(id, snap), doc.baseURI);
				watch(doc);
			}
		}
		if (!frameDocs.has(frame)) {
			frameDocs.set(frame, null);
			frame.addEventListener(
				"load",
				() => {
					load();
					flushAttachments();
				},
				{ signal }
			);
		}
		load();
	}

	function observe(win: Window, local: AbortSignal) {
		if (!messages) {
			return;
		}
		win.addEventListener(
			"message",
			(event: MessageEvent) => {
				if (
					event.data?.type !== messages.ready ||
					!event.source ||
					!event.isTrusted
				) {
					return;
				}
				const frame = frames.get(event.source);
				if (frame?.contentWindow === event.source) {
					connect(frame, event.origin === "null" ? "*" : event.origin);
				}
			},
			{ signal: local }
		);
	}
	function prune() {
		for (const frame of ports.keys()) {
			if (idFor(frame) === undefined) {
				closePort(frame);
			}
		}
	}
	signal.addEventListener(
		"abort",
		() => {
			for (const port of ports.values()) {
				port.close();
			}
			ports.clear();
		},
		{ once: true }
	);
	return { watchFrame, observe, prune };
}
