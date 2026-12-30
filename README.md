# Task Whiteboard

**Your agent draws the answer. You move it, mark it up and say what to change.**

Task Whiteboard gives AI agents a board next to the chat. Ask for a plan, a comparison or a system diagram, and the agent lays it out on one wide sheet: the conclusion on top, the reasoning from left to right. The board is live, so you can drag blocks, comment on one and send the comment back.

![A launch decision, checks and rollout steps drawn on one board](assets/demo.gif)

*Recorded with the plugin running in a simulated host. The agent actions are scripted and the project is fictional.*

> **What you need:** a Mac or a Windows PC, and [Cindy](https://github.com/makecindy/cindy) desktop 0.1.160 or later. Codex and Antigravity can use the same boards through an optional local connector.

[Install](#install) · [First board](#draw-your-first-board) · [Examples](#six-example-boards) · [How it works](#how-it-works) · [Docs](#documentation)

## Why use it

- **See the point first.** One sentence states the conclusion. Sections below it show the evidence.
- **Fix the exact block.** Select it or comment on it. The agent changes that block and leaves the rest alone.
- **Keep one board per project.** Conversations in the same project folder share it, so the next agent sees what was decided and what is still open.
- **Keep boards on your computer.** The plugin does not upload them. When an agent reads a board, that content goes to the model you use, as in any chat.

The interface is available in English and Chinese.

## Install

### In Cindy

1. Download `task-whiteboard-0.21.0.cindy` from this repository's Releases page.
2. Open the file and confirm the installation in Cindy. On Windows, if double-clicking does nothing, drag the file onto the Cindy shortcut.
3. Open a conversation and click **Task Whiteboard** next to the message box.

### With Codex or Antigravity too

1. Download `task-whiteboard-macos-0.21.0.zip` or `task-whiteboard-windows-0.21.0.zip` and extract all of it.
2. Double-click `Install.command` on a Mac or `Install.cmd` on Windows.
3. Quit and reopen the Codex desktop app if you use it.

Keep Cindy open while you use the board, because Cindy stores it. The connector needs Node.js 18 or later. See [Installation](docs/installation.md) for checksums, updates and removal.

## Draw your first board

Say one of these to your agent:

```text
Draw this discussion on the whiteboard, conclusion first.
```

```text
Draw how a request moves through this system, left to right.
```

```text
Compare these three options in a table and recommend one.
```

Then select a block and write "make this shorter", or comment on it and click **Send to agent**. [Getting started](docs/getting-started.md) walks through the whole loop in about five minutes.

![A comment asks who can halt the rollout. The agent adds a name to the decision.](assets/comments.gif)

## Six example boards

Every name and number below is made up. Each picture comes from a JSON file you can edit and draw yourself.

### 1. Product launch: can we ship on Thursday?

![Launch board with one open check, a falling error rate and a five-step plan](assets/product-launch.png)

One check is still running. The board says who decides, when, and what happens next. [View source](examples/product-launch.json)

### 2. System architecture: where does an AI agent spend its time?

![Request path from user to reply, with step timings and three proposed changes](assets/system-architecture.png)

The request path runs left to right, next to the slowest step and the first change to make. [View source](examples/system-architecture.json)

### 3. Growth analytics: which step loses people?

![Growth review with a funnel, a retention comparison and a test plan](assets/growth-analytics.png)

The funnel finds the drop, and the test plan says what result would keep the fix. [View source](examples/growth-analytics.json)

### 4. Decision making: build, buy or use open source?

![Comparison of three options, their three-year cost and an exit plan](assets/decision-making.png)

Three options, one recommendation, and a plan for changing course later. [View source](examples/decision-making.json)

### 5. Research: where is the gap in AI agent tools?

![Research board with a map of the field, interview results and next steps](assets/research.png)

Interview results lead to one opening and a cheap way to check it. [View source](examples/research.json)

### 6. Agent collaboration: who picks up what?

![Handoff board with a shared log, work items and the handoff loop](assets/agent-collaboration.png)

Three agents share one record. One item is ready, and one waits for a person. [View source](examples/agent-collaboration.json)

To try one, open this repository in your agent and say:

```text
Draw examples/product-launch.json on the whiteboard with board_draw.
```

## What it can draw

| You want to show | Block |
|---|---|
| The conclusion and up to three key numbers | Summary |
| A choice someone has to make | Decision |
| Progress or a short procedure | Steps |
| Dated events | Timeline |
| One topic split into parts | Mind map |
| Options side by side | Table |
| Numbers | Bar, paired bar, share, line, funnel or scatter chart |
| Branches and loops | Flowchart |
| A screenshot or photo | Image |

You can also add notes, shapes, arrows, freehand drawing, link cards and file cards by hand. [See all features](docs/features.md).

## How it works

```mermaid
flowchart LR
    You([You]) <--> Page[Board page]
    Cindy[Agent in Cindy] --> Plugin[Task Whiteboard plugin]
    Page <--> Plugin
    Other[Codex or Antigravity] --> Link[Local connector]
    Link -->|projects you allow| Plugin
    Plugin --> Store[(Boards on your computer)]
    Plugin --> Copy[docs/board.md for project boards]
```

The agent supplies content and a section for each block. The plugin works out sizes, positions and colors. Each edit carries a version number, so an agent working from an old copy gets a conflict instead of overwriting you. [Read the architecture](docs/architecture.md).

## Good to know

- Everyday use has been tested on macOS. Automated tests also run on Windows, but nobody has tried it in Cindy on a Windows PC yet. Linux and phones are untested.
- Cindy must stay open while Codex or Antigravity uses a board.
- A project board also writes a text copy to `docs/board.md` in that project. It never overwrites a file you wrote yourself.
- Once you allow Codex or Antigravity on a project, its agent can change that project's board without asking each time. You can undo changes and [withdraw access](docs/permissions.md).

## Documentation

| For | Read |
|---|---|
| Setting up | [Installation](docs/installation.md) · [Getting started](docs/getting-started.md) · [Troubleshooting](docs/troubleshooting.md) |
| Everyday use | [Features](docs/features.md) · [Permissions](docs/permissions.md) · [Privacy](PRIVACY.md) |
| Agents and developers | [Agent guide](docs/agent-guide.md) · [Architecture](docs/architecture.md) · [Contributing](CONTRIBUTING.md) |
| Project status | [Changelog](CHANGELOG.md) · [Roadmap](docs/roadmap.md) · [Security](SECURITY.md) |

## License

This repository does not include a project license yet. Until one is added, no permission to reuse the code is granted beyond what the law and the hosting platform's terms allow. Adapted open-source components keep their own licenses, listed in [Third-party notices](plugin/THIRD-PARTY-NOTICES.md).
