# Element formats

Each element is a document at `elements/<id>`. Its fields are listed below, without the ID. A write with a misspelled or unknown field is refused as a whole.

## A full example with coordinates

Draw "Draft → Review" in an empty area as two blocks and an arrow, then change the second block's text. The highest ID on the board is e40.

```json
// 1. Read the board
board_read  { "op": "list" }
// 2. Write elements (at most 50 per call). More calls follow, so pass more
board_write { "more": true, "writes": [
  { "op": "set", "collection": "elements", "doc_id": "e41",
    "data": { "type": "shape", "kind": "rounded", "color": "white", "x": 2000, "y": 40, "w": 200, "h": 100, "text": "Draft" } },
  { "op": "set", "collection": "elements", "doc_id": "e42",
    "data": { "type": "shape", "kind": "rounded", "color": "white", "x": 2400, "y": 40, "w": 200, "h": 100, "text": "Review" } },
  { "op": "set", "collection": "elements", "doc_id": "e43",
    "data": { "type": "arrow", "from": "e41", "to": "e42", "fromSide": "right", "toSide": "left" } } ] }
// 3. Change an element: only the changed fields, with the version you read or the last call returned. Last call, so no more; the plugin removes the frame
board_write { "writes": [ { "op": "update", "collection": "elements", "doc_id": "e42",
                            "data": { "text": "Peer review" }, "if_version": 1 } ] }
// Deleting also needs the version: { "op": "delete", "collection": "elements", "doc_id": "e43", "if_version": 1 }
```

`versions` in each `board_write` result has the new version of every document written. Use it for the next change.

## Common fields

Every element accepts these two:

| Field | Value | Notes |
|---|---|---|
| `locked` | `true` | The user cannot drag or change it. Do not add it casually |
| `groups` | `["g1", …]` | Group IDs. Blocks in a group are selected and moved together |

Stacking order is in `order` in the `board/meta` document, with IDs from back to front.

## Color

- Fill colors, for `color` of shapes and sections: `yellow`, `peach`, `pink`, `green`, `blue`, `purple`, `white`, or any `#rrggbb`. A shape without one is green.
- Line colors, for text, arrows, freehand lines and a shape's `stroke`: `ink`, `terracotta`, `blue`, `green`, `purple`, or any `#rrggbb`.
- Do not mix the two: text and arrows cannot use fill colors such as `yellow`, and a shape's fill cannot be `ink`. Table `fills` and `heat` use fill colors.
- Use no more than four kinds of marking on a board, and save the accent color for the one thing that matters most.
- If the board already has more than four fill colors (the page reports `colors` in `viewContext.issues`), draw new things only in colors already there. Ask the user whether to reduce the old ones.

## Text formatting

`text` in shapes, notes, text elements and table cells is plain text, up to 4,000 characters, with `\n` for a line break. Only these forms are recognized: `**bold**`, `*italic*`, `***bold italic***`, `` `code` ``, `[text](https://…)` (also `http://`), `~~strikethrough~~` and `<u>underline</u>`. The only nesting allowed is bold or italic around strikethrough or underline, as in `**~~text~~**` and `*<u>text</u>*`. A line starting with "- " or "1. " is a list item; add two spaces per level of indent. Headings and HTML are shown as typed.

## `shape`

A block. A note is a yellow `rounded` shape.

| Field | Value | Notes |
|---|---|---|
| `x` `y` | Number | Top left corner. Finite numbers are required for a new shape or a move. Text of old blocks without coordinates can still be changed; the outline lists them in `omitted.missingCoords` |
| `w` `h` | Number | Width and height. Leave room for the text; allow a little over half the font size per letter |
| `kind` | `rect` `rounded` `ellipse` `diamond` `pill` `hexagon` `parallelogram` `database` `queue` `document` `cloud` `person` | Shape. All except rect, rounded and pill hold less text, so make them larger |
| `color` | See "Color" | Fill |
| `stroke` | See "Color" | Border |
| `hollow` | `true` | Border only, no fill (also set `stroke`) |
| `size` | `small` 14 · `body` 16 · `large` 28 · `title` 48 · `huge` 96 | Font size; 15 px if omitted |
| `textAlign` | `left` `center` `right` | Centered by default; use left for more than one sentence |
| `text` | Text | See "Text formatting" |
| `codeRef` | `relative/path`, `relative/path:line`, `relative/path:start-end` | See "Code locations" |

```json
{ "type": "shape", "kind": "rounded", "x": 0, "y": 260, "w": 220, "h": 120, "color": "blue", "size": "body", "text": "**Conclusion**\nWhy it holds" }
```

## `text`

Text without a box.

| Field | Value | Notes |
|---|---|---|
| `x` `y` | Number | Top left corner |
| `text` | Text | See "Text formatting" |
| `size` | `small` `body` `large` `title` `huge` | As for shapes; body if omitted |
| `wrap` | Number | Width at which lines wrap, usually 360 to 560. Without it the text stays on one line |
| `textAlign` | `left` `center` `right` | Left by default |
| `color` | See "Color" (line colors) | Text color; ink by default |
| `codeRef` | `relative/path`, `relative/path:line`, `relative/path:start-end` | See "Code locations" |

## `container`

A section: a frame with a title. Write the section first, then its contents. The title sits 28 above the frame, so leave at least 52 between a heading above and the frame. Keep the contents at least 24 from the edges.

| Field | Value | Notes |
|---|---|---|
| `x` `y` `w` `h` | Number | Position and size |
| `text` | Text | Title, one line; cut off if wider than the frame |
| `color` | See "Color" | Background |
| `codeRef` | `relative/path`, `relative/path:line`, `relative/path:start-end` | See "Code locations" |

## `arrow`

An arrow has no `x` or `y`; its ends set its position.

| Field | Value | Notes |
|---|---|---|
| `from` `to` | Element ID, or coordinates `[x, y]` | The two ends. Coordinates make a free end. Do not connect to a freehand line or another arrow |
| `fromSide` `toSide` | `top` `right` `bottom` `left` | Which side to attach to. Omit both if you use `bends` |
| `head` | `end` `both` `none` | Arrowheads; end if omitted |
| `heads` | `[start, end]`, each `none` `arrow` `circle` | Sets each end separately; `head` is then ignored |
| `dash` | `true` | Dashed: a guess or an undecided relation |
| `label` | Text | One line on the arrow, no formatting |
| `color` | See "Color" (line colors) | Ink by default |
| `bow` | Omitted, `0`, or a number | Route: omitted is right-angled, `0` is straight, any other number is a curve (-0.22 is common) |
| `bends` | Such as `["v", 65, -160, -75]` | Fixed route; `bow` is then ignored. The first item, `"v"` or `"h"`, says whether it leaves the start vertically or horizontally. Each number places one middle leg (the first half measured from the center of the start, the second half from the center of the end). Up to 12 |
| `codeRef` | `relative/path`, `relative/path:line`, `relative/path:start-end` | See "Code locations" |

The page routes default right-angled arrows (no `bow`, no `bends`): around blocks in between, spread apart on a shared side, with a small bridge where two cross. `fromSide`/`toSide` fix the side they leave or enter. Use `bends` only to fix a route. Arrows with `bow` or `bends` are drawn as written and go around nothing.

## Code locations: `codeRef`

Shapes, text, sections, tables and arrows can carry one code location. It is returned when you read the board, written at the end of the line in `docs/board.md`, and shown as a small badge that the user can click to copy or to have you open.

- Format: a relative path in the project, optionally with lines: `plugin/main.js`, `plugin/main.js:948`, `plugin/main.js:948-1012`. The path may not contain a colon, `..` or a backslash, or start with `/`. Lines start at 1, and the end may not be before the start. Up to 280 characters. Spaces and non-English names are fine.
- The path is relative to **the current task's folder**, so that viewing it or asking the agent to open it works. If the code is outside that folder (for example because the task was opened one level up), leave out `codeRef` and put the full path in the block's text.
- One location per block. For several, split the block or list them in the text.
- When the user says "the code for this block", read its `codeRef` and open those lines.

## `table`

Compare things point by point in a table, not with a pile of shapes. The first row is the header, in bold.

| Field | Value | Notes |
|---|---|---|
| `x` `y` | Number | Top left corner. A table has no w or h; its width is the sum of the column `w` values |
| `cols` | `{"c1": {"at": 1, "w": 160}, …}` | Columns: `at` is the position, `w` the width (at least 10 per character of the longest word, plus 26) |
| `rows` | `{"r1": {"at": 1, "c1": "text", …}, …}` | Rows: `at` is the position; every other key is a column ID with the cell's text |
| `fills` | `{"r2": {"c2": "green"}}` | Cell backgrounds, by row then column. Named colors are drawn light, `#rrggbb` as written, `""` clears |
| `heat` | `{"cols": {"c3": "blue"}}` or `{"rows": {…}}` | Heat map: shades by value. By column or by row, not both; needs at least two numbers |
| `head` | `false` | Hides the header |
| `size` | `small` `body` `large` `title` `huge` | As for shapes |
| `textAlign` | `left` `center` `right` | As for shapes |
| `codeRef` | `relative/path`, `relative/path:line`, `relative/path:start-end` | See "Code locations" |

At most 60 rows and 12 columns.

## `link`

A link card, always 320×56. Place it next to what it relates to, without covering other blocks. Do not stack cards.

| Field | Value | Notes |
|---|---|---|
| `x` `y` | Number | Top left corner |
| `href` | `https://…`, `http://…` or `cindy://session/<task ID>`; any other protocol refuses the whole batch | Where it opens |
| `title` | Text | Title on the card |
| `kind` | `slides` `motion` `doc` `design` `dashboard` `whiteboard` `task` | Category, which sets the icon. `task` is a Cindy task card that opens that task |

## `stroke`

A freehand line; one element per line.

| Field | Value | Notes |
|---|---|---|
| `x` `y` | Number | Starting point |
| `points` | `[x0, y0, x1, y1, …]` | Points relative to (x, y), up to 4,000. Three or more are smoothed; repeat a point for a sharp corner |
| `color` | See "Color" (line colors) | Color |
| `width` | 1–40 | Thickness |
| `brush` | `pen` `crayon` `highlighter` `marker` `brush` | Pen, crayon, transparent highlighter, marker or brush; `pen` if omitted |
| `widths` | String, one character per point (0–9, a–z) | Pressure: a thickness factor for each point, as long as the number of points. Only hand-drawn lines have it; agents normally do not write it |

Freehand lines are the user's own marks. Agents rarely need them; draw with shapes and arrows.

## `image`

An image.

| Field | Value | Notes |
|---|---|---|
| `x` `y` `w` `h` | Number | Position and size |
| `src` | `asset:<64-character ID>.<png\|jpg\|webp\|gif>` (from `board_import_image`), `data:image/(png\|jpeg\|webp\|gif);base64,…` (up to 100 KB; the stated format must match the image) or `https://…` | Source |
| `crop` | `{ zoom: ≥1, x: 0–1, y: 0–1 }` | Crop without changing the original: `x` `y` are the center shown (0.5 is the middle), `zoom` the enlargement. Not cropped if omitted |
| `alt` | Up to 500 characters | What the image shows. Always write it when you place one; the user can find it with ⌘F |
| `href` | `https://…` or `cindy://…` | Opens from the link badge in the corner |

To place a project image, call `board_import_image` with its path in the task folder, then write an `image` with the returned `src`, `width` and `height`. To look at an image on the board, use `board_read_image`; see "Viewing and placing images" in `references/files.md`.

## `file`

A project file card with a title and the first lines or a thumbnail. Normally use `board_file_card`, which reads the file and creates the preview. To show your own one-line summary, write `preview` yourself and place the card with `board_write`.

| Field | Value | Notes |
|---|---|---|
| `x` `y` `w` `h` | Number | Position and size; 320×180 by default for text files, 320×220 for images |
| `path` | Path relative to the task folder | Spaces and non-English names are fine; no `..` and no segment starting with `.` |
| `title` | Up to 120 characters | If omitted, the first Markdown heading or the file name |
| `kind` | `markdown` `code` `image` `doc` `other` | File type; sets the icon and preview style |
| `preview` | Up to 1,000 characters | The beginning of a text file |
| `thumb` | `asset:…` | Thumbnail of an image file |

## `sticker`

A sticker placed by the user. **Agents neither place nor move stickers.** Move the block it sits on, and it follows.

| Field | Value | Notes |
|---|---|---|
| `x` `y` `w` `h` | Number | Position and size |
| `glyph` | One emoji | The emoji sticker; image stickers have one too, as the name for screen readers |
| `art` | Name of a built-in sticker, or `custom` | `custom` is an image sticker uploaded by the user |
| `src` | `asset:…` | The picture of an image sticker |
| `face` | `true` | A voting sticker: one vote by the user |
| `on` | Element ID | The block it sits on |
| `onAt` | `[x, y]` | That block's top left corner when the sticker was placed; the page uses it to move the sticker along |

To count votes, use `votes` from `board_read`; see "Counting votes" in `references/reading.md`.

## `illustration`

A static vector illustration: a limited form of SVG for project diagrams, architecture drawings or concept pictures that people look at and comment on. Do not upload an SVG as an `image`. Find a free spot with `board_draw` and `dryRun: true`, then write with `board_write`; for changes, `update` with the `if_version` you read.

| Field | Value | Notes |
|---|---|---|
| `x` `y` | Number | Required, finite |
| `w` `h` | Number | Required, positive, up to 4096; the drawing is shown whole, in proportion |
| `alt` | Up to 500 characters | Required, not empty; used in the outline, `docs/board.md` and ⌘F search |
| `svg` | Up to 24,000 UTF-8 bytes | Required; limited SVG with a single root `<svg viewBox="minX minY width height">` |
| `style` | `plain` `blueprint` `paper` | Optional. `plain` (default, clean card), `blueprint` (grid paper), `paper` (warm drawing paper) |

Everything allowed (any other tag, attribute or outside reference refuses the whole batch with `INVALID_WRITE`):
- Tags: root `<svg>` (cannot be nested), `<g>`, `<path>`, `<rect>`, `<circle>`, `<ellipse>`, `<line>`, `<polyline>`, `<polygon>`, `<text>`, `<tspan>` (only inside `<text>`).
- Attributes: `<svg>` requires `viewBox` (width and height above 0 and up to 10000). Appearance: `fill`, `stroke`, `stroke-width` (0–64), `stroke-linecap` (`butt`/`round`/`square`), `stroke-linejoin` (`miter`/`round`/`bevel`), `stroke-dasharray`, `stroke-dashoffset`, `opacity`, `fill-opacity`, `stroke-opacity`. Geometry: `x`, `y`, `width`, `height`, `rx`, `ry`, `cx`, `cy`, `r`, `x1`, `y1`, `x2`, `y2`, `d`, `points`. Text: `dx`, `dy`, `font-size` (6–200), `font-weight` (`normal`/`bold`/`400`/`500`/`600`/`700`), `text-anchor` (`start`/`middle`/`end`), `dominant-baseline` (`auto`/`middle`/`central`/`hanging`), `letter-spacing`. `transform` allows only `translate`, `scale`, `rotate`, `skewX` and `skewY`.
- Colors: only `#rgb`/`#rrggbb`/`#rrggbbaa`, `rgb()`, `rgba()`, `none`, `transparent`, `currentColor` and common color names. Not allowed: `url()`, `var()`, `style`, event handlers, `<script>`, `<image>`, `<use>`, `<a>`, `<foreignObject>`, animation and `<!DOCTYPE>`.
- Limits: 250 nodes, 10 levels of nesting, 4,000 characters of visible text.

Full example (find a spot with `dryRun`, write, then update by version):

```json
// 1. Find a free spot (writes nothing)
board_draw { "dryRun": true, "blocks": [{ "key": "illus", "text": "", "w": 420, "h": 260 }] }
// 2. Write the illustration at the planned coordinates
board_write { "writes": [{
  "op": "set", "collection": "elements", "doc_id": "e50",
  "data": {
    "type": "illustration", "x": 120, "y": 400, "w": 420, "h": 260,
    "style": "blueprint",
    "alt": "Sync path: the page writes to the local database",
    "svg": "<svg viewBox=\"0 0 420 240\"><rect x=\"24\" y=\"76\" width=\"110\" height=\"88\" rx=\"10\" fill=\"#dbeafe\" stroke=\"#2563eb\" stroke-width=\"2\"/><text x=\"79\" y=\"124\" font-size=\"15\" font-weight=\"600\" text-anchor=\"middle\" fill=\"#1e3a8a\">Page</text><line x1=\"134\" y1=\"120\" x2=\"266\" y2=\"120\" stroke=\"#2563eb\" stroke-width=\"2.5\" stroke-dasharray=\"6 4\"/><polygon points=\"266,113 280,120 266,127\" fill=\"#2563eb\"/><rect x=\"282\" y=\"76\" width=\"114\" height=\"88\" rx=\"10\" fill=\"#eff6ff\" stroke=\"#1d4ed8\" stroke-width=\"2\"/><text x=\"339\" y=\"124\" font-size=\"15\" font-weight=\"600\" text-anchor=\"middle\" fill=\"#1e3a8a\">Local SQLite</text></svg>"
  }
}] }
// 3. Change the style or size by version
board_write { "writes": [{
  "op": "update", "collection": "elements", "doc_id": "e50",
  "data": { "style": "paper" }, "if_version": 1
}] }
```

## `wireframe`

A static screen wireframe: a limited HTML fragment that sketches a screen and its controls for people to look at and comment on. Buttons, inputs and drop-downs are only drawn; nobody can type in them or click through. Long content does not spill onto the board; if it is taller than the frame, a hint says to enlarge it. Find a free spot with `board_draw` and `dryRun: true`, write with `board_write`, and update with `if_version`.

| Field | Value | Notes |
|---|---|---|
| `x` `y` | Number | Required, finite |
| `w` `h` | Number | Required, positive, up to 4096 |
| `alt` | Up to 500 characters | Required, not empty; shown above the frame and used in the outline, `docs/board.md` and ⌘F search |
| `html` | Up to 24,000 UTF-8 bytes | Required; limited HTML fragment |
| `style` | `sketch` `clean` | Optional. `sketch` (default, hand-drawn look) or `clean` (tidy low-fidelity look) |

Everything allowed (`style`, `id`, `href`, `src`, event handlers, `<script>`, `<a>`, `<img>`, `<iframe>`, `<form>` and unknown class names refuse the whole batch with `INVALID_WRITE`):
- Structure and text: `div`, `section`, `header`, `footer`, `main`, `aside`, `nav`, `article`, `h1`, `h2`, `h3`, `p`, `span`, `strong`, `small`, `label`, `hr`, `br`, `ul`, `ol`, `li`, `table`, `thead`, `tbody`, `tr`, `th`, `td`.
- Static controls: `button` (accepts `disabled`); `input` (empty tag; `type` is `text`/`search`/`checkbox`/`radio`/`toggle`; also `placeholder`, `value`, `checked`, `disabled`); `textarea` (`placeholder`, `value`, `rows` 2–8, `disabled`); `select` (`placeholder`, `value`, `disabled`).
- Class names, only in the `class` attribute:
  - Layout: `row`, `col`, `grid`, `grid-2`, `grid-3`, `grid-4`, `split`, `between`, `center`, `end`, `wrap`, `grow`, `shrink-0`, `gap-xs`, `gap-sm`, `gap-md`, `gap-lg`, `p-xs`, `p-sm`, `p-md`, `p-lg`, `full`, `w-1/3`, `w-1/2`, `w-2/3`.
  - Areas and text: `topbar`, `toolbar`, `sidebar`, `card`, `panel`, `box`, `hero`, `placeholder`, `avatar`, `title`, `subtitle`, `muted`, `mono`, `bold`, `right`, `text-center`, `divider`.
  - Controls and states: `btn`, `primary`, `secondary`, `ghost`, `danger`, `badge`, `tag`, `pill`, `tabs`, `tab`, `nav-item`, `list-item`, `kpi`, `active`, `selected`, `disabled`, `accent`, `info`, `success`, `warn`, `error`.
- Limits: 200 nodes, 12 levels of nesting, 4,000 characters of visible text.

Full example (find a spot with `dryRun`, write, then update by version):

```json
// 1. Find a free spot (writes nothing)
board_draw { "dryRun": true, "blocks": [{ "key": "wf", "text": "", "w": 480, "h": 320 }] }
// 2. Write the wireframe
board_write { "writes": [{
  "op": "set", "collection": "elements", "doc_id": "e51",
  "data": {
    "type": "wireframe", "x": 600, "y": 400, "w": 480, "h": 320,
    "style": "sketch",
    "alt": "Sketch of an approvals page",
    "html": "<div class=\"col gap-md\"><header class=\"topbar\"><span class=\"title\">Approvals</span><div class=\"row gap-sm\"><input type=\"search\" placeholder=\"Search requests\" /><button class=\"btn primary\">New request</button></div></header><div class=\"split\"><aside class=\"sidebar\"><div class=\"nav-item active\">Waiting for me</div><div class=\"nav-item\">Done</div></aside><main class=\"col grow gap-sm\"><div class=\"card\"><div class=\"row between\"><strong>Purchase #104</strong><span class=\"badge warn\">Pending</span></div><p class=\"muted\">About $1,200; needs a manager's approval</p><div class=\"row end gap-sm\"><button class=\"btn\">Return</button><button class=\"btn primary\">Approve</button></div></div></main></div></div>"
  }
}] }
// 3. Change the style by version
board_write { "writes": [{
  "op": "update", "collection": "elements", "doc_id": "e51",
  "data": { "style": "clean" }, "if_version": 1
}] }
```

## `module`

A block written by `modules` in `board_draw`. The plugin controls its content and size; change it with `board_draw` (see `modules.md`). `board_write` can only change `locked`, `groups` and `codeRef`, or delete the whole module (the frame of the sheet cannot be deleted). Move it with `zone` or `after` in `board_draw`. When you read the board you see:

| Field | Meaning |
|---|---|
| `x` `y` | Top left corner, set by the plugin; within a section, `y` gives the order from top to bottom |
| `zone` | Its section; `null` if the user dragged it off the sheet; absent for `hero`, `decide` and full-width modules without a section |
| `w` `h` | 800 wide in a section; `hero` and full-width modules span the sheet; the plugin calculates the height from the content |
| `key` | The name you gave it, unique on the board; use the same `key` to change it |
| `kind` | `hero`, `decide`, `steps`, `timeline`, `mindmap`, `table`, `chart`, `image`, `flow`; `sheet` is the sheet itself |
| `grid` | Only on `sheet`: where the sections start and how tall they are, calculated by the plugin |
| `content` | The content, in the format of `modules.md`; `widths`, `graph`, `wide` and `fit` are calculated by the plugin, so ignore them |
| `codeRef` | Code location, such as `src/a.js:12` |

The element whose `kind` is `sheet` is the whole sheet; `content.zones` holds its sections. Change them with `sheet` in `board_draw`.
