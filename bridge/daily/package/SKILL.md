---
name: task-whiteboard
description: Install, check, update or remove the local Task Whiteboard connectors on macOS and Windows. Open a chat or project board for diagrams, progress updates, files and comments. Requires Cindy.
version: "{{VERSION}}"
---

# Task Whiteboard

When the user asks to draw or read a board, check for `board_open` first. If it is available, use the installed tools and their schemas. In an external client pass the current absolute project path. Use the chat board for private drafts. Use `board: "project"` for progress meant to follow the folder. If access is denied, ask the user to approve the folder in the client. Never grant access on their behalf.

Before writing, read the board manual and its modules reference in full. External clients use `board_manual` with paths `board` and `board/references/modules.md`. In Cindy read the equivalent plugin manuals.

If the user wants to install or update, read [INSTALL.md](INSTALL.md) and explain the local changes first. With permission, run `sh scripts/install.sh install` from the extracted folder and check `sh scripts/install.sh status`. On Windows run `scripts\install.cmd install` and `scripts\install.cmd status` instead. The user confirms any host installation dialog. Do not restart their apps. Remove a connector only on explicit request.

See the [guide](guide/README.md) for user-facing examples.
