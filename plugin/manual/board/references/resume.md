# Taking over and continuing

Taking over happens only on a project board, from a task in that project. The agent first calls `board_open({ "board": "project" })`; the user's page follows. Then ask the user to click **Take over**.

One task at a time is responsible for a piece of work. To change that, the user must open the board page of **the task that will take over** and choose **Take over** → **Allow this task to take over** (or, for a progress record not managed yet, **Start managing from this task**). Only then can that task's agent call `claim` or `enable` in `board_checkpoint`. An agent cannot give this permission itself. It lasts 10 minutes and works once. Agreeing in the chat does not count. There is no `transfer`.

The **generation** (`generation`) counts the owners of the work: 1 when enabled, plus 1 for each successful takeover. All writes from an older generation are refused.

### The full process

1. **Enable or take over.** For a record not managed yet, wait until the user clicks **Start managing from this task**, then call `enable` to get the binding ID. For an item another task owns, wait until the user clicks **Allow this task to take over** on this task's board page, then call `claim`. Both need a stable `requestId`; if the reply is lost, repeat the same ID and arguments to get the original result. The read-only `status` gives the current generation, revision, confirmed position and pending comments, to the current owner only.
   - **Where the IDs for claim come from:** read `board_open` or `board_read { "op": "handoff" }`. The top-level `claimable` lists the items the user has allowed **this task** to take over now, each with `bindingId`, `itemId`, `expectedRevision` and `expiresAt` (a millisecond timestamp, after which it is invalid). Copy the first three, add your own `requestId` and call `claim`. An empty `claimable` means nothing is allowed: ask the user to choose **Take over** → **Allow this task to take over** on this task's board page, then read again. Do not read the board database, `docs/board.md` or other files to guess IDs, or ask another task for them. Only boards with managed work have `claimable`.
2. **Catch up and confirm.** With `board_read` (`op: "resume"`), read every incremental page in order from the first. Only the last page gives a `completionToken`. Pass it to `confirm` to move the confirmed position forward. Pending comments are worked out from sent comments on managed items and kept by the backend; you do not add them by hand.
3. **Change managed items: record first, then run.** Call `prepare` (`kind` is `progress`, `comment` or `external`; `external` is only recorded, never run; for `progress`, `operationId` must equal `event.requestId`), then `execute`, then read back and check.
   - **Every field is required.** `prepare`, `execute`, `reconcile` and `sync` all need `boardKey`, `bindingId`, `itemId`, `generation`, `expectedRevision` and `operationId`. In addition:

     | Action | Also needs |
     |---|---|
     | `prepare` | `kind`, `payload` |
     | `execute` | `expectedOperationVersion`, `payload` (identical to `prepare`) |
     | `reconcile`, `sync` | `expectedOperationVersion` |

     Take `generation` and `expectedRevision` from the latest `claim` / `confirm` / `status` reply (`generation`, `revision`). Take `expectedOperationVersion` from `operationVersion` in this operation's latest reply or in `op: "operation"`. For example:
     ```json
     { "action": "reconcile", "boardKey": "1234567890abcdef", "bindingId": "<bindingId>", "itemId": "signup",
       "generation": 2, "expectedRevision": 5, "operationId": "signup-write-1", "expectedOperationVersion": 1 }
     ```
     Without `expectedRevision` or any other field, the call is refused (`INVALID_ARGS`) and nothing changes.
4. **After an interruption or a lost reply.** Look up recorded operations and pending comments with `board_read` (`op: "operation"`; current owner only; a paged list without `operationId`, one operation with it), and compare them with reality using `reconcile`. Each operation has `operationId`, `kind`, `state`, `operationVersion` and `safeNext`; `kind: "external"` also has the recorded `targetRef` (such as a file name), but never the original arguments or content. If an external target is a project file (written as `file:`, or an older single file name), `reconcile` compares its exact bytes (see "Checking external operations" below). The plugin **cannot check other external targets by itself**: look at the target yourself using `targetRef`, and ask the user if it is unclear. Do not redo it under a new ID because you cannot see a result. If a result is unknown or needs review, **do not redo it, with the same ID or a new one**; check it or ask the user first. If the board was written but `docs/board.md` was not synced, call only `sync`; do not replay the work.

### When a pending comment counts as handled

- Each entry in `pending`, from `status`, `confirm` and `op: "operation"`, is one revision (`msgRev`) of one message sent to the agent, with the target's version when it was sent (`targetVersion`). Entries with `status` `open` or `target_changed` (the target changed later, for example because you updated the progress record first) **still need you**.
- To handle one, make the change first. Then record it with `kind: "comment"`: in the `payload` of `prepare`, copy `threadId`, `messageId`, `msgRev` and `targetId`, and set `targetVersion` to the target's **current** version (the `version` from `board_read { "op": "get", "collection": "elements", "doc_id": "<targetId>" }` that you checked; if the target has not changed, it equals the pending value). Then `execute`. If the version is not the latest, you get `TARGET_CHANGED` and nothing is written: read the target again, make sure what the comment asked for still holds in the latest content, then `prepare` → `execute` with the latest version and a **new operation ID**. The failed one that had no effect does not count as a duplicate.
- Updating progress first and handling the comment afterward is the normal order. The update raises the record's version; just use the latest version as above.
- After success, the entry becomes `handled` at once, with `handledBy` (that operation's ID, as evidence). It stays `handled` with the same `handledBy` through later changes to the target, retries of `execute` with the same ID, `reconcile`, another `confirm`, or a `claim` by someone else. A message revision that was executed successfully cannot be recorded again under another ID (`DUPLICATE_ACTION`). If the message or target changes afterward and you retry `execute` or `reconcile`, the **operation** is marked `review`, to point out that things changed. That does not mean the comment is unhandled, and you should not redo it. For pending comments, go by `handled`; an edited message starts its own new `open` entry.
- `handled` only means the agent is done. The comment itself is unchanged and **is not resolved for the user**. After the user resolves it, the entry shows `resolved` from the next `confirm`.
- Nothing gets lost: if the user edits the message, or withdraws and sends it again (a new revision), or sends the agent another reply in the thread, the old entry is marked `revised`, `withdrawn` and so on, and the new revision or reply gets its own `open` entry to handle. If `execute` failed, was marked for review, or you only prepared, the entry stays `open` / `target_changed`.
- **Replying is not handling.** If you only answered in the thread (an explanation, a pause, "got it") without a successful `kind: "comment"` operation, the entry still counts as pending in `status`, the panel and `handoff`, where the reason is `awaiting_agent`.
- In `board_read { "op": "handoff" }`, a comment the agent handled and the user has not resolved has the reason `agent_handled` (with `handledBy`), and `comments.agentHandledTotal` counts them. Do not redo them. `awaiting_agent` is what waits for you. The pending count in the **Take over** panel includes only `open` and `target_changed`.
- `CHECKPOINT_CONFLICT` from `claim` or `confirm` usually means that a pending entry was updated between your read and your call, for example because the previous owner just finished a comment. Nothing was written and the permission was not used. Retry unchanged with the same `requestId` to get the latest entries.
- Entries from older versions that were executed successfully (including ones later marked for review) but are still stored as `open` are read as `handled` by the same rule and saved that way at the next `confirm`.

### Checking external operations (kind: external)

The plugin does not perform outside actions. It records them and later compares with reality. At present **only files in the project** can be checked reliably.

- **Record:** `prepare` with `kind: "external"`. The `payload` has exactly two fields:
  - `targetRef`: for a project file, `file:<relative path>` from the current task's project folder, such as `file:docs/signup.md`. Each segment uses only letters, digits, `_`, `.` and `-`, may not start with a dot, and `..` is not allowed. Older references that are a single file name go through the same checks. For any other target (sending a message, calling an API and so on), use a short reference of 1–32 characters; the plugin cannot check it.
  - `payloadDigest`: the SHA-256 of **the exact bytes the file should contain**, 64 lowercase hex characters, optionally with a `sha256:` prefix. Calculate it from the bytes you will write, not from a description.
  - A bad format returns `INVALID_ARGS` with `field` and `expected`.
- **Sensitive files and folders are refused.** Keys, credentials, tokens and databases are not accepted, for example `client_secret.json`, `service-account.json`, `serviceAccountKey.json`, `access_token.txt`, `github_token`, `tokens/`, `secrets/`, `credentials/`, `*.pem` and `*.env`. Case and separators do not matter: each segment is lowercased and `_`, `-`, `.` and similar are removed before comparing, so `serviceaccountkey.json`, `SERVICEACCOUNTKEY.JSON` and `ToKens/` are refused just like `service-account.json`. Every rule from earlier versions still applies, and **matching any one of them is enough**:
  1. Refused with any extension: names with compound words for credentials, keys or tokens, or with `secret` or `creds` (`aws-creds.json`, `creds.prod.json`), `id_token` or SSH private key names; and names where any extension part is `pem`, `env`, `jwt`, `token`, `key` or similar, including multi-part ones such as `prod.env.local` and `server.pem.bak`.
  2. Everything under folders such as `tokens/`, `secrets/`, `creds/`, `keys/`, `ssh/` and `passwords/`.
  3. File names are split at **every dot**. If any part, or any prefix up to the whole name, is a word like `token`, `tokens`, `key`, `keys`, `auth`, `password` or `passwd`, or ends in token, password or passwd, the name is refused. It does not matter whether that is at the start, middle or end, how many extensions there are, whether there is one, or how many dots follow each other. Refused: `db.password.txt`, `prod.github_token.json`, `prod.db_password.txt`, `app.password.backup.json`, `db..password`, `x.token`, `token.json`, `auth.yaml`, `github_token.bak`, `token.d.ts`.
  4. The only exception: a source file with exactly two parts, name and source extension, whose name is one of the words in rule 3 (`src/token.py`, `src/tokens.js`, `src/auth.ts`, `keys.ts`, `ResetPassword.tsx`). Rule 1 still applies, so names with credential wording are refused. One more part before or after (`db.token.ts`, `token.ts.bak`) ends the exception.

  Ordinary project files such as `design-tokens.json`, `token_utils.js`, `password-reset.tsx` and `TokenUtils.ts` are fine. Sensitive targets recorded earlier are not read when checked and count as `not_verifiable` (`SENSITIVE_PATH`).
- **Do it yourself:** write the file as recorded. `execute` always refuses external operations (`EXTERNAL_EXECUTION_FORBIDDEN`).
- **Check:** call `reconcile` with all the fields in the example above. The plugin reads the file through Cindy, calculates only the SHA-256 of its bytes and compares it. It **neither returns nor stores the content**. Cindy refuses symbolic links and paths outside the project folder. The check runs only for the current owner, in a writable task folder on this computer, with the right generation and versions. The reply has `verification` and `check`:

  | `verification` | Meaning | Result |
  |---|---|---|
  | `file_matches` | The file has exactly the recorded bytes | The operation is closed as `applied`. `check.reason` is `FILE_MATCHES`; `check.evidence` has the path, SHA-256 and size, with `executedBy: "not_attributable"`. **This proves only that the file matches now, not who wrote it.** It is not flagged again |
  | `file_conflict` | The file exists with different bytes | Marked `review`, reason `FILE_CONFLICT`. Do not redo it; tell the user which file does not match and let them decide |
  | `file_missing` | The file does not exist | Marked `unknown` (or stays so), reason `FILE_MISSING`. Do not redo it under a new ID; `reconcile` again once the file is written |
  | `not_verifiable` | Not a project file, an older short name that does not clearly name a file, a path refused by Cindy, a file over 16 MiB, or a failed read | Stays or becomes `unknown`. `check.reason`: `NO_TRUSTED_QUERY` (the plugin has no trusted way to look), `SENSITIVE_PATH`, `PATH_REFUSED`, `FILE_TOO_LARGE`, `READ_FAILED`, or `WORKDIR_UNAVAILABLE` / `WORKDIR_READ_ONLY` if the task folder is unusable |

- A target recorded with `file:` also gets an internal mark saying it is a project file, and only marked targets are checked as files. References from before 0.12.1 that merely start with `file:` lack it: the plugin **does not treat them as files or read them**, and they count as `not_verifiable` (`NO_TRUSTED_QUERY`). Check them by hand as described below; do not record the same thing under a new ID.
- **Record each action once.** The same project file with the same bytes (`payloadDigest`) is the same action. `signup.md` in the older form and `file:signup.md` are the same file. Recording it in another form, under another operation ID or after a takeover returns `DUPLICATE_ACTION`; look up the original with `op: "operation"` and act on its state. Resending the same operation ID unchanged returns the original receipt; the same ID in another form counts as different arguments (`IDEMPOTENCY_CONFLICT`). Writing **other** bytes to the same file is a different action and can be recorded.
- The older form `targetRef: "signup.md"`, a single name with an extension and no colon, is still checked as a file in the project's root folder. A name such as `ext-svc-1` that does not look like a file is not guessed at and counts as `not_verifiable`. For an older operation that is `unknown`, call `reconcile` again once the file is in place.
- **If it cannot be checked automatically, check it by hand:** open the target, compare it with the expected result and tell the user. Do not redo it under a new operation ID or treat it as done.

### What is locked, and what acceptance means

- **Only managed items are locked.** Once enabled, writing such an item directly with `board_progress`, touching its progress record with board writing tools, or handling its comments directly with `board_comment_action` is refused. Other items and unrelated comments work as usual.
- **Acceptance:** the plugin has no trusted source of facts. `passed` and `failed` are marked `unchecked` in the receipt. They are not blocked, and they are not confirmed as true.

## Error codes

| Code | When | What to do |
|---|---|---|
| `BOARD_UNAVAILABLE` | The board has no storage yet or its format does not match, so managing cannot start | Create the board and progress area normally, then retry `enable` |
| `ALREADY_ENABLED` | Managing is already enabled on this board | Do not `enable` again; use `claim` for existing items |
| `BINDING_EXISTS` | The board already has an old binding or checkpoint | Stop and tell the user; do not overwrite it |
| `PROGRESS_NOT_READY` | The progress area is missing, edited by hand, locked or ambiguous | Fix it as `progress.md` describes, then enable |
| `RECORD_MISMATCH` | `recordId` is not the bound progress record | Read `handoff` for the latest `progressHealth.recordId` |
| `GRANT_REQUIRED` | This task has no valid permission for the item (never given, older than 10 minutes, used or withdrawn) | Ask the user to choose **Take over** → **Allow this task to take over** on this task's board page (**Start managing from this task** if not enabled). Within 10 minutes, read `claimable` for the IDs and try again |
| `CAPACITY_FULL` | Receipts, pending comments or operations are full; old ones are never dropped | Stop and tell the user; do not clean up or redo automatically |
| `NOT_OWNER` | This task is not the current owner (`status` is for the current owner only) | To take over, ask the user to click **Allow this task to take over** on this task's board page, take the IDs from `claimable` and call `claim` |
| `TOKEN_INVALID` | `completionToken` is malformed, is not from this task's latest complete incremental read, or its window ended | Read all incremental `resume` pages again in order and `confirm` with the new token |
| `WINDOW_STALE` | The generation, revision or confirmed position changed while you were reading | Discard the window, check `status`, `resume` again, then `confirm` |
| `WINDOW_INCOMPLETE` | The incremental pages were not read in order to the end | Discard what you assembled and read the whole window from the start |
| `REREAD_REQUIRED` | The board changed while you were reading, so the window is behind | `resume` to the latest position, then `confirm` |
| `PENDING_REF_INVALID` | `confirm` was given a pending reference that does not exist or is not in this read | Remove it or omit `pending`; the backend keeps pending comments itself |
| `ALREADY_OWNER` | This task already owns the item | No `claim` needed; check `status` and continue |
| `REVISION_CHANGED` | Same owner, but it made progress after the permission was given | Ask the user to refresh the **Take over** list and confirm they still want this. After a new permission, `claim` with the latest revision |
| `OWNER_CHANGED` | Another task took over first; the old permission is void | Ask the user to refresh the **Take over** list and allow it again if they agree, then `claim` with the latest revision |
| `DUPLICATE_ACTION` | The same real action is already recorded under another operation ID. Comments: this revision was executed or is being prepared. External files: same file and same bytes, whether written `signup.md` or `file:signup.md`, and whether recorded before an upgrade or by an earlier owner | Never redo it under a new ID. Look up the original with `op: "operation"` and act on its state. Only exception: a comment operation that failed before running, is marked for review and had no effect may be recorded again with a new ID and the latest target version |
| `OPERATION_ID_USED` | The progress area already has a receipt for this `operationId` | Check whether the original took effect. Use a new ID only for a new action |
| `OPERATION_NOT_FOUND` | No such operation: not recorded, or belongs to another item | Check the list with `op: "operation"`; `prepare` only if it was never recorded |
| `INVALID_ARGS` | Missing or extra fields, bad IDs or values. `field` names the argument, `expected` the format and `manual` the manual page | Follow `field` / `expected` |
| `CURSOR_INVALID` | The page cursor for `op: "operation"` is invalid or belongs to another task or item | Remove `cursor` and start from the first page |
| `ACTION_REMOVED` | You called `transfer`, which no longer exists | The user allows it on the board page of the task taking over, and that task's agent calls `claim` |
| `IDENTITY_NOT_ALLOWED` | A restricted outside identity cannot take over or write | Work from an ordinary task or tell the user |
| `READ_ONLY_CONTEXT` | A read-only folder, a folder not on this computer, or a temporary board | Tell the user and work in a writable local task folder |
| `NOT_ENABLED` | Managing is not enabled on this board | Ask the user to click **Start managing from this task** on this task's board page, then `enable` |
| `MANAGED_WRITE_REJECTED` | Direct change to a managed progress element, or `board_comment_action` on a managed comment | The current owner uses `prepare` → `execute` in `board_checkpoint`. Other elements and comments work as usual |
| `MANAGED_ITEM_LOCKED` | Another route writing `board_progress` touched a managed item's state, receipt or ownership | Do not change managed items the old way; use `prepare` → `execute` |
| `OPERATION_REQUIRED` | An event for a managed item was sent directly with `board_progress` | The current owner uses `prepare` → `execute` in `board_checkpoint` |
| `UNKNOWN_ACTION` | `action` is not allowed | Use `enable`, `claim`, `confirm`, `status`, `prepare`, `execute`, `reconcile` or `sync` |
| `REQUEST_ID_MISMATCH` | In a `progress` operation, `event.requestId` differs from `operationId` | Use the same ID for both |
| `TARGET_MISMATCH` | In a `progress` operation, `itemId` or `recordId` does not match the binding | Check both IDs; do not write to another item |
| `RESUME_UNAVAILABLE` / `STORAGE_UNAVAILABLE` with `reason: "NO_SECURE_RANDOM"` | The host cannot supply secure random numbers, so no token or binding can be issued | Retry later. This read cannot be used to confirm; do not move the position based on it |
| `EXTERNAL_EXECUTION_FORBIDDEN` | `execute` on a `kind: external` operation | The plugin only records external actions; do it yourself. For a project file, then check its bytes with `reconcile`. Other targets can only be marked `unknown`; if you cannot do it or are unsure, tell the user |
| `OPERATION_UNKNOWN` | The result cannot be determined: it was interrupted and there is no way to check | Do not redo it, not even under a new ID. Describe the step clearly and have the user check |
| `OPERATION_REVIEW` | The step needs a review: the target was edited or reverted, or its version changed | Do not redo it. Look at the evidence with `board_read { "op": "operation" }`, tell the user what changed, and `prepare` again as they decide |
| `OPERATION_VERSION_CONFLICT` | Your operation version is not the latest; the step moved on elsewhere | Get the latest version and state with `board_read { "op": "operation" }` before deciding; do not just retry |
| `STALE_GENERATION` | Your `generation` is not the current one: another task took over, or you took over and still use a number from an old reply. During a catch-up it can also mean that the checkpoint just changed | Former owner: stop writing this item and tell the user it was taken over. Current owner: read `status` for the latest `generation` and `revision`, and drop old windows and arguments |
| `OPERATION_STALE_GENERATION` | The step was prepared by an earlier owner, or before you took over | It cannot be reused. Find out whether it took effect; if it is still needed, `prepare` with your own new operation ID |
| `SYNC_NOT_APPLICABLE` | The step is not a progress operation that took effect (not run yet, or a comment or external one) | `sync` only updates the snapshot for progress operations that took effect. Check its state with `board_read { "op": "operation" }` |
