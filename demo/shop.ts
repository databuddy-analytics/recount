import { recordHeadless } from "../src/headless";
import { record } from "../src/record";
import type { HostMessage, ShopMessage } from "./messages";

function send(message: ShopMessage) {
	parent.postMessage(message, location.origin);
}

const count = document.getElementById("count");
const notice = document.getElementById("notice");
const checkout = document.getElementById("checkout");
let items = 0;
let recorders: { stop: () => void }[] = [];

for (const button of document.querySelectorAll(".product button")) {
	button.addEventListener("click", () => {
		items += 1;
		if (count) {
			count.textContent = String(items);
		}
	});
}

checkout?.addEventListener("submit", (event) => {
	event.preventDefault();
	notice?.removeAttribute("hidden");
});

function resetPage() {
	items = 0;
	if (count) {
		count.textContent = "0";
	}
	if (checkout instanceof HTMLFormElement) {
		checkout.reset();
	}
	notice?.setAttribute("hidden", "");
	scrollTo(0, 0);
}

function start(session: number) {
	for (const recorder of recorders) {
		recorder.stop();
	}
	resetPage();
	recorders = [
		record({ emit: (event) => send({ kind: "replay", session, event }) }),
		recordHeadless({
			emit: (event) => send({ kind: "timeline", session, event }),
		}),
	];
}

addEventListener("message", (message: MessageEvent<HostMessage>) => {
	if (message.origin === location.origin && message.source === parent) {
		start(message.data.session);
	}
});

send({ kind: "ready" });
