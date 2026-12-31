import { startRecording } from "./capture";
import type { ReplayEvent } from "./events";
import type { MaskPath } from "./privacy";

export interface DOMOptions {
	emit: (event: ReplayEvent) => void;
	maskText?: boolean;
	maskDisplayValues?: boolean;
	maskPath?: MaskPath;
	signal?: AbortSignal;
	onError?: (error: unknown) => void;
	active?: () => boolean;
	beforeSnapshot?: () => boolean;
	/**
	 * Return `true` to leave an element's changed attributes for later, for example while an animation
	 * changes them every frame. Asked before the values are read. Waiting changes merge into one, recorded
	 * the next time this returns `false` for the element, on `flushAttributes` or on `stop`. Attributes
	 * that carry state or privacy, such as `hidden`, `open` and `data-replay-block`, never wait.
	 */
	deferAttributes?: (id: number) => boolean;
}

export interface Recorder {
	stop: () => void;
	snapshot: () => void;
	/** Records the changes `deferAttributes` left for later. With `false`, it is asked about each again. */
	flushAttributes: (all?: boolean) => void;
}

export function recordDOM(options: DOMOptions): Recorder {
	return startRecording(
		{ ...options, recordInputs: false, recordIframes: false },
		{}
	);
}
