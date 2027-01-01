import { onAbort } from "./observers";

export interface CanvasTarget {
	element: HTMLCanvasElement;
	id: number;
}

export interface CanvasConnection {
	/** The canvases a recording may show. Blocked and masked ones are left out. */
	find: () => CanvasTarget[];
	send: (id: number, picture: string) => void;
	signal: AbortSignal;
}

export type CanvasRecorder = (connection: CanvasConnection) => void;

export interface CanvasOptions {
	/** Milliseconds to the next picture after the visitor does something. Each one after it waits twice as long. */
	every?: number;
	/** The longest wait between pictures. */
	atMost?: number;
	/** Longest side of a picture in pixels. */
	size?: number;
	/** From 0 to 1, for browsers that can write WebP. */
	quality?: number;
}

/** A picture of one color never encodes to more characters than this. */
const SMALL = 4000;
const INPUTS = ["pointerdown", "keydown", "wheel", "touchmove"];

function onScreen(element: HTMLCanvasElement) {
	const { bottom, height, left, right, top, width } =
		element.getBoundingClientRect();
	return (
		width > 0 &&
		height > 0 &&
		bottom > 0 &&
		right > 0 &&
		top < innerHeight &&
		left < innerWidth
	);
}

const EMPTY = 0;
const BLACK = 0xff_00_00_00;

/** The one color every pixel has. */
function onlyColor(context: CanvasRenderingContext2D) {
	const { height, width } = context.canvas;
	const { data } = context.getImageData(0, 0, width, height);
	const pixels = new Uint32Array(data.buffer);
	const [first] = pixels;
	return pixels.every((pixel) => pixel === first) ? first : undefined;
}

/** Ask only about a canvas that has drawn: asking a fresh one would decide what it can draw. */
function keepsItsPixels(element: HTMLCanvasElement) {
	try {
		if (element.getContext("2d")) {
			return true;
		}
		const context = element.getContext("webgl2") ?? element.getContext("webgl");
		return !!context?.getContextAttributes()?.preserveDrawingBuffer;
	} catch {
		// A worker draws it.
		return true;
	}
}

/** Records small pictures of the canvases on screen, often while the visitor is active and rarely otherwise. */
export function recordCanvases({
	every = 1000,
	atMost = 16_000,
	size = 480,
	quality = 0.5,
}: CanvasOptions = {}): CanvasRecorder {
	return ({ find, send, signal }) => {
		const sent = new WeakMap<HTMLCanvasElement, { id: number; data: string }>();
		const unreadable = new WeakSet<HTMLCanvasElement>();
		let wait = every;
		let timer: ReturnType<typeof setTimeout> | undefined;

		function picture({ element, id }: CanvasTarget) {
			const scale = Math.min(1, size / Math.max(element.width, element.height));
			const copy = document.createElement("canvas");
			copy.width = Math.max(1, Math.round(element.width * scale));
			copy.height = Math.max(1, Math.round(element.height * scale));
			const context = copy.getContext("2d");
			if (!context) {
				return;
			}
			try {
				context.drawImage(element, 0, 0, copy.width, copy.height);
				copy.toBlob(
					(blob) => {
						if (!blob || signal.aborted) {
							return;
						}
						const reader = new FileReader();
						reader.onload = () => {
							const data = String(reader.result);
							const last = sent.get(element);
							// A new snapshot, or a move in the page, gives it another id and no picture.
							const moved = last && last.id !== id;
							if (signal.aborted || (last?.data === data && !moved)) {
								return;
							}
							const show = (image: string) => {
								sent.set(element, { id, data: image });
								send(id, image);
							};
							const color =
								data.length < SMALL ? onlyColor(context) : undefined;
							if (color === EMPTY && !last) {
								return;
							}
							// A WebGL canvas reads as empty or black unless it drew in this very frame, which says nothing about what it shows.
							if (
								(color === EMPTY || color === BLACK) &&
								!keepsItsPixels(element)
							) {
								if (moved) {
									show(last.data);
								}
								return;
							}
							show(data);
						};
						reader.readAsDataURL(blob);
					},
					"image/webp",
					quality
				);
			} catch {
				// It holds a picture from another site, so the browser lets nobody read it.
				unreadable.add(element);
			}
		}

		function look() {
			if (signal.aborted) {
				return;
			}
			// A WebGL canvas can be read only in the frame that drew it.
			for (const target of find()) {
				const { element } = target;
				if (
					element.width &&
					element.height &&
					!unreadable.has(element) &&
					onScreen(element)
				) {
					picture(target);
				}
			}
			plan(wait);
			wait = Math.min(wait * 2, atMost);
		}

		function plan(delay: number) {
			clearTimeout(timer);
			timer = setTimeout(() => requestAnimationFrame(look), delay);
		}

		for (const input of INPUTS) {
			addEventListener(
				input,
				() => {
					if (wait > every) {
						wait = every;
						plan(every);
					}
				},
				{ capture: true, passive: true, signal }
			);
		}
		onAbort(signal, () => clearTimeout(timer));
		plan(0);
	};
}
