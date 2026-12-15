import type { ReplayEvent, TimelineEvent } from "../src/index";

export type ShopMessage =
	| { kind: "ready" }
	| { kind: "replay"; session: number; event: ReplayEvent }
	| { kind: "timeline"; session: number; event: TimelineEvent };

export type HostMessage = { kind: "start"; session: number };
