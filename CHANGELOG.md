# Changelog

## 0.23.0

### Added

- New modules can say which line they grew out of. The board marks that line and links it to the new module, and the plugin refuses a quote it cannot find in the source.
- A module that was removed while something split from it is still on the board stays as a small gray card, so the line has a start.

### Changed

- Dropped ideas now sit under the module they belonged to, crossed out with the reason. This replaces the idea trail along the bottom of the sheet. Ideas that no longer have a module are counted in one line.
- When an agent drops an idea, it no longer has to repeat which modules showed it.
- If you locked a block and there is no room for an earlier version or a "From" label next to it, they are left out, and the agent can still write the rest.

### Known limits

- A board drawn with 0.22.0 keeps its old trail until the agent next draws on it. No idea is lost.
- Older boards do not record which line a module came from. The first time an agent draws on one, the board links ideas that were recorded as growing out of each other; the exact line appears when the agent adds the source.

## 0.22.0

### Added

- Idea trail: a branching line along the bottom of the sheet shows which ideas are still being pursued, which were dropped and why, and what waits for you. Click any of them to see what it said at the time.
- Requirements: one short paragraph along the bottom of the sheet sums up what you asked for, with a better way to do it when the agent sees one. Click it for every single requirement, its earlier wording and your own words behind it. Standing rules, such as "no slides", are kept apart and never count as unfinished.
- Several deliverables at once: the agent shows in one table what comes first, what each depends on and why, and re-ranks everything unfinished when you add one.
- In Cindy, the agent must sort what you said in the conversation before it can write to the board, so a request does not get lost in a long conversation.
- Page through earlier versions of any module, including on boards drawn before this version.
- After Cindy compacts a long conversation, the agent gets the board rules, the current ideas and the dropped ones back before it can write.

### Changed

- When an agent replaces most of a module or removes one, it must record the dropped idea and the reason, or state that it is the same idea updated. Otherwise nothing is written.
- Agents delete modules with `board_draw` `remove` only.
- Two new permissions. Cindy tells the plugin when a conversation is compacted, retried or stopped. The plugin can also read task history, which Cindy offers only as one permission for all tasks; it reads your messages in the conversation that is using the board and nothing else.

### Known limits

- Codex and Antigravity do not tell the plugin when they compact a conversation, so the reminder works only in Cindy. The rule about dropped ideas applies everywhere.
- Codex and Antigravity do not share the conversation either, so there the agent has to record requirements by itself.
- In a conversation that already existed, the list starts from your latest 40 messages.
- The agent decides what counts as a requirement and can sort something wrongly. Your own words are kept, so you can check.
- Boards drawn earlier have no trail until the agent records an idea. Reasons that were never written down cannot be recovered.

## 0.21.0

### Added

- Windows support for file cards, **Open original**, companions working on a project board, and the Codex and Antigravity connector.
- A Windows package with `Install.cmd`.
- Shortcut hints show Ctrl and Shift on Windows.

### Changed

- Codex and Antigravity lose access to an allowed project folder that is later replaced by a link. Allow the real folder instead.
- The installer leaves a custom `cindy-whiteboard` entry alone unless it matches the earlier connector.

### Known limits

- Automated tests run on Windows. The plugin has not been tried in Cindy on a Windows PC yet.
- Companions, Codex and Antigravity cannot use a project on a network share (`\\server\share`) or a whole drive. Conversations in Cindy still have a board there.
- Codex and Antigravity cannot use a project folder reached through a junction. Use the real folder.
- Folder names that differ only in letter case share one project board, as in Cindy, even in a Windows folder set to be case sensitive. If 0.20.0 already saved separate boards under two spellings, both stay; open each one with its original spelling.

## 0.20.0

### Added

- English interface alongside Chinese, with a language switch.
- Six example boards with editable JSON: product launch, system architecture, growth analytics, decision making, research and agent collaboration.
- English documentation for installation, everyday use, agents, permissions and troubleshooting.
- A macOS package with the Cindy plugin and the Codex and Antigravity connector.

## 0.19.2

- File cards preview the latest text, including files with Chinese names. The preview shows up to 512 KB.
- Links between Markdown files work inside the viewer, with a way back.
- **Open original** uses the default Mac app. Scripts and programs are only selected in Finder.

## 0.19.0

- Share blocks, a section or a whole board with another conversation, a companion or a new conversation in a project.

## 0.18.0

- Boards belong to a conversation, a project or a Cindy companion.
- A companion can write to a project's board after you allow it.

## 0.17.0

- Each Cindy conversation starts with its own board and can switch to the project board.

## 0.16.0

- The full board works in Codex and Antigravity through a local connector.

## 0.15.0

- Agent drawings became one wide sheet with sections instead of a long column.

## 0.14.0

- Agents can draw summaries, decisions, tables, charts and other blocks without working out positions.
