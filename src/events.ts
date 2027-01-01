import type {
	EventType,
	IncrementalSource,
	NodeType,
	MouseInteractions,
	PointerTypes,
	MediaInteractions,
} from "./codes";

export {
	EventType,
	IncrementalSource,
	NodeType,
	MouseInteractions,
	PointerTypes,
	MediaInteractions,
} from "./codes";

export const pointerInterval = 50;
export const scrollInterval = 100;

export type Attributes = Record<string, string | number | true | null>;

interface NodeIdentity {
	id: number;
	rootId?: number;
	isShadow?: boolean;
	isShadowHost?: boolean;
}

export interface SerializedElement extends NodeIdentity {
	type: typeof NodeType.Element;
	tagName: string;
	attributes?: Attributes;
	childNodes: SerializedNode[];
	isSVG?: boolean;
	isCustom?: boolean;
}

export type SerializedNode =
	| SerializedElement
	| (NodeIdentity & {
			type: typeof NodeType.Document;
			childNodes: SerializedNode[];
			compatMode?: string;
	  })
	| (NodeIdentity & {
			type: typeof NodeType.DocumentType;
			name: string;
			publicId: string;
			systemId: string;
	  })
	| (NodeIdentity & {
			type:
				| typeof NodeType.Text
				| typeof NodeType.CDATA
				| typeof NodeType.Comment;
			textContent: string;
			isStyle?: boolean;
	  });

export type StyleChange = Record<
	string,
	string | [value: string, priority: string] | false
>;

export interface AttributeMutation {
	id: number;
	attributes: Record<string, string | null | StyleChange>;
}

export interface RemovedNodeMutation {
	id: number;
	parentId: number;
	isShadow?: boolean;
}

export interface MutationData {
	source: typeof IncrementalSource.Mutation;
	isAttachIframe?: true;
	adds: {
		parentId: number;
		previousId?: number | null;
		nextId: number | null;
		node: SerializedNode;
	}[];
	removes: RemovedNodeMutation[];
	attributes: AttributeMutation[];
	texts: { id: number; value: string | null }[];
}

export interface InputData {
	source: typeof IncrementalSource.Input;
	id: number;
	text: string;
	isChecked: boolean;
	userTriggered?: boolean;
}

export interface SelectionRange {
	start: number;
	startOffset: number;
	end: number;
	endOffset: number;
}

export interface Viewport {
	width: number;
	height: number;
}

export interface PageMeta extends Viewport {
	href: string;
	/** Which of the visitor's settings held, such as `prefers-color-scheme:dark`. */
	media?: string[];
}

export interface Point {
	x: number;
	y: number;
}

type SheetTarget =
	| { id: number; styleId?: never }
	| { styleId: number; id?: never };

interface SheetRule {
	index?: number | number[];
	rule: string;
}

type DeclarationChange =
	| {
			set: { property: string; value: string | null; priority?: string };
			remove?: never;
	  }
	| { remove: { property: string }; set?: never };

export type IncrementalData =
	| MutationData
	| InputData
	| {
			source:
				| typeof IncrementalSource.MouseMove
				| typeof IncrementalSource.TouchMove
				| typeof IncrementalSource.Drag;
			positions: (Point & { id: number; timeOffset: number })[];
	  }
	| {
			source: typeof IncrementalSource.MouseInteraction;
			id: number;
			type: MouseInteractions;
			pointerType?: PointerTypes;
			x?: number;
			y?: number;
	  }
	| (Point & { source: typeof IncrementalSource.Scroll; id: number })
	| (Viewport & { source: typeof IncrementalSource.ViewportResize })
	| {
			source: typeof IncrementalSource.MediaInteraction;
			id: number;
			type: MediaInteractions;
			currentTime?: number;
			volume?: number;
			muted?: boolean;
			loop?: boolean;
			playbackRate?: number;
	  }
	| (SheetTarget & {
			source: typeof IncrementalSource.StyleSheetRule;
			adds?: SheetRule[];
			removes?: { index: number | number[] }[];
			replace?: string;
			replaceSync?: string;
	  })
	| (SheetTarget &
			DeclarationChange & {
				source: typeof IncrementalSource.StyleDeclaration;
				index: number[];
			})
	| {
			source: typeof IncrementalSource.AdoptedStyleSheet;
			id: number;
			styleIds: number[];
			styles?: { styleId: number; rules: SheetRule[] }[];
	  }
	| {
			source: typeof IncrementalSource.Selection;
			ranges: SelectionRange[];
	  };

interface JsonObject {
	[key: string]: JsonValue;
}
export type JsonValue =
	| null
	| boolean
	| number
	| string
	| JsonValue[]
	| JsonObject;

export type ReplayEvent = { timestamp: number } & (
	| {
			type: typeof EventType.DomContentLoaded | typeof EventType.Load;
			data: Record<string, never>;
	  }
	| { type: typeof EventType.Meta; data: PageMeta }
	| {
			type: typeof EventType.FullSnapshot;
			data: {
				node: SerializedNode;
				initialOffset: { left: number; top: number };
			};
	  }
	| { type: typeof EventType.IncrementalSnapshot; data: IncrementalData }
	| { type: typeof EventType.Custom; data: { tag: string; payload: JsonValue } }
);

export { replayActions, type ReplayAction } from "./actions";
