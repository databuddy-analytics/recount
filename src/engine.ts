import { isMovement, type Movement } from "./actions";
import {
	EVENT_FULL_SNAPSHOT,
	EVENT_INCREMENTAL_SNAPSHOT,
	EVENT_META,
	MOUSE_TOUCH_START,
	POINTER_TOUCH,
	SOURCE_DRAG,
	SOURCE_MOUSE_INTERACTION,
	SOURCE_MUTATION,
	SOURCE_SCROLL,
	SOURCE_TOUCH_MOVE,
	SOURCE_VIEWPORT_RESIZE,
} from "./codes";
import {
	pointerInterval,
	scrollInterval,
	type IncrementalData,
	type Point,
	type ReplayEvent,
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
	screen.setSpeed(options.speed);
	const packets: ReplayEvent[] = [];
	const events: ReplayEvent[] = [];
	let start = 0;
	let speed = options.speed;
	const initialViewport: Viewport = {
		height: window.innerHeight,
		width: window.innerWidth,
	};
	let viewport = initialViewport;
	const snapshots: {
		at: number;
		index: number;
		viewport: Viewport;
		marker?: Point;
	}[] = [];
	let href: string | undefined;
	let marker: Point | undefined;
	let markerTime = 0;
	let hasFrames = false;
	const interactions: ReplayEvent[] = [];
	let skipInactive = options.skipInactive;
	let duration = 0;
	let snapshotTime = 0;
	let position = 0;
	let cursor = 0;
	let lastTick = 0;
	let skipSpeed = 0;
	let nextInteraction = 0;
	let pointer: { data: Movement; at: number } | undefined;
	const scrollGlide = 300;
	const gliding = new Set<number>();
	const settledScrolls = new Map<
		number,
		{ x: number; y: number; at: number; sampled: boolean }
	>();
	let pageStart = 0;

	function time(event: ReplayEvent) {
		return event.timestamp - start;
	}

	function rememberCursor(data: IncrementalData, at: number) {
		if (hasFrames || at < markerTime) {
			return;
		}
		if (data.source === SOURCE_MOUSE_INTERACTION) {
			const { pointerType, type, x, y } = data;
			if (pointerType === POINTER_TOUCH || type >= MOUSE_TOUCH_START) {
				marker = undefined;
			} else if (x !== undefined && y !== undefined) {
				marker = { x, y };
			} else {
				return;
			}
		} else if (isMovement(data)) {
			marker =
				data.source === SOURCE_TOUCH_MOVE ? undefined : data.positions[0];
		} else {
			return;
		}
		markerTime = at;
	}

	let earliestDelayed = Infinity;
	function indexEvent(event: ReplayEvent, earliestTime = duration) {
		const capturedAt = time(event);
		const at = Math.max(earliestTime, capturedAt);
		if (at < duration) {
			earliestDelayed = Math.min(earliestDelayed, at);
		}
		duration = Math.max(duration, at);
		const index = events.length;
		const timed = at > capturedAt ? { ...event, timestamp: start + at } : event;
		events.push(timed);
		if (!event.data) {
			return;
		}
		if (event.type === EVENT_FULL_SNAPSHOT) {
			interactions.push(timed);
			snapshotTime = duration;
			snapshots.push({ at: duration, index, viewport, marker });
			hasFrames = false;
		} else if (event.type === EVENT_META) {
			interactions.push(timed);
			if (
				event.data.href !== href ||
				event.data.width !== viewport.width ||
				event.data.height !== viewport.height
			) {
				marker = undefined;
				markerTime = capturedAt;
			}
			href = event.data.href;
			viewport = event.data;
		} else if (event.type === EVENT_INCREMENTAL_SNAPSHOT) {
			const { data } = event;
			const { source } = data;
			if (source === SOURCE_VIEWPORT_RESIZE) {
				viewport = data;
				marker = undefined;
				markerTime = capturedAt;
			} else if (source === SOURCE_MUTATION && data.isAttachIframe) {
				hasFrames = true;
				marker = undefined;
			}
			if (
				(source > SOURCE_MUTATION && source <= SOURCE_TOUCH_MOVE) ||
				source === SOURCE_DRAG
			) {
				rememberCursor(data, capturedAt);
				interactions.push(timed);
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
				isMovement(data) &&
				(data.positions.length > 1 || data.positions[0]?.timeOffset)
			) {
				for (const point of data.positions) {
					const timestamp = event.timestamp + (point.timeOffset || 0);
					if (timestamp - start < Math.min(snapshotTime, markerTime)) {
						continue;
					}
					indexEvent(
						{
							...event,
							timestamp,
							data: { ...data, positions: [point] },
						},
						snapshotTime
					);
				}
				duration = Math.max(duration, time(event));
				return;
			}
		}
		indexEvent(event);
	}
	function clearIndex() {
		href = undefined;
		marker = undefined;
		markerTime = 0;
		hasFrames = false;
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
		const rebuild = last && time(last) > earliestDelayed;
		if (earliestDelayed !== Infinity) {
			sortDelayedEvents(events);
			sortDelayedEvents(interactions);
			earliestDelayed = Infinity;
		}
		if (redraw || rebuild) {
			cursor = 0;
			seek(displayedAt - start);
		} else {
			nextInteraction = upperBound(interactions, position, time);
			const previous = pointer?.data.positions[0];
			if (previous) {
				screen.move(false, previous);
			}
		}
		return position;
	}
	function sortDelayedEvents(values: ReplayEvent[]) {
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

	function pageBoundary(event: ReplayEvent) {
		return (
			event.type === EVENT_FULL_SNAPSHOT ||
			event.type === EVENT_META ||
			(event.type === EVENT_INCREMENTAL_SNAPSHOT &&
				event.data?.source === SOURCE_VIEWPORT_RESIZE)
		);
	}

	function apply(event: ReplayEvent) {
		if (pageBoundary(event)) {
			settledScrolls.clear();
			pageStart = time(event);
			pointer = undefined;
			if (event.type === EVENT_FULL_SNAPSHOT) {
				const next = upperBound(snapshots, cursor - 1, (item) => item.index);
				screen.apply(event, snapshots[next - 1]?.marker);
				return;
			}
		} else if (event.type === EVENT_INCREMENTAL_SNAPSHOT) {
			const { data } = event;
			if (data.source === SOURCE_MOUSE_INTERACTION) {
				pointer = undefined;
			} else if (isMovement(data)) {
				pointer = { data, at: time(event) };
			} else if (data.source === SOURCE_SCROLL) {
				const { id, x, y } = data;
				settledScrolls.set(id, { x, y, at: time(event), sampled: true });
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

	function interpolatePointer() {
		if (!pointer || position - pointer.at >= 2 * pointerInterval) {
			pointer = undefined;
			return;
		}
		for (let i = nextInteraction; i < interactions.length; i++) {
			const next = interactions[i];
			if (
				!next ||
				time(next) - pointer.at > 2 * pointerInterval ||
				next.type !== EVENT_INCREMENTAL_SNAPSHOT ||
				next.data.source === SOURCE_MOUSE_INTERACTION ||
				next.data.source === SOURCE_VIEWPORT_RESIZE
			) {
				return;
			}
			if (!isMovement(next.data)) {
				continue;
			}
			const from = pointer.data.positions[0];
			const to = next.data.positions[0];
			if (
				from &&
				to &&
				pointer.data.source === next.data.source &&
				(from.id === to.id || sameDocument(from.id, to.id))
			) {
				const fraction = (position - pointer.at) / (time(next) - pointer.at);
				screen.move(false, {
					id: from.id,
					x: from.x + (to.x - from.x) * fraction,
					y: from.y + (to.y - from.y) * fraction,
				});
			}
			return;
		}
	}

	function restingScroll(id: number) {
		const offset = screen.scrollOf(id);
		if (!offset) {
			return;
		}
		const resting = { ...offset, at: pageStart, sampled: false };
		settledScrolls.set(id, resting);
		return resting;
	}

	function glideIntoScrolls() {
		for (let i = nextInteraction; i < interactions.length; i++) {
			const next = interactions[i];
			if (!next || time(next) - position > scrollGlide || pageBoundary(next)) {
				return;
			}
			if (
				next.type !== EVENT_INCREMENTAL_SNAPSHOT ||
				next.data.source !== SOURCE_SCROLL ||
				gliding.has(next.data.id)
			) {
				continue;
			}
			const { id, x, y } = next.data;
			const at = time(next);
			const from = settledScrolls.get(id) ?? restingScroll(id);
			if (!from) {
				continue;
			}
			const begin = Math.max(at - scrollGlide, from.at);
			if (position <= begin || at <= begin) {
				continue;
			}
			const t = (position - begin) / (at - begin);
			const eased =
				from.sampled && at - from.at <= 2 * scrollInterval
					? t
					: t * t * (3 - 2 * t);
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
		while (event && time(event) <= position) {
			cursor++;
			apply(event);
			event = events[cursor];
		}
		let next = interactions[nextInteraction];
		while (next && time(next) <= position) {
			next = interactions[++nextInteraction];
		}
		gliding.clear();
		if (next && time(next) - position <= scrollGlide) {
			interpolatePointer();
			glideIntoScrolls();
		}
		screen.paint(start + position);
	}

	function setSkipSpeed(rate: number) {
		if (rate > 0 !== skipSpeed > 0) {
			options.onSkip?.(rate > 0);
		}
		skipSpeed = rate;
		screen.setSpeed(rate || speed);
	}

	function rewindIndex(at: number, snapshot: number) {
		const scrolls = new Set<number>();
		let needsPointer = false;
		for (let i = cursor - 1; i > snapshot; i--) {
			const event = events[i];
			if (event?.type !== EVENT_INCREMENTAL_SNAPSHOT) {
				break;
			}
			const { data } = event;
			const crossed = time(event) > at;
			if (data.source === SOURCE_SCROLL) {
				if (crossed) {
					scrolls.add(data.id);
				} else {
					scrolls.delete(data.id);
				}
			} else if (isMovement(data) && data.positions.length) {
				needsPointer = crossed;
			} else {
				break;
			}
			if (!needsPointer && !scrolls.size) {
				return i;
			}
		}
		return snapshot;
	}

	function seek(at: number) {
		setSkipSpeed(0);
		const before = upperBound(snapshots, at, (snapshot) => snapshot.at);
		const snapshot = snapshots[Math.max(0, before - 1)];
		if (!snapshot) {
			return;
		}
		const from = { cursor, position };
		const last = events[cursor - 1];
		if (last && cursor > snapshot.index + 1 && time(last) > at) {
			cursor = rewindIndex(at, snapshot.index);
		}
		if (cursor <= snapshot.index) {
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
		nextInteraction = upperBound(interactions, at, time);
		draw(at);
		// Resuming where playback paused leaves every animation where it was.
		if (from.cursor !== cursor || from.position !== position) {
			screen.catchUpAnimations(start + position);
		}
	}

	return {
		addEvents,
		getNode: screen.getNode,
		destroy() {
			pointer = undefined;
			settledScrolls.clear();
			gliding.clear();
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
			let index = nextInteraction;
			let action = skipInactive ? interactions[index] : undefined;
			while (action && action.type !== EVENT_INCREMENTAL_SNAPSHOT) {
				action = interactions[++index];
			}
			const next = action && time(action);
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
