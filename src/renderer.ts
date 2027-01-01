import { applyAdditions } from "./actions";
import {
	EVENT_FULL_SNAPSHOT,
	EVENT_INCREMENTAL_SNAPSHOT,
	EVENT_META,
	MEDIA_PAUSE,
	MEDIA_PLAY,
	MOUSE_BLUR,
	MOUSE_CLICK,
	MOUSE_DOWN,
	MOUSE_FOCUS,
	MOUSE_TOUCH_START,
	NODE_CDATA,
	NODE_COMMENT,
	NODE_DOCUMENT,
	NODE_DOCUMENT_TYPE,
	NODE_ELEMENT,
	NODE_TEXT,
	SOURCE_ADOPTED_STYLE_SHEET,
	SOURCE_DRAG,
	SOURCE_INPUT,
	SOURCE_MEDIA_INTERACTION,
	SOURCE_MOUSE_INTERACTION,
	SOURCE_MOUSE_MOVE,
	SOURCE_MUTATION,
	SOURCE_SCROLL,
	SOURCE_SELECTION,
	SOURCE_STYLE_DECLARATION,
	SOURCE_STYLE_SHEET_RULE,
	SOURCE_TOUCH_MOVE,
	SOURCE_VIEWPORT_RESIZE,
} from "./codes";
import type {
	Attributes,
	AttributeMutation,
	ReplayEvent,
	IncrementalData,
	MutationData,
	Point,
	SerializedElement,
	SerializedNode,
	StyleChange,
	Viewport,
} from "./events";
import {
	inlineStyle,
	isElement,
	nodeProperty,
	scrollPosition,
} from "./observers";
import { ignoredAttribute, isTypedField } from "./privacy";

export interface RenderOptions {
	onResize?: (size: Viewport) => void;
	onError?: (error: unknown) => void;
	contentSecurityPolicy?: string;
}

/** Stands in for an image that isn't recorded, which would otherwise look broken. */
const CLEAR_IMAGE =
	"data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
/** Seconds a playing video may be off before it is moved, which makes it stutter. */
const MEDIA_DRIFT = 0.3;
/** What a stylesheet says that the viewer's own browser would answer for the visitor. */
const ABOUT_VISITOR =
	/:hover|[(\s](?:prefers-(?:color-scheme|reduced-motion)|(?:any-)?(?:hover|pointer))\s*[:)]|color-scheme\s*:/i;
const VISITOR_QUERY =
	/\(\s*(prefers-color-scheme|prefers-reduced-motion|(?:any-)?(?:hover|pointer))\s*(?::\s*([a-z-]+)\s*)?\)/gi;
const SHOWS_SOURCE = new Set(["img", "video", "source"]);
const STRICT_POLICY =
	"default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
export function createReplayRenderer(
	stage: HTMLElement,
	{ onResize, onError, contentSecurityPolicy = STRICT_POLICY }: RenderOptions
) {
	const frame = stage.ownerDocument.createElement("iframe");
	frame.setAttribute("sandbox", "allow-same-origin");
	frame.referrerPolicy = "no-referrer";
	frame.tabIndex = -1;
	frame.title = "Recorded page";
	frame.style.cssText = "display:block;pointer-events:none;border:0";
	const cursor = stage.ownerDocument.createElement("div");
	cursor.style.cssText =
		"position:absolute;left:0;top:0;pointer-events:none;width:18px;height:18px;background:radial-gradient(#151830 2px,white 2.5px 3px,transparent 3.5px);border:1px solid white;outline:1px solid #252853a6;border-radius:50%";
	cursor.hidden = true;
	stage.append(frame, cursor);
	const doc = frame.contentDocument;
	if (!doc?.head) {
		stage.remove();
		throw new Error("This browser cannot open a scriptless replay frame.");
	}
	const secured = new WeakSet<Document>();
	const elementMethods = window.Element.prototype;
	secureDocument(doc);
	type RecordedNode = Document | ChildNode;
	const nodes = new Map<number, RecordedNode>();
	const ids = new WeakMap<Node, number>();
	const sheets = new Map<number, CSSStyleSheet>();
	const playbackSheets = new Map<Document, CSSStyleSheet>();
	let paused = true;
	/** Which of the visitor's own settings held. Older recordings don't say. */
	let media: string | undefined;
	const scrolls = new Map<Element | Document, ScrollToOptions>();
	const pendingScrolls = new Set<Element | Document>();
	// Safari runs no listeners inside a scriptless frame, so the page is also watched from outside.
	const pageSize = new ResizeObserver(restoreScrolls);
	const hovered: Element[] = [];
	const changedStyles = new Set<Element>();
	const inlineSheets = new Set<Element>();
	interface PlayingMedia {
		element: HTMLMediaElement;
		at: number;
		time: number;
		/** How fast the visitor played it. */
		rate: number;
	}
	let speed = 1;
	const popovers = new Map<Element, boolean>();
	const playing = new Map<number, PlayingMedia>();
	const pictures = new WeakMap<HTMLCanvasElement, string>();
	const undrawn = new Set<HTMLCanvasElement>();
	const drawn = new WeakMap<
		HTMLCanvasElement,
		{ key: string; image: string }
	>();
	const roots = new Map<Node, Document | ShadowRoot>();
	const inserted = new WeakMap<Node, number>();
	const restyled = new WeakMap<Node, number>();
	let pageStart = 0;
	let lastPaint = 0;
	let pointerInput = false;
	let timestamp = 0;
	let ripple: Animation | undefined;
	let pointer: (Point & { id?: number; click?: boolean }) | undefined;
	let framePoint: (Point & { id: number }) | undefined;
	let selection: Selection | null = null;

	function resize({ width, height }: Viewport) {
		if (!(
			Number.isFinite(width) &&
			Number.isFinite(height) &&
			width > 0 &&
			height > 0
		)) {
			return;
		}
		frame.width = String(width);
		frame.height = String(height);
		stage.style.width = `${width}px`;
		stage.style.height = `${height}px`;
		onResize?.({ width, height });
	}

	function isDocument(node: Node | undefined): node is Document {
		return node?.nodeType === Node.DOCUMENT_NODE;
	}

	function isContainer(node: Node | undefined) {
		return isElement(node) || isDocument(node);
	}

	function getElement(id: number | undefined) {
		const node = id === undefined ? undefined : nodes.get(id);
		return isElement(node) ? node : undefined;
	}

	function playbackStyles(hold = paused) {
		let rules = "*{overflow-anchor:none!important}";
		if (hold) {
			rules +=
				"*,*::before,*::after,*::marker,*::backdrop{animation-play-state:paused!important}";
		}
		// Without scripts, browsers draw controls the page never asked for.
		rules +=
			"video:not([controls])::-webkit-media-controls{display:none!important}";
		return "CSSLayerBlockRule" in window ? `@layer{${rules}}` : rules;
	}

	function setPaused(value: boolean) {
		if (paused === value) {
			return;
		}
		paused = value;
		holdAnimations(value);
		followAllMedia();
	}

	function holdAnimations(hold: boolean) {
		for (const sheet of playbackSheets.values()) {
			sheet.replaceSync(playbackStyles(hold));
		}
	}

	function adoptSheets(
		root: Document | ShadowRoot,
		styles: CSSStyleSheet[] = []
	) {
		roots.set(root, root);
		const owner = isDocument(root) ? root : root.ownerDocument;
		const win = owner.defaultView;
		if (!win || !("adoptedStyleSheets" in root)) {
			return;
		}
		let sheet = playbackSheets.get(owner);
		if (!sheet) {
			sheet = new win.CSSStyleSheet();
			sheet.replaceSync(playbackStyles());
			playbackSheets.set(owner, sheet);
		}
		root.adoptedStyleSheets = [...styles, sheet];
	}

	function ensureShadowRoot(host: Element) {
		if (host.shadowRoot) {
			return host.shadowRoot;
		}
		const root = host.attachShadow({ mode: "open" });
		adoptSheets(root);
		return root;
	}

	function secureDocument(root: Document) {
		if (secured.has(root)) {
			return;
		}
		const policy = root.createElement("meta");
		policy.httpEquiv = "Content-Security-Policy";
		policy.content = contentSecurityPolicy;
		root.head.append(policy);
		secured.add(root);
		root.addEventListener("load", restoreScrolls, true);
		root.addEventListener("loadedmetadata", followAllMedia, true);
		root.fonts?.addEventListener("loadingdone", restoreScrolls);
	}

	function resetDocument(
		root: Document,
		data: Extract<SerializedNode, { type: typeof NODE_DOCUMENT }>
	) {
		const standards = data.compatMode
			? data.compatMode === "CSS1Compat"
			: data.childNodes.some((child) => child.type === NODE_DOCUMENT_TYPE);
		if ((root.compatMode === "CSS1Compat") !== standards) {
			root.open();
			if (standards) {
				root.write("<!doctype html>");
			}
			root.close();
			secured.delete(root);
		}
		secureDocument(root);
		root.replaceChildren();
		adoptSheets(root);
	}

	function styleElement(node: Element | undefined) {
		const win = node?.ownerDocument.defaultView;
		return win &&
			(node instanceof win.HTMLStyleElement ||
				node instanceof win.SVGStyleElement)
			? node
			: undefined;
	}

	function asVisitor(query: string) {
		const held = media;
		return held
			? query.replace(VISITOR_QUERY, (_, name: string, value?: string) => {
					const feature = `(${name}:`.toLowerCase();
					const any = held.includes(feature);
					const holds = /^no/i.test(value ?? "")
						? !any
						: value
							? held.includes(`${feature}${value.toLowerCase()})`)
							: any;
					return holds ? "(min-width:0)" : "(max-width:0)";
				})
			: query;
	}

	/** A page that follows the visitor's choice of light or dark. */
	function chosenScheme(value: unknown) {
		return media &&
			/\blight\b/i.test(String(value)) &&
			/\bdark\b/i.test(String(value))
			? media.includes("prefers-color-scheme:dark")
				? "dark"
				: "light"
			: undefined;
	}

	function adaptRule(rule: CSSRule) {
		if (
			"selectorText" in rule &&
			typeof rule.selectorText === "string" &&
			rule.selectorText.includes(":hover")
		) {
			rule.selectorText = rule.selectorText.replace(
				/\\.|"(?:\\.|[^"\\])*"|:hover\b/g,
				(part) => (part === ":hover" ? "[data-rr-hover]" : part)
			);
		}
		if ("media" in rule) {
			const list = rule.media as MediaList;
			const query = asVisitor(list.mediaText);
			if (query !== list.mediaText) {
				list.mediaText = query;
			}
		}
		if (hasStyle(rule)) {
			const scheme = chosenScheme(rule.style.getPropertyValue("color-scheme"));
			if (scheme) {
				rule.style.setProperty(
					"color-scheme",
					scheme,
					rule.style.getPropertyPriority("color-scheme")
				);
			}
		}
		if (isGroup(rule)) {
			for (const child of rule.cssRules) {
				adaptRule(child);
			}
		}
	}

	function adaptSheet(sheet: CSSStyleSheet | null | undefined, css: string) {
		if (sheet && ABOUT_VISITOR.test(css)) {
			for (const rule of sheet.cssRules) {
				adaptRule(rule);
			}
		}
	}

	function hover(element: Element | undefined) {
		let target = element;
		if (target === hovered[0]) {
			return;
		}
		for (const el of hovered) {
			elementMethods.removeAttribute.call(el, "data-rr-hover");
		}
		hovered.length = 0;
		while (target && target !== frame) {
			elementMethods.setAttribute.call(target, "data-rr-hover", "");
			hovered.push(target);
			target =
				Reflect.get(elementMethods, "assignedSlot", target) ??
				nodeProperty(target, "parentElement") ??
				parentAcrossRoots(target);
		}
	}

	function parentAcrossRoots(element: Element): Element | undefined {
		const root = Node.prototype.getRootNode.call(element);
		const win = nodeProperty(element, "ownerDocument")?.defaultView;
		return win && root instanceof win.ShadowRoot
			? root.host
			: (win?.frameElement ?? undefined);
	}

	function childDocument(node: Element) {
		const win = node.ownerDocument.defaultView;
		return win && node instanceof win.HTMLIFrameElement
			? node.contentDocument
			: null;
	}

	function unregisterTree(node: Node) {
		roots.delete(node);
		if (isContainer(node)) {
			scrolls.delete(node);
		}
		if (isDocument(node)) {
			playbackSheets.delete(node);
		}
		const id = ids.get(node);
		if (id !== undefined && nodes.get(id) === node) {
			if (framePoint?.id === id) {
				framePoint = undefined;
			}
			nodes.delete(id);
			playing.delete(id);
		}
		if (isElement(node)) {
			const child = childDocument(node);
			if (child) {
				unregisterTree(child);
			}
			const shadow = Reflect.get(elementMethods, "shadowRoot", node);
			if (shadow) {
				unregisterTree(shadow);
			}
		}
		for (
			let child = nodeProperty(node, "firstChild");
			child;
			child = nodeProperty(child, "nextSibling")
		) {
			unregisterTree(child);
		}
	}

	function setAttribute(
		el: Element,
		name: string,
		value: string | number | true | null | StyleChange
	) {
		const key = name.toLowerCase();
		if (
			!/^[a-z_:][a-z0-9._:-]*$/.test(key) ||
			ignoredAttribute(key) ||
			key.startsWith("rr_") ||
			key === "sandbox" ||
			key === "autofocus" ||
			key === "autoplay" ||
			key === "crossorigin" ||
			key === "action" ||
			key === "formaction" ||
			key === "is" ||
			(el.localName === "meta" && key !== "name" && key !== "content")
		) {
			return;
		}
		if (key === "src" && !SHOWS_SOURCE.has(el.localName)) {
			return;
		}
		if (key === "src" && value === "" && el.localName === "img") {
			elementMethods.setAttribute.call(el, key, CLEAR_IMAGE);
			return;
		}
		if (
			key === "open" &&
			value === null &&
			el.localName === "dialog" &&
			"close" in el &&
			typeof el.close === "function"
		) {
			el.close();
			return;
		}
		if (key === "href" || key === "xlink:href") {
			if (typeof value === "string" && value.startsWith("#")) {
				elementMethods.setAttribute.call(el, "href", value);
			} else if (el.localName === "a" && value !== null) {
				elementMethods.setAttribute.call(el, "href", "#");
			} else {
				elementMethods.removeAttribute.call(el, "href");
			}
			return;
		}
		if (key === "_csstext") {
			if (el.localName === "style" && typeof value === "string") {
				el.textContent = value;
				inlineSheets.add(el);
			}
			return;
		}
		if (value === null) {
			elementMethods.removeAttribute.call(el, name);
		} else if (el.localName === "meta" && key === "content") {
			elementMethods.setAttribute.call(
				el,
				key,
				chosenScheme(value) ?? String(value)
			);
		} else if (typeof value === "object") {
			if (key !== "style") {
				return;
			}
			const style = inlineStyle(el);
			if (!style) {
				return;
			}
			for (const [property, entry] of Object.entries(value)) {
				if (entry === false) {
					style.removeProperty(property);
				} else if (Array.isArray(entry)) {
					style.setProperty(property, entry[0], entry[1]);
				} else {
					style.setProperty(property, entry);
				}
			}
		} else if (key === "media" && el.localName === "style") {
			elementMethods.setAttribute.call(el, key, asVisitor(String(value)));
		} else {
			elementMethods.setAttribute.call(
				el,
				name,
				key === "popover" ? "manual" : String(value)
			);
		}
	}

	const numberFields = new WeakMap<
		Element,
		{ hint: string | null; edited?: string }
	>();
	function displayNumberMask(el: Element, edited?: string) {
		let field = numberFields.get(el);
		if (el.getAttribute("type")?.toLowerCase() !== "number") {
			if (field) {
				setAttribute(el, "placeholder", field.hint);
				numberFields.delete(el);
			}
			return;
		}
		if (!field) {
			field = { hint: el.getAttribute("placeholder") };
			numberFields.set(el, field);
		}
		if (edited !== undefined) {
			field.edited = edited;
		}
		const value = field.edited ?? el.getAttribute("value");
		setAttribute(
			el,
			"placeholder",
			value && /^\*+$/.test(value) ? value : field.hint
		);
	}

	function setAttributes(
		el: Element,
		attrs: Attributes | AttributeMutation["attributes"]
	) {
		const field =
			el.localName === "input" ||
			el.localName === "textarea" ||
			el.localName === "select";
		for (const [name, value] of Object.entries(attrs)) {
			if (field && name.toLowerCase() === "autocomplete") {
				continue;
			}
			setAttribute(el, name, value);
		}
		if (
			el.localName === "input" &&
			("value" in attrs || "type" in attrs || "placeholder" in attrs)
		) {
			const state = numberFields.get(el);
			if (state && "placeholder" in attrs) {
				state.hint = el.getAttribute("placeholder");
			}
			displayNumberMask(el);
		}
		if (field) {
			el.setAttribute("autocomplete", "off");
		}
	}

	function restoreDialog(el: Element, mode: unknown) {
		const win = el.ownerDocument.defaultView;
		if (
			win?.HTMLDialogElement &&
			el instanceof win.HTMLDialogElement &&
			el.open &&
			el.isConnected
		) {
			if (mode === "modal") {
				el.close();
				el.showModal();
			} else if (mode === "non-modal") {
				el.close();
				el.show();
			}
		}
	}

	function togglePopovers() {
		for (const [el, open] of popovers) {
			const win = el.ownerDocument.defaultView;
			if (
				win &&
				el instanceof win.HTMLElement &&
				el.isConnected &&
				el.popover
			) {
				el.togglePopover(open);
			}
		}
		popovers.clear();
	}

	const inert = new Set([
		"script",
		"base",
		"object",
		"embed",
		"meta",
		"portal",
		"applet",
		"frame",
		"frameset",
		"fencedframe",
		"animate",
		"animatemotion",
		"animatetransform",
		"set",
		"discard",
	]);
	/** The only `meta` that changes how a page looks without reaching the network. */
	function setsColorScheme({ tagName, attributes }: SerializedElement) {
		return (
			tagName.toLowerCase() === "meta" &&
			String(attributes?.name).toLowerCase() === "color-scheme"
		);
	}
	function trySetMediaControls(
		element: HTMLMediaElement,
		rate: unknown,
		volume: unknown
	) {
		if (typeof volume === "number" && volume >= 0 && volume <= 1) {
			element.volume = volume;
		}
		if (typeof rate === "number") {
			try {
				element.playbackRate = rate;
			} catch (error) {
				onError?.(error);
			}
		}
	}

	/** Drawn when the page is, so a seek past many pictures decodes only the last. */
	function showCanvas(el: Element, picture?: unknown) {
		const win = el.ownerDocument.defaultView;
		if (!(win && el instanceof win.HTMLCanvasElement)) {
			return;
		}
		if (
			typeof picture === "string" &&
			/^data:image\/(png|jpeg|webp);base64,/i.test(picture)
		) {
			pictures.set(el, picture);
		}
		undrawn.add(el);
	}

	/** Without scripts a page gives its canvases no size and paints nothing in them, so each one shows an image of its size. */
	function drawCanvases() {
		for (const canvas of undrawn) {
			const { height, width } = canvas;
			const picture = pictures.get(canvas);
			const key = `${width} ${height} ${picture}`;
			const show = (image: string) =>
				canvas.style.setProperty("content", image, "important");
			const last = drawn.get(canvas);
			if (last) {
				// The page may have replaced the whole style attribute.
				show(last.image);
				if (last.key === key) {
					continue;
				}
			}
			const size = `width="${width}" height="${height}" preserveAspectRatio="none"`;
			const source = `data:image/svg+xml,${encodeURIComponent(
				`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" ${size}>${
					picture ? `<image href="${picture}" ${size}/>` : ""
				}</svg>`
			)}`;
			const finish = () => {
				if (
					`${canvas.width} ${canvas.height} ${pictures.get(canvas)}` === key
				) {
					const image = `url("${source}")`;
					drawn.set(canvas, { key, image });
					show(image);
				}
			};
			if (!picture) {
				finish();
				continue;
			}
			const loading = canvas.ownerDocument.createElement("img");
			loading.src = source;
			loading.decode().then(finish, () => undefined);
		}
		undrawn.clear();
	}

	function mount(
		parent: RecordedNode,
		data: SerializedNode,
		next?: RecordedNode
	) {
		let node: RecordedNode;
		if (!isContainer(parent)) {
			return;
		}
		const host = isElement(parent) ? parent : undefined;
		const target = data.isShadow && host ? ensureShadowRoot(host) : parent;
		const doc = isDocument(parent)
			? parent
			: Reflect.get(elementMethods, "ownerDocument", parent);
		switch (data.type) {
			case NODE_DOCUMENT: {
				const root = host ? childDocument(host) : doc;
				if (!root) {
					return;
				}
				if (host && ids.has(root)) {
					unregisterTree(root);
				}
				resetDocument(root, data);
				node = root;
				break;
			}
			case NODE_DOCUMENT_TYPE: {
				node = doc.implementation.createDocumentType("html", "", "");
				break;
			}
			case NODE_ELEMENT: {
				const tag = data.tagName.toLowerCase();
				if (
					(inert.has(tag) && !setsColorScheme(data)) ||
					!/^[a-z][a-z0-9-]*$/.test(tag)
				) {
					return;
				}
				const win = doc.defaultView;
				if (
					data.isCustom &&
					tag.includes("-") &&
					win?.customElements &&
					!win.customElements.get(tag)
				) {
					win.customElements.define(tag, class extends win.HTMLElement {});
				}
				const el =
					tag === "link"
						? doc.createElement("style")
						: data.isSVG
							? doc.createElementNS("http://www.w3.org/2000/svg", data.tagName)
							: doc.createElement(tag);
				if (typeof data.attributes?.rr_media === "string") {
					media = data.attributes.rr_media;
				}
				if (tag === "iframe") {
					el.setAttribute("sandbox", "allow-same-origin");
				}
				const attributes = data.attributes ?? {};
				setAttributes(el, attributes);
				const { rr_scrollLeft, rr_scrollTop, rr_width, rr_height, value } =
					attributes;
				if (el.localName === "style") {
					changedStyles.add(el);
				}
				if (
					tag === "link" &&
					attributes.rel === "stylesheet" &&
					attributes._cssText === undefined &&
					typeof attributes.href === "string" &&
					attributes.href.startsWith("https:")
				) {
					el.textContent = `@import url(${JSON.stringify(attributes.href)})`;
				}
				if (attributes.rr_open_mode === "popover") {
					popovers.set(el, true);
				}
				if (rr_scrollLeft || rr_scrollTop) {
					queueScroll(el, {
						left: Number(rr_scrollLeft || 0),
						top: Number(rr_scrollTop || 0),
					});
				}
				if (rr_width) {
					el.style.width = String(rr_width);
				}
				if (rr_height) {
					el.style.height = String(rr_height);
				}
				if (tag === "textarea" && typeof value === "string" && "value" in el) {
					el.value = value;
				}
				if (
					(tag === "video" || tag === "audio") &&
					win &&
					el instanceof win.HTMLMediaElement
				) {
					el.muted = true;
					if (attributes.rr_mediaLoop) {
						el.loop = true;
					}
					trySetMediaControls(
						el,
						attributes.rr_mediaPlaybackRate,
						attributes.rr_mediaVolume
					);
					const time =
						typeof attributes.rr_mediaCurrentTime === "number"
							? attributes.rr_mediaCurrentTime
							: 0;
					if (time) {
						moveMedia(el, time);
					}
					if (attributes.rr_mediaState === "played") {
						playing.set(data.id, {
							element: el,
							at: timestamp,
							time,
							rate: el.playbackRate,
						});
					}
				}
				if (tag === "canvas") {
					showCanvas(el, attributes.rr_dataURL);
				}
				node = el;
				break;
			}
			case NODE_CDATA:
			case NODE_TEXT: {
				if (
					host?.localName === "style" &&
					host.firstChild &&
					!ids.has(host.firstChild)
				) {
					if (!inlineSheets.has(host)) {
						host.firstChild.nodeValue = data.textContent;
					}
					nodes.set(data.id, host.firstChild);
					ids.set(host.firstChild, data.id);
					return;
				}
				node = doc.createTextNode(data.textContent);
				break;
			}
			case NODE_COMMENT: {
				node = doc.createComment(data.textContent);
				break;
			}
			default: {
				return;
			}
		}
		if (data.type !== NODE_DOCUMENT) {
			const previous = isDocument(target)
				? isElement(node)
					? target.documentElement
					: data.type === NODE_DOCUMENT_TYPE
						? target.doctype
						: null
				: null;
			if (previous) {
				unregisterTree(previous);
				Node.prototype.replaceChild.call(target, node, previous);
			} else {
				Node.prototype.insertBefore.call(
					target,
					node,
					next && nodeProperty(next, "parentNode") === target ? next : null
				);
			}
		}
		nodes.set(data.id, node);
		ids.set(node, data.id);
		if (data.type !== NODE_DOCUMENT && data.type !== NODE_ELEMENT) {
			return;
		}
		const element = isElement(node) ? node : undefined;
		if (element && data.isShadowHost) {
			ensureShadowRoot(element);
		}
		for (const child of data.childNodes) {
			mount(node, child);
		}
		if (element?.localName === "select" && "selectedIndex" in element) {
			element.selectedIndex = -1;
		}
		if (element && data.type === NODE_ELEMENT && data.tagName === "dialog") {
			restoreDialog(element, data.attributes?.rr_open_mode);
		}
	}

	function childrenChanged(host: Node) {
		if (!isElement(host)) {
			return;
		}
		if (host.localName === "style") {
			changedStyles.add(host);
		} else if (host.localName === "select" || host.localName === "optgroup") {
			const select = host.closest("select");
			if (select) {
				select.selectedIndex = -1;
			}
		}
	}

	function insert({
		parentId,
		previousId,
		nextId,
		node,
	}: MutationData["adds"][number]) {
		const host = nodes.get(parentId);
		if (!host) {
			return;
		}
		const anchor = nextId ?? previousId;
		const sibling = anchor ? nodes.get(anchor) : undefined;
		const next =
			nextId || !sibling ? sibling : nodeProperty(sibling, "nextSibling");
		mount(host, node, next ?? undefined);
		const added = nodes.get(node.id);
		if (added) {
			inserted.set(added, timestamp);
		}
		childrenChanged(host);
	}

	function ruleTarget(sheet: CSSStyleSheet, path: number | number[] = 0) {
		if (typeof path === "number") {
			return { parent: sheet, index: path };
		}
		let parent: CSSStyleSheet | CSSGroupingRule = sheet;
		const groups = [...path];
		const index = groups.pop() ?? 0;
		for (const step of groups) {
			const child: CSSRule | undefined = parent.cssRules[step];
			if (!child || !isGroup(child)) {
				return;
			}
			parent = child;
		}
		return { parent, index };
	}

	function isGroup(rule: CSSRule): rule is CSSGroupingRule {
		return "cssRules" in rule && "insertRule" in rule;
	}

	function hasStyle(rule?: CSSRule): rule is CSSStyleRule {
		return !!rule && "style" in rule;
	}

	function queueScroll(target: Element | Document, options: ScrollToOptions) {
		scrolls.set(target, { ...options, behavior: "instant" });
		pendingScrolls.add(target);
	}

	function scrollTo(target: Element | Document, position: ScrollToOptions) {
		if (isDocument(target)) {
			target.defaultView?.scrollTo(position);
		} else {
			Reflect.apply(elementMethods.scrollTo, target, [position]);
		}
	}

	// A page can be too short for its offset until images, styles and fonts load.
	function restoreScrolls() {
		for (const [target, position] of scrolls) {
			scrollTo(target, position);
		}
	}

	function move(
		scrolling: boolean,
		point: { id: number; x: number; y: number }
	) {
		if (!scrolling) {
			pointer = point;
			return;
		}
		const node = nodes.get(point.id);
		if (isContainer(node)) {
			queueScroll(node, { top: point.y, left: point.x });
		}
	}

	function scrollOf(id: number) {
		const node = nodes.get(id);
		if (!isContainer(node)) {
			return;
		}
		const pending = scrolls.get(node);
		if (pending) {
			return { x: pending.left ?? 0, y: pending.top ?? 0 };
		}
		const view = isDocument(node) ? node.defaultView : undefined;
		if (view) {
			return { x: view.scrollX, y: view.scrollY };
		}
		return isElement(node) ? scrollPosition(node) : undefined;
	}

	function applyChange(change: IncrementalData) {
		switch (change.source) {
			case SOURCE_MUTATION: {
				for (const { id } of change.removes) {
					const node = nodes.get(id);
					if (!node || isDocument(node)) {
						continue;
					}
					const parent = nodeProperty(node, "parentNode");
					unregisterTree(node);
					if (parent) {
						Node.prototype.removeChild.call(parent, node);
						childrenChanged(parent);
					}
				}
				if (change.adds.length) {
					applyAdditions(change.adds, nodes, insert);
				}
				for (const { id, attributes } of change.attributes) {
					const el = getElement(id);
					if (el) {
						setAttributes(el, attributes);
						showCanvas(el, attributes.rr_dataURL);
						if (Object.entries(attributes).some(startsAnimation)) {
							restyled.set(el, timestamp);
						}
						const mode = attributes.rr_open_mode;
						if (mode === "popover" || mode === null) {
							popovers.set(el, mode !== null);
						}
						if (el.localName === "dialog") {
							restoreDialog(el, mode);
						}
					}
				}
				for (const { id, value } of change.texts) {
					const node = nodes.get(id);
					if (node) {
						node.nodeValue = value;
						if (node.parentElement?.localName === "style") {
							changedStyles.add(node.parentElement);
						}
					}
				}
				return;
			}
			case SOURCE_MOUSE_MOVE:
			case SOURCE_DRAG:
			case SOURCE_TOUCH_MOVE: {
				pointer = change.positions[0];
				return;
			}
			case SOURCE_MOUSE_INTERACTION: {
				const { x, y, id, type } = change;
				pointerInput ||= type === MOUSE_DOWN || type === MOUSE_TOUCH_START;
				if (x !== undefined && y !== undefined) {
					pointer = {
						x,
						y,
						id,
						click: type === MOUSE_CLICK || type === MOUSE_TOUCH_START,
					};
				}
				const el = getElement(id);
				const win = el?.ownerDocument.defaultView;
				if (win && el instanceof win.HTMLElement) {
					if (type === MOUSE_FOCUS) {
						const ring = isTypedField(el) || !pointerInput;
						el.focus({
							preventScroll: true,
							...(!ring && { focusVisible: false }),
						});
						pointerInput = false;
					}
					if (type === MOUSE_BLUR) {
						el.blur();
					}
				}
				return;
			}
			case SOURCE_SCROLL: {
				move(true, change);
				return;
			}
			case SOURCE_VIEWPORT_RESIZE: {
				resize(change);
				return;
			}
			case SOURCE_INPUT: {
				const el = getElement(change.id);
				const win = el?.ownerDocument.defaultView;
				if (!win) {
					return;
				}
				if (el instanceof win.HTMLInputElement) {
					if (el.type === "number") {
						displayNumberMask(el, change.text);
					}
					if (el.type !== "file") {
						el.value = change.text;
					}
					el.checked = change.isChecked;
				} else if (el instanceof win.HTMLTextAreaElement) {
					el.value = change.text;
				}
				return;
			}
			case SOURCE_MEDIA_INTERACTION: {
				const el = getElement(change.id);
				const win = el?.ownerDocument.defaultView;
				if (win && el instanceof win.HTMLMediaElement) {
					const previous = playing.get(change.id);
					const time =
						change.currentTime ??
						(previous ? mediaTime(previous, timestamp) : el.currentTime);
					moveMedia(el, time);
					if (previous) {
						el.playbackRate = previous.rate;
					}
					trySetMediaControls(el, change.playbackRate, change.volume);
					if (change.type === MEDIA_PAUSE) {
						playing.delete(change.id);
						el.pause();
					} else if (previous || change.type === MEDIA_PLAY) {
						playing.set(change.id, {
							element: el,
							at: timestamp,
							time,
							rate: el.playbackRate,
						});
					}
					if (change.loop !== undefined) {
						el.loop = change.loop;
					}
				}
				return;
			}
			case SOURCE_STYLE_DECLARATION:
			case SOURCE_STYLE_SHEET_RULE: {
				const owner = styleElement(getElement(change.id));
				const sheet =
					change.styleId === undefined
						? owner?.sheet
						: sheets.get(change.styleId);
				if (change.source === SOURCE_STYLE_DECLARATION) {
					const location = sheet && ruleTarget(sheet, change.index);
					const rule = location?.parent.cssRules[location.index];
					if (hasStyle(rule)) {
						if (change.set) {
							const { property, value, priority } = change.set;
							rule.style.setProperty(property, value, priority);
						} else {
							rule.style.removeProperty(change.remove.property);
						}
					}
					return;
				}
				const css = change.replaceSync ?? change.replace;
				if (css !== undefined) {
					if (
						owner?.firstChild?.nodeType === Node.TEXT_NODE &&
						!owner.firstChild.nextSibling
					) {
						owner.firstChild.nodeValue = css;
					} else if (owner) {
						owner.textContent = css;
					} else {
						sheet?.replaceSync(css);
					}
					adaptSheet(owner?.sheet ?? sheet, css);
					return;
				}
				if (!sheet) {
					return;
				}
				for (const { index } of change.removes ?? []) {
					const target = ruleTarget(sheet, index);
					target?.parent.deleteRule(target.index);
				}
				for (const { index, rule } of change.adds ?? []) {
					const target = ruleTarget(sheet, index);
					if (target) {
						const inserted = target.parent.insertRule(rule, target.index);
						const added = target.parent.cssRules[inserted];
						if (added && ABOUT_VISITOR.test(rule)) {
							adaptRule(added);
						}
					}
				}
				return;
			}
			case SOURCE_ADOPTED_STYLE_SHEET: {
				const node = nodes.get(change.id);
				if (!isContainer(node)) {
					return;
				}
				const root = isDocument(node) ? node : ensureShadowRoot(node);
				const win = (isDocument(root) ? root : root.ownerDocument).defaultView;
				if (!win) {
					return;
				}
				for (const { styleId, rules } of change.styles ?? []) {
					const sheet = sheets.get(styleId) ?? new win.CSSStyleSheet();
					const css = rules.map(({ rule }) => rule).join("\n");
					sheet.replaceSync(css);
					adaptSheet(sheet, css);
					sheets.set(styleId, sheet);
				}
				adoptSheets(
					root,
					change.styleIds.flatMap((id) => sheets.get(id) ?? [])
				);
				return;
			}
			case SOURCE_SELECTION: {
				selection?.removeAllRanges();
				for (const range of change.ranges) {
					const start = nodes.get(range.start);
					const end = nodes.get(range.end);
					const doc = start?.ownerDocument;
					if (!start || !end || !doc) {
						continue;
					}
					const selected = doc.createRange();
					selected.setStart(start, range.startOffset);
					selected.setEnd(end, range.endOffset);
					selection = doc.getSelection();
					selection?.addRange(selected);
				}
				break;
			}
			default: {
				break;
			}
		}
	}

	function clearPageState() {
		media = undefined;
		pageSize.disconnect();
		roots.clear();
		undrawn.clear();
		pointerInput = false;
		nodes.clear();
		playing.clear();
		popovers.clear();
		sheets.clear();
		playbackSheets.clear();
		scrolls.clear();
		pendingScrolls.clear();
		changedStyles.clear();
		hovered.length = 0;
		pointer = undefined;
		framePoint = undefined;
		selection = null;
		cursor.hidden = true;
		ripple?.cancel();
	}

	function apply(event: ReplayEvent, marker?: Point) {
		timestamp = event.timestamp;
		try {
			if (event.type === EVENT_META) {
				resize(event.data);
			} else if (event.type === EVENT_FULL_SNAPSHOT && frame.contentDocument) {
				clearPageState();
				pageStart = timestamp;
				mount(frame.contentDocument, event.data.node);
				if (marker) {
					pointer = { x: marker.x, y: marker.y };
				}
				queueScroll(frame.contentDocument, event.data.initialOffset);
				pageSize.observe(frame.contentDocument.documentElement);
			} else if (event.type === EVENT_INCREMENTAL_SNAPSHOT) {
				applyChange(event.data);
			}
			togglePopovers();
		} catch (error) {
			onError?.(error);
		} finally {
			if (inlineSheets.size) {
				inlineSheets.clear();
			}
		}
	}

	/** Styles can name any attribute, but these only tell a reader something or are changed by an animation itself. */
	function startsAnimation([name, value]: [string, unknown]) {
		if (name === "style") {
			// Text is a first style. Later ones list what changed in it.
			const changed =
				typeof value === "string" ? value : Object.keys(value ?? {}).join();
			return changed.includes("animation");
		}
		return !/^(?:title|alt|href|src|value|rr_.*)$/.test(name);
	}

	function startOf(target: Element) {
		let start = Math.max(pageStart, restyled.get(target) ?? 0);
		let node: Element | undefined = target;
		while (node) {
			start = Math.max(start, inserted.get(node) ?? 0);
			node = nodeProperty(node, "parentElement") ?? parentAcrossRoots(node);
		}
		return start;
	}

	/** A seek draws the page at once, so what had faded in by then starts over. Move it on. */
	function catchUpAnimations(now: number) {
		const timed = new Map<Animation, Element>();
		for (const root of roots.values()) {
			const owner = isDocument(root) ? root : root.ownerDocument;
			const win = owner.defaultView;
			for (const animation of root.getAnimations?.() ?? []) {
				const { effect, timeline } = animation;
				if (
					win &&
					timeline === owner.timeline &&
					effect instanceof win.KeyframeEffect &&
					effect.target
				) {
					timed.set(animation, effect.target);
				} else if (
					timeline &&
					timeline !== owner.timeline &&
					animation.playState === "paused"
				) {
					// Scrolling moves it, not time, so pausing playback must not hold it where it began.
					animation.play();
				}
			}
		}
		if (!timed.size) {
			return;
		}
		// Only without the player's own pause can one the page paused be told apart.
		if (paused) {
			holdAnimations(false);
		}
		const running = [...timed].filter(
			([animation]) => animation.playState !== "paused"
		);
		if (paused) {
			holdAnimations(true);
		}
		for (const [animation, target] of running) {
			animation.currentTime = Math.max(0, now - startOf(target));
		}
	}

	/** A video set to load nothing until it plays would show its poster when a paused recording moves through it. */
	function moveMedia(element: HTMLMediaElement, time: number) {
		if (time && element.preload !== "auto") {
			element.preload = "auto";
		}
		element.currentTime = time;
	}

	function mediaTime(state: PlayingMedia, now: number) {
		return state.time + ((now - state.at) * state.rate) / 1000;
	}

	/** A playing video runs by itself. Moving it on every frame would reload it on every frame. */
	function followMedia(state: PlayingMedia, now: number) {
		const { element } = state;
		let time = mediaTime(state, now);
		// Browsers refuse a speed outside these.
		const rate =
			state.rate && Math.min(16, Math.max(0.0625, state.rate * speed));
		if (element.playbackRate !== rate) {
			element.playbackRate = rate;
		}
		if (element.duration > 0) {
			time = element.loop
				? time % element.duration
				: Math.min(time, element.duration);
		}
		const { readyState, seekable } = element;
		// A server that can't send part of a file leaves its video with nowhere to move to.
		const canMove = !readyState || (seekable.length > 0 && seekable.end(0) > 0);
		if (
			canMove &&
			Math.abs(element.currentTime - time) > (paused ? 0 : MEDIA_DRIFT)
		) {
			moveMedia(element, time);
		}
		if (paused) {
			element.pause();
		} else if (element.paused && !element.ended) {
			element.play().catch(() => undefined);
		}
	}

	function followAllMedia() {
		for (const state of playing.values()) {
			followMedia(state, lastPaint);
		}
	}

	function paint(now: number) {
		lastPaint = now;
		followAllMedia();
		drawCanvases();
		for (const el of changedStyles) {
			adaptSheet(styleElement(el)?.sheet, el.textContent ?? "");
		}
		changedStyles.clear();
		if (pendingScrolls.size) {
			pointer ??= framePoint;
		}
		const pointerTarget =
			pointer?.id === undefined ? undefined : nodes.get(pointer.id);
		const previousHover = hovered[0];
		if (pointer) {
			hover(isElement(pointerTarget) ? pointerTarget : undefined);
		} else if (hovered[0] && !nodeProperty(hovered[0], "isConnected")) {
			hover(undefined);
		}
		const targets =
			previousHover === hovered[0] ? pendingScrolls : scrolls.keys();
		for (const target of targets) {
			const position = scrolls.get(target);
			if (!position) {
				continue;
			}
			if (!position.left && !position.top) {
				scrolls.delete(target);
			}
			if (
				isDocument(target) ||
				pendingScrolls.has(target) ||
				target.scrollTop !== position.top ||
				target.scrollLeft !== position.left
			) {
				scrollTo(target, position);
			}
		}
		pendingScrolls.clear();
		if (
			!pointer ||
			!Number.isFinite(pointer.x) ||
			!Number.isFinite(pointer.y)
		) {
			return;
		}
		let { x, y } = pointer;
		const owner = isDocument(pointerTarget)
			? pointerTarget
			: pointerTarget && nodeProperty(pointerTarget, "ownerDocument");
		let parent = owner?.defaultView?.frameElement;
		framePoint =
			parent && parent !== frame && pointer.id !== undefined
				? { id: pointer.id, x, y }
				: undefined;
		while (parent && parent !== frame) {
			const win = parent.ownerDocument.defaultView;
			if (!win || !(parent instanceof win.HTMLIFrameElement)) {
				break;
			}
			const rect = parent.getBoundingClientRect();
			const { offsetWidth, offsetHeight } = parent;
			x =
				rect.left +
				(x + parent.clientLeft) * (offsetWidth ? rect.width / offsetWidth : 1);
			y =
				rect.top +
				(y + parent.clientTop) *
					(offsetHeight ? rect.height / offsetHeight : 1);
			parent = win.frameElement;
		}
		cursor.hidden = false;
		cursor.style.transform = `translate3d(${x}px,${y}px,0) translate(-50%,-50%)`;
		if (pointer.click && cursor.animate) {
			ripple?.cancel();
			ripple = cursor.animate(
				[
					{ boxShadow: "0 0 0 8px #4950f658" },
					{ boxShadow: "0 0 0 0 transparent" },
				],
				{
					duration: 200,
					easing: "ease-out",
				}
			);
		}
		pointer = undefined;
	}

	return {
		apply,
		getNode(id: number) {
			const node = nodes.get(id);
			return node && nodeProperty(node, "isConnected") ? node : undefined;
		},
		move,
		scrollOf,
		resize,
		paint,
		catchUpAnimations,
		setPaused,
		setSpeed(value: number) {
			speed = value;
		},
		destroy() {
			clearPageState();
			frame.remove();
			cursor.remove();
		},
	};
}
