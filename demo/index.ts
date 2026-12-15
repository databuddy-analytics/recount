import { writeReplayFile } from "../src/codec";
import type { ReplayEvent, TimelineEvent } from "../src/index";
import { createPlayer, type ReplayPlayer } from "../src/player";
import type { DemoMessage } from "./messages";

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
	jsonSize.textContent = bytes(json);
	fileSize.textContent = bytes(file);
}

function showTimeline() {
	timelineCount.textContent = String(timeline.length);
	timelineView.textContent = timeline
		.map((event) => JSON.stringify(event))
		.join("\n");
	timelineView.scrollTop = timelineView.scrollHeight;
}

function fit(size: { width: number; height: number }) {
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

function restart() {
	player?.destroy();
	player = undefined;
	events = [];
	timeline = [];
	empty.hidden = false;
	root.style.height = "";
	playButton.textContent = "Play recording";
	eventCount.textContent = "0";
	jsonSize.textContent = bytes(0);
	fileSize.textContent = bytes(0);
	showTimeline();
	shop.contentWindow?.location.reload();
}

addEventListener("message", (message: MessageEvent<DemoMessage>) => {
	if (
		message.origin !== location.origin ||
		message.source !== shop.contentWindow
	) {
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

playButton.addEventListener("click", play);
restartButton.addEventListener("click", restart);
