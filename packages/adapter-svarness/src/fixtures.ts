// Synthetic data only; never copy developer histories into tests.
import { DatabaseSync } from 'node:sqlite';
export const started = 1_788_257_600_000;
export const workspace = '/synthetic/svarness-project';
export const session_id = '11111111-1111-4111-8111-111111111111';
// The columns of svarness history version 9, telemetry 3 and observability 2,
// without their indexes, triggers and full-text tables.
export const schema = `
CREATE TABLE schema_versions (module TEXT PRIMARY KEY, version INTEGER NOT NULL);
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
);
CREATE TABLE model_requests (
 id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL,
 turn_ordinal INTEGER NOT NULL, ordinal INTEGER NOT NULL,
 started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL,
 UNIQUE (workspace, session_id, turn_ordinal, ordinal)
);
CREATE TABLE tool_calls (
 id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL,
 turn_ordinal INTEGER NOT NULL, ordinal INTEGER NOT NULL, call_id TEXT NOT NULL,
 name TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL,
 is_error INTEGER NOT NULL, result_bytes INTEGER NOT NULL,
 UNIQUE (workspace, session_id, turn_ordinal, ordinal)
);
CREATE TABLE events (
 id INTEGER PRIMARY KEY, workspace TEXT NOT NULL, session_id TEXT NOT NULL,
 turn_id TEXT NOT NULL, turn_ordinal INTEGER NOT NULL, sequence INTEGER NOT NULL,
 ts INTEGER NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL,
 truncated INTEGER NOT NULL DEFAULT 0, call_id TEXT, tool_name TEXT,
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
export function tool(
	ordinal: number,
	call_id: string,
	name: string,
	turn_ordinal = 0,
) {
	return {
		turn_ordinal,
		ordinal,
		call_id,
		name,
		started_at: started + 1000 + ordinal * 1000,
		ended_at: started + 1500 + ordinal * 1000,
		is_error: 0,
		result_bytes: 10,
	};
}
export function tools() {
	return [
		tool(0, 'call_read', 'read'),
		tool(1, 'call_run', 'run_command'),
		tool(2, 'call_list', 'list'),
	];
}
export function event(
	id: number,
	call_id: string,
	payload: Record<string, unknown>,
	turn_id = 'run-current',
) {
	return {
		id,
		turn_id,
		ts: started + id,
		call_id,
		truncated: 0,
		payload_json: JSON.stringify({ call_id, ...payload }),
	};
}
// `call_list` has no event: its arguments and output were pruned.
export function events() {
	return [
		event(1, 'call_read', {
			name: 'read',
			arguments: { path: 'schema.ts' },
			output: 'tooloutputneedle schema details',
		}),
		event(2, 'call_run', {
			name: 'run_command',
			arguments: { command: 'pnpm test' },
			output: 'commandneedle 12 passed',
		}),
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
export function put_request(
	db: DatabaseSync,
	row: ReturnType<typeof requests>[number],
	owner = session_id,
) {
	db.prepare(
		'INSERT INTO model_requests (workspace, session_id, turn_ordinal, ordinal, started_at, ended_at) VALUES (?,?,?,0,?,?)',
	).run(
		workspace,
		owner,
		row.turn_ordinal,
		row.started_at,
		row.ended_at,
	);
}
export function put_tool(
	db: DatabaseSync,
	row: ReturnType<typeof tool>,
	owner = session_id,
) {
	db.prepare(
		'INSERT INTO tool_calls (workspace, session_id, turn_ordinal, ordinal, call_id, name, started_at, ended_at, is_error, result_bytes) VALUES (?,?,?,?,?,?,?,?,?,?)',
	).run(
		workspace,
		owner,
		row.turn_ordinal,
		row.ordinal,
		row.call_id,
		row.name,
		row.started_at,
		row.ended_at,
		row.is_error,
		row.result_bytes,
	);
}
export function put_event(
	db: DatabaseSync,
	row: ReturnType<typeof event>,
	owner = session_id,
) {
	db.prepare(
		"INSERT INTO events (workspace, session_id, turn_id, turn_ordinal, sequence, ts, type, payload_json, truncated, call_id) VALUES (?,?,?,0,?,?,'tool_end',?,?,?)",
	).run(
		workspace,
		owner,
		`${owner}:${row.turn_id}`,
		row.id,
		row.ts,
		row.payload_json,
		row.truncated,
		row.call_id,
	);
}
export function put_session(
	db: DatabaseSync,
	id = session_id,
	fields: Partial<ReturnType<typeof session>> = {},
) {
	const row = { ...session(id), ...fields };
	db.prepare(
		`INSERT INTO sessions (${Object.keys(row).join(',')}) VALUES (${Object.keys(
			row,
		)
			.map(() => '?')
			.join(',')})`,
	).run(...Object.values(row));
	for (const m of messages()) put_message(db, m, id);
	for (const r of requests()) put_request(db, r, id);
	for (const t of tools()) put_tool(db, t, id);
	for (const e of events()) put_event(db, e, id);
}
export function create_fixture(path: string, history_version = 9) {
	const db = new DatabaseSync(path);
	db.exec(
		'PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;',
	);
	db.exec(schema);
	db.prepare('INSERT INTO schema_versions VALUES (?, ?)').run(
		'history',
		history_version,
	);
	put_session(db);
	return db;
}
