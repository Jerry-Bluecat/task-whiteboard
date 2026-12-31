# Task Whiteboard v0.23.0 · See what each new idea grew out of

Earlier versions used to end up in a separate trail at the bottom of the board. Now they stay with the module they belong to.

## Highlights

- **Earlier versions under their module.** What is no longer wanted is crossed out with the reason. A line that was kept is marked.
- **Lines to what grew out of them.** A new module shows which line it came from. The agent has to quote the source, and the plugin checks the quote.
- **A quieter board.** The trail along the bottom is gone. One line opens the full list of ideas.

This version needs no new permissions.

## Good to know

- A board drawn with 0.22.0 changes the next time an agent draws on it. No idea is lost. Older boards do not record where a module came from, so lines appear only from now on, or when the agent adds the source.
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
