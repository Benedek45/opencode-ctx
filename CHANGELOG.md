# Changelog

## 1.0.8

- Archive search finds summaries that had dropped out of the search index. Their files were
  intact, and the search now restores the missing entries before it runs.
- Fix a race that could drop another process's new archive from the search index.
- Store each archived message once. A block that covered older blocks used to archive all
  of their messages again; now it stores only new ones and points to the archives that have
  the rest. On one real store this took the archives from 9.7 GB to 1.5 GB.
- Existing archives are converted once, in the background, after the first start. Block
  IDs and restored content stay the same. Older plugin versions cannot read converted
  archives, so going back to 1.0.7 or earlier makes those blocks impossible to restore.

## 1.0.7

- When the hard cap fires, cut the context to 85% of the cap instead of just below it.
  The next tool result used to push the chat over again, so a long tool loop could
  rewrite and resend the whole prompt on request after request.
- Keep the tool outputs masked by a cut when the same cut also creates emergency
  blocks. They were left for a later request, which then rewrote the prompt again.
- Let emergency blocks cover old `edit` and `write` calls. They could never be removed and
  split the surrounding history into small blocks, so long coding loops stayed over the cap.
- When the hard cap fires, move older emergency digests to COLD before cutting more of the
  conversation. The newest digests stay in full, up to 2% of the model window, and so do
  digests you or the model promoted. Every block can still be restored on its own.
- List neighbouring COLD emergency blocks on one catalog line instead of one line each.

## 1.0.6

- Send the shortened input of finished `compress` calls. Since 1.0.4 the plugin counted
  each summary once but still sent it twice, because edited inputs of completed tool
  calls were dropped on the way back to the host.
- Compare the context status with the plugin's own measure of the previous request, so
  "since prior request" no longer reports the estimate's error as a change in size.
- The health monitor reports when text the plugin removed is still being sent.

## 1.0.5

- Keep the status note on earlier user messages. It used to move to each new message,
  which changed text that was already cached and resent the whole conversation on
  most new messages. Old notes go when the prompt is rewritten anyway: after a
  compression, an expired cache or a model switch.
- Remove the reasoning of finished compress turns only at those same moments, not on
  the next user message.
- Stop treating the cache as cold on the request after a miss. The miss refilled it, so
  cleanup at that point caused a second full resend.
- The health monitor also checks prompts across user messages, not just in tool loops.

## 1.0.4

- Count provider requests for tool retention, tier age, cache reuse, hard-cap
  protection, and nudge escalation. Lift retention defaults to request units,
  keep the existing option names, and rebase old sidecars on first use.
- Calibrate from each matching provider response, including responses within the same
  user turn. Status and nudges stay on the user message, byte-identical through its loop.
- Count tool definitions and OpenCode's own notices as fixed overhead. They used to
  inflate the learned token ratio, so estimates were wrong after large compressions.
  Existing sessions relearn their ratio once.
- Drop outdated OpenCode notices (dates, tool catalogs, skill and MCP lists) inside
  compressed ranges once a later compressed notice replaces them. Instruction diffs
  and notices of unknown wording always stay.
- Declare `effect` as an optional peer dependency. If the host does not provide it,
  only restored images are affected; the context transform still runs.
- Add self-monitoring: the plugin tells the user in the chat when its own behaviour
  looks like a bug (changed messages, unused provider cache, wrong estimates, repeated
  emergency cuts, missing archives, slow or unmanaged requests). `/ctx-health` shows
  the full report; `monitor.notify` and `monitor.enabled` turn it off.
- Protect the prompt cache of Claude and GPT models. They were treated as having no
  cache worth keeping, so small cleanups could rewrite old messages on every request.
- Keep the cold catalog's text independent of the learned token ratio. The catalog sits
  at the start of the prompt, so a drifting ratio could invalidate the whole cache.

- Send each summary once: committed `compress`/`compress_message` calls carry a
  block pointer instead of the summary text, and rejected calls lose their text once
  a later call succeeds. On a heavily compressed chat this removed about 170k tokens.
- Leave out the reasoning of earlier turns that only made successful compress calls;
  the blocks hold the result. The tool loop in progress keeps its reasoning.
- Finished compress calls are no longer excluded from compression ranges, which had
  split long chats into ranges too small to offer.
- Removed the automatic remote context bridge (it only served the separate remote-worker plugin, which is discontinued).
- Export inline images once as binary attachments, and restore them as real
  image parts in imported context and when decompressing imported roots.
- `compress_message` can replace selected images in place with reversible text
  descriptions. Portable format v2 preserves these blocks; v1 remains readable.

## 1.0.3

- Suggest the three largest compressible ranges instead of the first three in
  conversation order, and say how many more exist.
- Expand each `(bN)` placeholder of an included block once. Later mentions of
  the same block become the bare id, so a summary no longer contains the block
  twice.
- Add `rewriteBlockIds` to `compress` and `compress_message` items: a new summary
  can replace the summaries of blocks inside its target. The old summaries and
  all originals stay archived and return when the new block is decompressed.
- Keep token calibration across model switches: a session restores its earlier
  measurement for a model, and new sessions start from the last measured ratio
  for that model (`ctx-calibration.json`) until their own first sample arrives.
- Lower the default `nudges.safetyCap` from `95%:30000` to `90%:30000` so the
  last warning always comes before the 92% hard cap.
- Log pending compression requests only when their count changes.
- Stop writing the per-message and per-tool-output archive, which nothing read.
  On startup a background, resumable cleanup removes those records (indexed, or
  identified by their own metadata when a past lost update left them unindexed)
  and reclaims abandoned `.pending` markers. Compression archives, handoff seeds
  and unknown files are never touched. The content index is written compactly.
- Store only what cannot be rebuilt in each V2 part's recovery payload. Tool
  inputs and outputs are referenced from the host part, not copied; media and
  opaque parts keep their full payload. Older snapshots still load.
- Write a session's history checkpoint shortly after the request, not during
  it, one session at a time and only when the content changed. A large chat no
  longer delays its own requests or other chats.
- Turn hard-cap removals into restorable emergency blocks. The cap now removes
  the oldest contiguous spans, archives the originals, and shows a mechanical
  digest (user text, tools, files) that says no model summary exists;
  `/ctx-decompress` restores a span. If the archive cannot be written, a gap
  notice is shown and the next request retries. Messages that earlier versions
  dropped silently are converted on a later request as cold catalog entries.

## 1.0.2

- Documentation only: publish aggregate results of a conversation-recall
  benchmark (8 long real sessions, 144 questions) comparing simulated native
  OpenCode compaction with the ctx projection, with its method and limits. No
  code changes.

## 1.0.1

- Restrict near-duplicate pruning to a known same-tool, same-resource pair;
  preserve case and syntax in fingerprints and retain operator changes. Only the
  earlier result is superseded. Invalidate legacy near-dupe decisions once to
  restore potentially hidden content (may invalidate prompt cache).
- Archive original V2 part JSON so media and opaque payloads survive decompression
  after native host compaction. Missing legacy payloads now error explicitly.
  Unsupported V2 portable handoffs reject rather than omit attachments.
- Create/tighten plugin-owned offload directories to 0700 and atomically publish
  exclusive 0600 files. Tighten existing log files to 0600 on append.
- Clarify summary visibility, recovery limits and evaluation status; remove stale
  known-test-failure documentation. No published task-level compaction A/B yet.
