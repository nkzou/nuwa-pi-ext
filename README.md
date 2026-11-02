# nuwa-pi-ext

A pi package with personal extensions.

| Extension | Function |
|---|---|
| `extensions/ask-user-question.ts` | Adds the `ask_user_question` tool. Press `n` to add notes to the answer of a question. |
| `extensions/compact-tool-renderer.ts` | Shows compact output for the built-in tool calls. Formats the `codemode` script before the script shows. Splits long `bash` commands into lines. Formats a tool call only after its arguments stream in. |
| `extensions/custom-footer.ts` | Shows the model, the thinking level, the context use, the path, and the git branch in the footer. |
| `extensions/subagent.ts` | Adds the `subagent` tool. The tool sends tasks to agents in isolated `pi` processes. |

## Install

1. Clone this repository.
2. Run `pi install ./nuwa-pi-ext` from the parent directory.

To try the package for one session, run `pi -e ./nuwa-pi-ext`.

## Development

1. Run `bun install`. The `bunfig.toml` file blocks package versions that are less than 1 week old.
2. Run `bun run check`. This command does the type check and runs the tests.
