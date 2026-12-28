// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { ATTUNE_MEMORY_COLUMNS, ATTUNE_MEMORY_TRIGGERS } from '../packages/core/src/db.ts';

test('canonical transcript persistence schema changes only by explicit decision', () => {
  const schema = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url));
  assert.equal(
    createHash('sha256').update(schema).digest('hex'),
    // 2026-12-26: 1.0 storage/query covering index suite — drop redundant
    // idx_messages_session; upgrade idx_messages_ts (chronological ASC for 0.x
    // session compatibility + forward/reverse B-tree covering), idx_messages_time,
    // idx_messages_main_timeline, idx_sessions_project_start, and
    // idx_tr_failure_session to covering; add partial covering idx_messages_cwd.
    // Zero table or column changes.
    '22fa27d1047e0170b7daa5bf754503fafee22a9a056db07fc40decb823574448',
  );
});

test('attune memory-layer expectations derive from schema.sql', () => {
  // The attune compatibility check derives its expected memory-layer shape
  // from schema.sql at module load. Pin the derivation result so a schema
  // evolution (or a format change that breaks the derivation) surfaces here
  // as an explicit decision, never as a silent behavior change.
  assert.deepEqual([...ATTUNE_MEMORY_COLUMNS], [
    'id', 'session_id', 'project', 'message_start', 'message_end',
    'path', 'anchors', 'summary', 'created_at', 'deleted_at', 'deleted_reason',
  ]);
  assert.deepEqual([...ATTUNE_MEMORY_TRIGGERS], [
    'memories_fts_ai', 'memories_fts_ad', 'memories_fts_au',
  ]);
});
