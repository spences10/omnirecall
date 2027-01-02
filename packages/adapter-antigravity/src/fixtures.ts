// Synthetic data only; never copy developer histories into tests.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { jsonl } from '../../core/src/fixtures.ts';
import type { JsonObject } from '../../core/src/types.ts';

export const conversation_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const subagent_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const workspace = '/synthetic/antigravity-project';
export const workspace_uri = `file://${workspace}`;

export const summaries_schema = `
CREATE TABLE summarystore_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE conversation_summaries (
 conversation_id TEXT PRIMARY KEY,
 title TEXT NOT NULL DEFAULT '',
 preview TEXT NOT NULL DEFAULT '',
 step_count INTEGER NOT NULL DEFAULT 0,
 last_modified_time DATETIME NOT NULL,
 workspace_uris TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT '',
 source TEXT NOT NULL DEFAULT '',
 project_id TEXT NOT NULL DEFAULT '',
 agent_name TEXT NOT NULL DEFAULT '',
 parent_conversation_id TEXT NOT NULL DEFAULT '',
 nesting_depth INTEGER NOT NULL DEFAULT 0,
 non_top_level NUMERIC NOT NULL DEFAULT 0,
 spawner_conversation_id TEXT NOT NULL DEFAULT ''
);`;

export function summary(
	id = conversation_id,
	overrides: Partial<JsonObject> = {},
): JsonObject {
	return {
		conversation_id: id,
		title: 'Antigravity migration plan',
		preview: 'Prepare the database',
		step_count: 6,
		last_modified_time: '2026-12-31 12:00:10+00:00',
		workspace_uris: JSON.stringify([workspace_uri]),
		status: 'CASCADE_RUN_STATUS_IDLE',
		source: '',
		project_id: 'default-cli-project',
		agent_name: '',
		parent_conversation_id: '',
		nesting_depth: 0,
		non_top_level: 0,
		spawner_conversation_id: '',
		...overrides,
	};
}

export function steps(): JsonObject[] {
	return [
		{
			step_index: 0,
			source: 'USER_EXPLICIT',
			type: 'USER_INPUT',
			status: 'DONE',
			created_at: '2026-12-31T12:00:00Z',
			content:
				'<USER_REQUEST>\nPrepare the database\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-31T12:00:00Z.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nHidden setting note\n</USER_SETTINGS_CHANGE>',
		},
		{
			step_index: 1,
			source: 'MODEL',
			type: 'PLANNER_RESPONSE',
			status: 'DONE',
			created_at: '2026-12-31T12:00:01Z',
			model: 'synthetic-model',
			thinking: 'reasoningneedle checking schema layout',
			tool_calls: [
				{
					name: 'read_file',
					args: { Path: `${workspace}/schema.sql` },
				},
				{
					name: 'run_command',
					args: { CommandLine: 'pnpm test' },
				},
			],
		},
		{
			step_index: 2,
			source: 'MODEL',
			type: 'GENERIC',
			status: 'DONE',
			created_at: '2026-12-31T12:00:02Z',
			content:
				'Created At: 2026-12-31T12:00:02Z\nCompleted At: 2026-12-31T12:00:02Z\ntooloutputneedle CREATE TABLE sessions',
		},
		{
			step_index: 3,
			source: 'MODEL',
			type: 'GENERIC',
			status: 'RUNNING',
			created_at: '2026-12-31T12:00:03Z',
			content:
				'Created At: 2026-12-31T12:00:03Z\nTool is running as a background task',
		},
		{
			step_index: 4,
			source: 'SYSTEM',
			type: 'SYSTEM_MESSAGE',
			status: 'DONE',
			created_at: '2026-12-31T12:00:04Z',
			content:
				'<SYSTEM_MESSAGE>\n[Message] sender=task-3 content=systemtaskneedle Task completed\n</SYSTEM_MESSAGE>',
		},
		{
			step_index: 5,
			source: 'MODEL',
			type: 'PLANNER_RESPONSE',
			status: 'DONE',
			created_at: '2026-12-31T12:00:05Z',
			model: 'synthetic-model',
			content: 'Use antigravityneedle migrations safely',
		},
		{
			step_index: 6,
			source: 'SYSTEM',
			type: 'CHECKPOINT',
			status: 'DONE',
			created_at: '2026-12-31T12:00:06Z',
			content:
				'# Resuming from a compaction\ncompactionneedle summary of earlier work',
		},
		{
			step_index: 7,
			source: 'USER_EXPLICIT',
			type: 'USER_INPUT',
			status: 'DONE',
			created_at: '2026-12-31T12:00:07Z',
			content:
				'<USER_REQUEST>\nConfirm the final checks\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-31T12:00:07Z.\n</ADDITIONAL_METADATA>',
		},
		{
			step_index: 8,
			source: 'MODEL',
			type: 'PLANNER_RESPONSE',
			status: 'DONE',
			created_at: '2026-12-31T12:00:08Z',
			model: 'synthetic-model',
			content: 'All checks confirmed',
		},
	];
}

export function subagent_steps(): JsonObject[] {
	return [
		{
			step_index: 0,
			source: 'SYSTEM',
			type: 'SYSTEM_MESSAGE',
			status: 'DONE',
			created_at: '2026-12-31T12:01:00Z',
			content: `<SYSTEM_MESSAGE>\n[Message] sender=${conversation_id} content=subagentpromptneedle Audit schema\n</SYSTEM_MESSAGE>`,
		},
		{
			step_index: 1,
			source: 'MODEL',
			type: 'PLANNER_RESPONSE',
			status: 'DONE',
			created_at: '2026-12-31T12:01:05Z',
			model: 'synthetic-model',
			content: 'subagentanswerneedle Schema audit passed',
		},
	];
}

export function transcript_path(root: string, id = conversation_id) {
	return join(
		root,
		'brain',
		id,
		'.system_generated',
		'logs',
		'transcript_full.jsonl',
	);
}

export function write_transcript(
	root: string,
	id: string,
	records: JsonObject[],
) {
	const logs = join(root, 'brain', id, '.system_generated', 'logs');
	mkdirSync(logs, { recursive: true });
	writeFileSync(join(logs, 'transcript_full.jsonl'), jsonl(records));
}

export function put_summary(db: DatabaseSync, row: JsonObject) {
	const columns = Object.keys(row);
	db.prepare(
		`INSERT OR REPLACE INTO conversation_summaries (${columns.join(',')})
		VALUES (${columns.map(() => '?').join(',')})`,
	).run(...(Object.values(row) as never[]));
}

export function create_fixture(
	root: string,
	options: { schema_version?: number; summaries?: boolean } = {},
) {
	write_transcript(root, conversation_id, steps());
	let db: DatabaseSync | undefined;
	if (options.summaries ?? true) {
		db = new DatabaseSync(join(root, 'conversation_summaries.db'));
		db.exec(
			`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; ${summaries_schema}`,
		);
		db.prepare(
			"INSERT INTO summarystore_meta VALUES ('schema_version', ?)",
		).run(String(options.schema_version ?? 4));
		put_summary(db, summary());
	}
	return {
		db,
		close() {
			db?.close();
		},
	};
}
