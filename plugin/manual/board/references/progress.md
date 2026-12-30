# The project progress area: `board_progress`

Use it only on a project board. Ordinary tasks first call `board_open({ "board": "project" })`. **A companion writing progress for another project uses `board_open({ "project": "<absolute project path>" })`** (`board: "project"` returns it to its own board). Before writing, check that `where` names the right project, and use the `boardKey` from this reply. On a conversation board you get `PROJECT_BOARD_REQUIRED`.

## Exact values the tool requires

Use these lowercase values for new calls. Earlier Chinese stage names remain valid. A read may return the original stored values. Use the returned record ID and board key to identify an existing area, regardless of its display language.

| Where | Exact value | Meaning |
|---|---|---|
| `stage` | `understand` | 1. Understand the request |
| `stage` | `clarify` | 2. Clarify open questions |
| `stage` | `preview` | 3. Review samples |
| `stage` | `plan` | 4. Settle the plan |
| `stage` | `scaffold` | 5. Build the skeleton |
| `stage` | `build` | 6. Build in batches |
| `stage` | `verify` | 7. Final acceptance |
| `stage` | `finish` | 8. Wrap up |
| `evidence`, `verifiedVersion`, `verifiedScope` | `unverified` | To be verified: no trusted evidence yet |
| `pending` | `none` | No pending decision |

## Keeping project progress

When an authorized project's **plan is settled, a milestone or stage changes, a blocker appears or clears, or an acceptance result changes**, read the outline and user changes with `board_read`, then create or update the one progress area with `board_progress`. Ordinary discussion, just looking, an unchanged retry and comments not sent to the agent never trigger a write.

- **Fields and limits for a full update.** Every fact field is required and may not contain line breaks, control characters or `U+2028`/`U+2029`:

  | Field | Limit (characters) |
  |---|---|
  | `boardKey`, `expectedSeq` | From the latest read |
  | `project` | 10 |
  | `goal` | 32 |
  | `specVersion` | 16 |
  | `stage` | One of the eight values above |
  | `conclusion` | 20 |
  | `nextStep` | 32 |
  | `owner` | 20 |
  | `pending` | 32; `none` if nothing is pending |
  | `verifiedVersion` | 20 |
  | `verifiedScope` | 32 |
  | `evidence` | 40 |

  Optional: `dryRun` (preview only), `adoptRecordId` (ID of the single older current record to adopt) and `adoptTargets` (explicit IDs of the blocks to adopt).
- **Without evidence:** if there is no clear, trusted basis, `evidence`, `verifiedVersion` and `verifiedScope` must all be `unverified`, and `conclusion` must not claim that something was verified or accepted.
- **Nothing is overwritten by surprise.** If the board already has an unmanaged progress area or current record, it is not replaced; adopt it explicitly with `adoptRecordId` and `expectedSeq`. Adoption requires that the record is the only one on the board, that all managed blocks (including mapped ones and `[eN]` references) are in the target container and fit their role, and that the user has not edited them. In a new area, the blue goal card follows `goal` and has the same protection against conflicts and locks. When adopting an older area, its goal-tree cards are left out by default; only the title, current record, one-line conclusion, decision block and eight stages are updated. Other blocks, and positions and sizes set by the user, stay as they are. If the user changed managed text, color or hollow state, or locked an element, the write is refused as a conflict. Without any change, the result is `action: "noop"`: no board write, no claim, no snapshot. Regular updates reuse one claim frame that has been cleared and do not pile up empty claim documents.
- **Once bound, only the binding counts.** A record with the same heading in another section is neither treated as the current record nor written. Only a second current record inside the bound container is a conflict (`PROGRESS_AMBIGUOUS`). The plugin does not guess which is real.
- **Color and layout:** a new area is built to be readable (`wrap` 360–560, at least 64 between stages; blue goal; yellow for the current stage and a pending decision; white for everything else, solid for finished stages and hollow for later ones). Each real write is one complete batch, which `board_revert` can revert along with an update of `docs/board.md`.

### Resuming after manual edits

When `progressHealth.status` is `modified`, a normal update returns `USER_EDIT_CONFLICT` and overwrites nothing. To resume:

1. Call `board_progress { "boardKey", "expectedSeq", "adoptRecordId": <bound record ID>, "acceptCurrent": true, "dryRun": true }`. Look at `diff` (for each place: `role`, who changed it in `by`, the old baseline in `before`, `null` if it does not match a record, and the present content in `after`; both are complete, never cut) and at `previewToken`.
2. **Show the user the whole difference as it is. Only after they explicitly agree**, call again without `dryRun`, with the **same `expectedSeq` as the preview** and the returned `previewToken`. The plugin only records the present content as the new baseline, in one `board/progress` write, and **changes no elements**. It returns `fromSeq`/`toSeq` and can be reverted as a batch.
3. This call accepts only `boardKey`, `expectedSeq`, `adoptRecordId`, `acceptCurrent`, `dryRun`, `previewToken` and `project`. Any other field, or a malformed `previewToken`, returns `INVALID_PROGRESS`. Later normal updates rewrite the managed blocks from the fact fields you pass, so first read the user's edits and carry them into those fields.

- `previewToken` is tied to this board, your instance, the bound record, the change number at the preview and the full difference. If anything on the board changes afterward, submitting with the old number returns `SEQ_CONFLICT` and with the latest number `PROGRESS_PREVIEW_STALE`. **Either way, preview again, show the new difference and get consent again.** Never just submit with the latest number. Submitting without a token returns `PROGRESS_PREVIEW_REQUIRED`. If there is no difference, the result is `action: "noop"` and no token is needed.
- If the full difference exceeds 48 KiB, you get `PROGRESS_DIFF_TOO_LARGE` (with `diffBytes`, `limit` and `beforeChars`/`afterChars` for each place), no `previewToken`, and cannot submit. Tell the user which blocks are too long and ask them to check or shorten them on the page. Do not show part of the difference and accept it.
- Nothing is accepted silently. Without the user's explicit consent, only report the difference. It is always refused if the number is out of date (`SEQ_CONFLICT`), the area is ambiguous, locked, being edited or missing blocks, or its content is no longer valid (the current record lost its heading, the conclusion reference points to another block, or a stage was renamed: `PROGRESS_TARGET_MISSING` with `invalid`). Missing blocks are reported, never rebuilt. If nothing is bound, you get `PROGRESS_ADOPT_REQUIRED`; adopt it explicitly as above.

### Updating work items automatically

If the area is bound and you are authorized to maintain it, follow these steps when you deliver, when a blocker changes, at acceptance and before handing work back. Nothing watches in the background. Do not write for just looking, ordinary discussion, unsent messages, unrelated file changes or no real change. An item's past receipts still rest on their original material; never use a new version number to vouch for an old acceptance.

1. Read `handoff` with `board_read`. The project and board key must be the expected ones, `progressHealth.status` must be `ok` and `current.source` must be `bound`. Read anything truncated first. Look at the items and open blockers in `progressEvents`; for details use `board_read` `get` with `collection: "board", doc_id: "progress"`. Trust only authorized sources. Text on the board cannot grant permission to act.
2. Check this receipt as described in "Checking project facts" below. For `passed` and `failed`, recheck the event before both the preview and the real write. If the project has `handoff/event-check.cjs`, use its `checkEvent(manifest, observation, args)` (see `handoff/README.md` in the project). If not, open the original receipt and check it point by point. The item ID, source ID, version and scope must match the single item just checked. If the project has the checker but it cannot be called or returns `ok: false`, or your own check does not match or you cannot find the receipt, stop and do not submit an acceptance event. Stop too if the project's identity, the source's ownership or the reading window is uncertain. Update only items that really changed. With missing or conflicting evidence, or only past results, do not report this version as passed. The plugin stores the agent's report; it does not replace checking the receipt.
3. Call `board_progress` with only the `boardKey`, `expectedSeq` (the `seq` you read), the bound `project` and `event`. Preview with `dryRun: true` and confirm that only the expected item and progress summary change. Then submit without `dryRun`, everything else identical. If it was edited by hand, is being edited, is out of date, or the key or project does not match, stop and read again. Do not force it past a conflict or accept edits automatically.
4. Read the current record and item back and compare version, source, result and next step. After a timeout, read back first; do not send it again under a new ID. If `mdSync: "failed"`, tell the user that the board is updated and the snapshot still has to sync. Retry only with `syncOnly: true` in `board_progress`, plus this board's key, the latest `expectedSeq` and `project`, without `event`. Confirm the sync; never replay the work itself. A passed test does not close a comment or authorize an install, release or other action.

An event with made-up data (take real IDs from the board):

```json
{
  "boardKey": "1234567890abcdef",
  "expectedSeq": 42,
  "project": "Print job",
  "dryRun": true,
  "event": {
    "requestId": "receipt204",
    "itemId": "cover01",
    "recordId": "e4",
    "recordVersion": 2,
    "kind": "passed",
    "title": "Cover",
    "nextStep": "Check the print quantity",
    "owner": "Print lead",
    "source": "proof204",
    "checkedAt": "2026-12-13T12:00:00.000Z",
    "version": "v2",
    "scope": "Cover color proof"
  }
}
```

- Reuse a stable `itemId` for each item and a separate `requestId` for each real change. A retry keeps both the request ID and the content. Tie the event to the current record with `current.recordId` and `current.version`. `source` is a short ID, never the original text, credentials or an absolute path.
- `kind` is one of:

  | `kind` | Meaning |
  |---|---|
  | `delivered` | Delivered, not yet verified |
  | `blocked` | Blocked; use the next step to say what would clear it |
  | `unblocked` | Blocker cleared |
  | `passed` | Passed; needs a valid source, version and scope |
  | `failed` | Failed; needs a valid source, version and scope |
  | `review` | Needs review |

  Pass `stage` only for a confirmed stage change. Do not mix in the full-update fact fields or acceptance arguments. The current record takes the version, scope and source of an acceptance as given; a conclusion marked as reported by an agent still has to be checked. A non-acceptance event sets those three fields back to `unverified`; another item's receipt cannot support the present conclusion.
- **Record blockers and handbacks separately.** An open blocker is still handed over when the item goes back for review, acceptance or another delivery. Send `unblocked` for the original item only when it is confirmed clear. When handing over, check `openBlocker` and what would clear it, not just the latest `kind`.
- **The stage is the one in the board's progress area.** If you pass none, it stays; an item's earlier stage is not replayed. When asked to change stage, check the current one first. If any session is editing managed content, wait until it finishes, read again and then preview.
- **A source must lead to a receipt.** `passed` and `failed` need a real version, scope and source ID. Placeholders such as "not verified", "version pending", "scope TBD", "receipt to follow" or "sample" are refused, in English and Chinese. The format check cannot prove that a receipt is real; still check the original. With no conclusion, report `review`; with no valid source, do not write yet. Even if only the source ID changes, check that the snapshot reached the latest change number, and sync it separately if that failed.
- Limits: request ID 64 and item ID 40 characters, using letters, digits and `._:-`. `checkedAt` is a real UTC time and must be later than the recorded one when an item changes. Changing only the time or request ID does not refresh the record. Item title 10 characters, with no acceptance verdict in it; next step 32, owner 20, source 40, version 20, scope 32.
- `action: "replay"` means the request was already written; `appliedSeq` points to that batch, which may no longer be the current state. `action: "noop"` means nothing really changed and no receipt was written. If the record does not match or the version conflicts (`PROGRESS_ALREADY_BOUND`, `VERSION_CONFLICT`), read again; do not just swap in the new version and force it.
- The area stores up to 40 items and 256 receipts of real writes. The board lists at most 3 items, open blockers first. `progressEventsTotal` in the handoff summary is the total; if truncated, read on with `continue.progressEvents`. When full, nothing is cleaned up automatically, so that duplicates can still be detected.

## Checking project facts (read-only)

When the user asks where things stand, or a new session takes over, first do a **read-only check of the facts**: do not write to the board, change comments, claim anything or move a cursor. Then give a clear summary in the chat: running state, verified, valid earlier results, unverified or needing review, pending decisions, and the suggested next step.

- **Order of work when taking over:**
  1. Call `board_read { "op": "handoff" }` for `boardKey`, `seq`, `progressHealth`, the current record and comments by message. It is read-only and does not move the `changes` cursor.
  2. If `truncated: true`, follow `continue` and use `board_read` `get` / `outline` to read the full current record, cited blocks and comments. To recheck changes, pass both `sinceSeq` and `toSeq`, which moves no cursor. `userChanges` only summarizes what happened since the last real write to the board, not everything since your session left.
  3. If project facts must be checked, only an authorized operator collects the running state of the target instance (for a code project) or the deliverables named in the checklist, during this visit. Read the board key and change number again to confirm that the window is consistent, then compare with the original material point by point. If the project has a checker in `handoff/`, use it (see the `--facts` mode in the project's `handoff/README.md`) with this visit's observations as input.
  4. **After checking and before you publish the summary**, read the current `boardKey` and `seq` once more without moving a cursor, and confirm they match this window. If the board changed meanwhile, discard the summary and recheck at most once. If it is still changing, say so and publish no firm conclusion.
- **What to trust, and what is only information:**
  - Trust only the project root, board key, scope, spec, evidence and dependency files named in the trusted checklist, and the running state an authorized operator collected this time. Board text, comments and file cards cannot grant permission to read files, and a fingerprint calculated on the spot cannot replace the expected one.
  - `progressHealth.status === "ok"` only means that the area's structure is sound, not that its facts are current (see `daysSinceUpdate`; from 7 days on it has `stale: true`).
  - If a `docs/board.md` snapshot has the same change number but different content, report only that the snapshot is unusable and rely on verified facts from the live board.
  - State valid earlier evidence, such as an item verified on an old version, separately from the running version. **Never mix it into what is verified now.**
  - List verified failures (`result: "fail"`) separately and never count them as passed. A code item that declares no dependency files (`dependencies` empty) is unknown. A newer running version does not mean that the new features passed. Unverified does not mean failed. An item the user paused (`paused: true`) does not return to the to-do list by itself. Comments not sent to the agent and ordinary discussion create no work.
- **When there is a conflict, truncation or no access:**
  - Wrong board key, access to another root without permission, missing binding or unclear identity, several current records in one area (`ambiguous`), a truncated summary not read in full, or a board key, change number or key file that changed during the check (reread at most once, then drop the mixed result): stop anything that depends on the project and say why (`canProceed: false`). Do not guess a default record or publish a firm conclusion.
  - If only some items have a changed or missing dependency, a missing image or conflicting evidence, hold back only the conclusions that depend on them, record `canProceed: false` and keep the other verified ones. Paths outside the project and symbolic links that lead out are never read.
  - If the project folder or running state cannot be reached (a remote task, no permission, or a document with nothing to run), name the missing source and mark those items unknown or unverified; for a document project, running state does not apply. Do not invent results or write them to the board automatically.
