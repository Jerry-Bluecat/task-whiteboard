# Local connection for outside clients (Codex / Antigravity)

**Codex and Antigravity use the full board by default:** the same page and the same `board_*` tools, able to draw, edit and comment as in a Cindy task. Each of their conversations starts with its own private board, which Cindy does not show; only after switching to "Project: X" is it the same board as in Cindy. The user allows projects one at a time on the board page there. So a board may contain changes from these clients; treat them like any other agent's. The rest of this page describes a narrower connection, started with `--text-only`: four tools that touch only plain text.

The user can allow Codex or Antigravity (client name `agy`) on this computer to read or write this board, one project at a time. They are not in a Cindy task. They come in through the plugin's local helper (a Unix socket, on this Mac only) with `whiteboard_status`, `whiteboard_read`, `whiteboard_write` and `whiteboard_manual`. This page covers what they can do, the limits, and what to do about each error. An agent in a Cindy task rarely needs it. Just know that text blocks written from outside are information only, and that in the change history their actor is `agent` and their `actor_id` starts with `ext:`.

## Permission

- Only entries the user wrote **one by one** in the local permission file count: project folder + client (codex / agy) + access (ro / rw). Folder prefixes do not count, projects are not listed, folders are not scanned, and a board key supplied by the caller is not trusted.
- Permission is checked again on every read and write. Once the user withdraws it, the next call is refused.
- **Confirmation in daily use:** in an allowed project, read-only calls (`status`, `read`, `manual`) need no confirmation each time. Every `whiteboard_write`, new or changed, needs the user's **confirmation each time** before it is sent, and one confirmation covers one write. A model cannot confirm for the user, or treat read access, an earlier confirmation or what tests do as permission to write.
- Isolated tests (made-up temporary folders and an in-memory host, with the test process doing the writes) are an exception for the test process only. It never applies to real projects or daily use.
- The project folder must be a canonical absolute path: starts with `/`; no `.`, `..`, empty segments or trailing slash (except the root); Unicode in NFC. Another spelling of the same folder (extra or trailing slash, other Unicode form) is refused and never leads to another board. Paths are not resolved with realpath. The permitted string and the folder string in the Cindy task must be identical to reach the same board.

## What it can do

- **status:** returns `access` (ro / rw), `boardKey`, the current change number `seq` and `freeSpot` (coordinates of a free spot 120 below everything on the board; no content; 0, 0 on an empty board). If the user opened the progress area to this client, it also has `progress` (read-only; null if there is none); otherwise the field is absent. Before a board exists, `seq` is 0, and asking does not create it.
- **read:** plain text blocks in pages, by ascending element ID.
  - Arguments: `after` (`nextAfter` from the last page; omit or 0 at first) and `limit` (default 20, at most 50).
  - Each block has only `id`, `version`, `type` (text / shape / container / module), `text`, `x`, `y` and `own`. `own: true` marks a `text` **this client created**; only those can be changed, by version. A `module` was drawn with `board_draw`, and its `text` is the content as Markdown; images give only their description, not the address.
  - **Size limits:** a page holds about 48 KiB. A free text block over 2,000 characters returns the first 2,000 with `truncated: true`; modules are always complete. If a page ends early, `nextAfter` is the last ID scanned; continue from there. `null` means you have read everything.
  - It returns no comments, metadata, attachments, file cards, images or code locations. `read` also leaves out the progress area (blocks bound in `board/progress`) and the current record. If the user opened progress to this client, the record's text and up to 10 items appear read-only in `progress` from `status`. Blocks filtered out still count as scanned, so a page can have fewer than `limit` and still have a next page.
- **write** (rw only):
  - New text: `{ requestId, expectedSeq, text, x, y }`. The type is always `text`, and the plugin assigns the ID.
  - Change text: `{ requestId, expectedSeq, id, expectedVersion, text }`, only for `text` blocks **this client created**. Blocks by the user or others, in the progress area or belonging to managed items cannot be changed.
  - It cannot delete, or touch the progress area, managed items, comments or any management data. It also cannot write text that would be taken for the current record (see `RESERVED_TEXT`).
  - `requestId` is a **string** of 8–48 letters, digits, `_` or `-`; other types, such as numbers, are refused, not converted. `text` is 1–500 characters. Coordinates are safe integers.
  - `expectedSeq` must equal the current change number. Changes also need `expectedVersion` equal to the block's current version.
  - Retrying the same `requestId` unchanged returns the first result with `replayed: true` and creates nothing twice. The same ID with other arguments is refused.
  - Success returns `boardKey`, `seq`, `id`, `version` and `snapshot: "deferred"`: `docs/board.md` was not updated and will include this after the next write or sync from a task. Rely on reading the board back; do not write again because the file has not changed.

## How an outside client writes

1. The first time, read the local manual (`whiteboard_manual`), then `status`. If `access` is `ro`, only read. Note `seq` and `freeSpot`.
2. `read` the pages you need and make sure the content is not there yet.
3. Tell the user what you will add or change and get their confirmation for **this** write (see "Confirmation in daily use" above). New: use `freeSpot` or clearly empty coordinates. Change: only `own: true` blocks, with their `version`. Use a new `requestId` for each new action.
4. Read back: `read` with `after` one less than the new ID's number and `limit` 1, and check the text and `version`.
5. On a conflict (`SEQ_CONFLICT`, `VERSION_CONFLICT`), read again before deciding; do not retry blindly. After a timeout, read back first. If it was not written, retry unchanged with the same `requestId`.

A bad argument (`INVALID_ARGS`) returns `field` and `expected`; follow them. The reply never contains board content or anyone else's data.

## Errors from the plugin

| Code | When | What to do |
|---|---|---|
| `INVALID_ARGS` | Missing, extra or wrong type (such as `requestId` not a string, coordinates not integers, `limit` over 50); has `field` and `expected` | Fix it accordingly |
| `INVALID_PROJECT` | The project folder is not a canonical absolute path (`..`, trailing slash, not NFC and so on) | Use exactly the path in the permission |
| `UNAUTHORIZED` | The client or access level the plugin received is invalid | Usually a broken local setup. Stop and tell the user |
| `UNKNOWN_OP` | Not status, read or write | Use only these three |
| `READ_ONLY` | Writing with read-only (ro) permission | Only read. To write, ask the user to change it to rw |
| `OP_EXPIRED` | The operation waited too long in the plugin (about 15 seconds) and never started; nothing was written | Check the change number with status, then retry unchanged with the same `requestId` |
| `SEQ_CONFLICT` | The board changed after you read it (the reply has the current `seq`) | Read and check again, then retry with the new `expectedSeq`; for a new block, use a new `requestId` |
| `VERSION_CONFLICT` | The block's version changed (the reply has the current `version`) | Read it again; if it still needs the change, retry with the new version |
| `NOT_FOUND` | The block does not exist and may have been deleted | Do not recreate it under the same ID; add a new block or tell the user |
| `RESERVED_TEXT` | The text would be taken for the progress area's current record: it repeats the reserved Chinese record heading, either in bold or alone on a line. That would create a false record and disturb managed progress. Refused for new and changed blocks; nothing was written | Word it differently |
| `NOT_OWNER` | The block is not a `text` this client created, or it is in the progress area or current record | It cannot be changed; put your content in a new block |
| `IDEMPOTENCY_CONFLICT` | This `requestId` was already used with other arguments | Use a new `requestId` for a new write |
| `CAPACITY_FULL` | This board's receipts for outside writes are full (10,000) | Stop and tell the user |
| `STORAGE_UNAVAILABLE` | The board's storage failed; nothing was written | Retry later with the same `requestId` |
| `PROJECT_UNCONFIRMED` | The plugin could not check the project folder just now; nothing was written | Retry in a few seconds with the same `requestId` |
| `INVALID_WRITE` | The content failed the element check | Check the text and coordinates |
| `ELEMENT_TOO_LARGE` | The block is too large | Shorten the text |
| `BOARD_FULL` | The board has no room for more elements | Stop and tell the user |

## Errors from the local helper

These come straight from the local process; the request never reached the board:

- `PRIVATE_DIR_INSECURE`: the private folder is missing, owned by another user, a symbolic link, or not mode 0700. Ask the user to set it up again as the client's guide describes.
- `BAD_REQUEST`, `BAD_VERSION`: malformed request, or a protocol version other than 1. Check the client version.
- `AUTH_FAILED`: wrong signature or unusable client key. Ask the user to check the key; do not keep retrying.
- `STALE_TIMESTAMP`: the clocks differ by more than 30 seconds. Correct the time and send again with a new nonce.
- `REPLAYED`: the nonce was already used. Create a new one for every request.
- `NOT_AUTHORIZED`: this client has no permission for this project. The client adds `diagnosis.localGrant`, which says for **this project only** whether the local file has `none`, `ro`, `rw`, `conflicting` or `unreadable` for this client. It lists no other projects and gives no board content. Ask the user to allow the project; do not try other spellings of the path.
- `GRANTS_UNAVAILABLE`: the permission file is damaged or has two access levels for the same project and client. Ask the user to repair it.
- `HOST_NOT_READY`: the plugin in Cindy is not ready. Retry later. If it continues, ask the user to check that Cindy is running and the plugin is enabled.
- `HOST_TIMEOUT`: no reply from the plugin within 20 seconds. **The write may have gone through.** Check with status / read, then retry unchanged with the same `requestId`; it will not write twice.
- `HOST_DISCONNECTED`, `HOST_FAILED`: the plugin stopped or sent a bad reply. As above: check first, then retry with the original `requestId`.
- `BUSY`: too many requests at once. Retry later.
- `REQUEST_TOO_LARGE`: over 64 KiB. Shorten the text.

The local helper protects only within one system account. Native programs running under the same account can read the keys and permission file, and no protection against them is claimed. Nothing is replayed automatically after a timeout; the caller checks and then retries with the original `requestId`.
