import {
	Type as T,
	type Static,
	type TProperties,
	type TSchema,
	type TThis,
} from "@sinclair/typebox";
import { TypeCompiler } from "@sinclair/typebox/compiler";
import type { ReplayFile } from "../src/codec";
import { mediaActions, pointerActions } from "../src/actions";
import {
	EventType,
	INCREMENTAL,
	IncrementalSource as Source,
	MediaInteractions,
	MouseInteractions,
	NodeType,
	PointerTypes,
	reasons,
	SNAPSHOT,
} from "../src/codes";

const definitions: Record<string, object> = {};
const references: TSchema[] = [];

function reference(name: string) {
	return `#/definitions/${name}`;
}

function named<S extends TSchema>(name: string, schema: S) {
	const { $id = reference(name), ...shape } = schema;
	const definition = { ...schema, $id };
	definitions[name] = shape;
	references.push(definition);
	return T.Ref(definition);
}

function recursive<S extends TSchema>(name: string, build: (self: TThis) => S) {
	return named(name, T.Recursive(build, { $id: reference(name) }));
}

function object<P extends TProperties>(fields: P) {
	return T.Object(fields, { additionalProperties: false });
}

function values<const V extends string | number>(...options: V[]) {
	return T.Union(options.map((option) => T.Literal(option)));
}

function dictionary<S extends TSchema>(value: S) {
	return T.Record(T.RegExp(/^[\s\S]*$/), value, {
		additionalProperties: false,
	});
}
const text = T.String();
const number = T.Number();
const flag = T.Boolean();
const id = named(
	"integer",
	T.Integer({
		minimum: Number.MIN_SAFE_INTEGER,
		maximum: Number.MAX_SAFE_INTEGER,
	})
);
const count = named(
	"count",
	T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
);
const nullableId = T.Union([id, T.Null()]);
const nullableText = T.Union([text, T.Null()]);
const json = recursive("json", (self) =>
	T.Union([text, number, flag, T.Null(), T.Array(self), dictionary(self)])
);
const identity = {
	id,
	rootId: T.Optional(id),
	isShadow: T.Optional(flag),
	isShadowHost: T.Optional(flag),
};
const attributes = named(
	"attributes",
	dictionary(T.Union([text, number, T.Literal(true), T.Null()]))
);
const documentNode = {
	...identity,
	type: T.Literal(NodeType.Document),
	compatMode: T.Optional(text),
};
const element = {
	...identity,
	type: T.Literal(NodeType.Element),
	tagName: text,
	attributes: T.Optional(attributes),
	isSVG: T.Optional(flag),
	isCustom: T.Optional(flag),
};
const leaf = named(
	"leaf",
	T.Union([
		object({
			...identity,
			type: T.Literal(NodeType.DocumentType),
			name: text,
			publicId: text,
			systemId: text,
		}),
		object({
			...identity,
			type: values(NodeType.Text, NodeType.CDATA, NodeType.Comment),
			textContent: text,
			isStyle: T.Optional(flag),
		}),
	])
);
const node = recursive("node", (self) =>
	T.Union([
		leaf,
		object({ ...documentNode, childNodes: T.Array(self) }),
		object({ ...element, childNodes: T.Array(self) }),
	])
);
const style = dictionary(
	T.Union([text, T.Tuple([text, text]), T.Literal(false)])
);
const changedAttributes = named(
	"changedAttributes",
	dictionary(T.Union([nullableText, style]))
);
const addition = {
	parentId: id,
	previousId: T.Optional(nullableId),
	nextId: nullableId,
};
const removal = named(
	"removal",
	object({ id, parentId: id, isShadow: T.Optional(flag) })
);
const mutation = named(
	"mutation",
	object({
		source: T.Literal(Source.Mutation),
		isAttachIframe: T.Optional(T.Literal(true)),
		adds: T.Array(object({ ...addition, node })),
		removes: T.Array(removal),
		attributes: T.Array(object({ id, attributes: changedAttributes })),
		texts: T.Array(object({ id, value: nullableText })),
	})
);
const viewport = { width: number, height: number };
const point = { x: number, y: number };
const media = {
	currentTime: T.Optional(number),
	volume: T.Optional(number),
	muted: T.Optional(flag),
	playbackRate: T.Optional(number),
};
const trusted = { userTriggered: T.Optional(flag) };
const coordinates = { x: T.Optional(number), y: T.Optional(number) };
const ruleIndex = T.Union([id, T.Array(id)]);
const rule = named(
	"rule",
	object({ index: T.Optional(ruleIndex), rule: text })
);
const change = {
	source: T.Literal(Source.StyleSheetRule),
	adds: T.Optional(T.Array(rule)),
	removes: T.Optional(T.Array(object({ index: ruleIndex }))),
	replace: T.Optional(text),
	replaceSync: T.Optional(text),
};
const declaration = {
	source: T.Literal(Source.StyleDeclaration),
	index: T.Array(id),
};
const set = object({
	property: text,
	value: nullableText,
	priority: T.Optional(text),
});
const remove = object({ property: text });
function sheet<P extends TProperties>(fields: P) {
	return T.Union([
		object({ id, ...fields }),
		object({ styleId: id, ...fields }),
	]);
}
const motion = [Source.MouseMove, Source.TouchMove, Source.Drag] as const;
const incremental = named(
	"incremental",
	T.Union([
		mutation,
		object({
			source: T.Literal(Source.Input),
			id,
			text,
			isChecked: flag,
			...trusted,
		}),
		object({
			source: values(...motion),
			positions: T.Array(object({ ...point, id, timeOffset: number })),
		}),
		object({
			source: T.Literal(Source.MouseInteraction),
			id,
			type: T.Enum(MouseInteractions),
			pointerType: T.Optional(T.Enum(PointerTypes)),
			...coordinates,
		}),
		object({ source: T.Literal(Source.Scroll), id, ...point }),
		object({ source: T.Literal(Source.ViewportResize), ...viewport }),
		object({
			source: T.Literal(Source.MediaInteraction),
			id,
			type: T.Enum(MediaInteractions),
			...media,
			loop: T.Optional(flag),
		}),
		sheet(change),
		sheet({ ...declaration, set }),
		sheet({ ...declaration, remove }),
		object({
			source: T.Literal(Source.AdoptedStyleSheet),
			id,
			styleIds: T.Array(id),
			styles: T.Optional(
				T.Array(object({ styleId: id, rules: T.Array(rule) }))
			),
		}),
		object({
			source: T.Literal(Source.Selection),
			ranges: T.Array(
				object({ start: id, startOffset: count, end: id, endOffset: count })
			),
		}),
	])
);
const initialOffset = named("offset", object({ left: number, top: number }));
const timestamp = number;
const event = named(
	"event",
	T.Union([
		object({
			timestamp,
			type: values(EventType.DomContentLoaded, EventType.Load),
			data: object({}),
		}),
		object({
			timestamp,
			type: T.Literal(EventType.Meta),
			data: object({
				...viewport,
				href: text,
				media: T.Optional(T.Array(text)),
			}),
		}),
		object({
			timestamp,
			type: T.Literal(EventType.FullSnapshot),
			data: object({ node, initialOffset }),
		}),
		object({
			timestamp,
			type: T.Literal(EventType.IncrementalSnapshot),
			data: incremental,
		}),
		object({
			timestamp,
			type: T.Literal(EventType.Custom),
			data: object({ tag: text, payload: json }),
		}),
	])
);

const context = T.Optional(T.String({ minLength: 1 }));
const target = T.Optional(
	named(
		"target",
		object({
			tag: text,
			role: T.Optional(text),
			type: T.Optional(text),
			label: T.Optional(text),
			context,
			disabled: T.Optional(flag),
			expanded: T.Optional(flag),
			invalid: T.Optional(flag),
		})
	)
);
const clock = { offsetMs: T.Number({ minimum: 0 }), index: T.Optional(count) };
const targeted = { ...clock, nodeId: id, target };
const form = { ...targeted, userTriggered: flag };
const signal = named(
	"signal",
	T.Union([
		object({
			...targeted,
			kind: values(...Object.values(pointerActions)),
			...coordinates,
			...trusted,
		}),
		object({
			...targeted,
			kind: values(...Object.values(mediaActions)),
			...media,
		}),
		object({
			...targeted,
			kind: T.Literal("input"),
			...trusted,
			checked: T.Optional(flag),
		}),
		object({
			...targeted,
			kind: values("scroll", "move", "touchMove", "drag"),
			...point,
		}),
		object({ ...clock, kind: T.Literal("selection"), ranges: count }),
		object({ ...clock, kind: T.Literal("resize"), ...viewport }),
		object({ ...clock, kind: T.Literal("page"), url: text, ...viewport }),
		object({ ...clock, kind: T.Literal("snapshot") }),
		object({
			...clock,
			kind: T.Literal("changes"),
			added: count,
			removed: count,
			text: count,
			attributes: count,
			notices: T.Optional(
				T.Array(
					object({
						nodeId: id,
						role: values("alert", "status"),
						label: T.String({ minLength: 1 }),
						context,
					}),
					{ minItems: 1 }
				)
			),
		}),
		object({ ...form, kind: values("submit", "reset") }),
		object({
			...form,
			kind: T.Literal("invalid"),
			reason: T.Optional(values(...reasons)),
		}),
		object({ ...clock, kind: T.Literal("visibility"), hidden: flag }),
		object({ ...clock, kind: T.Literal("connection"), online: flag }),
		object({
			...clock,
			kind: T.Literal("error"),
			category: values("exception", "rejection", "resource"),
			target,
		}),
	])
);

const timeline = named(
	"timeline",
	object({ kind: T.Literal("timeline"), events: T.Array(signal) })
);
type ByKind<S extends { kind: string }> = S extends unknown
	? { [K in S["kind"]]: S & { kind: K } }[S["kind"]]
	: never;
export type Expanded =
	| { kind: "timeline"; events: ByKind<Static<typeof signal>>[] }
	| { kind: "replay"; events: Static<typeof event>[] };

const packedText = T.Union([text, id]);
const empty = T.Array(T.Never(), { maxItems: 0 });
const header = T.Union([
	object({ ...documentNode, childNodes: empty }),
	object({ ...element, childNodes: empty }),
]);
const packed = recursive("packedNode", (self) => {
	const children = T.Array(self);
	return T.Union([
		packedText,
		leaf,
		T.Tuple([id]),
		T.Tuple([id, children]),
		T.Tuple([text]),
		T.Tuple([text, attributes]),
		T.Tuple([text, children]),
		T.Tuple([text, attributes, children]),
		T.Tuple([header, children]),
	]);
});
const texts = named(
	"texts",
	T.Array(T.Tuple([id, T.Union([packedText, T.Null()])]))
);
const edits = named("edits", T.Array(T.Tuple([id, changedAttributes])));
const adds = named(
	"adds",
	T.Array(
		T.Union([
			object({ ...addition, node: packed }),
			T.Tuple([id, id, nullableId, packed]),
		])
	)
);
const removes = named(
	"removes",
	T.Array(T.Union([removal, T.Tuple([id, id])]))
);
const mutationRow = [number, T.Literal(Source.Mutation), texts, edits] as const;
const motionSource = values(...motion, Source.Scroll);
const rows = named(
	"rows",
	T.Array(
		T.Union([
			event,
			number,
			T.Tuple([number, text, number, number]),
			T.Tuple([number, T.Literal(SNAPSHOT), packed]),
			T.Tuple([number, T.Literal(SNAPSHOT), packed, initialOffset]),
			T.Tuple([number, T.Literal(INCREMENTAL), incremental]),
			T.Tuple([
				number,
				values(...motion),
				T.Array(T.Tuple([id, number, number, number])),
			]),
			T.Tuple([...mutationRow]),
			T.Tuple([...mutationRow, adds, removes]),
			T.Tuple([...mutationRow, adds, removes, T.Literal(true)]),
		])
	)
);
const columns = T.Tuple([
	T.Array(motionSource),
	T.Array(id),
	T.Array(number),
	T.Array(number),
]);
const replay = named(
	"replay",
	object({
		kind: T.Literal("replay"),
		events: rows,
		motion: T.Optional(columns),
	})
);
const document = T.Union([replay, timeline]);
export const schema: TSchema = {
	$schema: "http://json-schema.org/draft-07/schema#",
	$id: "urn:recount:format",
	title: "Recount",
	...document,
	definitions,
};
export const validator = TypeCompiler.Compile(schema, references);

export function valid(value: unknown): value is Expanded | ReplayFile {
	return validator.Check(value);
}
