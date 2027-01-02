---
'omnirecall': patch
---

Import Antigravity CLI (`agy`) sessions from
`~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript_full.jsonl`
enriched with read-only `conversation_summaries.db` metadata:
dialogue, thinking, paired tool calls/results, system context,
compaction checkpoints and subagent parent links.
