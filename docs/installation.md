# Installation

## Before you start

| You need | Why |
|---|---|
| A Mac or a Windows PC | macOS is tested in everyday use. Automated tests also run on Windows, but nobody has tried it in Cindy on a Windows PC yet |
| Cindy desktop 0.1.160 or later | It runs the plugin and stores your boards |
| Node.js 18 or later | Only for the Codex or Antigravity connector. A compatible runtime bundled with a desktop app also works |

## Choose a package

| File | Use it when |
|---|---|
| `task-whiteboard-0.23.0.cindy` | You work only in Cindy |
| `task-whiteboard-macos-0.23.0.zip` | You also want the board in Codex or Antigravity on a Mac. It includes the `.cindy` file |
| `task-whiteboard-windows-0.23.0.zip` | The same for Windows |
| `SHA256SUMS.txt` | You want to check that the downloads are complete |

To check a download, put it in the same folder as `SHA256SUMS.txt` and run:

```sh
shasum -a 256 --ignore-missing -c SHA256SUMS.txt
```

Each file you downloaded should show `OK`. On Windows, run `Get-FileHash FILE` in PowerShell and compare the result with the line in `SHA256SUMS.txt`.

## Install in Cindy

1. Open `task-whiteboard-0.23.0.cindy`. On Windows, if double-clicking does nothing, drag the file onto the Cindy shortcut.
2. Confirm the installation in Cindy.
3. Open a conversation and click **Task Whiteboard** next to the message box.

An empty board means it worked.

## Add Codex or Antigravity

1. Open Cindy and leave it running.
2. Extract the whole zip. Keep its files together.
3. On a Mac, double-click `Install.command`. If macOS blocks it, open Terminal in the extracted folder and run `sh scripts/install.sh install`.
   On Windows, double-click `Install.cmd`. If Windows shows a warning, choose **More info** and then **Run anyway**.
4. Confirm the plugin prompt in Cindy if one appears.
5. If you use Codex, quit the desktop app fully (⌘Q, or **Quit** from its tray icon on Windows) and reopen it.

The installer skips a client that is not on your computer. To set up only one, add `--only codex` or `--only agy` (Antigravity):

```sh
sh scripts/install.sh install --only codex
```

On Windows, use `scripts\install.cmd` in place of `sh scripts/install.sh` in every command on this page.

Then open the board:

| App | Where |
|---|---|
| Codex desktop | **More** in the left sidebar, or **+** in the conversation's right panel |
| Antigravity | **Plugins** in the conversation's right panel, or the left sidebar |
| Any of them | Tell the agent "open the whiteboard" |

The first time you open a project there, the board asks for access. Allow only projects you want that agent to work on. Command-line clients can read and draw but have no board page; see [Permissions](permissions.md#from-the-terminal).

### What the installer changes

- Copies the connector to `~/.cindy-whiteboard/app` and creates private keys in `~/.cindy-whiteboard` (`%USERPROFILE%\.cindy-whiteboard` on Windows).
- Adds a local plugin to each client it sets up.
- Replaces an older Task Whiteboard entry if it finds one, after saving a dated backup of that configuration file.
- Opens the `.cindy` file if the plugin in Cindy is missing or out of date.

It does not download anything.

## Check, update or remove

```sh
sh scripts/install.sh status
```

**Update:** install the new package the same way. Boards and permissions stay.

**Remove the connectors:** run `sh scripts/install.sh uninstall`, or add `--only codex` or `--only agy` for one client. Boards and permissions stay, so [withdraw access](permissions.md#withdraw-access) first if you no longer want it.

**Remove the plugin:** use the Plugins page in Cindy.
