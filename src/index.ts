export { record, type RecordOptions } from "./record";
export { recordDOM, type DOMOptions, type Recorder } from "./dom";
export { createPlayer, type PlayerOptions, type ReplayPlayer } from "./player";
export { replayActions, type ReplayAction, type ReplayEvent } from "./events";
export {
	encodeReplay,
	decodeReplay,
	writeReplayFile,
	readReplayFile,
} from "./codec";
export {
	recordHeadless,
	extractTimeline,
	type ActionTarget,
	type HeadlessOptions,
	type TimelineOptions,
	type TimelineEvent,
} from "./headless";
