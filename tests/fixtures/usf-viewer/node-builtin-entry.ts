// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Built by tests/usf-viewer.test.mjs to prove the viewer build refuses Node
// builtins instead of silently replacing them with empty modules.

import { join } from 'node:path';

export const joined = join('a', 'b');
