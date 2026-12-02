import assert from "node:assert/strict";
import test from "node:test";
import { loadComponent } from "./helpers/dom-component.mjs";

const { RecipientInput } = await loadComponent("src/components/compose/recipient-input.tsx", {
	"@/components/icons": `export function X() { return null; }`,
	"@/components/language-provider": `export function useLanguage() { return { t: (key) => key }; }`,
	"@/components/ui/label": `import React from "react"; export function Label({children, ...p}) { return React.createElement("label", p, children); }`,
	"./recipient-suggestions": `export function RecipientSuggestions() { return null; }`,
	"./recipient-suggestions-utils": `
export function fetchContactSuggestions() { return Promise.resolve([]); }
export function filterContactSuggestions(list) { return list; }
export function formatContactSuggestion(s) { return s.email; }`,
});

// React reads the DOM at import time, so it loads after loadComponent has installed the JSDOM window.
const { createElement, act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");

function Harness({ initial = [] }) {
	const [value, setValue] = useState(initial);
	return createElement("div", {}, createElement(RecipientInput, { id: "to", label: "To", value, onChange: setValue }),
		createElement("output", { id: "chips" }, value.join("|")));
}

async function mount(t, element) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => { await act(async () => root.unmount()); container.remove(); });
	await act(async () => { root.render(element); });
	return container;
}

async function type(input, text) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set.call(input, text);
		input.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
}

async function press(input, init) {
	let event;
	await act(async () => {
		event = new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
		input.dispatchEvent(event);
	});
	return event;
}

test("Enter makes a chip, but not while an IME composition is open", async (t) => {
	const container = await mount(t, createElement(Harness));
	const input = container.querySelector("input");
	const chips = () => container.querySelector("#chips").textContent;

	await type(input, "ana@example.com");
	await press(input, { isComposing: true });
	assert.equal(chips(), "", "Enter that confirms a composition makes no chip");
	assert.equal(input.value, "ana@example.com", "the text stays in the field");

	await press(input, { keyCode: 229 });
	assert.equal(chips(), "", "Safari reports a confirmed composition as keyCode 229 after isComposing is already false");

	await press(input, {});
	assert.equal(chips(), "ana@example.com", "a plain Enter makes the chip");
	assert.equal(input.value, "");
});

test("pressing a chip's remove button does not take focus from the field, so typed text is not turned into a chip", async (t) => {
	const container = await mount(t, createElement(Harness, { initial: ["bob@example.com"] }));
	const input = container.querySelector("input");
	await type(input, "half");
	const remove = container.querySelector("button");
	let down;
	await act(async () => {
		down = new window.MouseEvent("mousedown", { bubbles: true, cancelable: true });
		remove.dispatchEvent(down);
	});
	assert.equal(down.defaultPrevented, true, "mousedown default is cancelled, so the input is not blurred");
	await act(async () => { remove.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true })); });
	assert.equal(container.querySelector("#chips").textContent, "", "the chip is removed");
	assert.equal(input.value, "half", "half-typed text stays in the field");
});
