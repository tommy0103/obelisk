// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { join } from 'node:path';

// Variables that locate a store ahead of the home directory, local or remote. A
// value inherited from the developer's shell would point a test at their real
// sessions.
const STORE_ENV_KEYS = [
  'CODEXHOST_DATA_DIR',
  'CODEX_HOME',
  'DSH_HOME',
  'HERMES_HOME',
  'KIMI_CODE_HOME',
  'MAVIS_DATA_DIR',
  'MINIMAX_DATA_DIR',
  'OBELISK_HOME',
  'OBELISK_REMOTE_ALLOW_INSECURE_HTTP',
  'OBELISK_REMOTE_TOKEN',
  'OBELISK_REMOTE_URL',
  'OBELISK_USE_XDG',
  'OPENCODE_DB',
  'PI_CODING_AGENT_DIR',
  'PI_CODING_AGENT_SESSION_DIR',
  'XDG_DATA_HOME',
];

/**
 * Point every per-user location in `env` at `home`, in place. On Windows the
 * home directory is not enough: Hermes and Kiro read %LOCALAPPDATA%, Copilot and
 * Devin read %APPDATA%. Set a variable a test needs after this call.
 */
export function isolateEnv(env, home) {
  for (const key of STORE_ENV_KEYS) delete env[key];
  return Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
  });
}
