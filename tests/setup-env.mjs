// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// `npm test` loads this module with --import, before a test file's own imports:
// core resolves some default roots at module load. It gives each test-file
// process an empty home, so in-process code never reads the developer's sessions.
import { isMainThread } from 'node:worker_threads';

import { isolateEnv } from './isolated-env.mjs';
import { makeTempDir } from './temp-dirs.mjs';

// The runner (--test) only starts the test-file processes. A worker inherits
// --import along with the environment its test prepared; leave that one alone.
if (isMainThread && !process.execArgv.includes('--test')) {
  isolateEnv(process.env, makeTempDir('obelisk-test-home-'));
}
