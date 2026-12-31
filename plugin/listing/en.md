Ask your agent to draw what is hard to explain in chat. It puts the conclusion on top and the reasoning below, next to your conversation. Move blocks around, comment on one and say what to change.

![A finished board with made-up content](01-board.png)

**Get started**: click **Task Whiteboard** next to the message box, then try:

- "Draw this discussion on the whiteboard, conclusion first"
- "Draw how an order moves from checkout to delivery"
- "Compare these options in a table and recommend one"

**Say what to change**: select a block and describe the change in chat, or comment on it and click **Send to agent**. Comments you do not send stay as your notes.

**Keep long conversations on track**

- **Requirements**: one short paragraph sums up what you asked for, with a better way when there is one. Click it for every item, its earlier wording and your own words.
- **Old next to new**: a dropped idea stays under its module, crossed out with the reason. What grew out of it is linked with a line.
- After a long conversation is compacted, the agent gets the rules, ideas and open requirements back before it writes.

**Pick a board**: the name in the top left corner shows where you are. Click it to switch.

- **This conversation only**: drafts that no other conversation sees.
- **Project: name**: progress and decisions, shared by every conversation in that project.
- **A companion's own board**: one for each companion. A companion can write to a project's board after you allow it.

**Share**: click **Share** in the top right corner and choose blocks, a section or the whole board. Send it to another conversation, a companion or a new conversation in a project. The receiving agent gets a picture and the text, and starts right away.

**Open project files**: click **View** on a file card to read up to 512 KB of the latest text, or **Open original** to use your default app.

**Before you install**

- The interface is available in English and Chinese.
- You need Cindy 0.1.160 or later. Everyday use is tested on macOS. Automated tests also run on Windows, but nobody has tried it in Cindy on a Windows PC yet.
- Requirements need your chat messages. Cindy offers task history as one permission; the plugin reads only the conversation that is using the board. Your words stay on this computer and show only in that conversation.
- Boards stay on your computer; the plugin does not upload them. When an agent reads a board, its content goes to the model you use, as in any chat.
- A project board writes a text copy to `docs/board.md` in the project folder. It does not overwrite files you wrote.
- Sharing needs the names of your conversations, companions and projects. Nothing is sent until you click **Send**, and an agent cannot send for you.
- A small helper keeps running on your computer and opens no network port. It reads or opens files in the current project when you use file cards, and connects local tools you allow. Hidden files are never read.
- Scripts and programs are never run. They are only selected in Finder or File Explorer.
- Codex and Antigravity can open project boards too, using a separate connector that is not included here.
