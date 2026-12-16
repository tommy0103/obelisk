// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

const scope = ['sessionId', 'sessions', 'project', 'after', 'before', 'branch', 'source'];

export const QUERY_CONTRACT = {
  help: { signature: 'help(target?)', options: [], returns: 'Discovery directory or contract' },
  sql: { signature: 'sql(statement, ...params)', options: [], returns: 'Array<row>' },
  search: { signature: 'search(text, opts?)', options: ['limit', 'sessionId', 'project', 'projectPath', 'after', 'before', 'cwd', 'source', 'includeMeta', 'includeInactive', 'contextLimit', 'snippetTokens', 'fallback'], returns: 'Array<{ message, session, rank, context }>' },
  messages: { signature: 'messages(optsOrUuid)', options: ['uuid', 'around', 'sessionId', 'relation', 'beforeCount', 'afterCount', 'after', 'before', 'limit', 'cursor', 'agentId', 'contentTypes', 'includeMeta', 'includeInactive', 'includeSession'], returns: '{ anchor, messages, session, hasMore, nextCursor } | null' },
  recentMessages: { signature: 'recentMessages(opts)', options: ['sessionId', 'before', 'limit', 'contentTypes', 'roles', 'source', 'gate'], returns: 'Array<message>' },
  context: { signature: 'context(uuid, opts?)', options: ['includeInactive'], returns: '{ message, parentChain, session, subagent, workflow } | null' },
  trace: { signature: 'trace(uuid, opts?)', options: ['includeInactive'], returns: 'Array<message>' },
  thread: { signature: 'thread(sessionId, opts?)', options: ['includeMeta', 'includeInactive'], returns: 'Array<message>' },
  subagents: { signature: 'subagents(optsOrSessionIdOrLimit?)', options: [...scope, 'limit'], returns: 'Array<subagent & { messageCount }>' },
  workflows: { signature: 'workflows(optsOrSessionIdOrLimit?)', options: [...scope, 'limit'], returns: 'Array<workflow>' },
  workflowTree: { signature: 'workflowTree(runId)', options: [], returns: '{ ...workflow, result, agents } | null' },
  fileHistory: { signature: 'fileHistory(filePath, opts?)', options: ['limit', 'after', 'before', 'source', 'includeInactive'], returns: 'Array<{ toolCall, session, timestamp, visibility }>' },
  failures: { signature: 'failures(optsOrSessionIdOrLimit?)', options: [...scope, 'limit', 'includeInactive'], returns: 'Array<{ toolCall, result, session, nextMessages, visibility }>' },
  sessions: { signature: 'sessions(optsOrSessionIdOrLimit?)', options: [...scope, 'limit'], returns: 'Array<session>' },
  recent: { signature: 'recent(optsOrSessionIdOrLimit?)', options: [...scope, 'limit'], returns: 'Array<session>' },
  summaries: { signature: 'summaries(optsOrSessionIdOrLimit?)', options: [...scope, 'limit', 'includeInactive'], returns: 'Array<summary & { session_title, project }>' },
  raw: { signature: 'raw(uuid, opts?)', options: ['offset', 'limit', 'includeInactive'], returns: '{ text, totalLength, offset, limit, hasMore, visibility } | null' },
  memories: { signature: 'memories(optsOrSessionIdOrLimit?)', options: [...scope, 'limit', 'query'], returns: 'Array<memory & { rank? }>' },
  overview: { signature: 'overview(optsOrProjectOrLimit?)', options: ['project', 'limit', 'projectLimit', 'memoryLimit'], returns: '{ current, current_project, projects, totals }' },
};

export const PUBLIC_TABLES = ['sessions', 'messages', 'tool_calls', 'tool_results', 'subagents', 'workflows', 'workflow_agents', 'summaries', 'memories', 'index_state', 'messages_fts', 'memories_fts'];
