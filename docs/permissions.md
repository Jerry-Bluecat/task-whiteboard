# Permissions

## Who can reach a board

| Who | Conversation board | Project board |
|---|---|---|
| The conversation's agent in Cindy | Read and write | Read and write, in its own project |
| A Cindy companion | Its own board | Only after you click **Allow** for that project |
| Codex or Antigravity | Its own conversation's board, in a project you allowed | Only after you allow that project for that client |
| Anyone on another computer | No access | No access |

Codex and Antigravity are allowed separately. Allowing a folder does not allow the folders above or below it.

## What "allow" gives Codex or Antigravity

The agent can read, draw, edit, comment, add images and undo its own changes on that project's board **without asking you each time**. It can also:

- read files in that project to show previews;
- write the text copy, `docs/board.md`, and board export files.

It cannot allow itself. You do that on the board page or in Terminal.

## What the plugin is told about your conversations

Cindy tells the plugin when an agent's conversation is compacted, retried or stopped. The plugin uses only the compaction notice, and only for conversations that have used the board. This notice does not contain the conversation or its summary.

The requirements list needs your messages. Cindy offers this as one permission, **task history**, which covers all your tasks. The plugin uses it to read one thing: your messages in the conversation that is using the board, at the moment its agent uses the board. It does not list, search or read other tasks. If you do not want this, stay on version 0.21.0.

## Withdraw access

```sh
node ~/.cindy-whiteboard/app/access.cjs list
node ~/.cindy-whiteboard/app/access.cjs revoke --client codex --project /path/to/project
```

Use `--client agy` for Antigravity. The next request is refused. Board content stays.

For a Cindy companion, open the board menu in the top left corner and remove its access there.

## From the terminal

Command-line clients have no board page to click. Allow a project with:

```sh
node ~/.cindy-whiteboard/app/access.cjs grant --client codex --project /path/to/project --access full
```

Use the exact absolute path that Cindy uses for the project, without a slash at the end.

For a narrower setup, `ro` and `rw` limit a client to plain text blocks. They work only with the connector's `--text-only` mode, described in the [connector guide](../bridge/daily/README.md).

## Files on your computer

- File cards stay inside the current project folder. Hidden files and symbolic links are refused.
- **Open original** opens documents, images, audio, video and web pages in the default app. Scripts and programs are only selected in Finder or File Explorer.
- `docs/board.md` is replaced only when the plugin wrote it. If you already have your own file there, the copy goes to `docs/board.whiteboard.md`.

## Sharing

The Share window needs the names of your conversations, companions and projects. Nothing is sent until you click **Send**, and an agent cannot send for you.

See [Privacy](../PRIVACY.md) for where data goes and [Security](../SECURITY.md) for the limits of this protection.
