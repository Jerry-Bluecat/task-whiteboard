# Architecture

Task Whiteboard is a Cindy plugin with a board page, a small local helper and an optional connector for other clients.

```mermaid
flowchart LR
    A[Agent in Cindy] -->|board tools| M[plugin/main.js]
    P[Board page] <-->|page tools| M
    M --> D[(SQLite boards in Cindy's plugin library)]
    M --> F[docs/board.md in the project]
    M <--> W[Local helper]
    C[Codex or Antigravity] --> S[Connector on stdio]
    S -->|signed request over a Unix socket| W
```

## Parts

| Part | Location | Job |
|---|---|---|
| Tool list and settings | `plugin/ghost.json` | Tool names, inputs, page entry points, version |
| Backend | `plugin/main.js` | Checks requests, lays out blocks, saves changes |
| Board page | `plugin/ui/board.html` | Display, editing, comments, sharing, export |
| Local helper | `plugin/node/worker.cjs` | Accepts connector requests and reads or opens project files |
| Agent manual | `plugin/manual/board/` | Instructions an agent reads before drawing |
| Connector | `bridge/daily/` | Offers the same tools and page in Codex and Antigravity |
| Record checker | `handoff/verifier.cjs` | Read-only checks for project handoff records |

## From request to picture

1. The agent calls `board_draw` with content, section names and stable keys.
2. The backend checks every field. One bad field rejects the whole request.
3. It measures the text, places the blocks and saves them together with version numbers.
4. The board page picks up the change and draws it.
5. For a project board, the backend updates `docs/board.md`.

## Keeping people and agents from overwriting each other

- Each element has a version, and each board has a change number.
- A write based on an old version is refused as a whole.
- Changes are saved in batches, so one agent action can be undone in one step.
- An agent cannot undo changes made by the user or another agent.
- Locked elements reject agent edits.

## Which board a conversation uses

Each conversation starts with a private board. A project board is tied to the folder's absolute path, so every client must use the same path to reach the same board. Cindy companions have their own boards and need permission to write to a project's board.

## The connector

Codex or Antigravity starts the connector as a local MCP server over standard input and output. It signs each request with a key for that client and sends it through a Unix socket in `~/.cindy-whiteboard`. The helper checks the signature, the time and the project permission before passing it on. Neither side opens a network port.

The connector stores no board content. If Cindy is closed, the board is unavailable.

## Tests

The test suite uses Node's built-in test runner and a simulated Cindy host in `work/agy-preview/`. It never touches real boards. See [Contributing](../CONTRIBUTING.md#run-the-tests).
