CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  is_temporary INTEGER NOT NULL DEFAULT 0,
  show_in_list INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  is_worktree INTEGER NOT NULL DEFAULT 0,
  parent_workspace_id TEXT,
  worktree_branch TEXT,
  auto_worktree INTEGER NOT NULL DEFAULT 0,
  auto_worktree_base_branch TEXT,
  pr_number INTEGER,
  pr_url TEXT,
  pr_state TEXT,
  pr_base_branch TEXT,
  is_session INTEGER NOT NULL DEFAULT 0,
  remote_host_id TEXT,
  pinned_references TEXT,
  project_card TEXT,
  project_config TEXT,
  archived_at TEXT,
  icon TEXT,
  additional_paths TEXT
);

CREATE TABLE chat_threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  model TEXT,
  is_generating BOOLEAN DEFAULT FALSE,
  reasoning_effort TEXT DEFAULT 'medium',
  metadata TEXT DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  fast_mode INTEGER,
  prompt_app_id TEXT,
  tools TEXT,
  is_favorited INTEGER DEFAULT 0,
  is_incognito INTEGER DEFAULT 0,
  is_favorite_pinned INTEGER DEFAULT 0,
  favorite_pinned_order INTEGER,
  sidebar_pin_slot INTEGER,
  enable_artifacts INTEGER DEFAULT 0,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  artifact_workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  skill_ids TEXT,
  tools_compact_view INTEGER,
  parent_thread_id TEXT
);

CREATE TABLE chat_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  parent_id TEXT,
  slot_id TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  message TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  metadata TEXT DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  parent_tool_call_id TEXT,
  FOREIGN KEY (thread_id) REFERENCES chat_threads(id) ON DELETE CASCADE
);

CREATE TABLE thread_trash (
  thread_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  workspace_id TEXT,
  artifact_workspace_id TEXT,
  message_count INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
