# Troubleshooting

Start with this check if you use the connector. Run it in the extracted package folder:

```sh
sh scripts/install.sh status
```

On Windows, use `scripts\install.cmd status`.

## Opening the board

| What you see | Try this |
|---|---|
| No Task Whiteboard entry in Codex | Quit the app fully (⌘Q, or **Quit** from its tray icon on Windows) and reopen it |
| Missing in some Antigravity conversations | Those conversations run on another computer, which cannot reach this one |
| The board cannot connect | Open Cindy and check that Task Whiteboard is enabled on the Plugins page |
| `Install.command` is blocked | In Terminal, go to the extracted folder and run `sh scripts/install.sh install` |
| `Install.cmd` shows a Windows warning | Choose **More info**, then **Run anyway** |
| Node.js is not found | Install Node.js 18 or later, then run the installer again |

## Wrong or empty board

Look at the name in the top left corner. New conversations open their own board, so switch to **Project: name** for shared work.

If Cindy and another client show different project boards, compare the folder paths. They must be exactly the same, including capital letters.

## Drawing problems

| What you see | Try this |
|---|---|
| The agent describes a drawing but nothing appears | Ask "which board did you write to?" and switch to it |
| `INVALID_DRAW` | A field is wrong or too long. The reply names it; ask the agent to correct that field |
| `VERSION_CONFLICT` | The block changed in the meantime. Ask the agent to read the board and try again |
| `ELEMENT_LOCKED` | Unlock the block if you want the agent to change it |
| The sheet looks crowded | Ask for fewer blocks per section or one more section |

## Permission problems

| Code | Meaning | Fix |
|---|---|---|
| `NOT_AUTHORIZED` | This client is not allowed on this project | Open the board there and allow it, or use [Terminal](permissions.md#from-the-terminal) |
| `PROJECT_GRANT_REQUIRED` | A Cindy companion needs your permission | Click **Allow** on the board |
| `PROJECT_UNCONFIRMED` | The project folder could not be checked just now, so no empty board was opened | Try again in a few seconds. If it continues, restart Cindy |
| `KEY_MISSING` | The connector is not set up | Run the installer again |
| `INVALID_PROJECT` | The path is a whole drive or a network share | Use a folder on a local drive |
| `SOCKET_UNAVAILABLE` | Cindy is closed or the plugin is off | Open Cindy and enable the plugin |

## Files

- **`docs/board.md` looks old.** It updates when an agent writes to the project board or replies to a comment. Your own edits appear at the next update; the board is always current.
- **A file card shows old text.** The preview is from the moment it was added. Click **View** for the latest file or refresh the preview.
- **A file will not open.** Check that it still exists in the project and that neither it nor its folder is hidden.

## Reporting a problem

Include your macOS or Windows, Cindy and Task Whiteboard versions, which client you used, what you did and any error code. Remove private board content, file paths and everything in `~/.cindy-whiteboard`. Report security problems as described in [Security](../SECURITY.md).
