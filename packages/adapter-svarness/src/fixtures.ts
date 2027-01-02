// Synthetic data only; never copy developer histories into tests.
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const started = 1_788_257_600_000;
export const workspace = '/synthetic/svarness-project';
export const session_id = '11111111-1111-4111-8111-111111111111';

// The columns of svarness 0.30.0 history.db and observability.db (user_version 1),
// without their indexes, triggers and full-text tables.
export const history_schema = `
CREATE TABLE sessions (
 workspace TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, updated INTEGER NOT NULL,
 parent_id TEXT, parent_turn INTEGER, pins_json TEXT, title_source TEXT NOT NULL DEFAULT 'derived',
 agent_of TEXT, agent_name TEXT, agent_call TEXT, panel_hidden INTEGER NOT NULL DEFAULT 0,
 provider TEXT, model TEXT, thinking TEXT, PRIMARY KEY (workspace, id)
);
CREATE TABLE turns (
 id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL,
 ordinal INTEGER NOT NULL, UNIQUE (workspace, session_id, ordinal),
 FOREIGN KEY (workspace, session_id) REFERENCES sessions (workspace, id) ON DELETE CASCADE
);
CREATE TABLE messages (
 id INTEGER PRIMARY KEY, turn_id INTEGER NOT NULL REFERENCES turns (id) ON DELETE CASCADE,
 ordinal INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, parts_json TEXT,
 UNIQUE (turn_id, ordinal)
);`;

export const observability_schema = `
CREATE TABLE events (
 id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL,
 turn_id TEXT NOT NULL, turn_ordinal INTEGER NOT NULL, sequence INTEGER NOT NULL,
 ts INTEGER NOT NULL, type TEXT NOT NULL, provider TEXT, model TEXT,
 payload_json TEXT NOT NULL, truncated INTEGER NOT NULL DEFAULT 0,
 call_id TEXT, tool_name TEXT, tool_scope TEXT, is_error INTEGER,
 error_text TEXT, exit_code INTEGER, duration_ms INTEGER,
 input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
 cache_write_tokens INTEGER, cost_usd REAL,
 UNIQUE (turn_id, sequence)
);`;

export function session(id = session_id) {
	return {
		workspace,
		id,
		title: 'svarness migration plan',
		updated: started + 9000,
		parent_id: null as string | null,
		parent_turn: null as number | null,
		pins_json: null,
		title_source: 'derived',
		agent_of: null as string | null,
		agent_name: null as string | null,
		agent_call: null as string | null,
		panel_hidden: 0,
		provider: 'synthetic',
		model: 'synthetic-1',
		thinking: null,
	};
}

export function message(
	turn_ordinal: number,
	ordinal: number,
	role: string,
	text: string,
	parts?: Record<string, unknown>,
) {
	return {
		id: turn_ordinal * 10 + ordinal + 1,
		turn_ordinal,
		ordinal,
		role,
		text,
		parts_json: parts ? JSON.stringify(parts) : null,
	};
}

export function messages() {
	return [
		message(0, 0, 'user', 'Prepare the database'),
		message(
			0,
			1,
			'assistant',
			'Use svarnessneedle migrations safely',
			{
				saved_request: {
					provider: 'synthetic',
					model: 'synthetic-1',
					started_at: started,
					ended_at: started + 4000,
					stop_reason: 'stop',
				},
				tool_context: {
					text_end: 0,
					messages: [
						{
							role: 'assistant',
							timestamp: started + 1000,
							content: [
								{
									type: 'toolCall',
									id: 'call_read',
									name: 'read',
									arguments: { path: 'schema.ts' },
								},
								{
									type: 'toolCall',
									id: 'call_run',
									name: 'run_command',
									arguments: { command: 'pnpm test' },
								},
							],
						},
						{
							role: 'toolResult',
							toolCallId: 'call_read',
							toolName: 'read',
							timestamp: started + 1500,
							content: [
								{
									type: 'text',
									text: 'tooloutputneedle schema details',
								},
							],
						},
						{
							role: 'toolResult',
							toolCallId: 'call_run',
							toolName: 'run_command',
							timestamp: started + 2500,
							content: [
								{ type: 'text', text: 'commandneedle 12 passed' },
							],
						},
					],
				},
				thinking: {
					text: 'reasoningneedle private reasoning',
					started_at: started + 100,
				},
				commands: [
					{
						command: 'pnpm test',
						cwd: workspace,
						status: 'done',
						exit_code: 0,
						output: 'commandneedle 12 passed',
						started_at: started + 2000,
						ended_at: started + 2500,
					},
				],
				changes: [
					{
						path: 'src/changedneedle.ts',
						status: 'applied',
						created: false,
						before: 'old',
						after: 'new',
					},
				],
				check: {
					command: 'pnpm check',
					exitCode: 0,
					output: 'clean',
				},
				widgets: [{ id: 'w', source: 'clock', args: {} }],
			},
		),
		message(1, 0, 'user', 'Confirm the final checks'),
		message(1, 1, 'assistant', 'All checks confirmed'),
	];
}

export function requests() {
	return [
		{
			turn_ordinal: 0,
			started_at: started,
			ended_at: started + 4000,
		},
		{
			turn_ordinal: 1,
			started_at: started + 5000,
			ended_at: started + 6000,
		},
	];
}

export function event(
	id: number,
	call_id: string,
	tool_name: string,
	payload: Record<string, unknown>,
	options: {
		turn_ordinal?: number;
		sequence?: number;
		tool_scope?: string;
		duration_ms?: number | null;
		turn_id?: string;
	} = {},
) {
	return {
		id,
		turn_id: options.turn_id ?? 'run-current',
		turn_ordinal: options.turn_ordinal ?? 0,
		sequence: options.sequence ?? id,
		ts: started + 1500 + id * 100,
		duration_ms: options.duration_ms ?? 250,
		call_id,
		tool_name,
		tool_scope: options.tool_scope ?? 'direct',
		is_error: 0,
		truncated: 0,
		payload_json: JSON.stringify({
			call_id,
			name: tool_name,
			...payload,
		}),
	};
}

// `call_read` duplicates tool_context and should not be emitted twice;
// `call_nested` is a Codemode nested call that only exists in observability.db.
export function events() {
	return [
		event(1, 'call_read', 'read', {
			arguments: { path: 'schema.ts' },
			output: 'tooloutputneedle schema details',
		}),
		event(
			2,
			'call_nested',
			'list',
			{
				arguments: { dir: 'src' },
				output: 'nestedoutputneedle files',
			},
			{ tool_scope: 'nested' },
		),
	];
}

export function put_message(
	db: DatabaseSync,
	row: ReturnType<typeof message>,
	owner = session_id,
) {
	db.prepare(
		'INSERT OR IGNORE INTO turns (workspace, session_id, ordinal) VALUES (?,?,?)',
	).run(workspace, owner, row.turn_ordinal);
	const turn = db
		.prepare(
			'SELECT id FROM turns WHERE workspace=? AND session_id=? AND ordinal=?',
		)
		.get(workspace, owner, row.turn_ordinal)!.id as number;
	db.prepare(
		`INSERT INTO messages (turn_id, ordinal, role, text, parts_json) VALUES (?,?,?,?,?)
		ON CONFLICT(turn_id, ordinal) DO UPDATE SET role=excluded.role, text=excluded.text, parts_json=excluded.parts_json`,
	).run(turn, row.ordinal, row.role, row.text, row.parts_json);
}

export function put_request_event(
	db: DatabaseSync,
	row: ReturnType<typeof requests>[number],
	owner = session_id,
) {
	db.prepare(
		`INSERT INTO events (workspace, session_id, turn_id, turn_ordinal, sequence, ts, type, payload_json, duration_ms)
		VALUES (?,?,?,?,?,?,'request','{}',?)`,
	).run(
		workspace,
		owner,
		`${owner}:req:${row.turn_ordinal}`,
		row.turn_ordinal,
		0,
		row.ended_at,
		row.ended_at - row.started_at,
	);
}

export function put_tool_event(
	db: DatabaseSync,
	row: ReturnType<typeof event>,
	owner = session_id,
) {
	db.prepare(
		`INSERT INTO events (workspace, session_id, turn_id, turn_ordinal, sequence, ts, type, payload_json, truncated, call_id, tool_name, tool_scope, is_error, duration_ms)
		VALUES (?,?,?,?,?,?,'tool_end',?,?,?,?,?,?,?)`,
	).run(
		workspace,
		owner,
		`${owner}:${row.turn_id}`,
		row.turn_ordinal,
		row.sequence,
		row.ts,
		row.payload_json,
		row.truncated,
		row.call_id,
		row.tool_name,
		row.tool_scope,
		row.is_error,
		row.duration_ms,
	);
}

export function put_session(
	history: DatabaseSync,
	observability?: DatabaseSync,
	id = session_id,
	fields: Partial<ReturnType<typeof session>> = {},
) {
	const row = { ...session(id), ...fields };
	history
		.prepare(
			`INSERT INTO sessions (${Object.keys(row).join(',')}) VALUES (${Object.keys(
				row,
			)
				.map(() => '?')
				.join(',')})`,
		)
		.run(...Object.values(row));
	for (const m of messages()) put_message(history, m, id);
	if (observability) {
		for (const r of requests())
			put_request_event(observability, r, id);
		for (const e of events()) put_tool_event(observability, e, id);
	}
}

export function create_fixture(
	root: string,
	options: { version?: number; observability?: boolean } = {},
) {
	const version = options.version ?? 1;
	const history = new DatabaseSync(join(root, 'history.db'));
	history.exec(
		`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; ${history_schema} PRAGMA user_version=${version};`,
	);
	let observability: DatabaseSync | undefined;
	if (options.observability ?? true) {
		observability = new DatabaseSync(join(root, 'observability.db'));
		observability.exec(
			`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; ${observability_schema} PRAGMA user_version=${version};`,
		);
	}
	put_session(history, observability);
	return {
		history,
		observability,
		close() {
			observability?.close();
			history.close();
		},
	};
}
