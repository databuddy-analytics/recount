import { describe, expect, test } from "bun:test";
import {
	EventType,
	type ReplayEvent,
	IncrementalSource,
	NodeType,
	type SerializedNode,
	type SerializedElement,
} from "../src/events";
import { cleanRecorderEvent } from "../src/privacy";

let nextId = 1;
function element(
	attributes: Record<string, string>,
	childNodes: SerializedNode[] = []
): SerializedElement {
	nextId += 1;
	return {
		attributes,
		childNodes,
		id: nextId,
		tagName: "div",
		type: NodeType.Element,
	};
}

function snapshot(node: SerializedNode): ReplayEvent {
	return {
		data: { initialOffset: { left: 0, top: 0 }, node },
		timestamp: 1,
		type: EventType.FullSnapshot,
	};
}

function cleanElement(
	node: SerializedElement,
	maskPath?: (path: string) => string
): SerializedElement {
	const cleaned = cleanRecorderEvent(snapshot(node), { maskPath });
	if (
		cleaned?.type !== EventType.FullSnapshot ||
		cleaned.data.node.type !== NodeType.Element
	) {
		throw new Error("Synthetic element was rejected");
	}
	return cleaned.data.node;
}

const maskInvitation = (path: string) =>
	path.replace(/^\/invitations\/[^/]+/, "/invitations/*");
describe("cleanRecorderEvent", () => {
	test("keeps only the masked page path in meta events", () => {
		const event = cleanRecorderEvent(
			{
				data: {
					height: 800,
					href: "https://app.example.com/websites/abc/users?email=a@b.co#top",
					width: 1200,
				},
				timestamp: 1,
				type: EventType.Meta,
			},
			{ maskPath: (path) => path.replace(/websites\/[^/]+\//, "websites/*/") }
		);

		expect(event).toMatchObject({
			data: { href: "https://app.example.com/websites/*/users" },
		});
	});

	test("masks text attributes, URLs and handlers in nested snapshot nodes", () => {
		const link = element({
			"aria-label": "Open Jane",
			href: "/invite?code=123#x",
			onclick: "notify('jane@example.com')",
			title: "jane@example.com",
		});
		const image = element(
			{
				alt: "Jane Doe",
				class: "avatar",
				src: "/img/a.png?token=secret",
				srcset: "/img/a.png?token=secret 2x",
			},
			[link]
		);

		const cleaned = cleanElement(element({}, [image]));
		expect(cleaned.childNodes[0]).toMatchObject({
			attributes: { alt: "**** ***", src: "/img/a.png" },
			childNodes: [
				{
					attributes: {
						"aria-label": "**** ****",
						href: "/invite",
						title: "****************",
					},
				},
			],
		});
		expect(JSON.stringify(cleaned)).toContain("avatar");
		expect(JSON.stringify(cleaned)).not.toContain("onclick");
		expect(JSON.stringify(cleaned)).not.toContain("srcset");
	});

	test("resolves frame resources against the document that owns them", () => {
		const node = element({
			src: "images/profile.png?token=secret",
			style: "background:url(../cover.png?user=5)",
		});
		expect(
			cleanRecorderEvent(snapshot(node), {
				base: "https://app.example/team/settings/",
			})
		).toMatchObject({
			data: {
				node: {
					attributes: {
						src: "https://app.example/team/settings/images/profile.png",
						style: "background:url(https://app.example/team/cover.png)",
					},
				},
			},
		});
	});
	test("applies path masks to links and blanks non-http schemes", () => {
		const links = [
			"/invitations/inv_123?x=1",
			"https://app.example.com/invitations/inv_456#a",
			"mailto:jane@example.com?subject=hi",
		].map((href) => element({ href }));

		const cleaned = cleanElement(element({}, links), maskInvitation);

		expect(cleaned.childNodes).toMatchObject([
			{ attributes: { href: "/invitations/*" } },
			{ attributes: { href: "https://app.example.com/invitations/*" } },
			{ attributes: { href: "" } },
		]);
	});

	test.each([
		["//user:protocol-relative-secret@example.com/frame?token=secret", ""],
		["relative-url-secret", ""],
		["/\\user:backslash-secret@example.com/frame", ""],
		["/public/../invitations/inv_secret?token=secret", "/invitations/*"],
		[
			"https://user:credential-secret@example.com/invitations/inv_secret?token=secret#fragment",
			"https://example.com/invitations/*",
		],
		["javascript:alert('scheme-secret')", ""],
		["data:text/html,inline-document-secret", ""],
	])("normalizes or rejects a replay URL: %s", (href, expected) => {
		const node = cleanElement(element({ href }), maskInvitation);
		expect(node).toMatchObject({ attributes: { href: expected } });
	});

	test("omits preload candidates and cleans URLs ending at the end of CSS", () => {
		for (const start of [
			"url(",
			'url("',
			"url('",
			'image-set("',
			"-webkit-image-set('",
		]) {
			const path = "/account/938/avatar.png";
			const node = cleanElement(
				element({
					imagesrcset: path + "?token=private 2x",
					style: "background:" + start + path + "?token=private",
				}),
				(value) => value.replace("938", "*")
			);
			expect(node.attributes).toEqual({
				style: "background:" + start + "/account/*/avatar.png",
			});
		}
	});

	test("CSS recovers after a broken string and keeps escaped line continuations", () => {
		for (const newline of ["\n", "\r", "\r\n", "\f"]) {
			for (const quote of ['"', "'"]) {
				const start = "content:" + quote + "unfinished";
				const prefix = start + newline + ";background:";
				const source = "/invitations/123/photo?token=private";
				const masked = "/invitations/*/photo";
				const images = (url: string) => `url(${url}),image-set("${url}" 1x)`;
				const clean = (style: string) =>
					cleanElement(element({ style }), maskInvitation).attributes?.style;
				expect(clean(prefix + images(source))).toBe(prefix + images(masked));
				const continued = start + "\\" + newline + "url(/literal?text)" + quote;
				expect(clean(continued)).toBe(continued);
			}
		}
	});

	test("retains local SVG resources and strips tokens from external ones", () => {
		const node = cleanElement(
			element({
				"xlink:href": "#icon",
				style: "clip-path: url(#clip); background: url(/photo?token=hidden)",
			})
		);
		expect(node.attributes).toEqual({
			"xlink:href": "#icon",
			style: "clip-path: url(#clip); background: url(/photo)",
		});
	});

	test("cleans iframe and legacy/SVG resource URLs without retaining inline documents", () => {
		const node = element({
			background: "/background.png?token=background-secret",
			rr_src:
				"https://user:iframe-secret@example.com/invitations/inv_secret?token=secret",
			srcdoc: "<p>inline-document-secret</p>",
			"xlink:href": "/sprite.svg?token=svg-secret#private-icon",
		});
		const cleaned = cleanElement(node, maskInvitation);
		expect(cleaned.attributes).toEqual({
			background: "/background.png",
			rr_src: "https://example.com/invitations/*",
			"xlink:href": "/sprite.svg",
		});
	});

	test("cleans added nodes and attribute changes in mutations", () => {
		const added = element({ placeholder: "Your email" });
		const change = {
			attributes: {
				href: "/reset?token=abc",
				rr_src: "/frame?token=iframe-secret",
				srcdoc: "<p>inline-document-secret</p>",
				style: { color: "red" },
				title: null,
			},
			id: 1,
		};

		const cleaned = cleanRecorderEvent({
			data: {
				adds: [{ nextId: null, node: added, parentId: 1 }],
				attributes: [
					change,
					{ id: 2, attributes: { selected: "", onclick: "private" } },
					{ id: 3, attributes: { "xlink:href": "#sprite" } },
				],
				removes: [],
				source: IncrementalSource.Mutation,
				texts: [],
			},
			timestamp: 1,
			type: EventType.IncrementalSnapshot,
		});

		if (
			cleaned?.type !== EventType.IncrementalSnapshot ||
			cleaned.data.source !== IncrementalSource.Mutation
		) {
			throw new Error("Synthetic mutation was rejected");
		}
		expect(cleaned.data.adds[0]?.node).toMatchObject({
			attributes: { placeholder: "**** *****" },
		});
		expect(cleaned.data.attributes).toHaveLength(2);
		expect(cleaned.data.attributes[1]).toEqual({
			id: 3,
			attributes: { "xlink:href": "#sprite" },
		});
		expect(cleaned.data.attributes[0]?.attributes).toEqual({
			href: "/reset",
			rr_src: "/frame",
			style: { color: "red" },
			title: null,
		});
	});
	test("masks label, summary and other text-bearing attributes, and data-* values other than UI state", () => {
		const node = element({
			"aria-placeholder": "Jane Doe",
			"aria-roledescription": "Jane's card",
			content: "jane@example.com",
			"data-email": "jane@example.com",
			"data-replay-unmask": "",
			"data-state": "open",
			label: "Jane",
			summary: "Orders for Jane",
		});
		expect(cleanElement(node).attributes).toEqual({
			"aria-placeholder": "**** ***",
			"aria-roledescription": "****** ****",
			content: "****************",
			"data-email": "****************",
			"data-replay-unmask": "",
			"data-state": "open",
			label: "****",
			summary: "****** *** ****",
		});
	});

	test("empties framework and custom element state, keeping what styles select on", () => {
		const state = {
			"@click": "email = 'jane@example.com'",
			":class": "{ paid: 'jane@example.com' }",
			"hx-vals": '{"email":"jane@example.com"}',
			"ng-reflect-model": "jane@example.com",
			"v-cloak": "",
			"wire:loading": "",
			"wire:snapshot": '{"email":"jane@example.com"}',
			"x-data": "{ email: 'jane@example.com' }",
		};
		const native = element({
			...state,
			"aria-valuenow": "1985",
			download: "jane.pdf",
			type: "button",
			"xml:lang": "en",
			"xmlns:xlink": "http://www.w3.org/1999/xlink",
		});
		expect(cleanElement(native).attributes).toEqual({
			...Object.fromEntries(Object.keys(state).map((name) => [name, ""])),
			"aria-valuenow": "****",
			download: "********",
			type: "button",
			"xml:lang": "en",
			"xmlns:xlink": "http://www.w3.org/1999/xlink",
		});
		const component = {
			...element({
				"aria-expanded": "false",
				class: "card",
				data: '{"email":"jane@example.com"}',
				email: "jane@example.com",
				"is-open": "true",
				props: '{"email":"jane@example.com"}',
				title: "Jane Doe",
				variant: "primary",
			}),
			tagName: "user-card",
		};
		expect(cleanElement(component).attributes).toEqual({
			"aria-expanded": "false",
			class: "card",
			data: "",
			email: "",
			"is-open": "true",
			props: "",
			title: "**** ***",
			variant: "primary",
		});
	});

	test.each([
		[
			"/_next/image?url=%2Finvitations%2Fphoto.png%3Ftoken%3Dsecret&w=640&q=75",
			"/invitations/*",
		],
		[
			"https://shop.example/_next/image?url=%2Fhero.png&w=640&q=75",
			"https://shop.example/hero.png",
		],
		[
			"https://shop.example/_next/image?url=https%3A%2F%2Fcdn.example%2Fhero.png%3Fsig%3Dsecret&w=640",
			"https://cdn.example/hero.png",
		],
		[
			"https://shop.example/_next/image?url=data%3Aimage%2Fpng%2Csecret&w=640",
			"",
		],
		[
			"https://fonts.googleapis.com/css2?user=secret&family=Inter:wght@400;700&family=Open+Sans&display=swap&text=secret",
			"https://fonts.googleapis.com/css2?family=Inter:wght@400;700&family=Open+Sans&display=swap",
		],
		[
			"https://fonts.googleapis.com/css2?family=Inter&display=swap#secret",
			"https://fonts.googleapis.com/css2?family=Inter&display=swap",
		],
		[
			"https://fonts.googleapis.com.example/css2?family=secret",
			"https://fonts.googleapis.com.example/css2",
		],
	])(
		"keeps an address that loads without its private query: %s",
		(src, expected) => {
			expect(cleanElement(element({ src }), maskInvitation).attributes).toEqual(
				{
					src: expected,
				}
			);
		}
	);

	test("cleans addresses inside inline styles, keeping inlined images", () => {
		const icon = "url(data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)";
		const node = element({
			style: `background: url("/avatars/user's (2).png?token=secret"), ${icon}; mask: url('#local')`,
		});
		expect(cleanElement(node).attributes?.style).toBe(
			`background: url("/avatars/user's%20(2).png"), ${icon}; mask: url('#local')`
		);
		const cleaned = cleanRecorderEvent({
			type: EventType.IncrementalSnapshot,
			timestamp: 2,
			data: {
				source: IncrementalSource.Mutation,
				adds: [],
				removes: [],
				texts: [],
				attributes: [
					{
						id: node.id,
						attributes: {
							style: {
								"background-image": [
									"url('/avatars/user(2).png?token=secret'), url(/logo?token=secret), url( /draft icon.png?token=secret )",
									"important",
								],
							},
						},
					},
				],
			},
		});
		const output = JSON.stringify(cleaned);
		expect(output).toContain("/avatars/user(2).png");
		expect(output).toContain("/draft%20icon.png");
		expect(output).not.toContain("token=secret");
	});

	test("decodes CSS function and URL escapes before stripping private parameters", () => {
		const style = String.raw`background: \url(/a?secret), u\72 l("/a\"b?secret"), \69mage-set('/b\27 c?secret' 1x type("image/png"), url(/d\(e\)\3f secret) 2x); content: "u\\rl(/text)"`;
		const cleaned = cleanElement(element({ style })).attributes?.style;
		expect(cleaned).toBe(
			String.raw`background: \url(/a), u\72 l("/a%22b"), \69mage-set('/b\'c' 1x type("image/png"), url(/d\(e\)) 2x); content: "u\\rl(/text)"`
		);
		const escaped = String.raw`list-style: \000075\000072\00006c(/photo?secret)`;
		expect(cleanElement(element({ style: escaped })).attributes?.style).toBe(
			String.raw`list-style: \000075\000072\00006c(/photo)`
		);
	});

	test("cleans image-set candidates without rewriting CSS strings or MIME types", () => {
		const style = `background: image-set("/a(1).png?secret" 1x type("image/png"), url("/b?secret") 2x, '/c?secret' 3x); font: 16px Arial, "Open Sans"`;
		expect(cleanElement(element({ style })).attributes?.style).toBe(
			`background: image-set("/a(1).png" 1x type("image/png"), url("/b") 2x, '/c' 3x); font: 16px Arial, "Open Sans"`
		);
		const event = cleanRecorderEvent({
			type: EventType.IncrementalSnapshot,
			timestamp: 1,
			data: {
				source: IncrementalSource.StyleDeclaration,
				id: 1,
				index: [0],
				set: {
					property: "background",
					value: `-webkit-image-set('https://cdn.test/logo?secret' 1x, "https://cdn.test/logo2#id" 2x)`,
				},
			},
		});
		expect(event?.data).toMatchObject({
			set: {
				value: `-webkit-image-set('https://cdn.test/logo' 1x, "https://cdn.test/logo2" 2x)`,
			},
		});
	});

	test("preserves styles, selectors and native stylesheet updates", () => {
		const style: SerializedElement = {
			...element({ _cssText: ".cta { width: calc(var(--size) * 2); }" }),
			tagName: "style",
			childNodes: [
				{
					type: NodeType.Text,
					id: 100,
					isStyle: true,
					textContent: ".cta { display: flex; }",
				},
			],
		};
		const node = element(
			{
				id: "sign-in",
				class: "cta",
				"data-state": "open",
				style: "--size:120px;transform:translate(10px,20px)",
			},
			[style]
		);
		const before = structuredClone(node);
		expect(cleanElement(node)).toEqual(before);
		const update: ReplayEvent = {
			type: EventType.IncrementalSnapshot,
			timestamp: 2,
			data: {
				source: IncrementalSource.StyleSheetRule,
				id: style.id,
				adds: [{ rule: ".cta { background: red; }", index: 0 }],
			},
		};
		const original = structuredClone(update);
		expect(cleanRecorderEvent(update)).toEqual(original);
	});

	test("masks input values independently of text choices", () => {
		expect(
			cleanRecorderEvent({
				type: EventType.IncrementalSnapshot,
				timestamp: 1,
				data: {
					source: IncrementalSource.Input,
					id: 1,
					text: "input-private-secret",
					isChecked: true,
					userTriggered: true,
				},
			})
		).toMatchObject({
			data: {
				text: "********************",
				isChecked: true,
				userTriggered: true,
			},
		});
	});

	test("does not return the original event after a sanitization failure", () => {
		const node = element({ "data-token": "failed-sanitizer-secret" });
		Object.defineProperty(node, "attributes", {
			get() {
				throw new Error("Synthetic sanitizer failure");
			},
		});
		expect(cleanRecorderEvent(snapshot(node))).toBeUndefined();
	});
});
