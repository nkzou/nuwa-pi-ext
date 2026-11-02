/**
 * Built-in Tool Renderer Example - Custom rendering for built-in tools
 *
 * Demonstrates how to override the rendering of built-in tools (read, bash,
 * edit, write) without changing their behavior. Each tool is re-registered
 * with the same name, delegating execution to the original implementation
 * while providing compact custom renderCall/renderResult functions.
 *
 * This is useful for users who prefer more concise tool output, or who want
 * to highlight specific information (e.g., showing only the diff stats for
 * edit, or just the exit code for bash).
 *
 * How it works:
 * - registerTool() with the same name as a built-in replaces it entirely
 * - We create the original definitions via createReadToolDefinition(), etc.
 *   and override only their renderers
 * - renderCall() controls what's shown when the tool is invoked
 * - renderResult() controls what's shown after execution completes
 * - renderCall() shows the raw arguments while they stream in, and applies the compact formatting
 *   only after the call is complete (context.argsComplete)
 * - renderShell: "self" lets a tool render its own outer shell instead of
 *   using the default boxed shell from ToolExecutionComponent
 * - The `expanded` flag in renderResult indicates whether the user has
 *   toggled the tool output open (via ctrl+e or clicking)
 *
 * Usage:
 *   pi -e ./compact-tool-renderer.ts
 */

import type {
	BashToolDetails,
	EditToolDetails,
	ExtensionAPI,
	ReadToolDetails,
	ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	highlightCode,
	keyHint,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import * as prettierBabel from "prettier/plugins/babel";
import * as prettierEstree from "prettier/plugins/estree";
import { format as prettierFormat } from "prettier/standalone";
import { parse as parseBash, type PipelineNode, type Statement } from "unbash";

const CODEMODE_TOOL_NAME = "codemode";
const BASH_LINE_WIDTH = 80;
const BASH_COLLAPSED_LINES = 5;
const BASH_INDENT = "  ";

/**
 * Whether the compact formatting applies. While the arguments stream in, renderers show the raw
 * argument text instead: a half path or an unterminated command has nothing to lay out yet.
 */
function isFormatted(context: { argsComplete: boolean }): boolean {
	return context.argsComplete;
}

/** The call row while the arguments stream in: the tool name and the raw argument text. */
function streamingCall(name: string, value: unknown, theme: BashTheme): Component {
	const raw = typeof value === "string" ? value : "";
	return new Text(theme.fg("toolTitle", theme.bold(`${name} `)) + theme.fg("toolOutput", raw), 0, 0);
}

/** One displayed line of a bash command. `start` marks the first line of a top-level statement. */
export interface BashLine {
	text: string;
	start: boolean;
}

/**
 * Lay out a bash command for display. The command is parsed with unbash, and each line is a
 * slice of the original source at AST node bounds, so quotes, escapes, redirects, and compound
 * commands stay as written.
 *
 * A one-line command that is wider than the limit is split:
 * - Each top-level statement goes on its own line (`;` becomes a line break).
 * - `&&` and `||` end the line, and the next command is indented (shfmt style).
 * - A pipeline that is still wider than the limit splits after each `|`.
 *
 * Commands that fit the width or already have line breaks keep their text. Their lines are
 * marked where a top-level statement starts. Commands that do not parse mark only the first line.
 */
export function formatBashCommand(command: string, width = BASH_LINE_WIDTH): BashLine[] {
	const script = parseBash(command);
	const parsed = !script.errors?.length && script.commands.length > 0;
	if (command.length <= width || command.includes("\n")) {
		return markStatementLines(command, parsed ? script.commands : []);
	}
	if (!parsed) return [{ text: command, start: true }];
	// unbash drops comments. Keep the raw command if any text other than separators follows the last statement.
	const last = script.commands[script.commands.length - 1];
	if (!/^[\s;&]*$/.test(command.slice(last.end))) return [{ text: command, start: true }];
	return script.commands.flatMap((statement) =>
		layoutStatement(command, statement, width).map((text, index) => ({ text, start: index === 0 })),
	);
}

/** Split on line breaks, and mark each line whose first non-space character starts a top-level statement. */
function markStatementLines(command: string, statements: readonly Statement[]): BashLine[] {
	const starts = new Set(statements.map((statement) => statement.pos));
	let offset = 0;
	return command.split("\n").map((text, index) => {
		const firstChar = offset + text.length - text.trimStart().length;
		offset += text.length + 1;
		return { text, start: index === 0 || starts.has(firstChar) };
	});
}

function layoutStatement(source: string, statement: Statement, width: number): string[] {
	const node = statement.command;
	const items = node.type === "AndOr" ? node.commands : [node];
	const operators = node.type === "AndOr" ? node.operators : [];
	const lines = items.flatMap((item, index) => {
		const itemLines = layoutPipeline(source, item, index === 0 ? "" : BASH_INDENT, width);
		const operator = operators[index];
		if (operator) itemLines[itemLines.length - 1] += ` ${operator}`;
		return itemLines;
	});
	if (statement.background) lines[lines.length - 1] += " &";
	return lines;
}

function layoutPipeline(source: string, node: PipelineNode, indent: string, width: number): string[] {
	const line = indent + source.slice(node.pos, node.end);
	if (node.type !== "Pipeline" || line.length <= width) return [line];
	return node.commands.map((command, index) => {
		const text = (index === 0 ? indent : indent + BASH_INDENT) + source.slice(command.pos, command.end);
		const operator = node.operators[index];
		return operator ? `${text} ${operator}` : text;
	});
}

/**
 * Pretty-print a codemode script for display. The babel parser accepts top-level
 * `return`/`await` and keeps comments, so the `// @options:` line stays.
 * If the script does not parse, return the input.
 */
export async function formatCodemodeScript(code: string): Promise<string> {
	try {
		const formatted = await prettierFormat(code, {
			parser: "babel",
			plugins: [prettierBabel, prettierEstree],
			printWidth: 80,
		});
		return formatted.trimEnd();
	} catch {
		return code;
	}
}

interface FormatCache {
	formatSource?: string;
	formatOutput?: string;
}

/**
 * Return the formatted script when it is ready, otherwise the raw script.
 * Prettier is async and renderCall is sync: start the format once per source, then redraw.
 * Partial scripts do not parse, so wait until the arguments are complete.
 */
function formatCached(state: FormatCache, code: string, argsComplete: boolean, invalidate: () => void): string {
	if (!argsComplete) return code;
	if (state.formatSource !== code) {
		state.formatSource = code;
		state.formatOutput = undefined;
		void formatCodemodeScript(code).then((formatted) => {
			if (state.formatSource !== code) return;
			state.formatOutput = formatted;
			if (formatted !== code) invalidate();
		});
	}
	return state.formatOutput ?? code;
}

/** Wrap the codemode renderers so the call shows the formatted script. Other tools pass through. */
export function resolveCodemodeRenderers(
	toolName: string,
	next: () => ToolRenderers | undefined,
): ToolRenderers | undefined {
	const base = next();
	if (toolName !== CODEMODE_TOOL_NAME || !base?.renderCall) return base;
	const renderCall = base.renderCall;
	return {
		...base,
		renderCall(args, theme, context) {
			const code = (args as { code?: unknown } | undefined)?.code;
			if (typeof code !== "string") return renderCall(args, theme, context);
			const state = context.state as FormatCache;
			const formatted = formatCached(state, code, context.argsComplete, context.invalidate);
			return renderCall({ ...(args as object), code: formatted }, theme, context);
		},
	};
}

type BashTheme = Parameters<NonNullable<ToolRenderers["renderCall"]>>[1];

/**
 * The bash call row. The layout width is the smaller of BASH_LINE_WIDTH and the viewport width
 * less the "$ " prompt, so the command splits for narrow terminals too. `formatted` false keeps
 * the raw command on one line, which is what shows while the command streams in.
 */
class BashCallView implements Component {
	private readonly args: { command: string; timeout?: number };
	private readonly theme: BashTheme;
	private readonly expanded: boolean;
	private readonly formatted: boolean;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(
		args: { command: string; timeout?: number },
		theme: BashTheme,
		expanded: boolean,
		formatted: boolean,
	) {
		this.args = args;
		this.theme = theme;
		this.expanded = expanded;
		this.formatted = formatted;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	render(width: number): string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		const text = renderBashCall(this.args, this.theme, this.expanded, bashLineWidth(width), this.formatted);
		this.cachedWidth = width;
		this.cachedLines = new Text(text, 0, 0).render(width);
		return this.cachedLines;
	}
}

/** The smaller of BASH_LINE_WIDTH and the viewport width less the prompt. Never below 1. */
export function bashLineWidth(viewportWidth: number): number {
	return Math.max(1, Math.min(BASH_LINE_WIDTH, viewportWidth - BASH_INDENT.length));
}

export function renderBashCall(
	args: { command: string; timeout?: number },
	theme: BashTheme,
	expanded: boolean,
	width: number,
	formatted = true,
): string {
	const prompt = theme.fg("toolTitle", theme.bold("$ "));
	// While the arguments stream in, the command can be missing or partial.
	const command = typeof args?.command === "string" ? args.command : "";
	// A partial command has nothing to lay out: no statement split, no collapse, no highlight.
	if (!formatted) return prompt + command;
	let lines: BashLine[];
	try {
		lines = formatBashCommand(command, width);
	} catch {
		// render() runs outside the guard that pi puts around renderCall(). Never throw from here.
		lines = command.split("\n").map((text, index) => ({ text, start: index === 0 }));
	}
	// Collapsed: show the first lines only. Truncate BEFORE highlighting, so the slice never cuts ANSI escape sequences.
	const shown = expanded
		? lines
		: lines.slice(0, BASH_COLLAPSED_LINES).map(({ text, start }) => ({
				text: text.length <= width ? text : `${text.slice(0, Math.max(0, width - 3))}...`,
				start,
			}));
	// Highlight all lines together, so multi-line strings keep their colors.
	// Each statement gets its own "$ ". Continuation lines align under the command.
	const highlighted = highlightCode(shown.map((line) => line.text).join("\n"), "bash");
	let text = highlighted.map((line, index) => (shown[index]?.start ? prompt : BASH_INDENT) + line).join("\n");
	if (args.timeout) {
		text += theme.fg("dim", ` (timeout: ${args.timeout}s)`);
	}
	const hidden = lines.length - shown.length;
	if (hidden > 0) {
		text += `\n${BASH_INDENT}${theme.fg("muted", `... (${hidden} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
	}
	return text;
}

function formatDuration(ms: number): string {
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	const totalSeconds = Math.floor(seconds);
	const minutes = Math.floor(totalSeconds / 60);
	const remainder = totalSeconds % 60;
	if (minutes < 60) return `${minutes}m ${remainder}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`;
}

export default function (pi: ExtensionAPI) {
	const cwd = process.cwd();

	// --- Codemode tool: format the script before the built-in renderer highlights it ---
	// Use a renderer resolver, not registerTool(). isCodemodeTool() compares the schema object,
	// so a re-registered codemode tool would stop working as codemode.
	pi.registerToolRenderer(resolveCodemodeRenderers);

	// --- Read tool: show path and line count ---
	const originalRead = createReadToolDefinition(cwd);
	pi.registerTool({
		...originalRead,

		renderCall(args, theme, context) {
			if (!isFormatted(context)) return streamingCall("read", args?.path, theme);
			let text = theme.fg("toolTitle", theme.bold("read "));
			text += theme.fg("accent", args.path);
			if (args.offset || args.limit) {
				const parts: string[] = [];
				if (args.offset) parts.push(`offset=${args.offset}`);
				if (args.limit) parts.push(`limit=${args.limit}`);
				text += theme.fg("dim", ` (${parts.join(", ")})`);
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme, _context) {
			if (isPartial) return new Text(theme.fg("warning", "Reading..."), 0, 0);

			const details = result.details as ReadToolDetails | undefined;
			const content = result.content[0];

			if (content?.type === "image") {
				return new Text(theme.fg("success", "Image loaded"), 0, 0);
			}

			if (content?.type !== "text") {
				return new Text(theme.fg("error", "No content"), 0, 0);
			}

			const lineCount = content.text.split("\n").length;
			let text = theme.fg("success", `${lineCount} lines`);

			if (details?.truncation?.truncated) {
				text += theme.fg("warning", ` (truncated from ${details.truncation.totalLines})`);
			}

			if (expanded) {
				const lines = content.text.split("\n").slice(0, 15);
				for (const line of lines) {
					text += `\n${theme.fg("dim", line)}`;
				}
				if (lineCount > 15) {
					text += `\n${theme.fg("muted", `... ${lineCount - 15} more lines`)}`;
				}
			}

			return new Text(text, 0, 0);
		},
	});

	// --- Bash tool: show command and exit code ---
	const originalBash = createBashToolDefinition(cwd);
	pi.registerTool({
		...originalBash,

		renderCall(args, theme, context) {
			// Start the elapsed timer on first render after execution starts (mirrors the builtin bash renderer).
			const state = context.state;
			if (context.executionStarted && state.startedAt === undefined) {
				state.startedAt = Date.now();
				state.endedAt = undefined;
			}
			if (!isFormatted(context)) return new BashCallView(args, theme, context.expanded, false);
			return new BashCallView(args, theme, context.expanded, true);
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			// Track elapsed time: start on first render, tick every second while running, stop on settle.
			const state = context.state;
			if (context.executionStarted && state.startedAt === undefined) {
				state.startedAt = Date.now();
				state.endedAt = undefined;
			}
			if (state.startedAt !== undefined && isPartial && !state.interval) {
				state.interval = setInterval(() => context.invalidate(), 1000);
			}
			if (!isPartial || context.isError) {
				state.endedAt ??= Date.now();
				if (state.interval) {
					clearInterval(state.interval);
					state.interval = undefined;
				}
			}
			const elapsed =
				state.startedAt !== undefined ? formatDuration((state.endedAt ?? Date.now()) - state.startedAt) : undefined;

			if (isPartial) {
				let running = theme.fg("warning", "Running");
				if (elapsed) running += theme.fg("dim", ` (${elapsed})`);
				return new Text(running, 0, 0);
			}

			const details = result.details as BashToolDetails | undefined;
			const content = result.content[0];
			const output = content?.type === "text" ? content.text : "";

			const exitMatch = output.match(/exit code: (\d+)/);
			const exitCode = exitMatch ? parseInt(exitMatch[1], 10) : null;
			const lineCount = output.split("\n").filter((l) => l.trim()).length;

			let text = "";
			if (exitCode === 0 || exitCode === null) {
				text += theme.fg("success", "done");
			} else {
				text += theme.fg("error", `exit ${exitCode}`);
			}
			const stats = elapsed ? `${elapsed}, ${lineCount} lines` : `${lineCount} lines`;
			text += theme.fg("dim", ` (${stats})`);

			if (details?.truncation?.truncated) {
				text += theme.fg("warning", " [truncated]");
			}

			if (expanded) {
				const lines = output.split("\n").slice(0, 20);
				for (const line of lines) {
					text += `\n${theme.fg("dim", line)}`;
				}
				if (output.split("\n").length > 20) {
					text += `\n${theme.fg("muted", "... more output")}`;
				}
			}

			return new Text(text, 0, 0);
		},
	});

	// --- Edit tool: show path and diff stats ---
	// createEditToolDefinition() ships renderShell: "self" — its builtin renderers draw
	// their own shell. The compact Text renderers below do not, so force the default
	// boxed shell from ToolExecutionComponent; otherwise edit renders as bare text.
	const originalEdit = createEditToolDefinition(cwd);
	pi.registerTool({
		...originalEdit,
		renderShell: "default",

		renderCall(args, theme, context) {
			if (!isFormatted(context)) return streamingCall("edit", args?.path, theme);
			let text = theme.fg("toolTitle", theme.bold("edit "));
			text += theme.fg("accent", args.path);
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme, _context) {
			if (isPartial) return new Text(theme.fg("warning", "Editing..."), 0, 0);

			const details = result.details as EditToolDetails | undefined;
			const content = result.content[0];

			if (content?.type === "text" && content.text.startsWith("Error")) {
				return new Text(theme.fg("error", content.text.split("\n")[0]), 0, 0);
			}

			if (!details?.diff) {
				return new Text(theme.fg("success", "Applied"), 0, 0);
			}

			// Count additions and removals from the diff
			const diffLines = details.diff.split("\n");
			let additions = 0;
			let removals = 0;
			for (const line of diffLines) {
				if (line.startsWith("+") && !line.startsWith("+++")) additions++;
				if (line.startsWith("-") && !line.startsWith("---")) removals++;
			}

			let text = theme.fg("success", `+${additions}`);
			text += theme.fg("dim", " / ");
			text += theme.fg("error", `-${removals}`);

			if (expanded) {
				for (const line of diffLines.slice(0, 30)) {
					if (line.startsWith("+") && !line.startsWith("+++")) {
						text += `\n${theme.fg("success", line)}`;
					} else if (line.startsWith("-") && !line.startsWith("---")) {
						text += `\n${theme.fg("error", line)}`;
					} else {
						text += `\n${theme.fg("dim", line)}`;
					}
				}
				if (diffLines.length > 30) {
					text += `\n${theme.fg("muted", `... ${diffLines.length - 30} more diff lines`)}`;
				}
			}

			return new Text(text, 0, 0);
		},
	});

	// --- Write tool: show path and size ---
	const originalWrite = createWriteToolDefinition(cwd);
	pi.registerTool({
		...originalWrite,

		renderCall(args, theme, context) {
			if (!isFormatted(context)) return streamingCall("write", args?.path, theme);
			let text = theme.fg("toolTitle", theme.bold("write "));
			text += theme.fg("accent", args.path);
			const lineCount = args.content.split("\n").length;
			text += theme.fg("dim", ` (${lineCount} lines)`);
			return new Text(text, 0, 0);
		},

		renderResult(result, { isPartial }, theme, _context) {
			if (isPartial) return new Text(theme.fg("warning", "Writing..."), 0, 0);

			const content = result.content[0];
			if (content?.type === "text" && content.text.startsWith("Error")) {
				return new Text(theme.fg("error", content.text.split("\n")[0]), 0, 0);
			}

			return new Text(theme.fg("success", "Written"), 0, 0);
		},
	});
}
