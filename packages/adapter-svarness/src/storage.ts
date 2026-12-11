import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { InputError } from '../../core/src/errors.ts';
import { digest, max_file_bytes } from '../../core/src/files.ts';
import { text } from '../../core/src/readers.ts';
import type { ImportUnit, JsonObject } from '../../core/src/types.ts';

export type Snapshot = {
	session: JsonObject;
	messages: JsonObject[];
	/** One row per turn: when its first request started and its last ended. */
	requests: JsonObject[];
	tools: JsonObject[];
	/** Finished tool calls from the event log, which svarness prunes. */
	events: JsonObject[];
	hash: string;
	bytes: number;
};

/** The history schema versions this adapter has been verified against. */
export const history_versions = [9];

const history = {
	sessions: [
		'workspace',
		'id',
		'title',
		'updated',
		'parent_id',
		'agent_of',
	],
	turns: ['id', 'workspace', 'session_id', 'ordinal'],
	messages: ['turn_id', 'ordinal', 'role', 'text', 'parts_json'],
};
// Owned by other svarness modules, so a store may lack them.
const optional = {
	model_requests: [
		'workspace',
		'session_id',
		'turn_ordinal',
		'started_at',
		'ended_at',
	],
	tool_calls: [
		'workspace',
		'session_id',
		'turn_ordinal',
		'ordinal',
		'call_id',
		'name',
		'started_at',
		'ended_at',
		'is_error',
		'result_bytes',
	],
	events: [
		'id',
		'workspace',
		'session_id',
		'turn_id',
		'ts',
		'type',
		'call_id',
		'truncated',
		'payload_json',
	],
};
type Optional = keyof typeof optional;

function has_columns(
	db: DatabaseSync,
	table: string,
	required: string[],
) {
	const found = new Set(
		db
			.prepare(`PRAGMA table_info(${table})`)
			.all()
			.map((row) => row.name),
	);
	return required.every((name) => found.has(name));
}

async function open_source(path: string) {
	const info = await lstat(path);
	if (!info.isFile() || info.isSymbolicLink())
		throw new InputError(
			'unsupported',
			'Expected a regular svarness SQLite database, not a symlink',
		);
	const db = new DatabaseSync(path, {
		readOnly: true,
		allowExtension: false,
	});
	try {
		db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000; BEGIN;');
		const version = has_columns(db, 'schema_versions', [
			'module',
			'version',
		])
			? db
					.prepare(
						"SELECT version FROM schema_versions WHERE module='history'",
					)
					.get()?.version
			: undefined;
		if (
			!history_versions.includes(Number(version)) ||
			Object.entries(history).some(
				([table, required]) => !has_columns(db, table, required),
			)
		)
			throw new InputError(
				'unsupported',
				`Expected svarness history schema version ${history_versions.join(' or ')}; other versions are unsupported`,
			);
		const available = new Set<Optional>();
		for (const [table, required] of Object.entries(optional))
			if (has_columns(db, table, required))
				available.add(table as Optional);
		return { db, available };
	} catch (error) {
		db.close();
		throw error;
	}
}

export async function discover(root: string): Promise<ImportUnit[]> {
	const path = join(root, 'state.db');
	const { db } = await open_source(path);
	try {
		return db
			.prepare('SELECT workspace, id FROM sessions ORDER BY 1, 2')
			.all()
			.map((row) => ({
				// Session ids are only unique within a workspace.
				key: JSON.stringify([path, row.workspace, text(row.id)]),
				locators: [path],
			}));
	} finally {
		db.close();
	}
}

export async function snapshot(unit: ImportUnit): Promise<Snapshot> {
	let identity: unknown;
	try {
		identity = JSON.parse(unit.key);
	} catch {
		throw new InputError('invalid', 'Invalid svarness import unit');
	}
	if (
		!Array.isArray(identity) ||
		identity.length !== 3 ||
		identity[0] !== unit.locators[0] ||
		typeof identity[1] !== 'string' ||
		unit.locators.length !== 1
	)
		throw new InputError('invalid', 'Invalid svarness import unit');
	const path = text(identity[0]),
		workspace = identity[1],
		id = text(identity[2]);
	const { db, available } = await open_source(path);
	try {
		const session = db
			.prepare('SELECT * FROM sessions WHERE workspace=? AND id=?')
			.get(workspace, id);
		if (!session)
			throw new InputError(
				'changed',
				'svarness session disappeared during sync; retry sync',
			);
		let bytes = Buffer.byteLength(JSON.stringify(session));
		let count = 0;
		const rows = (sql: string) => {
			const found: JsonObject[] = [];
			for (const row of db.prepare(sql).iterate(workspace, id)) {
				bytes += Buffer.byteLength(JSON.stringify(row));
				if (bytes > max_file_bytes || ++count > 100_000)
					throw new InputError(
						'unsupported',
						'svarness session exceeds the 64 MiB or 100000-record import limit',
					);
				found.push(row);
			}
			return found;
		};
		const messages = rows(
			`SELECT m.id, t.ordinal AS turn_ordinal, m.ordinal, m.role, m.text, m.parts_json
			FROM turns t JOIN messages m ON m.turn_id=t.id
			WHERE t.workspace=? AND t.session_id=? ORDER BY t.ordinal, m.ordinal`,
		);
		// svarness deletes a rewound turn's telemetry, so these rows describe
		// the saved transcript.
		const requests = available.has('model_requests')
			? rows(
					`SELECT turn_ordinal, min(started_at) AS started_at, max(ended_at) AS ended_at
					FROM model_requests WHERE workspace=? AND session_id=?
					GROUP BY turn_ordinal ORDER BY turn_ordinal`,
				)
			: [];
		const tools = available.has('tool_calls')
			? rows(
					`SELECT turn_ordinal, ordinal, call_id, name, started_at, ended_at, is_error, result_bytes
					FROM tool_calls WHERE workspace=? AND session_id=?
					ORDER BY turn_ordinal, ordinal`,
				)
			: [];
		// The fingerprint leaves the event log out on purpose. svarness deletes
		// events after 14 days; a session that is otherwise unchanged is then not
		// reimported, and keeps the tool arguments and output already archived.
		// A new event always comes with a new tool_calls row, which is hashed.
		const hash = digest(
			JSON.stringify([session, messages, requests, tools]),
		);
		const events =
			available.has('events') && tools.length
				? rows(
						`SELECT id, turn_id, ts, call_id, truncated, payload_json
						FROM events WHERE workspace=? AND session_id=?
						AND type='tool_end' AND call_id IS NOT NULL ORDER BY id`,
					)
				: [];
		return {
			session,
			messages,
			requests,
			tools,
			events,
			hash,
			bytes,
		};
	} finally {
		db.close();
	}
}
