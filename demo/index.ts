import { writeReplayFile } from "../src/codec";
import type { ReplayEvent, TimelineEvent } from "../src/index";
import { createPlayer, type ReplayPlayer } from "../src/player";
import type { HostMessage, ShopMessage } from "./messages";

function element<T extends HTMLElement>(id: string, type: new () => T) {
	const found = document.getElementById(id);
	if (!(found instanceof type)) {
		throw new Error(`Missing #${id}`);
	}
	return found;
}

const shop = element("shop", HTMLIFrameElement);
const root = element("player", HTMLDivElement);
const empty = element("empty", HTMLDivElement);
const playButton = element("play", HTMLButtonElement);
const restartButton = element("restart", HTMLButtonElement);
const eventCount = element("events", HTMLElement);
const jsonSize = element("json-size", HTMLElement);
const fileSize = element("file-size", HTMLElement);
const timelineCount = element("timeline-count", HTMLElement);
const timelineView = element("timeline", HTMLPreElement);

let events: ReplayEvent[] = [];
let timeline: TimelineEvent[] = [];
let player: ReplayPlayer | undefined;
let measuring = false;

const numbers = new Intl.NumberFormat("en");

function bytes(count: number) {
	return `${numbers.format(count)} B`;
}

async function gzipSize(text: string) {
	if (typeof CompressionStream === "undefined") {
		return undefined;
	}
	const stream = new Blob([text])
		.stream()
		.pipeThrough(new CompressionStream("gzip"));
	return (await new Response(stream).arrayBuffer()).byteLength;
}

async function measure() {
	if (measuring) {
		return;
	}
	measuring = true;
	await new Promise((done) => setTimeout(done, 250));
	measuring = false;
	const snapshot = events.slice();
	const [json, file] = await Promise.all([
		gzipSize(JSON.stringify(snapshot)),
		writeReplayFile(snapshot).then((blob) => blob.size),
	]);
	jsonSize.textContent =
		json === undefined ? "not supported here" : bytes(json);
	fileSize.textContent = bytes(file);
}

function showTimeline() {
	timelineCount.textContent = String(timeline.length);
	timelineView.textContent = timeline
		.map((event) => JSON.stringify(event))
		.join("\n");
	timelineView.scrollTop = timelineView.scrollHeight;
}

let session = 0;
let recordedSize: { width: number; height: number } | undefined;

function fit(size: { width: number; height: number }) {
	recordedSize = size;
	const stage = root.lastElementChild;
	if (!(stage instanceof HTMLElement) || stage === empty) {
		return;
	}
	const scale = Math.min(1, root.clientWidth / size.width);
	stage.style.transform = `scale(${scale})`;
	root.style.height = `${Math.ceil(size.height * scale)}px`;
}

function play() {
	player?.destroy();
	empty.hidden = true;
	player = createPlayer({
		root,
		events: events.slice(),
		onResize: fit,
		onFinish: () => {
			playButton.textContent = "Play again";
		},
	});
	playButton.textContent = "Playing…";
	player.play(0);
}

function startRecording() {
	session += 1;
	const message: HostMessage = { kind: "start", session };
	shop.contentWindow?.postMessage(message, location.origin);
}

function restart() {
	player?.destroy();
	player = undefined;
	recordedSize = undefined;
	events = [];
	timeline = [];
	empty.hidden = false;
	root.style.height = "";
	playButton.textContent = "Play recording";
	eventCount.textContent = "0";
	jsonSize.textContent = bytes(0);
	fileSize.textContent = bytes(0);
	showTimeline();
	startRecording();
}

addEventListener("message", (message: MessageEvent<ShopMessage>) => {
	if (
		message.origin !== location.origin ||
		message.source !== shop.contentWindow
	) {
		return;
	}
	if (message.data.kind === "ready") {
		restart();
		return;
	}
	if (message.data.session !== session) {
		return;
	}
	if (message.data.kind === "replay") {
		events.push(message.data.event);
		eventCount.textContent = String(events.length);
		void measure();
		return;
	}
	timeline.push(message.data.event);
	showTimeline();
});

new ResizeObserver(() => {
	if (recordedSize) {
		fit(recordedSize);
	}
}).observe(root);

playButton.addEventListener("click", play);
startRecording();
restartButton.addEventListener("click", restart);
