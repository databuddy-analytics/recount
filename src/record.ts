import { startRecording } from "./capture";
import type { DOMOptions, Recorder } from "./dom";
import { frameConnections, type FrameMessages } from "./frames";
import { observeInteractions } from "./interactions";
import { styleObserver } from "./styles";

export interface RecordOptions extends DOMOptions {
	recordInputs?: boolean | "change";
	recordPointer?: boolean;
	recordScroll?: boolean;
	recordSelection?: boolean;
	recordMedia?: boolean;
	recordStyles?: boolean | "live";
	recordIframes?: boolean;
	frameMessages?: FrameMessages;
}

export function record(options: RecordOptions): Recorder {
	return startRecording(options, {
		interactions: observeInteractions,
		styles:
			options.recordStyles === false
				? undefined
				: styleObserver(options.maskPath),
		frames: frameConnections,
	});
}
