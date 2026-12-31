# Privacy

Task Whiteboard keeps boards on your computer. The plugin has no account system, usage tracking or upload service of its own.

## Where data is kept

| Data | Location |
|---|---|
| Boards, comments, change history and imported images | The plugin's library inside Cindy |
| Your messages in conversations that use the board, kept for the requirements list | The plugin's library inside Cindy. Shown only in the conversation where you sent them; never in the text copy, exports, shared snapshots, Codex or Antigravity |
| Text copy of a project board | `docs/board.md` or `docs/board.whiteboard.md` in that project |
| Board exports | The project folder, or where you save a PNG |
| Connector keys and project permissions | `~/.cindy-whiteboard`, in your user folder, readable only by your account |

If a project folder is synced or committed to Git, its `docs/board.md` goes with it. Check that file before you publish a repository.

## When content leaves the board

- **An agent reads it.** The content goes to the model provider behind that agent, as with any chat.
- **You share it.** A picture and text go to the conversation or companion you choose, and its agent starts working with them.
- **The board shows a web image.** An image added by `https` address is requested from that website. Import the file instead to avoid this.
- **You open a link.** It opens in your browser.

Cindy, Codex, Antigravity and your model provider have their own privacy terms.

## Removing data

- Deleting an image from a board does not delete its stored copy, because undo and other boards may need it.
- Uninstalling the connector removes neither boards nor permissions.
- To remove permissions, [withdraw access](docs/permissions.md#withdraw-access).
- Messages kept for the requirements list stay after you delete the conversation. Uninstalling the plugin does not remove them; delete its library in Cindy's settings, which also deletes your boards.
- To remove a text copy, delete the file. It returns the next time an agent writes to that project board.
