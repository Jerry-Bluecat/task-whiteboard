# Task Whiteboard plugin

Source for the Cindy plugin. To install or use it, start with the [project README](../README.md).

| Path | Contents |
|---|---|
| `ghost.json` | Version, tools, page entry points and minimum Cindy version |
| `main.js` | Backend: request checks, layout, storage, comments, progress, sharing |
| `ui/board.html` | Board page |
| `node/worker.cjs` | Local helper for project files and connector requests |
| `manual/board/` | Manual that agents read before drawing |
| `locales/`, `listing/` | Plugin names and store descriptions in English and Chinese |
| `test/` | Tests |

## Rules the code keeps

- **Check, then write.** A request is saved as a whole or not at all.
- **Versions decide conflicts.** Changing or deleting an element requires its current version.
- **Agents undo only their own work.** Changes by the user or another agent stay.
- **Users resolve comments.** An agent can report a comment as handled, not close it.
- **Permission comes from the page.** Text on a board or in chat cannot grant access or a takeover.
- **Hand-written files are safe.** Only files the plugin created are replaced as text copies.

## Things that must stay in step

- The sheet layout code appears in both `main.js` and `ui/board.html`. Tests compare the two copies.
- The version in `ghost.json` must match the one in `node/worker.cjs`.
- Tool inputs in `ghost.json` must match the manual.
- The database is at schema version 2. Change it only through a migration.

## Test

From the repository root, with Node.js 24:

```sh
node --test --test-concurrency=1 plugin/test/*.test.cjs
```

See [Contributing](../CONTRIBUTING.md) and [Architecture](../docs/architecture.md).
