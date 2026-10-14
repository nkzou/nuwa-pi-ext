// Run: node --experimental-vm-modules --test tests/ask-user-question.test.mjs
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const tui = await import("@earendil-works/pi-tui");
const source = stripTypeScriptTypes(fs.readFileSync(new URL("../extensions/ask-user-question.ts", import.meta.url), "utf8"));

const ENTER = "\r";
const ESC = "\x1b";
const TAB = "\t";
const BACKSPACE = "\x7f";

// Fake Editor: printable keys append, Backspace deletes, Enter submits. The real Editor needs a terminal.
class FakeEditor {
	text = "";
	onSubmit;
	setText(text) {
		this.text = text;
	}
	getText() {
		return this.text;
	}
	handleInput(data) {
		if (data === ENTER) this.onSubmit?.(this.text);
		else if (data === BACKSPACE) this.text = this.text.slice(0, -1);
		else this.text += data;
	}
	render() {
		return [`[${this.text}]`];
	}
}

const id = (text) => text;
const theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: id };

async function load() {
	const context = createContext({ console });
	const dependencies = {
		"@earendil-works/pi-tui": {
			Editor: FakeEditor,
			Key: tui.Key,
			matchesKey: tui.matchesKey,
			Text: class {
				constructor(text) {
					this.text = text;
				}
			},
			visibleWidth: tui.visibleWidth,
			wrapTextWithAnsi: tui.wrapTextWithAnsi,
		},
		typebox: {
			Type: { Object: id, String: id, Optional: id, Array: id, Boolean: id },
		},
	};
	const module = new SourceTextModule(source, { context });
	await module.link((specifier) => {
		const exports = dependencies[specifier];
		assert.ok(exports, `Unexpected import: ${specifier}`);
		return new SyntheticModule(
			Object.keys(exports),
			function () {
				for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
			},
			{ context },
		);
	});
	await module.evaluate();
	let tool;
	module.namespace.default({ registerTool: (t) => (tool = t) });
	return tool;
}

/**
 * Start the tool and return a driver for its component.
 * `press(...keys)` sends keys. `screen()` renders the component as one string.
 */
async function open(questions) {
	const tool = await load();
	let component;
	const ctx = {
		mode: "tui",
		ui: {
			custom: (factory) =>
				new Promise((resolve) => {
					component = factory({ requestRender() {} }, theme, {}, resolve);
				}),
		},
	};
	const result = tool.execute("call-1", { questions }, undefined, undefined, ctx);
	return {
		tool,
		result,
		press: (...keys) => keys.forEach((key) => component.handleInput(key)),
		screen: () => component.render(200).join("\n"),
	};
}

const typed = (text) => [...text];

const LIBRARY = {
	question: "Which library?",
	header: "Library",
	options: [
		{ label: "unbash", description: "Pure TS parser" },
		{ label: "sh-syntax", description: "WASM parser" },
	],
};
const WIDTH = {
	question: "Which width?",
	header: "Width",
	options: [
		{ label: "80", description: "Compact" },
		{ label: "60", description: "Narrow" },
	],
};

test("n adds a note that goes with the answer", async () => {
	const { tool, result, press, screen } = await open([LIBRARY]);
	assert.match(screen(), /n notes/);

	press("n");
	assert.match(screen(), /Your notes:/);
	press(...typed("no deps"), ENTER);
	assert.match(screen(), /Notes: no deps/);

	press(ENTER); // select "unbash"
	const { content, details } = await result;
	assert.equal(
		content[0].text,
		'User has answered your questions: "Which library?"="unbash". user notes: no deps. You can now continue with the user\'s answers in mind.',
	);
	assert.equal(details.answers[0].notes, "no deps");
	assert.match(tool.renderResult({ content, details }, {}, theme, {}).text, /notes: no deps/);
});

test("n opens the current note, and Esc keeps the old note", async () => {
	const { result, press, screen } = await open([LIBRARY]);
	press("n", ...typed("first"), ENTER);

	press("n");
	assert.match(screen(), /\[first\]/);
	press(...typed(" draft"), ESC);
	assert.match(screen(), /Notes: first$/m);

	press(ENTER);
	assert.equal((await result).details.answers[0].notes, "first");
});

test("an empty note removes the note", async () => {
	const { result, press, screen } = await open([LIBRARY]);
	press("n", ...typed("temp"), ENTER);
	assert.match(screen(), /Notes: temp/);

	press("n", BACKSPACE, BACKSPACE, BACKSPACE, BACKSPACE, ENTER);
	assert.doesNotMatch(screen(), /Notes:/);

	press(ENTER);
	const { content, details } = await result;
	assert.equal(details.answers[0].notes, undefined);
	assert.doesNotMatch(content[0].text, /user notes/);
});

test("notes on several questions show on the Submit tab and in the result", async () => {
	const { result, press, screen } = await open([LIBRARY, WIDTH]);
	press(ENTER); // Library = unbash, move to Width
	press(ENTER); // Width = 80, move to Submit
	assert.match(screen(), /Ready to submit/);

	press(TAB, TAB); // Submit -> Library -> Width
	press("n", ...typed("fits the terminal"), ENTER);
	press(TAB);
	assert.match(screen(), /Width: 80\n\s+Notes: fits the terminal/);

	press(ENTER);
	const { content, details } = await result;
	assert.match(content[0].text, /"Which library\?"="unbash"\. "Which width\?"="80"\. user notes: fits the terminal\./);
	assert.equal(details.answers.find((a) => a.questionIndex === 0).notes, undefined);
});

test("n is text while the user types a custom answer", async () => {
	const { result, press } = await open([LIBRARY]);
	press("\x1b[B", "\x1b[B"); // down twice to "Type something."
	press(ENTER, ...typed("none"), ENTER);
	const { details } = await result;
	assert.equal(details.answers[0].answer, "none");
	assert.equal(details.answers[0].notes, undefined);
});
