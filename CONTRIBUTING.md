# Contributing

Fixes, clearer documentation and new example boards are welcome. For a larger change, open an issue first and describe the problem it solves.

The project has no license yet (see the [README](README.md#license)). Ask about terms before you spend time on a large contribution.

## Set up

Use macOS or Windows and Node.js 24 with built-in `node:sqlite`. The tests need no packages to install.

```text
plugin/           Cindy plugin: backend, board page, helper, agent manual
bridge/daily/     Connector for Codex and Antigravity, and its installer
examples/         Six board_draw requests
docs/             User and developer documentation
handoff/          Read-only checker for handoff records
work/agy-preview/ Simulated Cindy host used by the tests
```

## Run the tests

From the repository root:

```sh
node --test --test-concurrency=1 plugin/test/*.test.cjs
node --test --test-concurrency=1 bridge/daily/test/*.test.cjs
node tools/check-release.cjs
```

The export tests include portable checks for the saved elements. An optional external blueprint linter runs only if you explicitly set `BOARD_LINT_SCRIPT` to a trusted Python script.

The tests use temporary folders and a simulated host. Do not point them at a real board.

To look at the board page in a browser, run `node work/agy-preview/task-host.cjs` and open the address it prints. That preview keeps its data only while it runs.

## Before you open a pull request

- Add or update a test for changed behavior.
- Update both English and Chinese interface text.
- Change the manual when a tool's input or behavior changes. Agents rely on it.
- For visual changes, include before and after pictures at a wide and a narrow size, in light and dark.
- Say what you tested and what you could not test.

## Example boards

Each file in `examples/` must be a valid `board_draw` request. Use invented names and numbers, say so on the board, and check that the arithmetic adds up. Titles should state a conclusion.

## Keep private data out

Do not commit real boards, conversation text, personal file paths, keys or anything from `~/.cindy-whiteboard`.
