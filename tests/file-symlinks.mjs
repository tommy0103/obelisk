// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Windows creates a file symlink only with Developer Mode or an elevated shell.
// A test that needs one passes this as its `skip` option, so it still runs
// wherever the link can be made. Directory links need no skip: pass 'junction'.
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeTempDir } from './temp-dirs.mjs';

function probe() {
  const dir = makeTempDir('obelisk-symlink-probe-');
  const target = join(dir, 'target');
  writeFileSync(target, '');
  try {
    symlinkSync(target, join(dir, 'link'), 'file');
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    return 'creating a file symlink needs Windows Developer Mode or an elevated shell (EPERM)';
  }
  return false;
}

export const fileSymlinkSkip = probe();
