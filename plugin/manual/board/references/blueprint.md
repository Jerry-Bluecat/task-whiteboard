# Blueprint boards: how to lay them out

For a large `/blueprint`-style project, draw on the **project** board. Ordinary tasks first call `board_open({ "board": "project" })`; companions call `board_open({ "project": "<absolute project path>" })`. Check that `where` names the project before you write. A project uses this one board only. It has one job: when the user opens it, they see the goal, the path and where things stand. If the `blueprint` skill is installed, its own `references/whiteboard.md` takes priority. This page covers how to do it on Task Whiteboard and the rules to keep without that skill.

## Layout: one wide sheet with the progress area on the left

| Where | What | Use |
|---|---|---|
| Left of the sheet | **Progress area:** title, one-line conclusion, position among the eight stages, pending decision, goal, full record | `board_progress`; it finds its own spot, updates only what changed and leaves the user's layout alone (see `progress.md`) |
| Section "What we want" | **Goal tree:** goal → success criteria → how each is met | `mindmap`: the goal in `root`, one branch per success criterion (`text` says met, to be verified or not met), with 2–4 features under each |
| Section "This stage", `tone: "focus"` | **Work in the current stage:** decisions and what changed this round | `table`; at the sample stage, use `image` for samples |
| Section "How we got here" | **Change history** | `timeline`, one line per round |
| Full width at the bottom, `wide: true` | **The user's path through the product:** from arriving to getting the result | `steps` if straight, `flow` with branches or loops; put steps that need the user's decision in `asks` |

The three sections are parallel, so draw no arrows (omit `arrows`). Do not open a section that has no content yet. Without a progress area, put `hero` and `decide` on top. See `modules.md` for formats.

If a goal-tree branch has more than 4 features, merge them into one that says how many there are, and keep details in a project document. Put source material to the right of the sheet as `link` cards. For local files, write the path on one line.

## Fixed rules

- Keep the sheet wide, never a long page to scroll. Reduce finished stages to one line in the timeline.
- The plugin sets colors: blue for the main point and current work, amber for the user's decisions, red for failed, green for done. You only set `mark`.
- Titles state a conclusion, not a category such as "Goal tree" or "Decision list".
- Do not convert old boards to the new layout by yourself. On a board with the older 2000-wide, four-column layout, change only the blocks that changed. Ask before rearranging it.

## Run the check afterward

1. Call `board_export` (writes to `work/whiteboard` by default). It returns the command to run as `lint`.
2. Replace the skill-folder placeholder in the command with where the `blueprint` skill is installed on this computer, then run it. Without the skill, skip this, check the fixed rules yourself, and say that the check was not run. If the blueprint has a spec file, add `--spec <spec file>`: `python3 <blueprint skill folder>/scripts/board_lint.py work/whiteboard/elements --spec <spec file>`.
3. Fix every FAIL before you report. Use judgment on each WARN. If the board has other content, see "Export and blueprint check" in `references/files.md` for how to check only the blueprint blocks.
4. Export fails if the task folder is remote or read-only. In that case read every element with `board_read` (continue while `hasMore`), save each document's `data` as `<doc_id>.json` in a temporary folder, and run the same command on it.
