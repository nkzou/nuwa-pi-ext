/**
 * Responsive status footer.
 * Model (Provider) > Thinking Level > context %      Current Path < Git branch
 * Falls back to two lines when the terminal is too narrow.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { homedir } from "node:os";

const HOME = homedir();

function abbreviatePath(cwd: string): string {
	let p: string;
	if (cwd === HOME) p = "~";
	else if (cwd.startsWith(HOME + "/")) p = "~" + cwd.slice(HOME.length);
	else p = cwd;
	if (p.length > 40) {
		const base = cwd.split("/").filter(Boolean).pop();
		p = base ?? p;
	}
	return p;
}

function fmtTokens(n: number): string {
	if (n >= 1_000_000) {
		// Round to one decimal; divide by 100k first to dodge float error at x.x5 boundaries.
		return `${(Math.round(n / 100_000) / 10).toFixed(1).replace(/\.0$/, "")}M`;
	}
	if (n >= 1000) return `${(n / 1000).toFixed(0)}k`;
	return `${n}`;
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		ctx.ui.setFooter((tui, theme, footerData) => {
			const unsub = footerData.onBranchChange(() => tui.requestRender());

			return {
				dispose: unsub,
				invalidate() {},
				render(width: number): string[] {
					const sep = theme.fg("dim", " > ");

					const model = ctx.model;
					const modelStr = model
						? theme.fg("accent", `${model.id} (${model.provider})`)
						: theme.fg("muted", "no-model");

					const thinkLevel = ctx.thinkingLevel ?? "off";
					const thinkStr = theme.getThinkingBorderColor(thinkLevel)(`think:${thinkLevel}`);

					const pathStr = theme.fg("text", abbreviatePath(ctx.cwd));

					const branch = footerData.getGitBranch();
					const branchStr = branch
						? theme.fg("success", branch)
						: theme.fg("muted", "-");

					const usage = ctx.getContextUsage();
					let ctxStr: string;
					if (usage && usage.percent != null) {
						const pct = Math.floor(usage.percent);
						const ctxColor = pct >= 80 ? "error" : pct >= 40 ? "warning" : "success";
						ctxStr = theme.fg(ctxColor, `${pct}%/${fmtTokens(usage.contextWindow)}`);
					} else {
						ctxStr = theme.fg("muted", "--");
					}

					const statusLine = modelStr + sep + thinkStr + sep + ctxStr;
					const locationSep = theme.fg("dim", " < ");
					const locationLine = pathStr + locationSep + branchStr;
					const padding = width - visibleWidth(statusLine) - visibleWidth(locationLine);

					if (padding >= 1) {
						return [statusLine + " ".repeat(padding) + locationLine];
					}

					return [
						truncateToWidth(statusLine, width),
						truncateToWidth(locationLine, width),
					];
				},
			};
		});
	});

	pi.on("session_shutdown", () => {});
}
