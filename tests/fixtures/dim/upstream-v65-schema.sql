-- Extracted verbatim from arcships/dim commit 9a24b6d9c9396f61884c928b1c52924aefc87aee
-- Format version: 65 (crates/dim-app-server/src/storage/{sqlite,text,members,arrays,identities}.rs)
-- Retained under upstream repository license.

-- sqlite.rs::SCHEMA
CREATE TABLE agent_store_format (version INTEGER NOT NULL PRIMARY KEY CHECK (version = 65));
CREATE TABLE settings_documents (source TEXT NOT NULL PRIMARY KEY, version INTEGER NOT NULL CHECK(version > 0), document TEXT NOT NULL, imported_revision TEXT NOT NULL);
CREATE TABLE provider_imports (kind TEXT NOT NULL, id TEXT NOT NULL, source_schema TEXT NOT NULL, source_version INTEGER NOT NULL, source_digest TEXT NOT NULL, PRIMARY KEY (kind, id));
CREATE TABLE providers (provider_id TEXT NOT NULL PRIMARY KEY, version INTEGER NOT NULL CHECK(version > 0), record TEXT NOT NULL);
CREATE TABLE provider_bundle (provider_id TEXT PRIMARY KEY, fingerprint TEXT, definition_fingerprint TEXT, pending INTEGER NOT NULL CHECK(pending IN (0,1)), attempted INTEGER NOT NULL, naming_revision TEXT NOT NULL);
CREATE TABLE provider_catalog_revision (id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL, activation INTEGER NOT NULL);
CREATE TABLE provider_sources (revision TEXT NOT NULL UNIQUE, image BLOB NOT NULL);
CREATE TABLE provider_bases (provider_id TEXT PRIMARY KEY REFERENCES providers(provider_id) ON DELETE CASCADE, revision TEXT NOT NULL REFERENCES provider_sources(revision));
CREATE TABLE provider_models (provider_id TEXT NOT NULL REFERENCES providers(provider_id) ON DELETE CASCADE, model_id TEXT NOT NULL, source TEXT NOT NULL, position INTEGER NOT NULL, entry TEXT NOT NULL, PRIMARY KEY(provider_id,model_id,source));
CREATE INDEX provider_models_by_model ON provider_models(model_id,provider_id);
CREATE INDEX provider_models_by_position ON provider_models(provider_id,source,position);
CREATE TABLE provider_names (provider_id TEXT NOT NULL REFERENCES providers(provider_id) ON DELETE CASCADE, model_id TEXT NOT NULL, display_name TEXT NOT NULL, label TEXT, zdr INTEGER NOT NULL, PRIMARY KEY(provider_id,model_id));
CREATE TABLE provider_model_state (provider_id TEXT NOT NULL REFERENCES providers(provider_id) ON DELETE CASCADE, model_id TEXT NOT NULL, field TEXT NOT NULL, position INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(provider_id,model_id,field));
CREATE TABLE provider_name_keys (provider_id TEXT NOT NULL, key TEXT NOT NULL, model_id TEXT NOT NULL, PRIMARY KEY(provider_id,key,model_id), FOREIGN KEY(provider_id,model_id) REFERENCES provider_names(provider_id,model_id) ON DELETE CASCADE);
CREATE TABLE provider_selections (scope TEXT NOT NULL PRIMARY KEY, version INTEGER NOT NULL CHECK(version > 0), provider_id TEXT NOT NULL, model_id TEXT NOT NULL);
CREATE TABLE agent_sessions (session_id TEXT NOT NULL PRIMARY KEY, config TEXT NOT NULL, created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0), leader_session_id TEXT REFERENCES agent_sessions(session_id), origin TEXT NOT NULL DEFAULT 'unknown' CHECK (origin IN ('client', 'acp', 'internal', 'unknown', 'automation')));
CREATE INDEX agent_sessions_by_leader ON agent_sessions(leader_session_id);
CREATE TABLE agents(agent_id TEXT PRIMARY KEY, profile TEXT NOT NULL, is_default INTEGER NOT NULL CHECK(is_default IN (0, 1)), owner_session_id TEXT REFERENCES agent_sessions(session_id));
CREATE UNIQUE INDEX agents_default_unique ON agents(is_default) WHERE is_default = 1;
CREATE INDEX agents_by_owner ON agents(owner_session_id);
CREATE TABLE session_owners(session_id TEXT PRIMARY KEY REFERENCES agent_sessions(session_id), agent_id TEXT NOT NULL REFERENCES agents(agent_id), protocol_version INTEGER NOT NULL CHECK(protocol_version IN (1, 2, 3, 4)));
CREATE TABLE session_launch_keys (launch_id TEXT NOT NULL PRIMARY KEY, fingerprint TEXT NOT NULL, session_id TEXT, policy TEXT, worktree TEXT, published INTEGER NOT NULL DEFAULT 0 CHECK(published IN (0, 1)), created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0));
CREATE TABLE timeline_branches (session_id TEXT NOT NULL, branch_id TEXT NOT NULL, info TEXT NOT NULL, sequence INTEGER NOT NULL CHECK (sequence >= 0), PRIMARY KEY (session_id, branch_id), FOREIGN KEY (session_id) REFERENCES agent_sessions(session_id));
CREATE TABLE timeline_content (session_id TEXT NOT NULL, hash BLOB NOT NULL CHECK (length(hash) = 32), kind TEXT NOT NULL, body TEXT NOT NULL, refs TEXT, encoding INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (session_id, hash), FOREIGN KEY (session_id) REFERENCES agent_sessions(session_id));
CREATE TABLE timeline_events (session_id TEXT NOT NULL, branch_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK (sequence > 0), last_sequence INTEGER NOT NULL CHECK (last_sequence >= sequence), batch_end INTEGER NOT NULL CHECK (batch_end >= last_sequence), kind TEXT NOT NULL, body TEXT NOT NULL, uuid_id INTEGER NOT NULL CHECK (uuid_id IN (0, 1)), event_id BLOB, context_render INTEGER NOT NULL DEFAULT 0, context_state INTEGER NOT NULL DEFAULT 0, request_id BLOB, turn_id BLOB, input_id BLOB, submission_id BLOB, scope_kind TEXT, scope_timeline TEXT, scope_id TEXT, scope_status TEXT, epoch TEXT, source_branch INTEGER, source_sequence INTEGER, branch_interrupt INTEGER NOT NULL DEFAULT 0 CHECK (branch_interrupt IN (0, 1)), has_user INTEGER NOT NULL DEFAULT 0 CHECK (has_user IN (0, 1)), CHECK (uuid_id = 0 OR (event_id IS NOT NULL AND length(event_id) = 16)), PRIMARY KEY (session_id, branch_id, sequence), FOREIGN KEY (session_id, branch_id) REFERENCES timeline_branches(session_id, branch_id));
CREATE TABLE timeline_snapshots (session_id TEXT NOT NULL, branch_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK (sequence > 0), interpreter TEXT NOT NULL, uuid_id INTEGER NOT NULL CHECK (uuid_id IN (0, 1)), event_id BLOB NOT NULL CHECK (uuid_id = 0 OR length(event_id) = 16), state TEXT NOT NULL, PRIMARY KEY (session_id, branch_id, interpreter, sequence), FOREIGN KEY (session_id, branch_id, sequence) REFERENCES timeline_events(session_id, branch_id, sequence));
CREATE INDEX session_owners_by_agent ON session_owners(agent_id, protocol_version, session_id);
CREATE INDEX timeline_events_by_id ON timeline_events(session_id, uuid_id, event_id) WHERE event_id IS NOT NULL;
CREATE INDEX timeline_events_branch_interrupts ON timeline_events(session_id, branch_id, sequence) WHERE branch_interrupt = 1;
CREATE INDEX timeline_events_requests ON timeline_events(session_id, branch_id, kind, request_id, sequence) WHERE request_id IS NOT NULL;
CREATE INDEX timeline_events_inputs ON timeline_events(session_id, branch_id, kind, input_id, sequence) WHERE input_id IS NOT NULL;
CREATE INDEX timeline_events_users ON timeline_events(session_id, branch_id, kind, sequence) WHERE has_user = 1;
CREATE INDEX timeline_input_submissions ON timeline_events(session_id, branch_id, submission_id, sequence) WHERE kind = 'input/message' AND submission_id IS NOT NULL;
CREATE INDEX timeline_events_turns ON timeline_events(session_id, branch_id, kind, turn_id, sequence) WHERE turn_id IS NOT NULL;
CREATE INDEX timeline_events_scopes ON timeline_events(session_id, branch_id, kind, scope_kind, scope_timeline, scope_id, scope_status, sequence) WHERE kind = 'context/scope';
CREATE INDEX timeline_events_source_positions ON timeline_events(session_id, branch_id, kind, epoch, source_branch, source_sequence, sequence) WHERE kind = 'context-usage/recovered';
CREATE INDEX timeline_events_context ON timeline_events(session_id, branch_id, sequence) WHERE context_render = 1 OR context_state = 1;
CREATE TABLE session_files (file_id TEXT NOT NULL PRIMARY KEY, node TEXT, writer TEXT);
CREATE TABLE session_file_owners (session_id TEXT NOT NULL REFERENCES agent_sessions(session_id), file_id TEXT NOT NULL REFERENCES session_files(file_id), PRIMARY KEY (session_id, file_id));
CREATE INDEX session_file_owners_by_file ON session_file_owners(file_id);
CREATE TABLE session_grants (session_id TEXT NOT NULL REFERENCES agent_sessions(session_id), path TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('file', 'dir')), mode TEXT NOT NULL CHECK (mode IN ('read', 'write')), PRIMARY KEY (session_id, path));
CREATE TABLE session_output_owners (session_id TEXT NOT NULL REFERENCES agent_sessions(session_id), path TEXT NOT NULL, PRIMARY KEY (session_id, path));
CREATE INDEX session_output_owners_by_path ON session_output_owners(path);
CREATE TABLE worktree_directories (repository TEXT NOT NULL, root TEXT NOT NULL, last_used_at_ms INTEGER, PRIMARY KEY (repository, root));
CREATE TABLE session_worktrees (session_id TEXT NOT NULL REFERENCES agent_sessions(session_id), repository TEXT NOT NULL, root TEXT NOT NULL, subtree TEXT NOT NULL, source_cwd TEXT, PRIMARY KEY (session_id, repository, root), FOREIGN KEY (repository, root) REFERENCES worktree_directories(repository, root));
CREATE INDEX session_worktrees_by_directory ON session_worktrees(repository, root, session_id);
CREATE INDEX session_worktrees_origins ON session_worktrees(session_id, repository, root) WHERE source_cwd IS NOT NULL;
CREATE TABLE session_metadata (session_id TEXT NOT NULL PRIMARY KEY REFERENCES agent_sessions(session_id), revision INTEGER NOT NULL CHECK (revision > 0), title TEXT, title_source TEXT CHECK (title_source IN ('auto', 'manual')), CHECK ((title IS NULL) = (title_source IS NULL)));
CREATE TABLE session_catalog (session_id TEXT NOT NULL PRIMARY KEY REFERENCES agent_sessions(session_id), updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0), preview TEXT, cwd TEXT NOT NULL);
CREATE INDEX session_catalog_by_activity ON session_catalog(updated_at_ms DESC, session_id);
CREATE INDEX session_catalog_with_preview ON session_catalog(updated_at_ms DESC, session_id) WHERE preview IS NOT NULL;
CREATE INDEX session_catalog_by_workspace ON session_catalog(cwd, updated_at_ms DESC, session_id);

-- text.rs::SCHEMA
CREATE TABLE timeline_text (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, branch_id TEXT NOT NULL, first_sequence INTEGER NOT NULL CHECK (first_sequence > 0), last_sequence INTEGER NOT NULL CHECK (last_sequence >= first_sequence), property INTEGER NOT NULL CHECK (property IN (0, 1)), partition_key BLOB NOT NULL, UNIQUE(session_id, branch_id, first_sequence, property));
CREATE INDEX timeline_text_partition ON timeline_text(session_id, branch_id, property, partition_key, first_sequence);
CREATE VIRTUAL TABLE timeline_text_fts USING fts5(text, content='', contentless_delete=1, detail=none, tokenize='trigram case_sensitive 1');
CREATE TRIGGER timeline_text_delete AFTER DELETE ON timeline_text BEGIN DELETE FROM timeline_text_fts WHERE rowid=old.id; END;
CREATE TABLE timeline_text_watermarks (session_id TEXT NOT NULL, branch_id TEXT NOT NULL, indexed_through INTEGER NOT NULL CHECK (indexed_through >= 0), PRIMARY KEY (session_id, branch_id));

-- members.rs::SCHEMA
CREATE TABLE timeline_member_nodes (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence > 0), left_id INTEGER, right_id INTEGER, height INTEGER NOT NULL CHECK(height BETWEEN 1 AND 64));
CREATE TABLE timeline_member_roots (session_id TEXT NOT NULL, branch_id TEXT NOT NULL, index_id TEXT NOT NULL, group_key BLOB NOT NULL, sequence INTEGER NOT NULL CHECK(sequence >= 0), root_id INTEGER, PRIMARY KEY(session_id,branch_id,index_id,group_key,sequence));
CREATE TABLE timeline_member_origins (session_id TEXT NOT NULL, branch_id TEXT NOT NULL, index_id TEXT NOT NULL, match_key BLOB NOT NULL, sequence INTEGER NOT NULL CHECK(sequence > 0), group_key BLOB NOT NULL, PRIMARY KEY(session_id,branch_id,index_id,match_key,sequence,group_key));
CREATE TABLE timeline_member_terminals (session_id TEXT NOT NULL, branch_id TEXT NOT NULL, index_id TEXT NOT NULL, match_key BLOB NOT NULL, sequence INTEGER NOT NULL CHECK(sequence > 0), PRIMARY KEY(session_id,branch_id,index_id,match_key));

-- members.rs::INDEXES
CREATE INDEX timeline_member_nodes_by_session ON timeline_member_nodes(session_id);

-- arrays.rs::SCHEMA
CREATE TABLE timeline_array_elements (session_id TEXT NOT NULL, array_id BLOB NOT NULL CHECK(length(array_id) = 32), element_index INTEGER NOT NULL CHECK(element_index >= 0), content_ref BLOB NOT NULL CHECK(length(content_ref) = 32), array_length INTEGER, PRIMARY KEY(session_id, array_id, element_index), CHECK((element_index = 0 AND array_length IS NOT NULL AND array_length > 0) OR (element_index > 0 AND array_length IS NULL)));

-- identities.rs::SCHEMA
CREATE TABLE timeline_output_ids (session_id TEXT NOT NULL,uuid_id INTEGER NOT NULL CHECK(uuid_id IN (0, 1)),event_id BLOB NOT NULL CHECK(uuid_id = 0 OR length(event_id) = 16),branch_id TEXT NOT NULL,physical_sequence INTEGER NOT NULL CHECK(physical_sequence > 0),logical_sequence INTEGER NOT NULL CHECK(logical_sequence >= physical_sequence),PRIMARY KEY(session_id,uuid_id,event_id));
CREATE INDEX timeline_output_ids_by_position ON timeline_output_ids(session_id,branch_id,physical_sequence,logical_sequence,uuid_id,event_id);

INSERT INTO agent_store_format VALUES (65);
