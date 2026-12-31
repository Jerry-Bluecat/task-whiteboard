# Task Whiteboard v0.23.0 · Nothing you asked for gets lost

In a long conversation, requests slip away and new ideas overwrite old ones. This version keeps both on the board.

## Highlights

- **Requirements.** One short paragraph on the board sums up everything you asked for, with a better way when the agent sees one. Click it for every requirement, its earlier wording and your own words.
- **Idea trail.** A branching line shows which ideas are still pursued, which were dropped and why.
- **Reminder after compaction.** When Cindy compacts a long conversation, the agent gets the rules, ideas and open requirements back before it can write.
- **Order first.** Ask for several things at once and the agent shows what comes first and why, then re-ranks when you add one.
- Page through earlier versions of any block.

## New permissions

Cindy asks you to approve two when you update: compaction notices, and task history. Cindy offers history as one permission for all tasks. The plugin uses it only to read your messages in the conversation that is using the board, and keeps them on your computer.

## Good to know

- Codex and Antigravity do not share the conversation or report compaction. There the agent records requirements by itself.
- The agent decides what counts as a requirement, so glance over the list now and then.
- Automated tests run on Windows. The plugin has not been tried in Cindy on a Windows PC yet, so please report what you find.

## Choose your download

You need macOS or Windows, and Cindy desktop 0.1.160 or later. Keep Cindy open while working with the board.

| File | Use |
| --- | --- |
| `task-whiteboard-0.23.0.cindy` | Open in Cindy and confirm installation. |
| `task-whiteboard-macos-0.23.0.zip` | macOS. Extract the folder and open `Install.command` for the optional local connectors. Includes the same host plugin. Requires Node.js 18 or later. |
| `task-whiteboard-windows-0.23.0.zip` | Windows. The same package; open `Install.cmd`. |
| `task-whiteboard-source-0.23.0.zip` | Source code, documentation, editable examples, media and tests for developers. |
| `SHA256SUMS.txt` | Verify downloaded files with `shasum -a 256 --ignore-missing -c SHA256SUMS.txt`. |

To update, repeat the installation with the new package. Check the project folder before approving access for a client. Clients with full access can read and edit that project's board. Board data stays in Cindy's local storage. Content read by an agent may be sent to its model.

## Try it

> Turn our launch plan into a board. Put the launch decision first. Show the remaining checks, the owner of each check and the rollout sequence.

Read the installation and permissions guides in the repository before enabling the optional connectors. The source archives are intended for developers.
