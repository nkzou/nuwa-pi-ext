/**
 * Ask User Question - minimal, self-contained copy of @juicesharp/rpiv-ask-user-question
 *
 * Vendored from rpiv-ask-user-question v2.12.0. Dropped on purpose:
 * rpiv-config/rpiv-i18n dependencies, i18n locales, external editor, RPC
 * dialog fallback, session events, collapse key, global notes.
 *
 * Added here: the `n` key adds a note to the answer of the current question.
 *
 * Kept from the original:
 * - Tool name, schema, and limits (4 questions, 2-4 options, header <= 16, label <= 60)
 * - Runtime validation (duplicates, reserved labels "Other"/"Type something."/"Next")
 * - "Type something." sentinel row appended to every question
 * - multiSelect with Space toggle and Enter commit (checked boxes)
 * - Preview pane when options carry preview text (single-select)
 * - LLM-facing response envelope ("Q"="A". segments, decline message)
 *
 * Source: https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-ask-user-question
 *
 * MIT License
 *
 * Copyright (c) 2026 juicesharp
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Editor, type EditorTheme, Key, matchesKey, Text, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";

// --- Constants (mirror tool/types.ts) ---

const MAX_QUESTIONS = 4;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 4;
const MAX_HEADER_LENGTH = 16;
const MAX_LABEL_LENGTH = 60;

const OTHER_LABEL = "Type something.";
const NEXT_LABEL = "Next";
const RESERVED_LABELS = ["Other", OTHER_LABEL, NEXT_LABEL] as const;
const RESERVED_LABEL_SET: ReadonlySet<string> = new Set(RESERVED_LABELS);

const DECLINE_MESSAGE = "User declined to answer questions";
const ENVELOPE_PREFIX = "User has answered your questions:";
const ENVELOPE_SUFFIX = "You can now continue with the user's answers in mind.";
const NO_INPUT_PLACEHOLDER = "(no input)";
const ERROR_NO_UI = "Error: UI not available (running in non-interactive mode)";

// --- Schema (mirror tool/types.ts) ---

const OptionSchema = Type.Object({
	label: Type.String({
		maxLength: MAX_LABEL_LENGTH,
		description: `MAX ${MAX_LABEL_LENGTH} CHARACTERS — hard limit, requests over the limit are rejected. The display text for this option that the user will see and select. Should be concise (1-5 words) and clearly describe the choice.`,
	}),
	description: Type.String({
		description:
			"Explanation of what this option means or what will happen if chosen. Useful for providing context about trade-offs or implications.",
	}),
	preview: Type.Optional(
		Type.String({
			description:
				"Optional preview content rendered when this option is focused. Use for mockups, code snippets, or visual comparisons that help users compare options. Rendered as preformatted text. Single-select questions only.",
		}),
	),
});

const QuestionSchema = Type.Object({
	question: Type.String({
		description:
			'The complete question to ask the user. Should be clear, specific, and end with a question mark. If multiSelect is true, phrase it accordingly, e.g. "Which features do you want to enable?"',
	}),
	header: Type.String({
		maxLength: MAX_HEADER_LENGTH,
		description: `MAX ${MAX_HEADER_LENGTH} CHARACTERS — hard limit, requests over the limit are rejected. Very short chip/tag shown next to the question. Examples: "Auth method", "Library", "Approach".`,
	}),
	options: Type.Array(OptionSchema, {
		minItems: MIN_OPTIONS,
		maxItems: MAX_OPTIONS,
		description:
			"The available choices for this question. Must have 2-4 options. Each option should be a distinct, mutually exclusive choice (unless multiSelect is enabled). The 'Type something.' row is appended automatically — do NOT author it.",
	}),
	multiSelect: Type.Optional(
		Type.Boolean({
			default: false,
			description:
				"Set to true to allow the user to select multiple options instead of just one. Use when choices are not mutually exclusive.",
		}),
	),
});

const QuestionsSchema = Type.Array(QuestionSchema, {
	minItems: 1,
	maxItems: MAX_QUESTIONS,
	description: "Questions to ask the user (1-4 questions)",
});

const QuestionParamsSchema = Type.Object({ questions: QuestionsSchema });

type OptionData = Static<typeof OptionSchema>;
type QuestionData = Static<typeof QuestionSchema>;
type QuestionParams = Static<typeof QuestionParamsSchema>;

// --- Answer types (mirror tool/types.ts) ---

interface QuestionAnswer {
	questionIndex: number;
	question: string;
	kind: "option" | "custom" | "multi";
	answer: string | null;
	selected?: string[];
	preview?: string;
	/** Free text the user adds with the `n` key. */
	notes?: string;
}

interface QuestionnaireResult {
	answers: QuestionAnswer[];
	cancelled: boolean;
}

// --- Normalization (mirror tool/normalize-params.ts) ---

function normalizeLineTerminators(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "");
}

function normalizeParams(params: QuestionParams): QuestionParams {
	return {
		...params,
		questions: params.questions.map((q) => ({
			...q,
			question: normalizeLineTerminators(q.question),
			header: normalizeLineTerminators(q.header),
			options: q.options.map((o) => ({
				...o,
				label: normalizeLineTerminators(o.label),
				description: normalizeLineTerminators(o.description),
				...(typeof o.preview === "string" ? { preview: normalizeLineTerminators(o.preview) } : {}),
			})),
		})),
	};
}

// --- Validation (mirror tool/validate-questionnaire.ts) ---

function validateQuestionnaire(typed: QuestionParams): { ok: true } | { ok: false; message: string } {
	if (typed.questions.length === 0) {
		return { ok: false, message: "Error: At least one question is required" };
	}
	if (typed.questions.length > MAX_QUESTIONS) {
		return { ok: false, message: `Error: At most ${MAX_QUESTIONS} questions are allowed per invocation` };
	}
	const seenQuestions = new Set<string>();
	for (const q of typed.questions) {
		if (seenQuestions.has(q.question)) {
			return { ok: false, message: "Error: Question text must be unique within an invocation" };
		}
		seenQuestions.add(q.question);
	}
	for (const q of typed.questions) {
		if (q.options.length < MIN_OPTIONS) {
			return { ok: false, message: `Error: Each question requires at least ${MIN_OPTIONS} options` };
		}
		const seenLabels = new Set<string>();
		for (const o of q.options) {
			if (RESERVED_LABEL_SET.has(o.label)) {
				return { ok: false, message: `Error: Option label is reserved (${RESERVED_LABELS.join(", ")})` };
			}
			if (seenLabels.has(o.label)) {
				return { ok: false, message: "Error: Option labels must be unique within a question" };
			}
			seenLabels.add(o.label);
		}
	}
	return { ok: true };
}

// --- Response envelope (mirror tool/response-envelope.ts + format-answer.ts) ---

function formatAnswerScalar(a: QuestionAnswer): string {
	switch (a.kind) {
		case "multi":
			return a.selected && a.selected.length > 0 ? a.selected.join(", ") : NO_INPUT_PLACEHOLDER;
		case "custom":
			return a.answer && a.answer.length > 0 ? a.answer : NO_INPUT_PLACEHOLDER;
		case "option":
			return a.answer ?? NO_INPUT_PLACEHOLDER;
	}
}

function buildAnswerSegment(a: QuestionAnswer): string {
	const parts: string[] = [`"${a.question}"="${formatAnswerScalar(a)}"`];
	if (a.preview && a.preview.length > 0) parts.push(`selected preview: ${a.preview}`);
	if (a.notes && a.notes.length > 0) parts.push(`user notes: ${a.notes}`);
	return `${parts.join(". ")}.`;
}

function buildToolResult(text: string, details: QuestionnaireResult) {
	return { content: [{ type: "text" as const, text }], details };
}

function buildQuestionnaireResponse(result: QuestionnaireResult, params: QuestionParams) {
	if (result.cancelled) {
		return buildToolResult(DECLINE_MESSAGE, { answers: result.answers, cancelled: true });
	}
	const segments: string[] = [];
	for (let i = 0; i < params.questions.length; i++) {
		const a = result.answers.find((x) => x.questionIndex === i);
		if (a) segments.push(buildAnswerSegment(a));
	}
	if (segments.length === 0) {
		return buildToolResult(DECLINE_MESSAGE, { answers: result.answers, cancelled: true });
	}
	return buildToolResult(`${ENVELOPE_PREFIX} ${segments.join(" ")} ${ENVELOPE_SUFFIX}`, result);
}

// --- UI rows ---

type Row = { kind: "option" | "other"; label: string; description?: string; preview?: string };

function rowsForQuestion(q: QuestionData): Row[] {
	const rows: Row[] = q.options.map((o) => ({
		kind: "option" as const,
		label: o.label,
		description: o.description,
		preview: typeof o.preview === "string" ? o.preview : undefined,
	}));
	rows.push({ kind: "other", label: OTHER_LABEL });
	return rows;
}

function questionHasPreview(q: QuestionData): boolean {
	return q.multiSelect !== true && q.options.some((o) => typeof o.preview === "string" && o.preview.length > 0);
}

// --- Tool registration ---

const TOOL_DESCRIPTION = `Ask the user one or more structured questions during execution. Use when you need to:
1. Gather user preferences or requirements
2. Clarify ambiguous instructions
3. Get decisions on implementation choices as you work
4. Offer choices to the user about what direction to take

Usage notes:
- Users can type a custom answer via the automatically appended "Type something." row on every question or press Esc to abandon the questionnaire. Do NOT author "Other" or "Type something." labels yourself — reserved labels are rejected at runtime.
- Use multiSelect: true when multiple answers are valid.
- If you recommend a specific option, make that the first option in the list and add "(Recommended)" at the end of the label.
- Do not stack multiple ask_user_question calls back-to-back — group all clarifying questions into one invocation.

Preview feature:
Use the optional \`preview\` field on options when presenting concrete artifacts that users need to visually compare: ASCII mockups, code snippets, diagram variations, configuration examples. Preview content is rendered as preformatted text next to the option list. Previews are only supported for single-select questions (not multiSelect).`;

const PROMPT_SNIPPET = `Ask the user up to ${MAX_QUESTIONS} structured questions (${MIN_OPTIONS}-${MAX_OPTIONS} options each) when requirements are ambiguous`;

const PROMPT_GUIDELINES: string[] = [
	`Use ask_user_question whenever the user's request is underspecified and you cannot proceed without concrete decisions — you can ask up to ${MAX_QUESTIONS} questions per invocation.`,
	`Each question MUST have ${MIN_OPTIONS}-${MAX_OPTIONS} options. Every option requires a concise label (1-5 words) and a description explaining what the choice means or its trade-offs. The user can additionally type a custom answer via the automatically appended "Type something." row on every question, or press Esc to abandon the questionnaire. Do NOT author "Other" or "Type something." labels yourself — reserved labels are rejected at runtime.`,
	`Set multiSelect: true when multiple answers are valid. Provide an options[].preview text when an option benefits from richer side-by-side context (mockups, code snippets, configs) — single-select only. If you recommend a specific option, make that the first option and append "(Recommended)" to its label.`,
	"Do not stack multiple ask_user_question calls back-to-back — group all clarifying questions into one invocation.",
];

export default function askUserQuestion(pi: ExtensionAPI) {
	pi.registerTool({
		name: "ask_user_question",
		label: "Ask User Question",
		description: TOOL_DESCRIPTION,
		promptSnippet: PROMPT_SNIPPET,
		promptGuidelines: PROMPT_GUIDELINES,
		parameters: QuestionParamsSchema,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const typed = normalizeParams(params as unknown as QuestionParams);

			if (ctx.mode !== "tui") {
				return buildToolResult(ERROR_NO_UI, { answers: [], cancelled: true });
			}

			const validation = validateQuestionnaire(typed);
			if (!validation.ok) {
				return buildToolResult(validation.message, { answers: [], cancelled: true });
			}

			const questions = typed.questions;
			const rowsByTab = questions.map(rowsForQuestion);
			const hasPreviewByTab = questions.map(questionHasPreview);
			const isMulti = questions.length > 1;
			const totalTabs = questions.length + 1; // questions + Submit

			const result = await ctx.ui.custom<QuestionnaireResult>((tui, theme, _kb, done) => {
				// State
				let currentTab = 0;
				let rowIndex = 0;
				// What the inline editor is for: a custom answer ("Type something." row) or the notes of the current question.
				let editing: "answer" | "notes" | null = null;
				let cachedLines: string[] | undefined;
				const answers = new Map<number, QuestionAnswer>();
				// Notes per question tab. They attach to the answer at submit, so notes added before or after the answer both count.
				const notesByTab = new Map<number, string>();
				// Checked boxes per question tab, so switching tabs keeps the in-flight selection.
				const toggledByTab = new Map<number, Set<string>>();

				function toggles(): Set<string> {
					let checked = toggledByTab.get(currentTab);
					if (!checked) {
						checked = new Set<string>();
						toggledByTab.set(currentTab, checked);
					}
					return checked;
				}

				// Inline editor for the "Type something." row and for notes
				const editorTheme: EditorTheme = {
					borderColor: (s) => theme.fg("accent", s),
					selectList: {
						selectedPrefix: (t) => theme.fg("accent", t),
						selectedText: (t) => theme.fg("accent", t),
						description: (t) => theme.fg("muted", t),
						scrollInfo: (t) => theme.fg("dim", t),
						noMatch: (t) => theme.fg("warning", t),
					},
				};
				const editor = new Editor(tui, editorTheme);

				function refresh() {
					cachedLines = undefined;
					tui.requestRender();
				}

				function submit(cancelled: boolean) {
					const list = Array.from(answers.values()).map((a) => {
						const notes = notesByTab.get(a.questionIndex);
						return notes ? { ...a, notes } : a;
					});
					done({ answers: list, cancelled });
				}

				function stopEditing() {
					editing = null;
					editor.setText("");
				}

				function currentQuestion(): QuestionData | undefined {
					return questions[currentTab];
				}

				function currentRows(): Row[] {
					return rowsByTab[currentTab] ?? [];
				}

				function allAnswered(): boolean {
					return questions.every((_, i) => answers.has(i));
				}

				function advanceAfterAnswer() {
					if (!isMulti) {
						submit(false);
						return;
					}
					currentTab = currentTab < questions.length - 1 ? currentTab + 1 : questions.length;
					rowIndex = 0;
					refresh();
				}

				function recordAnswer(a: QuestionAnswer) {
					answers.set(a.questionIndex, a);
				}

				editor.onSubmit = (value) => {
					const q = currentQuestion();
					if (!q) return;
					const trimmed = value.trim();
					if (editing === "notes") {
						// An empty note removes the note.
						if (trimmed) notesByTab.set(currentTab, trimmed);
						else notesByTab.delete(currentTab);
						stopEditing();
						refresh();
						return;
					}
					if (!trimmed) {
						stopEditing();
						refresh();
						return;
					}
					recordAnswer({ questionIndex: currentTab, question: q.question, kind: "custom", answer: trimmed });
					stopEditing();
					advanceAfterAnswer();
				};

				function handleInput(data: string) {
					if (editing) {
						if (matchesKey(data, Key.escape)) {
							stopEditing();
							refresh();
							return;
						}
						editor.handleInput(data);
						refresh();
						return;
					}

					const rows = currentRows();

					if (isMulti && (matchesKey(data, Key.tab) || matchesKey(data, Key.right))) {
						currentTab = (currentTab + 1) % totalTabs;
						rowIndex = 0;
						refresh();
						return;
					}
					if (isMulti && (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left))) {
						currentTab = (currentTab - 1 + totalTabs) % totalTabs;
						rowIndex = 0;
						refresh();
						return;
					}

					// Submit tab
					if (currentTab === questions.length) {
						if (matchesKey(data, Key.enter) && allAnswered()) {
							submit(false);
						} else if (matchesKey(data, Key.escape)) {
							submit(true);
						}
						return;
					}

					// n: add or change the notes of the current question
					if (matchesKey(data, "n")) {
						editing = "notes";
						editor.setText(notesByTab.get(currentTab) ?? "");
						refresh();
						return;
					}

					if (matchesKey(data, Key.up)) {
						rowIndex = Math.max(0, rowIndex - 1);
						refresh();
						return;
					}
					if (matchesKey(data, Key.down)) {
						rowIndex = Math.min(rows.length - 1, rowIndex + 1);
						refresh();
						return;
					}

					const q = currentQuestion();
					if (!q) return;
					const row = rows[rowIndex];

					// multiSelect: Space toggles an option
					if (q.multiSelect === true && matchesKey(data, Key.space) && row?.kind === "option") {
						const checked = toggles();
						if (checked.has(row.label)) checked.delete(row.label);
						else checked.add(row.label);
						refresh();
						return;
					}

					if (matchesKey(data, Key.enter) && row) {
						if (row.kind === "other") {
							editing = "answer";
							editor.setText("");
							refresh();
							return;
						}
						// multiSelect: Enter submits the checked boxes
						if (q.multiSelect === true) {
							recordAnswer({
								questionIndex: currentTab,
								question: q.question,
								kind: "multi",
								answer: null,
								selected: Array.from(toggles()),
							});
							advanceAfterAnswer();
							return;
						}
						// Single-select option
						recordAnswer({
							questionIndex: currentTab,
							question: q.question,
							kind: "option",
							answer: row.label,
							...(row.preview ? { preview: row.preview } : {}),
						});
						advanceAfterAnswer();
						return;
					}

					if (matchesKey(data, Key.escape)) {
						submit(true);
					}
				}

				function render(width: number): string[] {
					if (cachedLines) return cachedLines;

					const lines: string[] = [];
					const renderWidth = Math.max(1, width);
					const q = currentQuestion();
					const rows = currentRows();
					const withPreview = currentTab < questions.length && hasPreviewByTab[currentTab] && !editing;

					// Split widths for preview layout
					const optionWidth = withPreview ? Math.max(20, Math.min(44, Math.floor(renderWidth * 0.42))) : renderWidth;
					const previewWidth = withPreview ? Math.max(10, renderWidth - optionWidth - 3) : 0;

					function wrapPlain(text: string, w: number): string[] {
						return wrapTextWithAnsi(text, w);
					}

					// Shared tab bar, rendered on question tabs AND the Submit tab, so ← clearly goes back
					function tabBarLines(): string[] {
						if (!isMulti) return [];
						const tabs: string[] = ["← "];
						for (let i = 0; i < questions.length; i++) {
							const isActive = i === currentTab;
							const isAnswered = answers.has(i);
							const box = isAnswered ? "■" : "□";
							const text = ` ${box} ${questions[i].header} `;
							const styled = isActive
								? theme.bg("selectedBg", theme.fg("text", text))
								: theme.fg(isAnswered ? "success" : "muted", text);
							tabs.push(`${styled} `);
						}
						const submitActive = currentTab === questions.length;
						const submitText = " ✓ Submit ";
						const submitStyled = submitActive
							? theme.bg("selectedBg", theme.fg("text", submitText))
							: theme.fg(allAnswered() ? "success" : "dim", submitText);
						tabs.push(`${submitStyled} →`);
						return [...wrapPlain(`  ${tabs.join("")}`, renderWidth), ""];
					}

					if (currentTab === questions.length) {
						// Submit tab — same tab bar as the question tabs
						lines.push(theme.fg("accent", "─".repeat(renderWidth)));
						lines.push(...tabBarLines());
						lines.push(...wrapPlain(theme.fg("accent", theme.bold("Ready to submit")), renderWidth));
						lines.push("");
						for (let i = 0; i < questions.length; i++) {
							const a = answers.get(i);
							const header = questions[i].header;
							if (a) {
								const val = formatAnswerScalar(a);
								const wrote = a.kind === "custom" ? "(wrote) " : "";
								lines.push(...wrapPlain(`  ${theme.fg("muted", `${header}: `)}${theme.fg("text", wrote + val)}`, renderWidth));
							} else {
								lines.push(...wrapPlain(`  ${theme.fg("muted", `${header}: `)}${theme.fg("dim", "—")}`, renderWidth));
							}
							const notes = notesByTab.get(i);
							if (notes) {
								lines.push(...wrapPlain(`    ${theme.fg("muted", "Notes: ")}${theme.fg("text", notes)}`, renderWidth));
							}
						}
						lines.push("");
						if (allAnswered()) {
							lines.push(...wrapPlain(theme.fg("success", "  Press Enter to submit"), renderWidth));
						} else {
							const missing = questions.filter((_, i) => !answers.has(i)).map((x) => x.header);
							lines.push(...wrapPlain(theme.fg("warning", `  Unanswered: ${missing.join(", ")}`), renderWidth));
						}
						lines.push("");
						lines.push(...wrapPlain(theme.fg("dim", "  Enter submit • ← → switch question • Esc cancel"), renderWidth));
						lines.push(theme.fg("accent", "─".repeat(renderWidth)));
					} else if (q) {
						// Question tab
						const headerLine = theme.fg("muted", `[${q.header}]`);
						lines.push(theme.fg("accent", "─".repeat(renderWidth)));
						lines.push(...wrapPlain(`  ${theme.fg("accent", headerLine)}`, renderWidth));
						lines.push(...wrapPlain(`  ${theme.fg("text", q.question)}`, renderWidth));
						lines.push("");

						// Options (and preview pane when applicable)
						const optionLines: string[] = [];
						let num = 0;
						for (let i = 0; i < rows.length; i++) {
							const row = rows[i];
							const selected = i === rowIndex;
							num++;
							const prefix = selected ? theme.fg("accent", "> ") : "  ";
							const check =
								row.kind === "option" && q.multiSelect === true ? (toggles().has(row.label) ? theme.fg("success", "[x] ") : theme.fg("dim", "[ ] ")) : "";
							const typing = row.kind === "other" && editing === "answer";
							const label = `${num}. ${row.label}${typing ? " ✎" : ""}`;
							const color = selected || typing ? "accent" : "text";
							const text = `${prefix}${check}${theme.fg(color, label)}`;

							const prefixWidth = 2 + visibleWidth(check);
							const labelWrapped = wrapTextWithAnsi(theme.fg(color, label), Math.max(1, optionWidth - prefixWidth));
							for (let j = 0; j < labelWrapped.length; j++) {
								optionLines.push(j === 0 ? text : " ".repeat(prefixWidth) + labelWrapped[j]);
							}
							if (row.description) {
								const dw = wrapTextWithAnsi(theme.fg("muted", row.description), Math.max(1, optionWidth - 5));
								for (let j = 0; j < dw.length && j < 3; j++) {
									optionLines.push(`     ${dw[j]}`);
								}
							}
						}

						if (withPreview) {
							const focused = rows[rowIndex];
							const title = theme.fg("dim", " preview ");
							const border = theme.fg("dim", "─".repeat(previewWidth));
							const sep = theme.fg("dim", "│");
							const previewLines: string[] = [border, title, border];
							const previewText = focused?.preview ?? "(no preview)";
							const pw = wrapTextWithAnsi(theme.fg("text", previewText), Math.max(1, previewWidth - 4));
							for (const line of pw) {
								previewLines.push(` ${line} `);
							}
							previewLines.push(border);

							const height = Math.max(optionLines.length + 2, previewLines.length);
							for (let i = 0; i < height; i++) {
								const leftRaw = optionLines[i] ?? "";
								const leftPlain = stripAnsi(leftRaw);
								const leftPad = " ".repeat(Math.max(0, optionWidth - visibleWidth(leftPlain)));
								const right = i < previewLines.length ? ` ${previewLines[i]} ` : "";
								lines.push(`${leftRaw}${leftPad} ${sep}${right}`);
							}
						} else {
							lines.push(...optionLines);
						}

						const notes = notesByTab.get(currentTab);
						if (notes && editing !== "notes") {
							lines.push("");
							lines.push(...wrapPlain(`  ${theme.fg("muted", "Notes: ")}${theme.fg("text", notes)}`, renderWidth));
						}

						if (editing) {
							lines.push("");
							const prompt = editing === "notes" ? "  Your notes:" : "  Your answer:";
							lines.push(...wrapPlain(theme.fg("muted", prompt), renderWidth));
							for (const line of editor.render(Math.max(1, renderWidth - 2))) {
								lines.push(` ${line}`);
							}
						}

						lines.push("");
						if (editing === "notes") {
							lines.push(...wrapPlain(theme.fg("dim", "  Enter save (empty removes) • Esc back to options"), renderWidth));
						} else if (editing === "answer") {
							lines.push(...wrapPlain(theme.fg("dim", "  Enter submit • Esc back to options"), renderWidth));
						} else {
							const help = q.multiSelect === true
								? "  ↑↓ move • Space toggle • Enter submit • n notes • Tab/←→ switch question • Esc cancel"
								: isMulti
									? "  ↑↓ navigate • Enter select • n notes • Tab/←→ switch question • Esc cancel"
									: "  ↑↓ navigate • Enter select • n notes • Esc cancel";
							lines.push(...wrapPlain(theme.fg("dim", help), renderWidth));
						}
						lines.push(theme.fg("accent", "─".repeat(renderWidth)));

						// Insert tab bar after the top rule
						lines.splice(1, 0, ...tabBarLines());
					}

					cachedLines = lines;
					return lines;
				}

				return {
					render,
					invalidate: () => {
						cachedLines = undefined;
					},
					handleInput,
				};
			});

			if (!result) {
				return buildToolResult(DECLINE_MESSAGE, { answers: [], cancelled: true });
			}
			return buildQuestionnaireResponse(result, typed);
		},

		renderCall(args, theme, _context) {
			const qs = (args.questions as QuestionData[]) || [];
			const count = qs.length;
			const labels = qs.map((q) => q.header).join(", ");
			let text = theme.fg("toolTitle", theme.bold("ask_user_question "));
			text += theme.fg("muted", `${count} question${count !== 1 ? "s" : ""}`);
			if (labels) text += theme.fg("dim", ` (${labels})`);
			for (const q of qs) {
				const opts = q.options.map((o: OptionData) => o.label).join(", ");
				text += `\n${theme.fg("dim", `  ${q.header}: ${q.question}`)}`;
				text += `\n${theme.fg("dim", `  Options: ${opts}, ${OTHER_LABEL}`)}`;
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme, _context) {
			const details = result.details as QuestionnaireResult | undefined;
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}
			if (details.cancelled) {
				return new Text(theme.fg("warning", "Declined"), 0, 0);
			}
			const lines = details.answers.map((a) => {
				const line = formatResultLine(a);
				return a.notes ? `${line}\n  ${theme.fg("muted", "notes: ")}${theme.fg("text", a.notes)}` : line;
			});
			return new Text(lines.join("\n"), 0, 0);

			function formatResultLine(a: QuestionAnswer): string {
				if (a.kind === "custom") {
					return `${theme.fg("success", "✓ ")}${theme.fg("accent", a.question.slice(0, 40))}: ${theme.fg("muted", "(wrote) ")}${theme.fg("text", a.answer ?? NO_INPUT_PLACEHOLDER)}`;
				}
				if (a.kind === "multi") {
					const sel = a.selected?.length ? a.selected.join(", ") : NO_INPUT_PLACEHOLDER;
					return `${theme.fg("success", "✓ ")}${theme.fg("accent", a.question.slice(0, 40))}: ${theme.fg("text", sel)}`;
				}
				return `${theme.fg("success", "✓ ")}${theme.fg("accent", a.question.slice(0, 40))}: ${theme.fg("text", a.answer ?? NO_INPUT_PLACEHOLDER)}`;
			}
		},
	});
}

/** Strip ANSI escapes for width math on already-padded rows. */
function stripAnsi(text: string): string {
	// eslint-disable-next-line no-control-regex
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}
