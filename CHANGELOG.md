# Changelog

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
