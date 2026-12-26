// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Lobe Icons' static package: the React one needs a whole component library beside it. Inlined,
// because the viewer asks no server for anything.
import antigravity from '@lobehub/icons-static-svg/icons/antigravity.svg?inline';
import claude from '@lobehub/icons-static-svg/icons/claude.svg?inline';
import codex from '@lobehub/icons-static-svg/icons/codex.svg?inline';
import copilot from '@lobehub/icons-static-svg/icons/githubcopilot.svg?inline';
import deepseek from '@lobehub/icons-static-svg/icons/deepseek.svg?inline';
import devin from '@lobehub/icons-static-svg/icons/devin.svg?inline';
import hermes from '@lobehub/icons-static-svg/icons/hermesagent.svg?inline';
import kimi from '@lobehub/icons-static-svg/icons/kimi.svg?inline';
import kiro from '@lobehub/icons-static-svg/icons/kiro.svg?inline';
import minimax from '@lobehub/icons-static-svg/icons/minimax.svg?inline';
import opencode from '@lobehub/icons-static-svg/icons/opencode.svg?inline';
import pi from '@lobehub/icons-static-svg/icons/pi.svg?inline';
import trae from '@lobehub/icons-static-svg/icons/trae.svg?inline';
import zai from '@lobehub/icons-static-svg/icons/zai.svg?inline';
import type { CSSProperties } from 'react';
import { SparkIcon } from '../icons.tsx';

/** By the name a trace gives its harness. OMP and DS Bot have no mark of their own to show. */
const MARKS: ReadonlyMap<string, string> = new Map([
  ['antigravity', antigravity],
  ['antigravity-cli', antigravity],
  ['codexhost-antigravity', antigravity],
  ['claude', claude],
  ['claude-code', claude],
  ['codex', codex],
  ['copilot', copilot],
  ['deepseek', deepseek],
  ['devin', devin],
  ['hermes', hermes],
  ['kimi', kimi],
  ['kiro', kiro],
  ['minimax', minimax],
  ['opencode', opencode],
  ['pi', pi],
  ['traex', trae],
  ['zcode', zai],
]);

/** The harness's mark in the colour of the text beside it, which names it. */
export function HarnessIcon({ name }: { name: string }) {
  const mark = MARKS.get(name.toLowerCase());
  if (!mark) return <SparkIcon />;
  return <i className="harness-mark" aria-hidden="true" style={{ '--mark': `url("${mark}")` } as CSSProperties} />;
}
