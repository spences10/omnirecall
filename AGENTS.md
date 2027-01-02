# Agent support

OmniRecall imports session history into SQLite for search and
retrieval. This is our support inventory, not a copy of another tool's
connector count.

Format research last checked: 12 September 2026. Storage can change
between agent versions. A researched format does not mean OmniRecall
supports it.

## Implemented

| Agent                   | History read by OmniRecall                                                                                                                           | Coverage                                                                                                                                                                                                                                                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code             | JSONL under `~/.claude/projects`                                                                                                                     | Transcripts and separate subagent files. Team/task JSON is not imported; branch state is unknown.                                                                                                                                                                                                                         |
| Codex CLI               | JSONL under `~/.codex/sessions` and `~/.codex/archived_sessions`                                                                                     | Paginated histories, including completed text and realtime records. Legacy histories are unsupported.                                                                                                                                                                                                                     |
| Pi                      | JSONL under `~/.pi/agent/sessions`                                                                                                                   | Version 3 session trees, including messages, tools and branch relationships.                                                                                                                                                                                                                                              |
| OpenCode                | SQLite `opencode.db` under `$XDG_DATA_HOME/opencode` (default `~/.local/share/opencode`)                                                             | v2 session/message projections, verified against 2.0.22. Legacy SQLite/JSON stores and event replay are unsupported; revert activity is unknown.                                                                                                                                                                          |
| svarness                | SQLite `history.db` (and optional `observability.db`) under `SVARNESS_DB_PATH` or `$XDG_STATE_HOME/svarness` (default `~/.local/state/svarness`)     | Split-storage schema `user_version = 1`, verified against svarness 0.30.0. Durable timestamps and tool context come from `history.db`; `observability.db` supplements nested/older tool events when still present. Legacy `state.db` is unsupported (migrate existing archives with `tools/migrate-svarness-archive.ts`). |
| Antigravity CLI (`agy`) | JSONL `brain/<uuid>/.system_generated/logs/transcript_full.jsonl` with optional SQLite `conversation_summaries.db` under `~/.gemini/antigravity-cli` | Verified against `agy` 1.6.6 (`summarystore_meta` schema version 4). Dialogue, reasoning, paired tool calls/results, system context, compaction checkpoints and subagent parent links. IDE/App stores and protobuf `conversations/<uuid>.db` blobs are not read.                                                          |

The implementation and tests define supported shapes:
[Claude adapter](packages/adapter-claude/src/index.ts),
[Codex adapter](packages/adapter-codex/src/index.ts),
[Pi adapter](packages/adapter-pi/src/index.ts),
[OpenCode adapter](packages/adapter-opencode/src/index.ts),
[svarness adapter](packages/adapter-svarness/src/index.ts),
[Antigravity adapter](packages/adapter-antigravity/src/index.ts).
Unknown event types can be retained without searchable text; malformed
known records can still prevent an import.

Codex approval-reviewer user prompts with recognized explicit metadata
are retained as `review_context`, excluded from default CLI dialogue
searches. Unknown reviewer metadata is not guessed from content or
filenames; see [archive design](docs/archive-design.md).

OpenCode's v2 schema was verified on 2 October 2026 against native
2.0.22 storage and pinned upstream schemas. Reads use consistent,
read-only SQLite snapshots including committed WAL data; fixtures are
synthetic. See
[OpenCode storage](docs/archive-design.md#opencode-storage) for update
handling and known gaps.

svarness split storage (`history.db` + `observability.db`) was
verified on 2 January 2027 against a native 0.30.0 store and its
[history schema](https://github.com/svarness/svarness/blob/main/packages/store/src/history/schema.sql);
fixtures are synthetic. See
[svarness storage](docs/archive-design.md#svarness-storage) for turn
timestamps, durable tool context, archive migration and known gaps.

Antigravity CLI storage was verified on 2 January 2027 against a
native `agy` 1.6.6 store; fixtures are synthetic. See
[Antigravity CLI storage](docs/archive-design.md#antigravity-cli-storage)
for transcript unwrapping, tool pairing, subagent links and known
gaps.

## Candidates with researched storage

These have no OmniRecall adapter yet. Formats below come from
[CASS's connector documentation](https://github.com/Dicklesworthstone/coding_agent_session_search#-universal-connectors)
and its linked connector implementations. Verify against the target
agent version and synthetic fixtures before implementing support.

| Agent                            | Reported history format                                                                | Import consideration                                                                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Gemini CLI (historical sessions) | Chat JSON under `~/.gemini/tmp`                                                        | Retain as a separate format target from Antigravity CLI.                                                                                       |
| OpenHands                        | Conversation directories with `base_state.json` and individual event JSON files        | Assemble metadata and ordered events.                                                                                                          |
| Cline                            | Task directories with `ui_messages.json`, `api_conversation_history.json` and metadata | UI and API histories can overlap. [Connector](https://github.com/Dicklesworthstone/franken_agent_detection/blob/main/src/connectors/cline.rs). |
| Goose                            | SQLite `sessions.db`; older per-session JSONL files                                    | Detect the storage generation.                                                                                                                 |
| Aider                            | `.aider.chat.history.md` Markdown logs                                                 | Extract conversation text without assuming JSON records.                                                                                       |
| Crush                            | SQLite `crush.db`, including per-project locations                                     | Discover both global and project stores.                                                                                                       |
| Qwen Code                        | `~/.qwen/tmp/*/chats/session-*.json`                                                   | Read chat JSON documents.                                                                                                                      |
| Grok Build (`grok`)              | `updates.jsonl`, `summary.json` and a `chat_history.jsonl` fallback                    | Identify the authoritative stream and avoid importing fallback duplicates.                                                                     |
| Copilot CLI                      | JSONL/JSON in `~/.copilot/session-state` and legacy locations                          | Keep CLI histories distinct from Copilot Chat editor storage.                                                                                  |

Google announced the
[transition from Gemini CLI to Antigravity CLI](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/).
That product transition does not make their historical storage formats
interchangeable.

## Candidates needing storage verification

These are real projects, but we have not established their session
storage contract or tested an importer. Do not label their formats
JSONL by assumption.

| Agent                    | Starting reference                                                                                                           | Still to establish                                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| DeepSeek Harness (`dsh`) | [Official project](https://www.deepseek.com/harness/en/)                                                                     | Session persistence and the effect of configurable storage plugins.                               |
| CodeWhale                | [Project site](https://www.codewhale.ai/)                                                                                    | History location, format and record identities.                                                   |
| Continue (`cn`)          | [CLI documentation](https://docs.continue.dev/cli/quickstart)                                                                | CLI history persistence and its relationship to extension storage.                                |
| Reasonix                 | [Repository](https://github.com/hardylab/Reasonix)                                                                           | History location, format and update behaviour.                                                    |
| Kilo Code CLI            | [CLI documentation](https://kilo.ai/docs/code-with-ai/platforms/cli)                                                         | CLI history format and its relationship to editor histories.                                      |
| Cursor CLI               | [Cursor connector research](https://github.com/Dicklesworthstone/franken_agent_detection/blob/main/src/connectors/cursor.rs) | CASS's documented `state.vscdb` support covers editor storage; verify CLI persistence separately. |

## Adding an agent

Before marking an agent implemented:

- Verify its history locations, format versions, session identities
  and ordering.
- Determine how histories grow, change, or span multiple inputs.
- Add synthetic fixtures for import, repeat sync, session growth,
  malformed input and retrieval after source removal.
- Preserve original records and extract useful searchable content
  through an adapter. Keep source-specific parsing out of core storage
  and queries.
- Record supported versions and known gaps in this inventory.

See [archive design](docs/archive-design.md) for storage and sync
behaviour.

## Repository skills

For tooling changes, read
[change-repo-tooling](.agents/skills/change-repo-tooling/SKILL.md).
For sync performance investigations and comparisons, read
[benchmark-sync](.agents/skills/benchmark-sync/SKILL.md).
