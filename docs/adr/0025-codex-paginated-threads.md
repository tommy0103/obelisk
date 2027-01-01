# Codex provider: paginated threads

**Status: accepted.**

Builds on [ADR-0013](0013-codex-cooperative-offset-read-plans.md) and
[ADR-0023](0023-codex-root-tree-subagents.md).

**Context.** Reverting a Codex thread writes a new rollout file,
`rollout-<time>-<thread>_<rollout>.jsonl`, and leaves the old one on disk. The
new page's `history_base` names the page it continues, by rollout ID even though
the field is called `thread_id`, and cuts it after `end_byte_offset` decoded
bytes. Without a `history_base` the page replaces the whole thread. Obelisk read
every file as a complete session, so pages overwrote each other's rows, reverted
turns stayed searchable, and two compressed pages were rejected as conflicting
copies of one session.

**Decision.**

1. The live page is the one with the newest rollout ID. Codex makes one, a UUIDv7,
   for each revert and points its state database at the new page; Obelisk does not
   read that database. The time in a file name is local: it goes back when daylight
   saving time ends or the machine moves west, and would bring reverted turns back.
   Codex compares it first when its database has no pointer for the thread. The
   first page is the oldest whatever its ID, because an old thread can have one from
   before UUIDv7.
2. Discovery sees a thread as its live page. Earlier pages travel with it and
   are parsed first, cut at the recorded offset, with one shared parser state.
   The cursor still describes the live file only, so appends stay incremental.
3. A message ID names the page that holds the line:
   `codex:[<scope>:]<rollout>:<line>`. A first page's rollout ID is the thread
   ID, so ordinary sessions keep their IDs. Session, subagent, and tool call IDs
   stay on the thread.
4. The cursor records each earlier page's rollout ID, cut, and digest. Moving or
   compressing a page is not a change; `raw()` trusts the digest, not the path.
5. What a page lost will not come back by waiting, so it is skipped and recorded.
   Reporting it as an incomplete inventory would refuse `--build` for every
   provider. The thread is indexed from what is left:
   - A page that is gone (no file, or a file without its header) ends the chain,
     because only its header said which page came before it.
   - A page that does not end a line at its cut gives its whole lines before the
     cut, as a shortened ordinary rollout does, and the chain goes on. A complete
     copy of the same page wins over a shorter one.
   - A new page that has no header yet leaves the page before it live.
   - Rows the index already has for the lost part stay, because the index may be
     the last copy. The live page goes on appending from its cursor. Behind a page
     that is gone, every page with an older rollout ID counts as lost. Only an
     explicit rebuild settles for what is left.
6. Any other broken chain (copies whose kept bytes differ, a cycle, an invalid
   base, or a page that cannot be read) keeps the last complete projection and
   reports why.
7. Existing indexes are repaired by replaying paginated threads only. The
   canonical marker is not bumped, because every other session's rows are
   correct.

**Consequences.**

- Each discovery pass reads the first record of every page in the chain of a
  thread that has more than one, and the last line each page keeps. Ordinary
  threads cost only a file-name match.
- Reverted messages have no row, and their IDs resolve to nothing. An ID that two
  pages shared before the repair now names the first page's line.
- While the index keeps rows that the pages lost, a change that needs the whole
  thread again (another revert, or moving or compressing the live page) waits for
  `obelisk --build`, and so does the rest of its root tree.
- Remote sync reads whole threads. Of what the server has it knows only the IDs of
  the turns, and for each subagent the turn that holds it. For a thread that lost a
  page it reads the pages after the gap, finds the first turn there, or else the
  second, under the same ID on the server, and adds the new turns from there. The
  server keeps its copy of a turn that may hold lost history: the first one after the
  gap if it differs, and the root's turn that holds the run of a subagent with a gap.
  Changes to these turns wait, new messages of that subagent included. The whole
  session waits when neither turn is on the server, or when a subagent would be
  removed there together with its turn and cannot be sent in another one.
- `obelisk remote sync` and `obelisk remote status` say how many sessions may wait.
  `obelisk remote sync --full` and `obelisk --build` upload what this machine has and
  drop the rest from the server. A replay for a new parser version does not.
- That rebuild drops the lost turns in `self-contained` storage too, like any
  session whose source is still there but holds less than before.
- History that a fork inherits stays with the thread it was forked from, and is not
  missed when that thread is deleted. A missing page that is older than a thread's
  first page was inherited.
- In `self-contained` storage, a subagent thread reverted to no messages at all
  keeps its earlier run until its next message:
  [ADR-0024](0024-self-contained-subagent-run-retention.md) retains a run whose
  source has nothing left to show.
- If the system clock itself (not the time zone) was set back before a revert, the
  new page can have the older ID. Obelisk then shows the page before it until a
  revert after the clock has caught up.
- If Codex stops between writing a page and making it current, and then goes on
  writing the older page, Obelisk shows the newer page until the next revert.
