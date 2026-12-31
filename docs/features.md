# Features

## A sheet that reads left to right

An agent normally draws one wide sheet:

- **Top:** the conclusion, up to three key numbers and any decision waiting for someone.
- **Middle:** one to four sections. Arrows appear when one section leads to the next.
- **Bottom:** an optional full-width flowchart, timeline or set of steps.

The plugin handles size, spacing and color. Blue marks the point to look at, amber a pending decision, green something finished and red a problem.

## Idea trail

Long work changes direction. The board keeps the old next to the new:

- **A dropped idea** sits under the module it belonged to, gray and crossed out, with a one-line reason.
- **A line that lived on** is marked blue there and linked to the new module it became. The new module names the line it came from.
- **Ideas without a module** are counted in one line at the bottom.

Click any of them to see what the board said at the time. To bring a dropped idea back, comment on it and send the comment to the agent.

An agent that replaces most of a module, or removes one, has to record the old idea and the reason, or state that it is the same idea updated. Every module also keeps its earlier versions: select it and page back.

In Cindy, when a long conversation is compacted, the agent gets the board rules, the current ideas and the dropped ones back before it can write again. Codex and Antigravity do not report compaction, so this reminder is not available there.

## Requirements

A long conversation holds many requests, and some change along the way. The board shows one short paragraph that sums them up. Under it the agent adds a better way to do it when it sees one, and a question when only you can settle something.

Click the paragraph for the details:

- Requests grouped by piece of work: how they fit together, what the agent thinks, and how far each group is.
- Every single request with its number, its earlier wording and what you said.
- Standing rules, such as "no slides", on their own line. They never count as unfinished.
- Finished and dropped requests, each with what shows it is done or why it was dropped. Nothing is deleted.

In Cindy, the agent has to sort what you said in the conversation before it can write anything else to the board. It decides what counts as a requirement, so glance over the list now and then. Codex and Antigravity do not share the conversation with the plugin; there the agent records requirements by itself.

Your own words stay on this computer, and only the conversation where you said them can show them. The agent's one-line version of each requirement is part of the board, so it also appears in the text copy, exports and shared snapshots.

## Blocks an agent can draw

| Block | Holds |
|---|---|
| Summary | One conclusion, a second line and up to 3 numbers |
| Decision | One question, 2–4 options, at most one recommendation |
| Steps | 3–6 steps, each done, current, off track or not started |
| Timeline | Up to 20 dated entries |
| Mind map | 2–6 branches with up to 4 items each |
| Table | 2–6 columns, up to 20 rows, one highlighted row or column |
| Chart | Bar, paired bar, share, line, funnel or scatter; a source line is required |
| Flowchart | 2–14 steps with branches and loops; steps that need your decision can be marked |
| Image | A picture from the project, or an `https` address, with a description |

Larger flowcharts can be drawn as separate shapes from [Mermaid](https://mermaid.js.org) flowchart text. Other Mermaid diagram types, such as sequence and Gantt, are not supported.

## Tools for you

- Notes, text, shapes, tables, arrows, freehand drawing and stickers
- Images by button, drag and drop, or paste
- Link cards and project file cards
- Move, resize, group, lock, duplicate and undo
- Find text on the board
- Zoom to a section, a selection or the whole board
- Light and dark display
- PNG export of the whole board, from the zoom menu

| Action | Keys |
|---|---|
| Undo | ⌘Z |
| Duplicate | ⌘D |
| Group / ungroup | ⌘G / ⇧⌘G |
| Zoom in / out | ⌘+ / ⌘− |
| Fit the board | ⇧1 |
| Zoom to selection | ⇧2 |

## Comments that turn into changes

A comment belongs to a block or a spot on the board. It stays a note until you click **Send to agent**. The agent can then make the change, reply and attach what it checked. Only you mark a comment as resolved.

## Project files

A file card shows a preview of a file in the project. **View** reads the latest version from disk and shows the first 512 KB. Follow a relative Markdown link and use **Back** to return to your place. If the file is unavailable, the viewer identifies the saved snapshot. **Open original** uses the default Mac app. Scripts and programs are never run; Finder shows where they are.

![Opening a Markdown file, following a link and returning to the launch plan](../assets/files.gif)

## Working across agents

- Codex and Antigravity can open the same project board as Cindy, one project at a time, after you allow it.
- A project board can keep one progress area with the goal, stage, latest result, next step and open decision.
- One conversation at a time owns a managed work item. Another can take it over only after you allow it on the board page.

## Limits

| Limit | Value |
|---|---|
| Elements on a board | 800 |
| Agent-drawn blocks on a board | 40 |
| Image size | 10 MB (PNG, JPEG, WebP or GIF) |
| Tested systems | macOS. On Windows, automated tests only |
