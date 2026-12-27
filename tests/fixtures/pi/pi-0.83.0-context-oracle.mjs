/*
 * Test-only transcription of the Pi 0.83.0 context algorithms:
 * https://github.com/earendil-works/pi/blob/v0.83.0/packages/coding-agent/src/core/session-manager.ts
 * https://github.com/earendil-works/pi/blob/v0.83.0/packages/agent/src/harness/session/session.ts
 *
 * MIT License
 *
 * Copyright (c) 2025 Mario Zechner
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

export const PI_CONTEXT_ORACLE_VERSION = '0.83.0';

function buildEntryIndex(entries, byId) {
  if (byId) return byId;
  const index = new Map();
  for (const entry of entries) index.set(entry.id, entry);
  return index;
}

export function buildCodingAgentSessionPath(entries, leafId, byId) {
  const index = buildEntryIndex(entries, byId);
  let leaf;
  if (leafId === null) return [];
  if (leafId) leaf = index.get(leafId);
  leaf ??= entries[entries.length - 1];
  if (!leaf) return [];

  const path = [];
  let current = leaf;
  while (current) {
    path.push(current);
    current = current.parentId ? index.get(current.parentId) : undefined;
  }
  path.reverse();
  return path;
}

export function pi083LeafId(entries) {
  let leafId = null;
  for (const entry of entries) {
    leafId = entry.type === 'leaf' ? entry.targetId : entry.id;
  }
  return leafId;
}

function evidence(kind, source, role, content) {
  return JSON.stringify({ kind, source, role, content });
}

// The Pi branch oracle selects the active root-to-leaf path. Obelisk stores
// entries in durable physical order, preserving pre-compaction turns on the
// active branch and materializing retainedTail only when a compaction entry is
// an orphan checkpoint root whose pre-compaction entries were omitted from the file.
export function projectBranchEvidence(physicalEntries, branchEntries, { visibility = 'visible' } = {}) {
  const byId = buildEntryIndex(physicalEntries);
  const activeIds = new Set(branchEntries.map(entry => entry.id));
  const wantVisible = visibility === 'visible';
  return physicalEntries.filter(entry => activeIds.has(entry.id) === wantVisible).flatMap((entry) => {
    if (entry.type === 'message') {
      return [evidence('message', null, entry.message.role, entry.message.content)];
    }
    if (entry.type === 'branch_summary') {
      return [evidence('summary', 'pi:branch_summary', null, entry.summary)];
    }
    if (entry.type === 'compaction') {
      const hasPhysicalParent = entry.parentId !== null && byId.has(entry.parentId);
      return [
        evidence('summary', 'pi:compaction', null, entry.summary),
        ...(hasPhysicalParent ? [] : (entry.retainedTail ?? [])).map(message => (
          evidence('message', null, message.role, message.content)
        )),
      ];
    }
    return [];
  });
}
