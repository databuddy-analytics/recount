import {
	EVENT_FULL_SNAPSHOT,
	EVENT_INCREMENTAL_SNAPSHOT,
	EVENT_META,
	SOURCE_DRAG,
	SOURCE_MOUSE_INTERACTION,
	SOURCE_MOUSE_MOVE,
	SOURCE_MUTATION,
	SOURCE_SCROLL,
	SOURCE_TOUCH_MOVE,
	SOURCE_VIEWPORT_RESIZE,
} from "./codes";
import {
	pointerInterval,
	scrollInterval,
	type ReplayEvent,
	type IncrementalData,
	type Viewport,
} from "./events";
import { createReplayRenderer, type RenderOptions } from "./renderer";

export interface PlaybackSettings extends RenderOptions {
	speed: number;
	skipInactive: boolean;
	onSkip?: (skipping: boolean) => void;
}

export interface PlaybackOptions extends PlaybackSettings {
	events: readonly ReplayEvent[];
}

export function createPlaybackEngine(
	stage: HTMLElement,
	options: PlaybackOptions,
	finish: () => void
) {
	const screen = createReplayRenderer(stage, options);
	const packets: ReplayEvent[] = [];
	const events: ReplayEvent[] = [];
	let start = 0;
	let speed = options.speed;
	const initialViewport: Viewport = {
		height: window.innerHeight,
		width: window.innerWidth,
	};
	let viewport = initialViewport;
	const snapshots: { at: number; index: number; viewport: Viewport }[] = [];
	const interactions: number[] = [];
	let skipInactive = options.skipInactive;
	let duration = 0;
	let snapshotTime = 0;
	let position = 0;
	let cursor = 0;
	let lastTick = 0;
	let skipSpeed = 0;
	let nextInteraction = 0;
	type Sample = Extract<
		ReplayEvent,
		{ type: typeof EVENT_INCREMENTAL_SNAPSHOT }
	>;
	const motion = new Map<number | "pointer", Sample>();
	const scrollGlide = 300;
	const gliding = new Set<number>();
	const settledScrolls = new Map<
		number,
		{ x: number; y: number; at: number }
	>();
	let pageStart = 0;

	let earliestDelayed = Infinity;
	function indexEvent(event: ReplayEvent, earliestTime = duration) {
		const at = Math.max(earliestTime, event.timestamp - start);
		if (at < duration) {
			earliestDelayed = Math.min(earliestDelayed, at);
		}
		duration = Math.max(duration, at);
		const index = events.length;
		events.push(
			event.timestamp < start + at ? { ...event, timestamp: start + at } : event
		);
		if (!event.data) {
			return;
		}
		if (event.type === EVENT_FULL_SNAPSHOT) {
			snapshotTime = duration;
			snapshots.push({ at: duration, index, viewport });
		} else if (event.type === EVENT_META) {
			viewport = event.data;
		} else if (event.type === EVENT_INCREMENTAL_SNAPSHOT) {
			const { source } = event.data;
			if (source === SOURCE_VIEWPORT_RESIZE) {
				viewport = event.data;
			}
			if (
				(source > SOURCE_MUTATION && source <= SOURCE_TOUCH_MOVE) ||
				source === SOURCE_DRAG
			) {
				interactions.push(at);
			}
		}
	}

	function addEvent(event: ReplayEvent) {
		if (!events.length) {
			start = event.timestamp;
		}
		if (event.type === EVENT_INCREMENTAL_SNAPSHOT && event.data) {
			const data = event.data;
			if (
				(data.source === SOURCE_MOUSE_MOVE ||
					data.source === SOURCE_TOUCH_MOVE ||
					data.source === SOURCE_DRAG) &&
				Array.isArray(data.positions) &&
				(data.positions.length > 1 || data.positions[0]?.timeOffset)
			) {
				for (const point of data.positions) {
					indexEvent(
						{
							...event,
							timestamp: event.timestamp + (point.timeOffset || 0),
							data: { ...data, positions: [point] },
						},
						snapshotTime
					);
				}
				duration = Math.max(duration, event.timestamp - start);
				return;
			}
		}
		indexEvent(event);
	}
	function clearIndex() {
		events.length = 0;
		snapshots.length = 0;
		interactions.length = 0;
	}
	function addEvents(more: readonly ReplayEvent[]) {
		let reordered = false;
		let count = packets.length;
		for (const event of more) {
			const last = packets[count - 1];
			if (last && event.timestamp < last.timestamp) {
				reordered = true;
			}
			count = packets.push(event);
		}
		const redraw = reordered && cursor > 0;
		const displayedAt = start + position;
		if (reordered) {
			packets.sort((a, b) => a.timestamp - b.timestamp);
			clearIndex();
			viewport = initialViewport;
			cursor = 0;
			duration = 0;
			snapshotTime = 0;
		}
		(reordered ? packets : more).forEach(addEvent);
		if (!redraw && earliestDelayed === Infinity) {
			return position;
		}
		const last = events[cursor - 1];
		const rebuild = last && last.timestamp - start > earliestDelayed;
		if (earliestDelayed !== Infinity) {
			sortDelayedEvents(events, (event) => event.timestamp - start);
			sortDelayedEvents(interactions, (time) => time);
			earliestDelayed = Infinity;
		}
		if (redraw || rebuild) {
			cursor = 0;
			seek(displayedAt - start);
		} else {
			const sample = motion.get("pointer");
			const previous = sample && motionPoint(sample.data);
			if (previous) {
				screen.move(false, previous);
			}
		}
		return position;
	}
	function sortDelayedEvents<T>(values: T[], time: (value: T) => number) {
		let first = values.length;
		while (first) {
			const previous = values[first - 1];
			if (previous === undefined || time(previous) < earliestDelayed) {
				break;
			}
			first--;
		}
		const tail = values.slice(first);
		tail.sort((a, b) => time(a) - time(b));
		for (const item of tail) {
			values[first++] = item;
		}
	}
	addEvents(options.events);

	function upperBound<T>(values: T[], at: number, time: (value: T) => number) {
		let low = 0;
		let high = values.length;
		while (low < high) {
			const middle = Math.floor((low + high) / 2);
			const item = values[middle];
			if (item !== undefined && time(item) <= at) {
				low = middle + 1;
			} else {
				high = middle;
			}
		}
		return low;
	}

	function interruptsMotion(event: ReplayEvent) {
		return (
			event.type === EVENT_FULL_SNAPSHOT ||
			event.type === EVENT_META ||
			(event.type === EVENT_INCREMENTAL_SNAPSHOT &&
				(event.data?.source === SOURCE_MOUSE_INTERACTION ||
					event.data?.source === SOURCE_VIEWPORT_RESIZE))
		);
	}

	function motionKey(data: IncrementalData) {
		if (data?.source === SOURCE_SCROLL) {
			return data.id;
		}
		return data && typeof data === "object" && "positions" in data
			? "pointer"
			: undefined;
	}
	function maxSampleGap(key: number | "pointer") {
		return 2 * (key === "pointer" ? pointerInterval : scrollInterval);
	}

	function motionPoint(data: IncrementalData) {
		return data.source === SOURCE_SCROLL
			? data
			: "positions" in data
				? data.positions?.[0]
				: undefined;
	}

	function apply(event: ReplayEvent) {
		if (event.type === EVENT_FULL_SNAPSHOT) {
			settledScrolls.clear();
			pageStart = event.timestamp - start;
		}
		if (interruptsMotion(event)) {
			motion.clear();
		} else if (event.type === EVENT_INCREMENTAL_SNAPSHOT) {
			const key = motionKey(event.data);
			if (key !== undefined) {
				motion.set(key, event);
			}
			if (event.data.source === SOURCE_SCROLL) {
				const { id, x, y } = event.data;
				settledScrolls.set(id, { x, y, at: event.timestamp - start });
			}
		}
		screen.apply(event);
	}

	function sameDocument(a: number, b: number) {
		const first = screen.getNode(a);
		const second = screen.getNode(b);
		return (
			first &&
			second &&
			(first.ownerDocument ?? first) === (second.ownerDocument ?? second)
		);
	}

	function interpolateMotion() {
		for (const [key, sample] of motion) {
			if (position - (sample.timestamp - start) >= maxSampleGap(key)) {
				motion.delete(key);
			}
		}
		if (!motion.size) {
			return;
		}
		const pending = new Map(motion);
		for (let i = cursor; pending.size && i < events.length; i++) {
			const next = events[i];
			if (
				!next ||
				next.timestamp - start - position >
					2 * Math.max(pointerInterval, scrollInterval) ||
				interruptsMotion(next)
			) {
				return;
			}
			if (next.type !== EVENT_INCREMENTAL_SNAPSHOT) {
				continue;
			}
			const key = motionKey(next.data);
			if (key === undefined) {
				continue;
			}
			const previous = pending.get(key);
			if (!previous) {
				continue;
			}
			pending.delete(key);
			const span = next.timestamp - previous.timestamp;
			if (
				span <= 0 ||
				span > maxSampleGap(key) ||
				previous.data.source !== next.data.source
			) {
				continue;
			}
			const from = motionPoint(previous.data);
			const to = motionPoint(next.data);
			if (
				from &&
				to &&
				(from.id === to.id ||
					(key === "pointer" && sameDocument(from.id, to.id)))
			) {
				const fraction = (position - (previous.timestamp - start)) / span;
				screen.move(key !== "pointer", {
					id: from.id,
					x: from.x + (to.x - from.x) * fraction,
					y: from.y + (to.y - from.y) * fraction,
				});
			}
		}
	}

	function restingScroll(id: number) {
		const offset = screen.scrollOf(id);
		if (!offset) {
			return;
		}
		const resting = { ...offset, at: pageStart };
		settledScrolls.set(id, resting);
		return resting;
	}

	function glideIntoScrolls() {
		gliding.clear();
		const seen = new Set<number>();
		for (let i = cursor; i < events.length; i++) {
			const next = events[i];
			if (!next || next.timestamp - start - position > scrollGlide) {
				return;
			}
			if (next.type === EVENT_FULL_SNAPSHOT || next.type === EVENT_META) {
				return;
			}
			if (
				next.type !== EVENT_INCREMENTAL_SNAPSHOT ||
				next.data.source !== SOURCE_SCROLL ||
				seen.has(next.data.id)
			) {
				continue;
			}
			const { id, x, y } = next.data;
			seen.add(id);
			const at = next.timestamp - start;
			const sample = motion.get(id);
			if (sample && at - (sample.timestamp - start) <= maxSampleGap(id)) {
				continue;
			}
			const from = settledScrolls.get(id) ?? restingScroll(id);
			if (!from) {
				continue;
			}
			const begin = Math.max(at - scrollGlide, from.at, pageStart);
			if (position <= begin || at <= begin) {
				continue;
			}
			const t = (position - begin) / (at - begin);
			const eased = t * t * (3 - 2 * t);
			gliding.add(id);
			screen.move(true, {
				id,
				x: from.x + (x - from.x) * eased,
				y: from.y + (y - from.y) * eased,
			});
		}
	}

	function draw(at: number) {
		position = Math.min(at, duration);
		let event = events[cursor];
		while (event && event.timestamp - start <= position) {
			cursor++;
			apply(event);
			event = events[cursor];
		}
		if (motion.size) {
			interpolateMotion();
		}
		glideIntoScrolls();
		screen.paint(start + position);
	}

	function setSkipSpeed(rate: number) {
		if (rate > 0 !== skipSpeed > 0) {
			options.onSkip?.(rate > 0);
		}
		skipSpeed = rate;
	}

	function seek(at: number) {
		setSkipSpeed(0);
		const before = upperBound(snapshots, at, (snapshot) => snapshot.at);
		const snapshot = snapshots[Math.max(0, before - 1)];
		if (!snapshot) {
			return;
		}
		const last = events[cursor - 1];
		if (
			cursor <= snapshot.index ||
			(last && cursor > snapshot.index + 1 && last.timestamp - start > at)
		) {
			screen.resize(snapshot.viewport);
			cursor = snapshot.index;
			const opening = events[cursor++];
			if (opening) {
				apply(opening);
			}
		} else if (at < position) {
			// A rewind can leave a glide without crossing a recorded scroll.
			for (const id of gliding) {
				const from = settledScrolls.get(id);
				if (from) {
					screen.move(true, { id, x: from.x, y: from.y });
				}
			}
		}
		nextInteraction = upperBound(interactions, at, (ms) => ms);
		draw(at);
	}

	return {
		addEvents,
		getNode: screen.getNode,
		destroy() {
			motion.clear();
			packets.length = 0;
			clearIndex();
			screen.destroy();
		},
		duration: () => duration,
		pause(at?: number) {
			screen.setPaused(true);
			if (at !== undefined) {
				seek(at);
			}
			setSkipSpeed(0);
			return position;
		},
		play(at: number) {
			seek(at);
			screen.setPaused(false);
			lastTick = performance.now();
		},
		setSpeed(value: number) {
			speed = value;
			setSkipSpeed(0);
		},
		setSkipInactive(value: boolean) {
			skipInactive = value;
			setSkipSpeed(0);
		},
		tick(now: number) {
			const elapsed = Math.max(0, now - lastTick);
			lastTick = now;
			while ((interactions[nextInteraction] ?? Infinity) <= position) {
				nextInteraction++;
			}
			const next = interactions[nextInteraction];
			if (
				skipInactive &&
				!skipSpeed &&
				next !== undefined &&
				next - position > 10_000 * speed
			) {
				setSkipSpeed(Math.min(360, (next - position) / 5000));
			}
			let target = position + elapsed * (skipSpeed || speed);
			if (skipSpeed && next !== undefined && target >= next) {
				target = next;
				setSkipSpeed(0);
			}
			draw(target);
			if (position >= duration) {
				screen.setPaused(true);
				finish();
			}
			return position;
		},
	};
}
