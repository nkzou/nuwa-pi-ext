// Run: node --experimental-vm-modules --test tests/compact-tool-renderer.test.mjs
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const prettierBabel = await import("prettier/plugins/babel");
const prettierEstree = await import("prettier/plugins/estree");
const prettierStandalone = await import("prettier/standalone");
const source = stripTypeScriptTypes(
	fs.readFileSync(new URL("../extensions/compact-tool-renderer.ts", import.meta.url), "utf8"),
);

const toolDefinition = () => ({ name: "stub", parameters: {}, execute: async () => ({ content: [] }) });

async function load() {
	const context = createContext({ process: { cwd: () => "/tmp" }, console });
	const dependencies = {
		"@earendil-works/pi-coding-agent": {
			createBashToolDefinition: toolDefinition,
			createEditToolDefinition: toolDefinition,
			createReadToolDefinition: toolDefinition,
			createWriteToolDefinition: toolDefinition,
			highlightCode: (code) => code.split("\n"),
		},
		"@earendil-works/pi-tui": { Text: class {} },
		"prettier/plugins/babel": { ...prettierBabel },
		"prettier/plugins/estree": { ...prettierEstree },
		"prettier/standalone": { format: prettierStandalone.format },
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
	module.namespace.default({ registerTool: () => {}, registerToolRenderer: (r) => resolvers.push(r) });
	return { format: module.namespace.formatCodemodeScript, resolvers };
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
	return { context: { state: {}, argsComplete, invalidate: () => redraw() }, redrawn };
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
