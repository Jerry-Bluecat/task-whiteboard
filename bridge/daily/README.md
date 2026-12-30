# Connector for Codex and Antigravity

Lets Codex and Antigravity use Task Whiteboard on the same computer. Project boards are the same ones you see in Cindy.

**To install it**, use the macOS or Windows package and follow [Installation](../../docs/installation.md). This page is for people who want the details or a narrower setup.

## How it connects

Each client starts `mcp.cjs` as a local MCP server. The connector signs requests and sends them through a Unix socket in `~/.cindy-whiteboard` (a named pipe on Windows) to the plugin running in Cindy. No network port is opened. Cindy must be open.

| File | Job |
|---|---|
| `mcp.cjs` | Entry point started by the client |
| `access.cjs` | Sets up keys; adds, lists and removes permissions |
| `app/server.cjs` | Full board: tools and board page |
| `app/page.src.mjs`, `app/page.js` | Page connection to the client, as source and as built file |
| `package/` | Installer, agent skill and package builder |

## Access levels

| Level | Works with | Allows |
|---|---|---|
| `full` | The normal connector | The whole board: read, draw, edit, comment, images, undo, project file previews |
| `rw` | `--text-only` | Read plain text blocks; add text and edit its own |
| `ro` | `--text-only` | Read plain text blocks |

Permission covers one client and one exact project path. Every request checks it again.

```sh
node ~/.cindy-whiteboard/app/access.cjs list
node ~/.cindy-whiteboard/app/access.cjs grant --client codex --project /path/to/project --access full
node ~/.cindy-whiteboard/app/access.cjs revoke --client codex --project /path/to/project
```

Use `agy` for Antigravity. Write the path exactly as Cindy does, without a slash at the end.

## Text-only mode

Use this when a client should see text but not the full board.

1. Create the keys if the connector is not installed yet: `node bridge/daily/access.cjs init`. Running it again does not replace existing keys.
2. Grant `ro` or `rw` for the project.
3. Add this local MCP command to the client:

```sh
node /path/to/task-whiteboard/bridge/daily/mcp.cjs --client codex --text-only
```

It offers four tools: `whiteboard_status`, `whiteboard_read`, `whiteboard_write` and `whiteboard_manual`. They leave out comments, images, files and code locations, and cannot delete anything. In this mode the agent should ask you before every write.

Add `--progress yes` to a grant to let the client read the project's progress area. It is off by default, and off again if you grant access later without the option.

## Errors

| Code | Fix |
|---|---|
| `NOT_AUTHORIZED` | Grant access. If you already did, compare the project path with the one in Cindy, character by character |
| `READ_ONLY` | Grant `rw` if the client should write |
| `SOCKET_UNAVAILABLE` | Open Cindy and enable the plugin |
| `KEY_MISSING`, `STATE_DIR_MISSING` | Run `access.cjs init` or the installer |
| `LOCK_BUSY` | Another permission command is running. If none is, a stopped command left `~/.cindy-whiteboard/.access.lock` behind; remove it and try again |

## Build the package

You need a `.cindy` file whose version matches `plugin/ghost.json`, and the example pictures in `assets/`.

```sh
node bridge/daily/package/build.cjs /path/to/task-whiteboard-0.21.0.cindy /path/to/empty-folder
```

## Remove it completely

1. Run `sh scripts/install.sh uninstall` (`scripts\install.cmd uninstall` on Windows) from the package.
2. Quit Cindy, then delete `~/.cindy-whiteboard`. This removes keys and every project permission.

Boards stay in Cindy.

## Limits of the protection

This separates clients and projects for one person on one computer. Another program running under the same account can read the keys. See [Security](../../SECURITY.md).
