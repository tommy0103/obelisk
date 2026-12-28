// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const artifact = join(repoRoot, 'dist', 'obelisk-skill');
const AGENT_SKILL_DESCRIPTION_MAX_CHARS = 1024;

function extractFrontmatterDescription(markdown) {
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  assert.ok(fmMatch, 'SKILL.md must begin with YAML frontmatter');
  const lines = fmMatch[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(/^description:\s*(.*)$/);
    if (!match) continue;
    const rest = match[1].trim();
    if (rest && !/^[>|][-+]?$/.test(rest)) {
      return rest.replace(/^(['"])(.*)\1$/, '$2').trim();
    }
    const blockLines = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      if (/^[ \t]+/.test(lines[j])) {
        blockLines.push(lines[j].trim());
      } else if (lines[j].trim() === '') {
        blockLines.push('');
      } else {
        break;
      }
    }
    return blockLines.join(' ').replace(/\s+/g, ' ').trim();
  }
  return '';
}

test('build:skill produces a docs-only skill that delegates execution to the CLI', () => {
  execFileSync(npmCommand, ['run', 'build:skill'], {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    stdio: 'pipe',
  });

  assert.equal(existsSync(join(artifact, 'SKILL.md')), true);
  assert.equal(existsSync(join(artifact, 'references', 'api-reference.md')), true);
  assert.equal(existsSync(join(artifact, 'package.json')), true);
  assert.equal(existsSync(join(artifact, 'scripts')), false, 'skill must not ship a second runtime');

  const skill = readFileSync(join(artifact, 'SKILL.md'), 'utf8');
  const schema = readFileSync(join(artifact, 'references', 'schema.md'), 'utf8');
  assert.match(skill, /Bash\(obelisk --search \*\)/);
  assert.doesNotMatch(skill, /Bash\(obelisk:\*\)/, 'skill must not grant broad Bash(obelisk:*) permission');
  assert.doesNotMatch(skill, /^\s*-\s*Write$/m, 'skill must not pre-approve Write');
  assert.match(skill, /obelisk --query \/tmp\/obq-<unique-id>\/query\.mjs/);
  assert.match(skill, /obelisk --attune /);
  assert.match(skill, /sandbox_permissions: "require_escalated"/);
  assert.match(skill, /never\s+(?:degrade|fall back) to a stale, read-only index/i);
  assert.doesNotMatch(skill, /\$SKILL_DIR\/scripts\/runtime\.js/);
  assert.doesNotMatch(`${skill}\n${schema}`, /scripts\//);

  for (const relPath of ['SKILL.md', 'skill-doc/SKILL.md', 'packages/dsh-plugin/skill/SKILL.md']) {
    const desc = extractFrontmatterDescription(readFileSync(join(repoRoot, relPath), 'utf8'));
    assert.ok(desc.length > 0, `${relPath} frontmatter description must be non-empty`);
    assert.ok(
      desc.length <= AGENT_SKILL_DESCRIPTION_MAX_CHARS,
      `${relPath} frontmatter description is ${desc.length} chars (Agent Skills limit: ${AGENT_SKILL_DESCRIPTION_MAX_CHARS})`,
    );
  }
  const builtDesc = extractFrontmatterDescription(skill);
  assert.ok(
    builtDesc.length > 0 && builtDesc.length <= AGENT_SKILL_DESCRIPTION_MAX_CHARS,
    `built SKILL.md description is ${builtDesc.length} chars (Agent Skills limit: ${AGENT_SKILL_DESCRIPTION_MAX_CHARS})`,
  );
});
