export const SNAPSHOT = -1;
export const INCREMENTAL = -2;

export const EVENT_FULL_SNAPSHOT = 2;
export const EVENT_INCREMENTAL_SNAPSHOT = 3;
export const EVENT_META = 4;
export const EventType = {
	DomContentLoaded: 0,
	Load: 1,
	FullSnapshot: EVENT_FULL_SNAPSHOT,
	IncrementalSnapshot: EVENT_INCREMENTAL_SNAPSHOT,
	Meta: EVENT_META,
	Custom: 5,
} as const;

export const SOURCE_MUTATION = 0;
export const SOURCE_MOUSE_MOVE = 1;
export const SOURCE_MOUSE_INTERACTION = 2;
export const SOURCE_SCROLL = 3;
export const SOURCE_VIEWPORT_RESIZE = 4;
export const SOURCE_INPUT = 5;
export const SOURCE_TOUCH_MOVE = 6;
export const SOURCE_MEDIA_INTERACTION = 7;
export const SOURCE_STYLE_SHEET_RULE = 8;
export const SOURCE_DRAG = 12;
export const SOURCE_STYLE_DECLARATION = 13;
export const SOURCE_SELECTION = 14;
export const SOURCE_ADOPTED_STYLE_SHEET = 15;
export const IncrementalSource = {
	Mutation: SOURCE_MUTATION,
	MouseMove: SOURCE_MOUSE_MOVE,
	MouseInteraction: SOURCE_MOUSE_INTERACTION,
	Scroll: SOURCE_SCROLL,
	ViewportResize: SOURCE_VIEWPORT_RESIZE,
	Input: SOURCE_INPUT,
	TouchMove: SOURCE_TOUCH_MOVE,
	MediaInteraction: SOURCE_MEDIA_INTERACTION,
	StyleSheetRule: SOURCE_STYLE_SHEET_RULE,
	Drag: SOURCE_DRAG,
	StyleDeclaration: SOURCE_STYLE_DECLARATION,
	Selection: SOURCE_SELECTION,
	AdoptedStyleSheet: SOURCE_ADOPTED_STYLE_SHEET,
} as const;

export const NODE_DOCUMENT = 0;
export const NODE_DOCUMENT_TYPE = 1;
export const NODE_ELEMENT = 2;
export const NODE_TEXT = 3;
export const NODE_CDATA = 4;
export const NODE_COMMENT = 5;
export const NodeType = {
	Document: NODE_DOCUMENT,
	DocumentType: NODE_DOCUMENT_TYPE,
	Element: NODE_ELEMENT,
	Text: NODE_TEXT,
	CDATA: NODE_CDATA,
	Comment: NODE_COMMENT,
} as const;

export const MOUSE_UP = 0;
export const MOUSE_DOWN = 1;
export const MOUSE_CLICK = 2;
export const MOUSE_CONTEXT_MENU = 3;
export const MOUSE_DBL_CLICK = 4;
export const MOUSE_FOCUS = 5;
export const MOUSE_BLUR = 6;
export const MOUSE_TOUCH_START = 7;
export const MOUSE_TOUCH_END = 9;
export const MOUSE_TOUCH_CANCEL = 10;
export const MouseInteractions = {
	MouseUp: MOUSE_UP,
	MouseDown: MOUSE_DOWN,
	Click: MOUSE_CLICK,
	ContextMenu: MOUSE_CONTEXT_MENU,
	DblClick: MOUSE_DBL_CLICK,
	Focus: MOUSE_FOCUS,
	Blur: MOUSE_BLUR,
	TouchStart: MOUSE_TOUCH_START,
	TouchEnd: MOUSE_TOUCH_END,
	TouchCancel: MOUSE_TOUCH_CANCEL,
} as const;

export const POINTER_PEN = 1;
export const POINTER_TOUCH = 2;
export const PointerTypes = {
	Mouse: 0,
	Pen: POINTER_PEN,
	Touch: POINTER_TOUCH,
} as const;

export const MEDIA_PLAY = 0;
export const MEDIA_PAUSE = 1;
export const MEDIA_SEEKED = 2;
export const MEDIA_VOLUME_CHANGE = 3;
export const MEDIA_RATE_CHANGE = 4;
export const MediaInteractions = {
	Play: MEDIA_PLAY,
	Pause: MEDIA_PAUSE,
	Seeked: MEDIA_SEEKED,
	VolumeChange: MEDIA_VOLUME_CHANGE,
	RateChange: MEDIA_RATE_CHANGE,
} as const;

export const reasons = [
	"valueMissing",
	"typeMismatch",
	"patternMismatch",
	"tooLong",
	"tooShort",
	"rangeUnderflow",
	"rangeOverflow",
	"stepMismatch",
	"badInput",
	"customError",
] as const;

type ValueOf<T> = T[keyof T];
export type EventType = ValueOf<typeof EventType>;
export type IncrementalSource = ValueOf<typeof IncrementalSource>;
export type NodeType = ValueOf<typeof NodeType>;
export type MouseInteractions = ValueOf<typeof MouseInteractions>;
export type PointerTypes = ValueOf<typeof PointerTypes>;
export type MediaInteractions = ValueOf<typeof MediaInteractions>;
