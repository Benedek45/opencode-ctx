# Changelog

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
  Unsupported V2 portable/remote handoffs reject rather than omit attachments.
- Create/tighten plugin-owned offload directories to 0700 and atomically publish
  exclusive 0600 files. Tighten existing log files to 0600 on append.
- Clarify summary visibility, recovery limits and evaluation status; remove stale
  known-test-failure documentation. No published task-level compaction A/B yet.
