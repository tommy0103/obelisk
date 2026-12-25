// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { homedir } from 'node:os';
import { join } from 'node:path';

import { createDshProvider } from './deepseek.ts';
import type { ProviderAdapter } from './types.ts';

const SOURCE = 'dsbot';
// v2 replays usage: cache writes were missing from `input_tokens`.
const DSBOT_CANONICAL_TRANSCRIPT_MARKER = '__dsbot_canonical_transcript_v2__';

export function createDsBotProvider({
  homeDir = homedir(),
  rootDir = join(homeDir, '.ds-bot', 'sessions'),
}: {
  homeDir?: string;
  rootDir?: string;
} = {}): ProviderAdapter {
  return createDshProvider({
    rootDir,
    config: {
      source: SOURCE,
      displayName: 'DS Bot',
      vendor: 'Fei2411',
      color: '#06b6d4',
      indexVersionMarker: DSBOT_CANONICAL_TRANSCRIPT_MARKER,
    },
  });
}
