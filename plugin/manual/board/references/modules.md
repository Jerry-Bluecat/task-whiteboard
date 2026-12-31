# Drawing with modules: one wide sheet, clear from afar and detailed up close

Everything goes on **one wide sheet**: a one-sentence conclusion on top, 2–4 sections from left to right, and, if needed, a full-width flow along the bottom. The user first sees the whole sheet, then clicks a section to zoom in.

**Do not draw a long page to scroll down.** A board should show at a glance what the parts are, what comes first and where to look now.

You decide content, sections and order. The plugin sets position, size and color.

## Four questions before you write

1. What should the user know at the end? Put it in one sentence: that is the summary (`hero`) on top.
2. **Why these sections?** Each answers one question, and reading left to right follows your argument, for example "What happened → Why → What to do".
3. What proves each section? One module per piece of evidence, 1–4 per section.
4. Does the user need to decide something? If so, add a `decide` module. If the decision belongs to one step of a flow, mark that step with the flowchart's `asks`.

If the board has a `board_progress` area, it is placed to the left of the sheet and already holds the conclusion and pending decision. Update that area and do not add `hero` or `decide`.

Leave out anything that answers none of these four questions. Keep it in a project document and link to it.

## Sections

`sheet` defines the sections. Each module names its section with `zone`:

| Field | How to use it |
|---|---|
| `sheet.zones` | 1–4 of `{ key, title (14), tone? }`, in left-to-right order |
| `sheet.zones[].tone` | Omit for normal. `focus` marks the section to look at most, such as "What to do"; at most one. `case` is for examples |
| `sheet.arrows` | `true` when sections follow in time or cause. The plugin numbers them 1, 2, 3 and draws arrows. Omit for parallel sections |
| A module's `zone` | A section `key`. Omit for `hero` and `decide`, which always go on top |
| A module's `wide` | `true` places it across the full width at the bottom. Only for `flow`, `timeline` (up to 10 items) and `steps`. With `zone`, it takes that section's background |

- A section title says what the section answers, short enough to read from afar: "Why it broke", not "Analysis".
- Sections look best at similar heights. If one is much taller, move a module or split the section.
- Common patterns: a review, "What happened → Why → What to do" plus examples; a proposal, "The problem → The change → The cost"; several parallel subjects, one section each without arrows.
- If one process runs through everything, put it at the bottom with `wide: true` and mark the user's decisions with `asks`.
- With 3 modules or fewer you may omit `sheet`; the plugin arranges columns. With more, use sections, or it looks like a pile of cards from afar.

## Idea trail

A long task changes its mind many times. You record ideas in `thread`. The plugin puts each dropped idea **under the module it belonged to**, crossed out with the reason, and keeps the old content, which the user can open. When a new module grows out of an old one, the plugin draws a line between them.

```json
board_draw { "thread": [
    { "key": "angle", "name": "What to lead with" },
    { "key": "cheap", "name": "Lowest price in town", "after": "angle", "state": "dropped", "why": "A rival cut theirs to 8", "covers": [ "pitch" ] },
    { "key": "night", "name": "Keeps you up to study", "after": "angle", "covers": [ "pitch" ] } ],
  "modules": [ { "key": "pitch", "kind": "table", "title": "Nobody sells this after eight", "cols": [ "Who", "When" ], "rows": [ [ "Exam students", "Evening break" ] ] } ] }
```

| Field | How to use it |
|---|---|
| `key` | Stable name for the idea; send it again to update it |
| `name` | Short name, up to 16 full-width or about 28 Latin characters. Write the idea, not "Version 2" |
| `after` | The idea it grew out of. Omit it to open a new question; then `name` is the question. It cannot be changed later |
| `state` | `on` (default) being pursued, `dropped` given up, `ask` waiting for the user. `done` marks a question as settled, for entries without `after` only; the dropped ideas stay under the module you kept |
| `why` | One line, up to 20 full-width or about 36 Latin characters. Required for `dropped`: the real reason, in the user's words if they gave it. If you do not know, ask or write "reason not given"; do not invent one |
| `covers` | Keys of the modules that show this idea. When it is dropped or its module goes to another idea, the plugin keeps what those modules said. A dropped idea is shown under that module, so an option that never had a module of its own should name the module of the option you kept |

**Say what kind of change it is.** When a call takes away most of a module's old text, or removes a module, do one of these. Otherwise nothing is written and you get `IDEA_CHANGE_UNDECLARED`:

- **The idea changed:** record the old idea as `dropped` with its reason in `thread`, and the new one with `after`. The old entry needs `covers` naming that module, unless it already has it.
- **Same idea, updated, corrected or shortened:** put `"same": true` on the module. To tidy up a module, use `remove: [ { "key": "x", "same": true } ]`. Do not use it to get past the check: the user would look for the old idea and not find it.

Small edits, new numbers and added items need nothing.

- Record an idea when it appears, not only when it dies. When the user picks an option in a `decide` module, record the choice as `on` and each rejected option as `dropped` with the reason before you put the next question there.
- Before proposing something, look at the dropped ideas (`board_open` and `op: "handoff"` list the latest). Do not bring one back as new. If the user wants it again, set the same `key` to `on`.
- A question may have several ideas at once. At most 4 open questions and 8 ideas being pursued. When a question is settled, set it to `done`.
- Up to 12 entries per call; `thread` can be sent alone. Do not draw your own history of ideas in a table or timeline.

### Split a new module out of an old one

When part of an old idea lives on as something new, give the new thing its own module and say where it came from with `from`. Do not overwrite the old module with it, and do not leave the two unconnected.

```json
board_draw { "thread": [ { "key": "night", "state": "dropped", "why": "The school closes at eight" } ],
  "modules": [ { "key": "guard", "kind": "table", "title": "The guard keeps one cup warm", "cols": [ "Step", "What happens" ], "rows": [ [ "Opening", "He knocks on every door" ] ], "from": { "key": "pitch", "text": "Evening break" } } ],
  "remove": [ "pitch" ] }
```

- `from.key` is the module it came from. `from.text` is the line it grew out of, **copied exactly** from that module as it is now or from an earlier version you dropped, up to 20 full-width or about 36 Latin characters. Copy it as it reads on the board, one line, numbers unchanged. Leave `text` out if it came from the whole module. A quote the plugin cannot find is refused; do not make one up.
- Under the old module, the line you used is marked in blue and linked to the new module; the lines you did not use are crossed out.
- Several modules can come from one. Put sources in a section on the left and what grew out of them in the sections to its right, so the lines are short.
- If the old module itself should go, `remove` it in the same call. While something split from it is still on the board, it stays as a small grey card so the line has a start. If the user had dragged it off the sheet, it is simply deleted.
- To add the source later, pass only `{ "key": "guard", "from": { … } }`; `"from": {}` removes it, and also a line the plugin drew by itself. Only modules inside a section can have `from`; `hero`, `decide` and `wide` ones cannot. If you leave `from` out and the new idea's `after` still has a module on the board, the plugin links the two by itself.
- If the user locked a block and there is no room for the grey strip or the "From" label, the plugin leaves them out and still writes your content.
- A module that only gets better is not a split. Update it under the same `key`.

## Requirements

The user asks for many things in a long conversation, and changes some. You keep every one in `needs`, and you **digest** them in `summary`. **The board shows only the digest:** one paragraph, a better way if you see one, and a question if only the user can settle something. The single entries, their earlier wording and, in the conversation where they said it, the user's own words are behind a click.

```json
board_draw { "needs": [
    { "key": "cups", "text": "Make 120 cups a day, 140 on Fridays", "from": [ "m5", "m8" ] },
    { "key": "nodeck", "text": "One page, no slides", "from": [ "m6" ], "state": "rule" },
    { "key": "team", "text": "Sell group orders to offices", "from": [ "m6" ], "state": "dropped", "why": "User: minimum order too large" },
    { "key": "sites", "state": "done", "why": "Both schools signed; stall opens Jan 6" } ],
  "notNeeds": [ "m3" ],
  "summary": {
    "text": "Open one stall at each of the two schools and make 120 cups a day, 140 on Fridays. Write it up on one page.",
    "better": "Run one school for a week first; if it sells, open the second with half the stock at risk.",
    "ask": "Who restocks on Fridays, when the extra 20 cups run out?",
    "groups": [ { "name": "Stalls", "how": "Two schools, 120 cups a day, 140 on Fridays", "view": "Sites are settled; restocking is not", "ask": true, "needs": [ "sites", "cups" ] } ] } }
```

| `needs` field | How to use it |
|---|---|
| `key` | Stable name; send it again to update that entry |
| `text` | One sentence someone can check when the work is done, up to 60 full-width or about 108 Latin characters. Keep the user's numbers, names and limits |
| `state` | `open` (default), `rule`, `done`, or `dropped`. `rule` is for what always holds: which tool to use, who reviews, what never to do. It is never counted as unfinished |
| `why` | One line, up to 40 full-width or about 72 Latin characters. Required for `done`: what shows it, not "finished". Required for `dropped`: the user's reason |
| `from` | IDs of what the user said, such as `["m12"]`. When `text` changes, pass `from`, or `why` if nobody asked for the change |

| `summary` field | How to use it |
|---|---|
| `text` | Required, up to 130 full-width or about 234 Latin characters. What the user wants as a whole, in the order it should happen. Merge entries and rephrase; a list of entries strung together is not a digest |
| `better` | Your assessment, up to 70 full-width or about 126 Latin characters: a better way, or the request improved. Say what changes and why. Omit it if you have nothing real to add |
| `ask` | Up to 50 full-width or about 90 Latin characters. Two requirements that conflict, or a gap only the user can fill. Omit it otherwise |
| `groups` | 1–8 of `{ name (12), how (70), view? (50), ask?, needs }`, full-width widths. `how` says how these entries combine, `view` what you think: what comes first, what overlaps, what conflicts. Leave out rules; they get their own line |

- **Do not say twice what the board already says.** If the user asked for one drawing or one small change, record it in `needs` and leave out `summary`; the drawing is the answer. Write a digest once three or more requirements are open, or when you have a better way or a question that is nowhere else on the board. When everything is closed, the plugin folds the digest into one line and keeps only `ask`.
- **For each thing the user says, ask:** What is it: something to deliver, a rule, a change to an earlier entry, or neither? How does it fit with what is already there: same thing, narrower, in conflict? Is there a better way? Then update `needs`, and `summary` with it in the same call. A new `summary` replaces the old one, so send it whole.
- **Sort everything in `words`.** One message with three requirements becomes three entries with the same `from`. Questions, "how is it going", "not yet" and one-off requests you have already finished go in `notNeeds`. If unsure, treat it as a requirement.
- **A change is not a new entry.** Send the same `key` with the new `text`. If the user asked for something and changed it within the same batch, send two entries with the same `key` in that order, so the earlier wording is kept.
- **Close entries as soon as they are finished.** If the board shows something as done while its entry is still open, mark it `done` now with what shows it.
- Entries marked `"who": "task"` came from another task, not from the user directly. Sort them the same way.
- Up to 40 entries per call and 200 on a board. When the list is full, the plugin puts away the entries closed longest ago; numbers do not change. If all 200 are open or rules, close what is finished, or mark duplicates `dropped` with `why` "merged into #6". `needs`, `notNeeds` and `summary` can be sent alone, and you can sort a long backlog in several calls; write `summary` in the last one. Entries cannot be removed; use `dropped`.
- **Before you say "done", read the whole list** with `board_read { "op": "needs" }` and check each entry against the actual result. Mark it `done` with what shows it, and tell the user which entries are still open.
- If you revert a write that recorded requirements, those messages come back in `words`. Sort them again.
- If the user locked the sheet or the list, sorting can fail with `ELEMENT_LOCKED`. Your other writes then go through and `wordsStuck` counts what is still unsorted. Ask the user to unlock it, then sort.
- Codex and Antigravity do not give the plugin the conversation, so nothing is handed to you there. Record requirements yourself, without `from`.
- Other tasks and companions that share a project board see your `text` and `summary`, not the user's own words. Those words stay on this computer and are not written to `docs/board.md`. What you write is, so leave out anything private.

## Several deliverables: show the order

When the user wants two or more finished things, or adds one midway, keep the order in **one** `table` and update it under the same `key`. Edits inside a single deliverable do not need it.

```json
board_draw { "modules": [ { "key": "order", "kind": "table", "title": "Refund rules now; the sign-up page waits for them",
  "cols": [ "Order", "Deliverable", "Depends on", "Why here", "Status" ],
  "rows": [ [ "1", "Session list", "Nothing", "Everything else uses it", "Done" ],
            [ "2", "Refund rules", "Nothing", "The page and the notice both quote them", "Now" ],
            [ "3", "Sign-up page", "Refund rules", "The notice needs its link", "Half done" ],
            [ "4", "Notice to parents", "2 and 3", "Goes out by Friday", "Not started" ] ], "focus": "2" } ] }
```

- Rank by who uses the result and when, not by the order the user named them. What others need comes first. A deadline moves the work it depends on forward too.
- Fill in "Depends on" and "Why here" in **every** row, including older rows that lack them. Write "Nothing" when there is no dependency.
- **A new deliverable is not added at the end.** Rank it together with everything unfinished. Finished rows stay; if the change affects one, reopen it and say what has to be redone.
- Do not draw the same order again as a flow, steps or a second table.
- When a row is finished, set its status and mark its entry in `needs` as `done` in the same call.

## Choosing a module

| You want to show | Use | Not for |
|---|---|---|
| One conclusion and up to 3 key numbers | `hero` | A second one |
| A decision someone must make, even if the reader is not the one deciding (say who is) | `decide` | Notices and reminders |
| Progress or a procedure (3–6 steps) | `steps` | More than 6 steps; use a timeline |
| A history in which each entry has a date | `timeline` | Lists with no order |
| One question split into branches | `mindmap` | More than three levels or 4 items per branch; start another |
| Options or items compared point by point | `table` | A single column; write short sentences |
| A conclusion backed by numbers | `chart` | One or two numbers; put them in the summary |
| A real screenshot or original picture | `image` | Decoration, or an image with no explanation |
| A process with branches or loops | `flow` | A straight sequence; use steps |

## Writing each module

- **Titles state a conclusion, not a category.** Write "We restarted four times", not "Timeline". A number in the title must appear in the module.
- One line per item. If it does not fit, split it or move it to a document.
- Give numbers in full: how many, what unit, over what period, from where. Say next to the number whether it is a target, an estimate or a result (such as "Target: organizers get the list") so nobody takes it for a result. Mark anything unchecked as "not verified".
- If you have no real content for a module, leave it out.

## What to pass for each module

One call takes 1–20 modules. A board holds up to 40:

```json
board_draw { "sheet": { "arrows": true, "zones": [ { "key": "what", "title": "What happened" }, { "key": "next", "title": "What to do", "tone": "focus" } ] },
  "modules": [
  { "key": "top", "kind": "hero", "kicker": "Venue search", "date": "Dec 22", "title": "Four restarts before we set the rules",
    "sub": "The rework came from unclear rules", "stats": [ { "value": "1,329", "label": "venues found" }, { "value": "3", "label": "good enough to use", "mark": "focus" } ] },
  { "key": "ask", "kind": "decide", "title": "What should we fix first next time?", "text": "There is only time for one of them.",
    "options": [ { "name": "Write the rules", "text": "One day; prevents most rework", "recommend": true }, { "name": "Build the tool", "text": "Three days" } ] },
  { "key": "how", "kind": "timeline", "zone": "what", "title": "The first four tries were thrown away",
    "items": [ { "at": "Nov 2", "name": "First try", "text": "Searched by size only; too few were suitable", "tag": "Dropped", "mark": "bad" }, { "at": "Dec 1", "text": "Ran the full search with agreed rules", "tag": "Kept", "mark": "ok" } ] },
  { "key": "plan", "kind": "table", "zone": "next", "title": "Rules first, then the tool", "cols": [ "Order", "What to fix", "Days" ], "rows": [ [ "First", "Rules", 1 ], [ "Second", "Tool", 3 ] ], "focus": "First" },
  { "key": "way", "kind": "flow", "zone": "next", "wide": true, "title": "How every round should run", "asks": { "A": "what counts" },
    "mermaid": "flowchart TD\nA[Write the rules] --> B[Try a small batch]\nB --> C{Enough good ones?}\nC -->|yes| D[Run the full search]\nC -->|no| A" } ] }
// Later: change only the timeline, add a table after it, and move plan to what (key and zone alone just move it)
board_draw { "modules": [ { "key": "how", "kind": "timeline", "title": "…", "items": [ … ] },
                          { "key": "compare", "kind": "table", "after": "how", "title": "…", "cols": [ … ], "rows": [ … ] },
                          { "key": "plan", "zone": "what" } ] }
```

Every module has `key`, `kind` and `title` (up to 48) and may have `zone`, `after` and `codeRef` (a code location such as `src/a.js:12`). All except `decide` accept `kicker` (small text above the title, 12; 24 for `hero`) and `note` (gray text at the bottom, 160). All except `hero` and `decide` accept `sub` (gray text under the title, 80). Numbers in parentheses are maximum character counts. Everything is plain single-line text; line breaks, `**` and links are not interpreted.

| `kind` | Also pass |
|---|---|
| `hero` | `sub?` (48, second line), `date?` (24), `stats?` 1–3 of `{ value (14), label (24), mark?: "focus" }` |
| `decide` | `text?` (160), `options?` 2–4 of `{ name (24), text? (60), recommend? }`, at most one recommended |
| `steps` | `items` 3–6 of `{ name (12), text? (40), mark? }`; `ok` done, `focus` in progress, `bad` went wrong, omit for not started |
| `timeline` | `items` 1–20 of `{ at (10), name? (16), text (80), tag? (10), mark? }` |
| `mindmap` | `root` (20), `branches` 2–6 of `{ name (16), text? (30), items? 1–4 of { name (24), text? (50) } }` |
| `table` | `cols` 2–6 column names (16), `rows` 1–20 rows with as many cells as columns; a cell is text (80), a number or `null`; `focus?` is the column name, or the first cell of the row, to highlight |
| `image` | `src` (an `asset:` address from `board_import_image`, or an https image), `alt` (200, required); for https images also the original pixel `width` and `height` |
| `flow` | `mermaid` (syntax in `draw.md`): 2–14 nodes, up to 20 lines, no `subgraph`. Runs top to bottom in a section, left to right with `wide: true`. `asks?`: `{ node name: "what to decide" (16) }` turns those steps amber and labels them as your user's decision. Split larger flows in two |
| `chart` | `chart` (one type), `source` (120, required), `unit?` (8), plus the data below |

| `chart` | Data (numbers without quotes or units) |
|---|---|
| `bar` | `items` 2–12 of `{ name (20), value, mark? }`; sorted from largest to smallest; `null` for a missing number |
| `pair` | `series` two names (12), `items` 1–8 of `{ name (20), values: [first, second] }`; `null` for a missing number |
| `share` | `items` 2–5 of `{ name (20), value, mark? }`; the plugin calculates percentages. Every part needs a number; if one is missing, use `bar` |
| `line` | `labels` 3–24 (10), `series` 1–3 of `{ name (12), values }` (as many as `labels`), `points?` 1–2 of `{ at: one of the labels, text (24) }`; `null` breaks the line; each line needs at least two numbers |
| `funnel` | `items` 2–6 of `{ name (20), value }`; no step may be larger than the one before. Every step needs a number; if one is missing, use `bar` |
| `scatter` | `xLabel`, `yLabel` (20), `items` 3–60 of `{ x, y, name? (16), mark? }`; both `x` and `y` are required, so leave out incomplete points |

The result has `ids` (key → element ID, used in comments), `order` (reading order), `sheet` (its size and the keys in each section), `moved` (how many modules shifted) and `warnings` (things to fix; fix them). `dryRun: true` checks and previews without writing. A mistake returns `INVALID_DRAW` with `field` naming the module and item (such as `modules[1].items[0].text`) and `expected`. Nothing from the call is written.

## Color

You do not choose colors. You mark items and the plugin colors them: `focus` for the main point or work in progress (blue), `bad` for something that went wrong or failed (red), `ok` for something achieved (green). Decisions are amber automatically. Do not use marks to tell categories apart; name the category in words. Mark no more than a third of the items in a module. Marking everything marks nothing.

Steps are the exception. When they show progress, mark every step's state: `ok` for done, `focus` for in progress. An unmarked step looks not started. Leave all of them unmarked only when the steps describe a procedure, not progress.

## Choosing a chart

Say what the conclusion compares, then choose:

| Comparing | Chart |
|---|---|
| Which is larger, or the ranking | Bar, largest first; highlight only the one you are talking about |
| Two groups side by side (manual and automatic, before and after) | Paired bar |
| Shares of a whole | Share; with more than 5 parts, merge the small ones |
| Change over time | Line, with the turning point marked |
| A number shrinking step by step | Funnel, showing how many remain and what share of the previous step; every step must count the same group |
| Whether two things are related | Scatter; do not claim cause and effect in the title |

Label only the numbers you discuss. Never write a missing number as 0: bar, paired bar and line take `null` (shown as "—" or a gap); share, funnel and scatter do not accept missing numbers. `source` is required and should give the origin, period and how it was counted.

These rules are enough for everyday boards. For a formal chart for a client or executive, or when none of these types fits, make the chart with a dedicated tool and place it as an image.

## Changing and adding

- Give every module a stable name (`key`, such as `why-rework`; up to 40 letters, digits, underscores and hyphens; not an ID like `e12`, and not `__proto__`). To change a module, send all of its content and nothing else. Unchanged content is not written.
- Add: use `zone` to put it last in a section, or `after` to put it after another module in the same section. Give one of them. The sheet rearranges itself.
- Move only: `{ "key": "plan", "zone": "next" }` or `{ "key": "plan", "after": "how" }`, without the content.
- Change sections: pass all sections in `sheet`; you can rename, reorder, add or remove them. If a removed section still holds modules, say where they go in the same call.
- Delete: `remove: ["key"]` with a `thread` entry that covers it, or `remove: [ { "key": "x", "same": true } ]` when only tidying up; the gap closes. It can be sent together with `modules`.
- When the user drags a module, they change its order or section, and the plugin follows. If they drag it off the sheet, it stays there. You may change its content only; do not bring it back unless they ask. Locked modules cannot be changed and do not move. If the whole sheet is locked, ask the user to unlock it before any change that would resize it.
- A board drawn earlier as a long column becomes a wide sheet the next time you draw with `modules`. Content and IDs stay. Define sections in the same call.
- `board_write` cannot change a module's content or position, or replace it with another element. It can only lock it; delete with `remove`. A module locked by the user cannot be changed through any tool. If your change would move it, the whole call is refused and the reply names the module; ask the user to unlock it or change your approach.
- When content is out of date, update it in place with the same `key`. If the idea behind it changed, record the old one in `thread` in the same call. Do not draw a new version beside it; the user can page through earlier versions of every module. Something new that grew out of it is a new module with `from`.

## Check your work

1. **From afar:** do the conclusion and section titles alone, left to right, tell the story?
2. **Up close:** do the module titles in each section prove that section's title?
3. Is the sheet wide, with sections of similar height? If the reply warns that it is tall or uneven, move a module, add a section or shorten.
4. Can the user immediately see what they must decide, on top or on a step in the flow?
5. Did an idea change? The old one is under its module with the reason, and what grew out of it has `from`.
6. Would anything not be missed? Delete it.
7. Read back `viewContext.issues` and fix what it lists. If the page is closed, nothing can be measured; tell the user you have not seen it rendered.
