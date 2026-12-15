import { createPlaybackEngine, type PlaybackSettings } from "./engine";
import type { ReplayEvent } from "./events";

export interface PlayerOptions extends Partial<PlaybackSettings> {
	root: HTMLElement;
	events: readonly ReplayEvent[];
	autoPlay?: boolean;
	onFinish?: () => void;
}

function validateSpeed(value: number) {
	if (!Number.isFinite(value) || value <= 0) {
		throw new RangeError("Playback speed must be a positive number.");
	}
	return value;
}

export function createPlayer({
	root,
	events,
	autoPlay = false,
	speed = 1,
	skipInactive = false,
	onFinish,
	onResize,
	onError,
	onSkip,
	contentSecurityPolicy,
}: PlayerOptions) {
	if (!root.isConnected) {
		throw new Error("Mount the replay container before creating a player.");
	}
	validateSpeed(speed);
	const stage = root.ownerDocument.createElement("div");
	stage.style.cssText = "position:relative;overflow:hidden";
	root.append(stage);
	let currentTime = 0;
	let frame: number | undefined;
	let destroyed = false;
	const engine = createPlaybackEngine(
		stage,
		{
			events,
			speed,
			skipInactive,
			onResize,
			onError,
			onSkip,
			contentSecurityPolicy,
		},
		() => {
			frame = undefined;
			currentTime = engine.duration();
			onFinish?.();
		}
	);

	function advance(now: number) {
		const active = frame;
		const at = engine.tick(now);
		if (frame === active && frame !== undefined) {
			currentTime = at;
			frame = requestAnimationFrame(advance);
		}
	}

	function play(at = currentTime === engine.duration() ? 0 : currentTime) {
		if (destroyed || !Number.isFinite(at)) {
			return;
		}
		currentTime = Math.min(Math.max(at, 0), engine.duration());
		engine.play(currentTime);
		frame ??= requestAnimationFrame(advance);
	}

	function pause() {
		if (frame !== undefined) {
			cancelAnimationFrame(frame);
			frame = undefined;
			currentTime = engine.pause();
		}
	}

	function seek(at: number) {
		if (destroyed || !Number.isFinite(at)) {
			return;
		}
		if (frame === undefined) {
			currentTime = engine.pause(Math.max(at, 0));
		} else {
			play(at);
		}
	}

	if (autoPlay) {
		play();
	} else {
		seek(0);
	}

	return {
		play,
		pause,
		seek,
		getNode: engine.getNode,
		append(more: readonly ReplayEvent[]) {
			if (destroyed) {
				return;
			}
			currentTime = engine.addEvents(more);
			if (frame === undefined) {
				seek(currentTime);
			}
		},
		setSpeed(value: number) {
			engine.setSpeed(validateSpeed(value));
		},
		setSkipInactive(value: boolean) {
			engine.setSkipInactive(value);
		},
		get currentTime() {
			return currentTime;
		},
		get duration() {
			return engine.duration();
		},
		destroy() {
			destroyed = true;
			pause();
			engine.destroy();
			stage.remove();
		},
	};
}

export type ReplayPlayer = ReturnType<typeof createPlayer>;
