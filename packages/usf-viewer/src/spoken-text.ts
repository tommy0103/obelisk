// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Harnesses put text of their own into the messages people send: project
// instructions, the environment, the markup around a slash command. The Reader
// shows what the person said. The Inspector shows the message as recorded.

const CONTEXT = [
  /# AGENTS\.md instructions[^\n]*\s*<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/,
  /<(environment_context|codex_internal_context|system-reminder|user_info|external_codex_apps_\w+)\b[^>]*>[\s\S]*?<\/\1>/,
];
const LEADING = CONTEXT.map((re) => new RegExp(`^\\s*${re.source}\\s*`));
const TRAILING = /\s*<(system-reminder|environment_context)>(?:(?!<\1>)[\s\S])*<\/\1>\s*$/;

function slashCommand(text: string): string | undefined {
  const rest = text.replace(/<command-(name|message|args)>([\s\S]*?)<\/command-\1>/g, '').trim();
  const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(text)?.[1].trim();
  if (!name || rest) return undefined;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1].trim();
  return [name, args].filter(Boolean).join(' ');
}

/** Codex sends the answers to its questions as JSON. */
function questionReply(text: string): string | undefined {
  const body = /^\s*<send_user_message_question_reply>([\s\S]*)<\/send_user_message_question_reply>\s*$/.exec(text)?.[1];
  if (!body) return undefined;
  try {
    const replies: unknown = JSON.parse(body);
    if (!Array.isArray(replies)) return undefined;
    const lines = replies.map((r: { question?: unknown; answer?: unknown } | null) =>
      (typeof r?.question === 'string' && typeof r.answer === 'string' ? `${r.question}\n${r.answer}` : undefined));
    return lines.every((line) => line !== undefined) ? lines.join('\n\n') : undefined;
  } catch {
    // Not the form known here, so it is shown as recorded.
    return undefined;
  }
}

/** What the person said in a message; empty when all of it came from the harness. */
export function spokenText(text: string): string {
  const reply = slashCommand(text) ?? questionReply(text);
  if (reply !== undefined) return reply;
  let out = text;
  for (let before = ''; before !== out;) {
    before = out;
    for (const re of LEADING) out = out.replace(re, '');
    out = out.replace(TRAILING, '');
  }
  return out === text ? text : out.trim();
}
