// Run: node --experimental-vm-modules --test tests/compact-tool-renderer.test.mjs
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const prettierBabel = await import("prettier/plugins/babel");
const prettierEstree = await import("prettier/plugins/estree");
const prettierStandalone = await import("prettier/standalone");
const unbash = await import("unbash");
const source = stripTypeScriptTypes(
	fs.readFileSync(new URL("../extensions/compact-tool-renderer.ts", import.meta.url), "utf8"),
);

const toolDefinition = (name) => () => ({ name, parameters: {}, execute: async () => ({ content: [] }) });

async function load() {
	const context = createContext({ process: { cwd: () => "/tmp" }, console });
	const dependencies = {
		"@earendil-works/pi-coding-agent": {
			createBashToolDefinition: toolDefinition("bash"),
			createEditToolDefinition: toolDefinition("edit"),
			createReadToolDefinition: toolDefinition("read"),
			createWriteToolDefinition: toolDefinition("write"),
			highlightCode: (code) => code.split("\n"),
			keyHint: (_binding, description) => `<key> ${description}`,
		},
		"@earendil-works/pi-tui": {
			Text: class {
				constructor(text) {
					this.text = text;
				}
				render() {
					return this.text.split("\n");
				}
			},
		},
		"prettier/plugins/babel": { ...prettierBabel },
		"prettier/plugins/estree": { ...prettierEstree },
		"prettier/standalone": { format: prettierStandalone.format },
		unbash: { parse: unbash.parse },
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

	const resolvers = [];
	const tools = {};
	module.namespace.default({
		registerTool: (tool) => (tools[tool.name] = tool),
		registerToolRenderer: (r) => resolvers.push(r),
	});
	return {
		format: module.namespace.formatCodemodeScript,
		// Render lines as the bash row does: "$ " for a statement start, else an indent.
		formatBash: (command, width) =>
			module.namespace
				.formatBashCommand(command, width)
				.map((line) => (line.start ? "$ " : "  ") + line.text)
				.join("\n"),
		resolvers,
		tools,
	};
}

// Stub of the built-in renderers. It records the args that renderCall gets.
function stubRenderers() {
	const seen = [];
	const renderResult = () => "result";
	return { seen, renderers: { renderCall: (args) => (seen.push(args), "call"), renderResult } };
}

const ONE_LINE =
	'const [a, b] = await Promise.allSettled([tools.read({ path: "package.json", offset: null, limit: null }), tools.bash({ command: "git status --short", timeout: null })]); if (b.status === "rejected") { return { error: String(b.reason) } } return { a, b };';
const FORMATTED = [
	"const [a, b] = await Promise.allSettled([",
	'  tools.read({ path: "package.json", offset: null, limit: null }),',
	'  tools.bash({ command: "git status --short", timeout: null }),',
	"]);",
	'if (b.status === "rejected") {',
	"  return { error: String(b.reason) };",
	"}",
	"return { a, b };",
].join("\n");

// Fake render context. invalidate() resolves `redrawn`.
function renderContext(argsComplete = true) {
	let redraw;
	const redrawn = new Promise((resolve) => (redraw = resolve));
	return { context: { state: {}, argsComplete, isError: false, invalidate: () => redraw() }, redrawn };
}

test("formatCodemodeScript splits brackets that pass 80 columns", async () => {
	const { format } = await load();
	assert.equal(await format(ONE_LINE), FORMATTED);
});

test("formatCodemodeScript keeps the @options line first", async () => {
	const { format } = await load();
	const out = await format('// @options: {"max_output_tokens": 2000}\nreturn 1;');
	assert.equal(out.split("\n")[0], '// @options: {"max_output_tokens": 2000}');
});

test("formatCodemodeScript returns code that does not parse unchanged", async () => {
	const { format } = await load();
	const partial = 'const x = await tools.read({ path: "a';
	assert.equal(await format(partial), partial);
});

test("resolver shows raw code, then formatted code after the redraw", async () => {
	const { resolvers } = await load();
	assert.equal(resolvers.length, 1);
	const { seen, renderers } = stubRenderers();
	const wrapped = resolvers[0]("codemode", () => renderers);
	assert.equal(wrapped.renderResult, renderers.renderResult);

	const { context, redrawn } = renderContext();
	assert.equal(wrapped.renderCall({ code: ONE_LINE }, {}, context), "call");
	assert.equal(seen[0].code, ONE_LINE);

	await redrawn;
	wrapped.renderCall({ code: ONE_LINE }, {}, context);
	assert.equal(seen[1].code, FORMATTED);
});

test("resolver does not format while the arguments stream in", async () => {
	const { resolvers } = await load();
	const { seen, renderers } = stubRenderers();
	const wrapped = resolvers[0]("codemode", () => renderers);
	const { context } = renderContext(false);
	wrapped.renderCall({ code: ONE_LINE }, {}, context);
	assert.equal(seen[0].code, ONE_LINE);
	assert.equal(context.state.formatSource, undefined);
});

test("resolver passes invalid codemode args through", async () => {
	const { resolvers } = await load();
	const { seen, renderers } = stubRenderers();
	const wrapped = resolvers[0]("codemode", () => renderers);
	wrapped.renderCall({ code: 42 }, {}, renderContext().context);
	assert.equal(seen[0].code, 42);
});

test("resolver leaves other tools unchanged", async () => {
	const { resolvers } = await load();
	const { renderers } = stubRenderers();
	assert.equal(resolvers[0]("bash", () => renderers), renderers);
	assert.equal(resolvers[0]("codemode", () => undefined), undefined);
});

const COMMIT =
	'cd ~/git/nuwa-pi-ext; git add -A && git commit -q -m "feat(renderer): format codemode script display" && git log --oneline -2';
const COMMIT_LINES = [
	"$ cd ~/git/nuwa-pi-ext",
	"$ git add -A &&",
	'    git commit -q -m "feat(renderer): format codemode script display" &&',
	"    git log --oneline -2",
];

test("formatBashCommand keeps commands that fit on one line", async () => {
	const { formatBash } = await load();
	assert.equal(formatBash("cd foo && ls; pwd"), "$ cd foo && ls; pwd");
	assert.equal(formatBash(COMMIT, 10_000), `$ ${COMMIT}`);
});

test("formatBashCommand splits statements and && chains", async () => {
	const { formatBash } = await load();
	assert.equal(formatBash(COMMIT), COMMIT_LINES.join("\n"));
});

test("formatBashCommand marks statement starts in multi-line commands", async () => {
	const { formatBash } = await load();
	const command = [
		"cd foo",
		"  ls -la \\",
		"  --color",
		"if true; then",
		"  echo yes",
		"fi",
		"cat <<EOF",
		"cd bar",
		"EOF",
	].join("\n");
	assert.equal(
		formatBash(command),
		[
			"$ cd foo",
			"$   ls -la \\",
			"    --color",
			"$ if true; then",
			"    echo yes",
			"  fi",
			"$ cat <<EOF",
			"  cd bar",
			"  EOF",
		].join("\n"),
	);
	const unterminated = 'cd foo\necho "bar';
	assert.equal(formatBash(unterminated), '$ cd foo\n  echo "bar');
});

test("formatBashCommand does not split inside quotes, escapes, redirects, or loops", async () => {
	const { formatBash } = await load();
	const command =
		`echo "a; b && c" || find . -name '*.ts' -exec rm {} \\; && ` +
		`for f in *.ts; do echo "$f"; done && python3 -c 'import x; print(1)' 2>&1 | head -5 &`;
	assert.equal(
		formatBash(command),
		[
			'$ echo "a; b && c" ||',
			"    find . -name '*.ts' -exec rm {} \\; &&",
			'    for f in *.ts; do echo "$f"; done &&',
			"    python3 -c 'import x; print(1)' 2>&1 | head -5 &",
		].join("\n"),
	);
});

test("formatBashCommand splits a pipeline only if it is still too wide", async () => {
	const { formatBash } = await load();
	const command = `rg -n "${"x".repeat(40)}" extensions tests | sort | uniq -c | sort -rn | head -20`;
	assert.equal(
		formatBash(command),
		[
			`$ rg -n "${"x".repeat(40)}" extensions tests |`,
			"    sort |",
			"    uniq -c |",
			"    sort -rn |",
			"    head -20",
		].join("\n"),
	);
});

test("formatBashCommand keeps commands with parse errors or comments", async () => {
	const { formatBash } = await load();
	const unterminated = `echo "${"x".repeat(80)} && ls`;
	assert.equal(formatBash(unterminated), `$ ${unterminated}`);
	const comment = `${COMMIT} # show the result`;
	assert.equal(formatBash(comment), `$ ${comment}`);
});

const theme = { fg: (_color, text) => text, bold: (text) => text };

/** Complete arguments for one call of each tool. */
const CALL_ARGS = { path: "a.ts", command: "ls", content: "hello", edits: [{ oldText: "a", newText: "b" }] };

/** Fake renderCall context for a tool row that has not started execution. */
const callContext = (argsComplete, expanded = false) => ({
	state: {},
	expanded,
	executionStarted: false,
	argsComplete,
	isError: false,
});

test("renderCall shows the raw call while the arguments stream in", async () => {
	const { tools } = await load();
	const render = (name, args = CALL_ARGS) =>
		tools[name].renderCall(args, theme, callContext(false)).render(80).join("\n");
	assert.equal(render("read"), "read a.ts");
	assert.equal(render("bash"), "$ ls");
	assert.equal(render("edit"), "edit a.ts");
	assert.equal(render("write"), "write a.ts");
	// A partial argument draws as written, and a missing one does not throw.
	assert.equal(render("read", { path: "pack", offset: 5, limit: 10 }), "read pack");
	assert.equal(render("bash", { command: "git stat" }), "$ git stat");
	assert.equal(render("write", {}), "write ");
});

test("renderCall formats the call after the arguments are complete", async () => {
	const { tools } = await load();
	const render = (name, args = CALL_ARGS) =>
		tools[name].renderCall(args, theme, callContext(true)).render(80).join("\n");
	assert.equal(render("read"), "read a.ts");
	assert.equal(render("read", { path: "a.ts", offset: 5, limit: 10 }), "read a.ts (offset=5, limit=10)");
	assert.equal(render("bash"), "$ ls");
	assert.equal(render("edit"), "edit a.ts");
	assert.equal(render("write"), "write a.ts (1 lines)");
});

test("bash renderCall splits the command only after it is complete", async () => {
	const { tools } = await load();
	const render = (argsComplete) =>
		tools.bash.renderCall({ command: COMMIT, timeout: 30 }, theme, callContext(argsComplete)).render(200).join("\n");
	assert.equal(render(false), `$ ${COMMIT}`);
	assert.equal(render(true), `${COMMIT_LINES.join("\n")} (timeout: 30s)`);
});

test("bash renderCall shows 5 lines when collapsed and all lines when expanded", async () => {
	const { tools } = await load();
	const render = (command, expanded, width = 200) =>
		tools.bash
			.renderCall({ command, timeout: 30 }, theme, callContext(true, expanded))
			.render(width)
			.join("\n");
	const long = `${COMMIT}; git status --short; npm test; npm run lint`;
	const longLines = [...COMMIT_LINES, "$ git status --short", "$ npm test", "$ npm run lint"];

	assert.equal(
		render(long, false),
		[...longLines.slice(0, 4), "$ git status --short (timeout: 30s)", "  ... (2 more lines, <key> to expand)"].join(
			"\n",
		),
	);
	assert.equal(render(long, true), `${longLines.join("\n")} (timeout: 30s)`);
	// 4 lines fit in the collapsed view, so no hint shows.
	assert.equal(render(COMMIT, false), `${COMMIT_LINES.join("\n")} (timeout: 30s)`);
});

test("bash renderCall uses the smaller of 80 and the viewport width", async () => {
	const { tools } = await load();
	const render = (command, width) =>
		tools.bash.renderCall({ command }, theme, callContext(true, true)).render(width).join("\n");
	const command = "git status --short && npm test";
	// Fits in 80 columns: one line on a wide viewport.
	assert.equal(render(command, 200), `$ ${command}`);
	// A 20-column viewport leaves 18 columns after the prompt, so the command splits.
	assert.equal(render(command, 20), ["$ git status --short &&", "    npm test"].join("\n"));
});

test("bash renderCall shows the prompt when a complete call has no command", async () => {
	const { tools } = await load();
	const context = callContext(true);
	assert.equal(tools.bash.renderCall({}, theme, context).render(80).join("\n"), "$ ");
	assert.equal(tools.bash.renderCall({ command: undefined }, theme, context).render(80).join("\n"), "$ ");
});
