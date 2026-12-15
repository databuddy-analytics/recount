import type { ReplayEvent, TimelineEvent } from "../src/index";

export type DemoMessage =
	| { kind: "replay"; event: ReplayEvent }
	| { kind: "timeline"; event: TimelineEvent };
