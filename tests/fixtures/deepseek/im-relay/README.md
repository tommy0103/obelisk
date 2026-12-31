# DSH IM-host relay fixture

`session.v4.jsonl` is a privacy-sanitized excerpt of the header and first
official IM-host `user/message` from a real DeepSeek Harness 0.4.0-rc.2 Lark
session captured on 2026-12-28. The header/event shape, `role: "user"`,
`source: { kind: "im", form: "relay" }`, text content block and `surfaceOp`
are retained. Session/message/chat/user/bot identifiers, timestamps, the
working directory and the preset name were replaced; the envelope markup and
message text are unchanged. Unrelated events and private session metadata were
omitted. No production transcript is read by tests.
