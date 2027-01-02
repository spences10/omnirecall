---
'omnirecall': patch
---

Update svarness imports for 0.30.0 split storage (`history.db` +
optional `observability.db`, `PRAGMA user_version = 1`), reading
durable `saved_request` timestamps and `tool_context` tool
calls/outputs from `history.db`, discovering `SVARNESS_DB_PATH`, and
dropping legacy `state.db` support. Run
`node tools/migrate-svarness-archive.ts` once to migrate previously
archived `state.db` sessions in place.
