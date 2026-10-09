// Run: node --experimental-vm-modules --test tests/subagent.test.mjs
import assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const source = stripTypeScriptTypes(fs.readFileSync(new URL("../extensions/subagent.ts", import.meta.url), "utf8"));

// Fake `pi` child. FAKE_PI_MODE selects the behavior. Argv goes to FAKE_PI_LOG.
const FAKE_PI = `
import fs from "node:fs";
const args = process.argv.slice(2);
const fileArg = args.find((a) => a.startsWith("@"));
const attached = fileArg ? fs.readFileSync(fileArg.slice(1), "utf8") : "";
fs.writeFileSync(process.env.FAKE_PI_LOG, JSON.stringify({ args, attached }));
if (process.env.FAKE_PI_MODE === "kill") process.kill(process.pid, "SIGKILL");
const message = { role: "assistant", content: [{ type: "text", text: "echo: " + attached }], stopReason: "stop" };
process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");
`;

const AGENT = (model) => `---
name: worker
description: test agent
${model ? `model: ${model}\n` : ""}---
Be brief.
`;

const AVAILABLE = [
	{ provider: "openai", id: "openai/gpt-6.1-sol" },
	{ provider: "openai", id: "openai/gpt-6-luna" },
	{ provider: "anthropic", id: "claude-opus-5-5" },
];

async function load(t, { agentModel } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	fs.mkdirSync(path.join(dir, "agents"));
	fs.writeFileSync(path.join(dir, "agents", "worker.md"), AGENT(agentModel));
	const fakePi = path.join(dir, "fake-pi.mjs");
	fs.writeFileSync(fakePi, FAKE_PI);
	const log = path.join(dir, "argv.json");
	process.env.FAKE_PI_LOG = log;
	t.after(() => {
		delete process.env.FAKE_PI_LOG;
		delete process.env.FAKE_PI_MODE;
	});

	const fakeProcess = { argv: [process.execPath, fakePi], execPath: process.execPath };
	const context = createContext({ process: fakeProcess, Buffer, setTimeout, console });
	const dependencies = {
		"node:child_process": childProcess,
		"node:fs": fs,
		"node:os": os,
		"node:path": path,
		"@earendil-works/pi-ai": { StringEnum: (values, opts) => ({ enum: values, ...opts }) },
		"@earendil-works/pi-coding-agent": {
			CONFIG_DIR_NAME: ".pi",
			getAgentDir: () => dir,
			getMarkdownTheme: () => ({}),
			parseFrontmatter: (content) => {
				const [, head, body] = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
				const frontmatter = Object.fromEntries(head.split("\n").map((l) => l.split(/:\s*/, 2)));
				return { frontmatter, body };
			},
			withFileMutationQueue: (_p, fn) => fn(),
		},
		"@earendil-works/pi-tui": { Container: class {}, Markdown: class {}, Spacer: class {}, Text: class {} },
		typebox: {
			Type: { Object: (o) => o, String: (o) => o, Optional: (o) => o, Array: (o) => o, Boolean: (o) => o },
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
	const ctx = {
		cwd: dir,
		model: { provider: "anthropic", id: "claude-opus-5-5" },
		thinkingLevel: undefined,
		hasUI: false,
		modelRegistry: { getAvailable: () => AVAILABLE },
	};
	return {
		resolveModelSpec: module.namespace.resolveModelSpec,
		run: (params) => tool.execute("call-1", params, undefined, undefined, ctx),
		child: () => JSON.parse(fs.readFileSync(log, "utf8")),
	};
}

test("resolveModelSpec picks the best tier", async (t) => {
	const { resolveModelSpec } = await load(t);
	const resolve = (spec, preferred) => ({ ...resolveModelSpec(spec, AVAILABLE, preferred) }); // copy out of the VM realm

	assert.deepEqual(resolve("openai/openai/gpt-6.1-sol"), { ok: true, model: "openai/openai/gpt-6.1-sol" });
	assert.deepEqual(resolve("claude-opus-5-5"), { ok: true, model: "anthropic/claude-opus-5-5" });
	assert.deepEqual(resolve("legacy-openai/openai/gpt-6.1-sol"), { ok: true, model: "openai/openai/gpt-6.1-sol" });
	assert.deepEqual(resolve("gpt-6-luna"), { ok: true, model: "openai/openai/gpt-6-luna" });
	assert.deepEqual(resolve("opus 5.5"), { ok: true, model: "anthropic/claude-opus-5-5" });
	assert.deepEqual(resolve("gpt-6-luna:high"), { ok: true, model: "openai/openai/gpt-6-luna:high" });

	const missing = resolve("gemini-9");
	assert.equal(missing.ok, false);
	assert.match(missing.error, /No available model matches "gemini-9"/);
	assert.match(missing.error, /openai\/openai\/gpt-6\.1-sol/);
});

test("resolveModelSpec breaks ties by provider named in spec, then session provider", async (t) => {
	const { resolveModelSpec } = await load(t);
	const dupes = [
		{ provider: "zeta", id: "gpt-x" },
		{ provider: "alpha", id: "gpt-x" },
	];
	assert.equal(resolveModelSpec("gpt-x", dupes).model, "alpha/gpt-x");
	assert.equal(resolveModelSpec("gpt-x", dupes, "zeta").model, "zeta/gpt-x");
	assert.equal(resolveModelSpec("old/zeta/gpt-x", dupes).model, "zeta/gpt-x");
});

test("task goes to the child in a temp file, not argv", async (t) => {
	const { run, child } = await load(t, { agentModel: "legacy-openai/openai/gpt-6.1-sol" });
	const task = `Review this. ${"x".repeat(5000)}`;

	const result = await run({ agent: "worker", task });

	const { args, attached } = child();
	assert.equal(attached, task);
	assert.ok(args.every((a) => a.length < 500), "argv must not carry the task");
	assert.equal(args[args.indexOf("--model") + 1], "openai/openai/gpt-6.1-sol");
	assert.equal(result.isError, undefined);
	assert.equal(result.content[0].text, `echo: ${task}`);
	assert.equal(result.details.results[0].requestedModel, "legacy-openai/openai/gpt-6.1-sol");

	const taskFile = args.find((a) => a.startsWith("@")).slice(1);
	assert.equal(fs.existsSync(path.dirname(taskFile)), false, "temp dir must be removed");
});

test("signal kill reports an error instead of empty success", async (t) => {
	const { run } = await load(t);
	process.env.FAKE_PI_MODE = "kill";

	const result = await run({ agent: "worker", task: "anything" });

	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /killed by SIGKILL/);
});

test("unresolvable model fails without a spawn", async (t) => {
	const { run } = await load(t, { agentModel: "gemini-9" });

	const result = await run({ agent: "worker", task: "anything" });

	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /No available model matches "gemini-9"/);
});
