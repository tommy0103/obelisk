# OpenCode fixtures

`real-store-rows.json` is the original PR's sanitized store-row capture. Its V1
rows describe retained legacy history (the session reports version 1.17.7), not
all writers shipped in v1.19.3.

`real-v2-prompt.json` is a sanitized structural capture from one real
OpenCode 2.1.4 store: one session row, one user message carrying `skills` and a
`text/plain` file attachment, and one assistant message with two tool calls.
All free text, paths, identifiers, and attachment bytes were replaced with
placeholders; nesting, field names, data types, and enums are preserved. The
regression tests separately verify the actual schemas and modern writer used by
these pinned official releases:

- v1.19.3: `e3c4eb242585dcd77be1a867391b7c25fd47ce52`
- v2.0.32: `843a6c514e606b436a7fe713422ace0a93ad3d61`
- v2.6.7: `e78283a2217c8c7501c5b45a4687ab1781f8e8c2`

## Pinned upstream schema fixtures

The `upstream-*.sql` files contain the literal SQL passed
to `tx.run()` in each commit's `packages/core/src/database/schema.gen.ts`, in
source order, with template-literal backtick escapes and trailing whitespace removed. They retain the
upstream MIT license and include the real constraints and indexes (notably
`part_session_idx`). The tests create new on-disk stores from this SQL and insert
only sanitized or synthetic data; no local history is read by the tests.

The source contracts were checked in `packages/core/src/session/sql.ts` and
`projector.ts`: v1.19.3 already writes modern `session_message` rows under the
`session` metadata table. v2.0.32 uses `session_v2` for that metadata. Its
`20260804233008_loose_psylocke.ts` migration renames the pre-split V2 table in
place. Format selection must therefore be per session, not inferred solely
from the metadata table name. Native shell fixtures follow
`packages/schema/src/shell.ts` and `packages/core/src/session/message-updater.ts`
at the pinned v2 commit, including structured Output and native exit states.

## Captured structure & schemas

`real-split-v2.6.6.json` contains a field-allowlisted extract from a read-only
OpenCode store. The session row reported `2.6.6`. The selected assistant message
had empty inline content and exactly three parts: reasoning, text and a completed
tool. The message and part rows retain their ordinal order, foreign-key and
call-ID relationships, and relative times (shifted to a common origin). The
session/project scaffolding used to load these rows is synthetic.

All free text, identifiers, model, agent, tool name, arguments and result text
are placeholders. Cost, token counts and sequence are normalized. Opaque
`native` and `metadata` objects are empty; unlisted fields, including any bytes,
URLs and provider-specific keys, are omitted. Only this sanitized sample is
distributed under the repository license. The separate v2.6.7 DDL reproduces
all 72 `tx.run()` statements from the pinned MIT-licensed upstream schema.

The original row capture exercises these relational layouts:
- Legacy: `session`, `message`, `part` tables covering user turns, assistant reasoning,
  text, tool execution (`read`), and step tokens in `step-finish`.
- V2: `session_v2`, `session_message` tables covering user turns, model switches
  (`Model.Ref` objects `{ id, providerID }`), agent switches, assistant
  reasoning/text/tools, compaction summaries, and subagent parent-child relations.

## Sanitization and transformations

To protect privacy and remove environment-specific traces while preserving exact
structural fidelity:
- All personal home paths and developer directories have been sanitized to
  generic project workspaces (`/workspace/v1-project`, `/workspace/v2-project`).
- Authentic `Model.Ref` object structures (`{ id, providerID }`) are preserved in
  V2 assistant messages and switch cards, matching upstream schema types.
- Relational foreign keys (`session_id`, `message_id`, `callID`, `parent_id`),
  timestamps, token accounting, and tool states are faithfully retained.

## Synthetic adversarial test fixtures

Synthetic adversarial edge cases (such as textless step-finish accounting,
part-level reverts on multi-part user messages, database concurrency race
conditions, and spoofed provenance lookup attempts) are generated programmatically
within `tests/opencode-provider.test.mjs` with explicit test-level assertions.
