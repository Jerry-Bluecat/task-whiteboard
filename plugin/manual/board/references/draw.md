# Flowcharts and freely placed blocks: `board_draw`

**First see whether modules can do it** (`modules.md`). Summaries, steps, comparisons, histories, breakdowns, charts and flowcharts of up to 14 nodes are all modules, arranged on one wide sheet. This page covers two other cases: a flowchart too large for a module, and freely placed blocks that connect to blocks already on the board.

Give `board_draw` a Mermaid flowchart, or blocks and arrows. The plugin sizes and arranges them, finds a free spot and writes everything at once. It opens and removes the claim frame itself and then updates `docs/board.md`. The user can revert the whole batch with **Undo** on the page.

## When to use it

- Flows, steps, dependencies, decision branches: `mermaid`.
- Blocks that can be dragged freely and connected: `blocks` and `arrows`. For options, steps and lists, use modules.
- Finding a large enough free spot before a complex `board_write` layout: one placeholder in `blocks` with `w` and `h`, plus `dryRun: true`.
- Refining one block, or tables, link cards and images: `board_write` (see `elements.md`).

## Parameters

| Parameter | Meaning |
|---|---|
| `mermaid` | Flowchart text; the first line is `flowchart` or `graph`. Pass only one of `mermaid`, `blocks` and `modules` |
| `blocks` | `[{ key, text, kind?, color?, size?, w?, h?, codeRef? }]`, 1–60 blocks. `key` names the block within this batch (letters, digits, underscores, hyphens; not an ID like `e12`). `kind` defaults to `rounded`. `color` is a fill color and defaults to white (unlike `board_write`, where a shape without a color is green). `size` is `small`, `body` (default) or `large`. `w` and `h` together fix the size, and `text` may then be empty |
| `arrows` | `[{ from, to, label?, dash?, head?, codeRef? }]`, up to 90. `from` and `to` take a `key` from this batch or the ID of an element already on the board. `head` is `end` (default), `both` or `none`. Do not pass with `mermaid` |
| `layout` | How `blocks` are arranged: `flow` in layers along the arrows (default with arrows), `row` (default without arrows), `column`, `grid` |
| `direction` | Layer direction: `TD` (same as `TB`, top to bottom), `LR`, `BT`, `RL`. Mermaid uses its first line; this overrides it |
| `place` | Where: `auto` (default; a free spot near what the user is looking at, or below all content if the page has not reported a viewport), `near` (next to `target`, trying right, below, left, above with a gap of 64; if all are taken, the nearest free spot around it; if it is in a section, that section is tried first), `inside` (inside the section `target`), `at` (at `x`, `y`, even on top of other elements; `warnings` names what is covered) |
| `target` | Element ID for `near` and `inside` |
| `x` `y` | Required for `at` |
| `title` | Up to 24 characters; wraps the drawing in a titled section |
| `codeRefs` | For Mermaid: `{ "node or subgraph name": "plugin/main.js:948" }` attaches code locations |
| `dryRun` | `true` only calculates positions; returns `planned` and `box` and writes nothing |

At most 150 elements per call, counting blocks, arrows and sections.

Returns `ids` (`key` or Mermaid node name → element ID), `containerIds` (subgraph name → section ID; the outer section from `title` is `__title__`), `arrowIds`, `box` (the area used), `seq`, `mdSync` and possibly `warnings`. Use the returned IDs for later changes. Every new element is at version 1.

## Examples

Mermaid:

```json
board_draw { "mermaid": "flowchart LR\n  A[Request comes in] --> B{Worth doing?}\n  B -->|yes| C[Write the spec]\n  B -->|no| D([Close])\n  C --> E[Write the code]",
             "title": "Request flow", "codeRefs": { "E": "src/app.js:120" } }
```

Blocks connected after e12, which is already on the board:

```json
board_draw { "blocks": [ { "key": "s1", "text": "**Install the new version**\nRun all checks" }, { "key": "s2", "text": "Try it on a real device" } ],
             "arrows": [ { "from": "e12", "to": "s1" }, { "from": "s1", "to": "s2" } ],
             "place": "near", "target": "e12", "direction": "LR" }
```

Find a free 600×300 spot for a table:

```json
board_draw { "blocks": [ { "key": "slot", "text": "", "w": 600, "h": 300 } ], "dryRun": true }
// Take x and y from planned[0], then place the table there with board_write
```

## Supported Mermaid

The first line is `flowchart` or `graph`, followed by a direction: `TD`, `TB`, `LR`, `RL` or `BT` (default `TD`). Lines starting with `%%` are comments. Separate several statements on one line with `;`.

| Syntax | Drawn as |
|---|---|
| `A`, `A[text]`, `A[[text]]` | Rectangle `rect` |
| `A(text)` | Rounded `rounded` |
| `A([text])` | Pill `pill` |
| `A{text}` | Diamond `diamond` |
| `A{{text}}` | Hexagon `hexagon` |
| `A((text))` | Ellipse `ellipse` |
| `A[(text)]` | Database `database` |
| `A[/text/]` | Parallelogram `parallelogram` |

Text may be in double quotes, which allows brackets inside. `<br>` breaks a line.

| Line | Drawn as |
|---|---|
| `-->`, `==>` | With an arrowhead |
| `---` | Without an arrowhead |
| `<-->` | Arrowheads at both ends |
| `-.->`, `-.-` | Dashed |
| `-->\|text\|`, `-- text -->`, `-. text .->` | With a label |

`A --> B --> C` makes a chain. `A & B --> C & D` connects every pair. Everything between `subgraph name [title]`, `subgraph name["title"]`, `subgraph "title"` or `subgraph several words` and `end` is a section, nested up to 2 levels. A node mentioned inside a subgraph belongs to it. An arrow to a subgraph's name connects to that section.

`style`, `classDef`, `class`, `linkStyle` and `click` are ignored and listed in `warnings`. A surrounding ```mermaid fence or leading `---` frontmatter is removed. A subgraph cannot be empty. A node belongs to only one subgraph: mentioning it in a second one does not move it, and if that leaves the second one empty, the call fails. The trapezoid `[\text\]` is not supported. Sequence diagrams, class diagrams and Gantt charts are not flowcharts and are not supported.

## Arrow routes

An arrow stores only its two ends; the page draws the route. The default right-angled arrow goes around blocks in between, spreads several lines leaving the same side, and draws a small bridge where two lines cross. Use `bends` in `board_write` only to fix a route (see `elements.md`).

## Errors

| Code | Meaning | What to do |
|---|---|---|
| `MERMAID_UNSUPPORTED` | Not a flowchart, for example a sequence diagram | Rewrite it as a `flowchart` or use `blocks` |
| `MERMAID_SYNTAX_ERROR` | A line could not be read; `line` is its number and `detail` the reason | Fix that line using the syntax above |
| `INVALID_DRAW` | A bad argument: more than one or none of `modules`, `mermaid` and `blocks`; a duplicate `key` or one that looks like an ID; an arrow to a `key` that does not exist; `at` without coordinates; `target` not a section; a bad `codeRef`. `detail` names the `key` or node | Fix what `detail` says |
| `NOT_FOUND` | `target` or an element an arrow connects to is not on the board | Read the board and check the ID |
| `NO_SPACE` | It does not fit: the section for `inside` is too small (`needed` and `available` give the sizes), or there is no free spot on the board | Use `near` or `auto`, enlarge the section, or split the drawing |
| `LIMIT_EXCEEDED` | More than 150 elements, or the board would exceed 800 | Draw it in several calls |
