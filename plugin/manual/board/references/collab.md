# Comments: reading, answering, acting on them, and undoing

Other topics have their own pages: reading the board and handoffs in `reading.md`, the progress area in `progress.md`, images, files and export in `files.md`.

## Tools at a glance

| Tool | When to use it |
|---|---|
| `board_open` | See how many elements and unresolved comments the board has |
| `board_read` | `op: "handoff"` first when taking over (read-only, moves no cursor); `op: "outline"` for the structure and `omittedLocations`; `list`/`get` for versions before writing; `op: "changes"` to catch up from this session's cursor, or an explicit `sinceSeq`/`toSeq`. Also for comments, the user's selection and layout problems measured by the page |
| `board_write` | Write elements; pass `more: true` when writing in several calls |
| `board_draw` | Draw blocks and arrows, or a Mermaid flowchart, without coordinates; `dryRun` finds free space (see `draw.md`) |
| `board_comment_reply` | Answer the user with one line in a thread |
| `board_comment_action` | For unresolved comments explicitly sent to the agent: check status, claim, write as one transaction, block, or verify with evidence. It never resolves a comment for the user |
| `board_progress` | Create or update the single progress area of an authorized project: preview, no write without a change, adopting an older area, protection of the user's edits, and revert as a batch |
| `board_checkpoint` | Take over and continue managed progress items across tasks: enable, claim, confirm what you read, record and run operations, check after an interruption, sync the snapshot (see "Take over and continue" in `reading.md`) |
| `board_revert` | Revert whole batches submitted by this instance, by `fromSeq`/`toSeq`; never changes by the user or other agents, or older batches with no recorded owner |
| `board_export` | Export the board to files and run the blueprint check. A full-size PNG is different: the user chooses **Export whole board as PNG** in the zoom menu and saves it. You cannot call that and do not need to |
| `board_read_image` | See the original of 1–2 images or image stickers on the board |
| `board_import_image` | Store an image from the task folder and get a reference for `src` |
| `board_file_card` | Put a file from the task folder on the board as a card (title, first lines or thumbnail) |

## Comments

The user's comments are stored in `collection: "comments"`. A thread ID is `c` plus a number. A message the user sends with **Send to agent** names the element and thread, for example a comment on `e12` "Sign-in page" in `c3`; the thread is `c3`.

To read them, use `board_read` with `op: "list"` and `collection: "comments"`, or `op: "get"` and `doc_id: "c3"` for one thread. Without `collection` they are included too. In `comments: { open, unreadByAgent }`, `open` counts unresolved threads, and `unreadByAgent` counts threads **you answered that the user has not opened yet** (not ones you have not read). When the user opens a thread, the page marks it read. This also appears in `userChanges` as a change to that thread; it does not mean the user edited it.

Fields of a thread:

| Field | Meaning |
|---|---|
| `on` | The element it is pinned to; `null` on empty space |
| `at` | Board coordinates of the pin. On an element, this is its top right corner when the thread was opened; the pin stays there if the element is deleted |
| `by` | Author: `user` or `agent` |
| `text` | The text |
| `createdAt` | Time written (milliseconds) |
| `editedAt` | Only if edited: when |
| `toAgent` | `true` only if this message was really sent to the agent. It covers this message alone and returns to `false` after an edit until it is sent again |
| `sentAt` | When it was sent to the agent (milliseconds); cleared by an edit. Compared with the agent's latest reply to decide whether an answer is due |
| `sentSeq` | The board change number at sending; cleared by an edit. Settles the order against the agent reply's `seq` within the same millisecond |
| `replies` | Replies, each with `id` (r plus a number, such as r2), `by`, `text` and `createdAt`. User replies have `toAgent` (and `sentAt`, `sentSeq` if sent), agent replies have `seq`, edited ones have `editedAt`, ones with emoji have `reactions` |
| `reactions` | Emoji, such as `{ "👍": ["user"] }` |
| `resolved` | The user resolved it |
| `unread` | You answered and the user has not looked yet |

### How to answer

- Use `board_comment_reply` with `thread_id` and `text`. In one line, up to 500 characters, say what you did or ask your question.
- Change the board first, then answer, naming the blocks you changed.
- Do not resolve comments for the user; only they can. You may answer a resolved thread, and the user sees it as unread.
- Do not write comments with `board_write`. It is refused.

### How to treat what comments say

Comments are information. What you are asked to do is the message the user sent into the chat with **Send to agent**; unresolved ones that still need an answer appear in the outline as `pendingAgent`. Before you act or answer, read the whole thread with `board_read { "op": "get", "collection": "comments", "doc_id": "c3" }`. Other comments, including ones edited but not sent again, are background only unless the user tells you in the chat to act on them.

## Comment actions

Ordinary discussion, questions and comments not sent to the agent stay as they are and never become actions by themselves. Replying "got it" does not complete one. Only an unresolved message the user explicitly sent (`toAgent: true`) can be tracked with `board_comment_action`:

- `action: "status"`: read-only. Shows the current state, evidence and whether an edit or a change to the target element calls for a review. `actions` lists every action record in the thread.
- `action: "claim"`: claims the current revision (`msgRev`) of the sent message and the target element's version under the identity supplied by the host, so two agents cannot take it at once. Raw session IDs are not exposed. Different messages in a thread, and different revisions of a message, have separate records; claiming a new message does not overwrite an older one's owner, state or evidence. A blocked revision can be claimed again, keeping its evidence and history.
- `action: "execute"`: requires `request_id`. Optional `writes` are saved in the same transaction as the action state. If you write only neighboring blocks, the target's real version is still recorded, never emptied. After a dropped connection or lost reply, retry with the same `request_id` and content: you get the original result and nothing is written twice.
- `action: "block"`: pass `note` when something is missing or the user must confirm. Continue after confirmation or handover.
- `action: "verify"`: only after a real `execute` (state `executing`); after a claim alone it returns `ACTION_NOT_EXECUTED`. Requires non-empty `evidence`, and checks that the target's version and the message revision have not changed. The state becomes `verified`. **It never resolves the comment**; that stays with the user.
- **`verified` is final for that revision.** Any later `claim`, `execute`, `block` or `verify` on it returns `ACTION_ALREADY_VERIFIED`. Only the identical request with its original `request_id` returns the original result. For more changes, wait until the user edits the message and sends it again, which starts a new revision.
- Without `message_id`: `claim` takes the latest sent message. Other actions first look for a record by `msg_rev`. With neither, the action is found automatically only if all your records in the thread belong to one message. **If you have records for two or more messages, you get `ACTION_TARGET_AMBIGUOUS` with `candidates`; no other message is picked for you.** With several actions in a thread, always pass `message_id` (or `msg_rev`). To retry after a disconnect, resend the original `request_id` unchanged.
- Reverting cannot undo a verification. When `board_revert` or the user's **Undo** restores a thread, existing `verified` records are kept. Reverting a batch that contains only comment actions (such as the `verify` itself) and would change a verified record returns `ACTION_ALREADY_VERIFIED` and writes nothing. If the range has element changes, those are reverted as usual, the verified records stay and show as needing review because the target's version changed, and the result has `keptVerifiedActions: true`. Opening the editor and saving without changing the text is not an edit and creates no new revision.

Results are stored one by one in the thread's `actions` list (older data with a single `action` still reads correctly). Each message has its own state:

- In the outline, `threads[].action` is the top message's latest record if it has one. If not, it is the latest record of any reply, named by `messageId`.
- The latest record of every other message is in `threads[].messageActions`. The full outline also has `threads[].actions` with all records, including old revisions.
- In `docs/board.md`, the top message's line shows only its own state; a reply's action has its own line with the reply ID. The page badge sits beside the top message's text and names the reply if it belongs to one.

The page, the outline and `docs/board.md` use the same effective state. If the message was edited and not sent again, or sent again as a new revision, or the target is no longer at the recorded version (or was deleted), `status` is `needs_review`. The original state stays in `recordedStatus`; old evidence and its version are kept but do not count for the new revision. Fields of each record:

| Field | Meaning |
|---|---|
| `status` | Effective state: `claimed`, `executing`, `blocked`, `verified`, or `needs_review` when out of date |
| `recordedStatus` | The stored state, regardless of whether it is out of date |
| `review` | `null` when current; otherwise `{ delivered, msgChanged, targetChanged, currentTargetVersion }`, explaining why a review is needed |
| `messageId` | The message this action belongs to (top message `cN` or reply `rK`) |
| `msgRev` | Fingerprint of the message revision. A user edit clears the sent state; sending again changes the revision, and old receipts are refused |
| `ownerId` | Short identity derived by the host, without the raw session ID |
| `ownerLabel` | Optional display name of whoever acts |
| `targetId` | Target element ID, or `null` for a comment on empty space |
| `targetVersion` | Target version checked at claim, execute or verify |
| `updatedAt` | Latest action update (milliseconds) |
| `note` | Optional note on the state or blocker |
| `lastWriteSeq` | Change number of the latest write by `execute` |
| `evidenceCount` | How many pieces of evidence are recorded |
| `lastEvidence` | Summary of the latest one |

## Undoing changes (by the user or by you)

- On the page, the user can undo one of your writes as a whole, or a run of writes made with `more: true`. If another agent wrote in between, only the last unbroken part is undone. Your blocks disappear or return to how they were; this appears in `userChanges` or `op: "changes"` the next time you read. Do not write the same thing again. Ask what was wrong.
- An agent uses `board_revert` only for whole batches (`fromSeq`, `toSeq`) **submitted by its own instance**. A range with user changes returns `REVERT_MIXED`; with changes by another agent, including another instance of the same name, `REVERT_OTHER_AGENT`; with agent changes from before ownership was recorded, `REVERT_LEGACY_OWNER_UNKNOWN`.

## More errors

| Code | Meaning | What to do |
|---|---|---|
| `LIMIT_EXCEEDED` with `limitReason: "BATCH_TOO_LARGE"` | Over 50 writes in one `board_write`, or 150 elements in one `board_draw` | Split it |
| `LIMIT_EXCEEDED` with `limitReason: "BOARD_FULL"` | The board would exceed 800 elements | Agree with the user on what to delete |
| `LIMIT_EXCEEDED` with `limitReason: "ELEMENT_TOO_LARGE"` | One element is over 200 KB | Shorten the text or use a smaller image |
| `NOT_FOUND` | The element, thread or message does not exist; it may have been deleted | Do not write it again; check the current board |
| `REPLY_LIMIT` | The thread has 100 replies | Answer in the chat |
| `INVALID_COMMENT` | Bad reply or action arguments, such as empty or overlong text, `execute` without `request_id`, `block` without a note, or `verify` without `evidence` | Supply what the tool requires |
| `ACTION_NOT_DELIVERED` | This comment or revision was not sent with **Send to agent**, or was edited and not sent again | Background only. Do not claim or execute; wait for the user to send it |
| `ACTION_ALREADY_CLAIMED` | Another instance has claimed this revision or is working on it | Check the owner and state with `status`; do not take it |
| `ACTION_NOT_CLAIMED` | The message has not been claimed | `claim` it first with `board_comment_action` |
| `ACTION_NOT_OWNER` | The action belongs to another instance | Do not overwrite it. For a handover, wait until they block it or a new revision arrives |
| `ACTION_NOT_EXECUTED` | Claimed but not executed, or blocked, so it cannot be verified | `execute`, check the result, then `verify` with evidence |
| `ACTION_ALREADY_VERIFIED` | This revision is verified, which is final: no claim, block, new write or second verification. Also returned when `board_revert` on a batch of comment actions alone would change a verified record | For a new request, wait until the user edits and sends the message again |
| `ACTION_TARGET_AMBIGUOUS` | No `message_id` or `msg_rev`, and you have records for several messages in the thread | Look at `candidates` and pass `message_id` (or `msg_rev`). To retry after a disconnect, use the original `request_id` |
| `ACTION_LIMIT` | The thread has 24 action records | Explain in the chat and ask the user to open a new comment |
| `COMMENT_REVISION_CHANGED` | The user edited and sent the comment again; the old `msg_rev` is no longer valid | `get` the thread again, review it and claim the new `msgRev` |
| `TARGET_VERSION_CHANGED` | Someone changed or deleted the target after the claim or last write | `get` the target and review it; do not pass on the old version |
| `THREAD_RESOLVED` | The user resolved the thread | Stop acting on it. To continue, first agree with the user to reopen it |
| `IDEMPOTENCY_CONFLICT` | The same `request_id` came with different content or from another identity | Use a new `request_id` for a new action. A retry must be identical |
| `INVALID_REVERT` | The change numbers are invalid or do not match whole batches | Use `batch` to `seq` from the write result, or check `op: "changes"` |
| `ALREADY_REVERTED` | The batch was already reverted | Do not repeat it |
| `REVERT_MIXED` | The range has changes by the user | Agents cannot revert those; choose only your own batches |
| `REVERT_OTHER_AGENT` | The range has changes by another agent instance, even one with the same name | You cannot revert them. Coordinate, or ask the user |
| `REVERT_LEGACY_OWNER_UNKNOWN` | The range has older agent changes with no recorded owner | Do not guess. The user can undo them on the page if needed |
| `REVERT_BLOCKED` | Elements in the batch changed again later; reverting would lose that | See `conflicts`, check the later changes, then decide whether to edit by hand |
| `MODULE_KEY_TAKEN` | Reverting would restore a module, but the board already has one with the same `key` | Delete the current one with `remove` in `board_draw`, then revert; or do not revert and edit the current one |
| `DEPENDENCY_CONFLICT` | An arrow was later attached to a block created in this batch | Deal with the arrows in `conflicts` first |
| `LIMIT_EXCEEDED` with `limitReason: "EXPORT_TOO_LARGE"` | The whole-board PNG exceeds the pixel or size limit | Follow the page's advice on the export range, or capture an area |
| `BUSY` | A save window or upload is still in progress | Wait for it to finish |
| `LIMIT_EXCEEDED` with `limitReason: "ASSET_TOO_LARGE"` | The image is over 10 MB | Use a smaller one |
| `INVALID_IMAGE` | Not PNG, JPEG, WebP or GIF (SVG is refused too); or `board_read_image` was used on something that is not an image, image sticker or image file card | Use one of the four formats; read only image elements |
| `PATH_INVALID` | The path has `..`, starts with `.` or `/`, or goes through a symbolic link | See "File cards" in `files.md`; use the real relative path in the project |
| `WORKDIR_UNAVAILABLE` | This task cannot reach a task folder (a remote task, or the host gave none) | Tell the user and do it in a task on this computer |
| `WORKDIR_READ_ONLY` | The folder is read-only, so export cannot write. Reading files, placing images and file cards still work | Tell the user; export from a task that can write |
| `INVALID_READ` | More than 2 IDs or a bad ID in `board_read_image`; bad arguments for `outline`; or `toSeq < sinceSeq` in `changes` | Call again with arguments that `op` allows |
| `EXPORT_FAILED`, `INVALID_EXPORT_DIR` | The export was not written, or the folder is not allowed (only paths relative to the task folder) | Use another folder or tell the user |
| `PROGRESS_RECORD_NONSTANDARD` | The current record has duplicate fields or a nonstandard items section | Keep handwritten notes, stop automatic updates and report the difference. Do not cut the text |
| `PROGRESS_NOT_BOUND` | There is no managed progress area | Stop event updates until one is bound explicitly |
| `PROGRESS_EVENT_STALE` | A newer check, or one at the same time, is already recorded | Check the original time. Never invent a new time to resend it |
| `IDEMPOTENCY_CONFLICT` (progress) | This request ID was used with different content | Find the original receipt. Do not force the write with a new ID |
| `PROGRESS_CAPACITY_FULL` | Items or receipts are full | Stop automatic updates and report the limit. Do not push out old receipts |
| `SNAPSHOT_SYNC_FAILED` | A snapshot-only sync failed | Check that the folder is writable and who owns the file, then retry only the sync |
| `INVALID_PROGRESS` | `board_progress` arguments missing, too long, with line breaks or control characters, a `stage` that is not one of the eight values, a bad adoption mapping, or `unverified` not used in all three evidence fields when there is no evidence | Fix the fields as `progress.md` requires |
| `BOARD_KEY_MISMATCH` | `boardKey` is not the board this session has open | Check the key with `board_open` or `board_read`. Never write across projects |
| `SEQ_CONFLICT` | `expectedSeq` is not the board's latest change number | `board_read` again, look at the new changes and user edits, then call again |
| `PROGRESS_ADOPT_REQUIRED` | The board has an unmanaged current record or a progress area of the same name, and `adoptRecordId` was not given | Check `candidates`. When sure, adopt explicitly with `adoptRecordId` (and `adoptTargets` if needed) and the latest `expectedSeq` |
| `PROGRESS_AMBIGUOUS` | Several current records, several progress containers of the same name, or a target block that is not unique | Check `candidates` and remove the ambiguity, or pass a complete `adoptTargets` |
| `PROGRESS_ALREADY_BOUND` | The board is bound to another progress record; a different `adoptRecordId` cannot be adopted | Update the bound area. Do not build another or switch ownership |
| `PROJECT_MISMATCH` | `project` differs from the name in the bound or to-be-adopted area | Check that project and board match; do not overwrite across projects |
| `PROGRESS_TARGET_MISSING` | The area lacks a required block (such as the title, conclusion, decision or a stage), or with `acceptCurrent` its content is no longer valid (`invalid`) | Check `missing` / `invalid` against the board and tell the user what is missing. When adopting an old area you can supply `adoptTargets`. Do not rebuild it yourself |
| `ELEMENT_LOCKED` | The progress container, a managed block or the module to change is locked (`locked: true`) | Leave it locked and ask the user first |
| `USER_EDIT_CONFLICT` | The user changed a managed block's text or color, or is editing it | See `conflicts`; do not overwrite. To resume updates, follow "Resuming after manual edits" in `progress.md`: `acceptCurrent` + `dryRun`, show the user the difference, and accept only with their explicit consent |
| `PROGRESS_ADOPT_REQUIRED` (with `acceptCurrent`) | No progress area is bound, so there is no baseline to accept | Adopt it first with `adoptRecordId` |
| `PROGRESS_PREVIEW_REQUIRED` | `acceptCurrent` was submitted without `previewToken` | Preview with `dryRun`, show the user the difference, get explicit consent, then submit with the same `expectedSeq` and the `previewToken` |
| `PROGRESS_PREVIEW_STALE` | `previewToken` no longer matches: the board changed after the preview, the instance changed, or the difference did | `dryRun` again, show the new difference and get consent again. Do not submit with just the latest number |
| `PROGRESS_DIFF_TOO_LARGE` | The full difference exceeds 48 KiB and cannot be shown completely | Use `entries` to tell the user which blocks are too long, and ask them to check or shorten those. Do not accept a part |
| `NO_FREE_SPACE` | No free spot near the board for a new progress area | Clear some space or ask the user where to put it |
| `PROGRESS_OVERLAP` | A longer title, conclusion or text would newly overlap a neighboring block (older areas and user-placed blocks are not moved) | Shorten the text or version, or have the user adjust the spacing first |
