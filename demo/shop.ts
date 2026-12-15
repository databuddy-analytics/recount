import { recordHeadless } from "../src/headless";
import { record } from "../src/record";
import type { DemoMessage } from "./messages";

function send(message: DemoMessage) {
	parent.postMessage(message, location.origin);
}

let items = 0;
for (const button of document.querySelectorAll(".product button")) {
	button.addEventListener("click", () => {
		items += 1;
		const count = document.getElementById("count");
		if (count) {
			count.textContent = String(items);
		}
	});
}

document.getElementById("checkout")?.addEventListener("submit", (event) => {
	event.preventDefault();
	document.getElementById("notice")?.removeAttribute("hidden");
});

record({ emit: (event) => send({ kind: "replay", event }) });
recordHeadless({ emit: (event) => send({ kind: "timeline", event }) });
