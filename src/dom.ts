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
}

export interface Recorder {
	stop: () => void;
	snapshot: () => void;
}

export function recordDOM(options: DOMOptions): Recorder {
	return startRecording(
		{ ...options, recordInputs: false, recordIframes: false },
		{}
	);
}
