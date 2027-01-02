import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { InputError } from '../../core/src/errors.ts';
import { digest, max_file_bytes } from '../../core/src/files.ts';
import { text } from '../../core/src/readers.ts';
import type { ImportUnit, JsonObject } from '../../core/src/types.ts';

export type Snapshot = {
	session: JsonObject;
	messages: JsonObject[];
	/** One row per turn from observability.db request events, when present. */
	requests: JsonObject[];
	/** Finished tool events from observability.db, which svarness prunes. */
	events: JsonObject[];
	hash: string;
	bytes: number;
};

/** The PRAGMA user_version values verified for svarness split SQLite stores. */
export const schema_versions = [1];

const history_columns = {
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

const observability_columns = {
	events: [
		'id',
		'workspace',
		'session_id',
		'turn_id',
		'turn_ordinal',
		'sequence',
		'ts',
		'type',
		'call_id',
		'tool_name',
		'tool_scope',
		'is_error',
		'duration_ms',
		'truncated',
		'payload_json',
	],
};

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

function user_version(db: DatabaseSync): number {
	return Number(
		db.prepare('PRAGMA user_version').get()?.user_version ?? 0,
	);
}

async function open_database(
	path: string,
	label: string,
	required: Record<string, string[]>,
) {
	const info = await lstat(path);
	if (!info.isFile() || info.isSymbolicLink())
		throw new InputError(
			'unsupported',
			`Expected a regular svarness ${label} SQLite database, not a symlink`,
		);
	const db = new DatabaseSync(path, {
		readOnly: true,
		allowExtension: false,
	});
	try {
		db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000; BEGIN;');
		const version = user_version(db);
		if (
			!schema_versions.includes(version) ||
			Object.entries(required).some(
				([table, columns]) => !has_columns(db, table, columns),
			)
		)
			throw new InputError(
				'unsupported',
				`Expected svarness ${label} schema version ${schema_versions.join(' or ')}; other versions are unsupported`,
			);
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

async function open_observability(history_path: string) {
	const path = join(dirname(history_path), 'observability.db');
	try {
		return await open_database(
			path,
			'observability',
			observability_columns,
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT')
			return undefined;
		throw error;
	}
}

export async function discover(root: string): Promise<ImportUnit[]> {
	const path = join(root, 'history.db');
	const db = await open_database(path, 'history', history_columns);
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

export async function snapshot(
	unit: ImportUnit,
	include_observability = true,
): Promise<Snapshot> {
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
	const history = await open_database(
		path,
		'history',
		history_columns,
	);
	let observability: DatabaseSync | undefined;
	try {
		const session = history
			.prepare('SELECT * FROM sessions WHERE workspace=? AND id=?')
			.get(workspace, id);
		if (!session)
			throw new InputError(
				'changed',
				'svarness session disappeared during sync; retry sync',
			);
		let bytes = Buffer.byteLength(JSON.stringify(session));
		let count = 0;
		const rows = (db: DatabaseSync, sql: string) => {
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
			history,
			`SELECT m.id, t.ordinal AS turn_ordinal, m.ordinal, m.role, m.text, m.parts_json
			FROM turns t JOIN messages m ON m.turn_id=t.id
			WHERE t.workspace=? AND t.session_id=? ORDER BY t.ordinal, m.ordinal`,
		);
		// The fingerprint intentionally covers history.db only. svarness prunes
		// observability.db after 14 days / 100k events and allows deleting it
		// outright; an unchanged session keeps its archived observability evidence.
		const hash = digest(JSON.stringify([session, messages]));
		observability = include_observability
			? await open_observability(path)
			: undefined;
		const requests = observability
			? rows(
					observability,
					`SELECT turn_ordinal,
						min(coalesce(ts - duration_ms, ts)) AS started_at,
						max(ts) AS ended_at
					FROM events
					WHERE workspace=? AND session_id=? AND type='request'
					GROUP BY turn_ordinal ORDER BY turn_ordinal`,
				)
			: [];
		const events = observability
			? rows(
					observability,
					`SELECT id, turn_id, turn_ordinal, sequence, ts, duration_ms,
						call_id, tool_name, tool_scope, is_error, truncated, payload_json
					FROM events
					WHERE workspace=? AND session_id=?
						AND type='tool_end' AND call_id IS NOT NULL
					ORDER BY turn_ordinal, sequence, id`,
				)
			: [];
		return {
			session,
			messages,
			requests,
			events,
			hash,
			bytes,
		};
	} finally {
		observability?.close();
		history.close();
	}
}
