import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export interface MigrationResult {
	db_path: string;
	dry_run: boolean;
	migrated: number;
	deduplicated: number;
	resources_removed: number;
	cache_cleared: number;
}

const state_db_suffix = /(?:^|[/\\])state\.db$/;

function default_db_path() {
	if (process.env.OMNIRECALL_DB)
		return resolve(process.env.OMNIRECALL_DB);
	const xdg = process.env.XDG_DATA_HOME;
	return join(
		xdg || join(homedir(), '.local', 'share'),
		'omnirecall',
		'omnirecall.db',
	);
}

function sha256(value: string) {
	return createHash('sha256').update(value).digest('hex');
}

function rewrite_identity(
	source_id: string,
	session_id: string,
	recorded_path: string,
) {
	const prefix = `${source_id}:`;
	if (!session_id.startsWith(prefix)) return null;
	if (!state_db_suffix.test(recorded_path)) return null;
	const new_path = recorded_path.replace(/state\.db$/, 'history.db');
	let outer: unknown;
	let inner: unknown;
	try {
		outer = JSON.parse(
			decodeURIComponent(session_id.slice(prefix.length)),
		);
		if (
			!Array.isArray(outer) ||
			outer.length !== 2 ||
			typeof outer[0] !== 'string' ||
			typeof outer[1] !== 'string'
		)
			return null;
		inner = JSON.parse(outer[0]);
	} catch {
		return null;
	}
	if (
		!Array.isArray(inner) ||
		inner.length !== 3 ||
		inner[0] !== recorded_path ||
		typeof inner[1] !== 'string' ||
		typeof inner[2] !== 'string'
	)
		return null;
	const new_unit_key = JSON.stringify([new_path, inner[1], inner[2]]);
	const new_session_key = JSON.stringify([new_unit_key, outer[1]]);
	const new_session_id = `${prefix}${encodeURIComponent(new_session_key)}`;
	return {
		new_path,
		new_unit_key,
		new_session_id,
		new_archive_id: sha256(new_session_id),
	};
}

/**
 * Re-key archived svarness sessions from legacy `state.db` import units to
 * split `history.db` import units so upgrading to svarness 0.30.0 avoids
 * duplicate archived sessions while keeping history whose source was deleted.
 */
export function migrate_svarness_archive(
	db_path: string,
	options: { dry_run?: boolean } = {},
): MigrationResult {
	const dry_run = Boolean(options.dry_run);
	if (db_path !== ':memory:' && !existsSync(db_path))
		throw new Error(`Archive database not found: ${db_path}`);
	const db = new DatabaseSync(db_path, { readOnly: dry_run });
	try {
		db.exec('PRAGMA busy_timeout=5000;');
		const candidates = db
			.prepare(
				`SELECT s.session_id, s.archive_id, s.source_id, s.recorded_path,
					s.parser_version, s.indexed_at
				FROM sessions s
				JOIN sources src ON src.source_id = s.source_id
				WHERE src.agent = 'svarness'
					AND (s.recorded_path LIKE '%/state.db' OR s.recorded_path LIKE '%\\state.db' OR s.recorded_path = 'state.db')`,
			)
			.all() as {
			session_id: string;
			archive_id: string;
			source_id: string;
			recorded_path: string;
			parser_version: number;
			indexed_at: string;
		}[];

		const plan = candidates
			.map((row) => {
				const rewritten = rewrite_identity(
					row.source_id,
					row.session_id,
					row.recorded_path,
				);
				return rewritten ? { ...row, ...rewritten } : null;
			})
			.filter((entry) => entry !== null);

		const existing_ids = new Set(
			(
				db
					.prepare(
						`SELECT s.archive_id FROM sessions s
						JOIN sources src ON src.source_id = s.source_id
						WHERE src.agent = 'svarness'`,
					)
					.all() as { archive_id: string }[]
			).map((r) => r.archive_id),
		);

		const stale_resources = db
			.prepare(
				`SELECT r.source_id, r.path FROM resources r
				JOIN sources src ON src.source_id = r.source_id
				WHERE src.agent = 'svarness'
					AND (r.path LIKE '%/state.db' OR r.path LIKE '%\\state.db' OR r.path = 'state.db')`,
			)
			.all() as { source_id: string; path: string }[];

		const stale_cache = db
			.prepare(
				`SELECT c.source_id, c.unit_key FROM sync_cache c
				JOIN sources src ON src.source_id = c.source_id
				WHERE src.agent = 'svarness'
					AND (c.unit_key LIKE '%/state.db"%' OR c.unit_key LIKE '%\\\\state.db"%' OR c.unit_key LIKE '["state.db"%')`,
			)
			.all() as { source_id: string; unit_key: string }[];

		let migrated = 0;
		let deduplicated = 0;
		for (const item of plan) {
			if (existing_ids.has(item.new_archive_id)) deduplicated++;
			else migrated++;
		}

		if (dry_run)
			return {
				db_path,
				dry_run: true,
				migrated,
				deduplicated,
				resources_removed: stale_resources.length,
				cache_cleared: stale_cache.length,
			};

		db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;');
		try {
			const ensure_resource = db.prepare(
				`INSERT OR IGNORE INTO resources
					(source_id, path, session_id, archive_id, status, byte_offset, parser_version, checked_at)
				VALUES (?, ?, ?, ?, 'available', 0, ?, ?)`,
			);
			const delete_links = db.prepare(
				'DELETE FROM links WHERE archive_id=?',
			);
			const delete_parts = db.prepare(
				'DELETE FROM parts WHERE archive_id=?',
			);
			const delete_records = db.prepare(
				'DELETE FROM records WHERE archive_id=?',
			);
			const delete_inputs = db.prepare(
				'DELETE FROM session_inputs WHERE archive_id=?',
			);
			const delete_session = db.prepare(
				'DELETE FROM sessions WHERE archive_id=?',
			);

			const update_session = db.prepare(
				`UPDATE sessions
				SET session_id=?, archive_id=?, recorded_path=?
				WHERE archive_id=?`,
			);
			const update_records = db.prepare(
				`UPDATE records
				SET archive_id=?,
					input_path=CASE WHEN input_path=? THEN ? ELSE input_path END
				WHERE archive_id=?`,
			);
			const update_parts = db.prepare(
				'UPDATE parts SET archive_id=? WHERE archive_id=?',
			);
			const update_links = db.prepare(
				'UPDATE links SET archive_id=? WHERE archive_id=?',
			);
			const update_inputs = db.prepare(
				`UPDATE session_inputs
				SET archive_id=?,
					path=CASE WHEN path=? THEN ? ELSE path END
				WHERE archive_id=?`,
			);

			for (const item of plan) {
				if (existing_ids.has(item.new_archive_id)) {
					delete_links.run(item.archive_id);
					delete_parts.run(item.archive_id);
					delete_records.run(item.archive_id);
					delete_inputs.run(item.archive_id);
					delete_session.run(item.archive_id);
					continue;
				}
				ensure_resource.run(
					item.source_id,
					item.new_path,
					item.new_session_id,
					item.new_archive_id,
					item.parser_version,
					item.indexed_at,
				);
				update_session.run(
					item.new_session_id,
					item.new_archive_id,
					item.new_path,
					item.archive_id,
				);
				update_records.run(
					item.new_archive_id,
					item.recorded_path,
					item.new_path,
					item.archive_id,
				);
				update_parts.run(item.new_archive_id, item.archive_id);
				update_links.run(item.new_archive_id, item.archive_id);
				update_inputs.run(
					item.new_archive_id,
					item.recorded_path,
					item.new_path,
					item.archive_id,
				);
				existing_ids.add(item.new_archive_id);
			}

			const delete_resource = db.prepare(
				'DELETE FROM resources WHERE source_id=? AND path=?',
			);
			for (const r of stale_resources)
				delete_resource.run(r.source_id, r.path);

			const delete_cache = db.prepare(
				'DELETE FROM sync_cache WHERE source_id=? AND unit_key=?',
			);
			for (const c of stale_cache)
				delete_cache.run(c.source_id, c.unit_key);

			const violations = db.prepare('PRAGMA foreign_key_check').all();
			if (violations.length)
				throw new Error(
					`Foreign key check failed after migration (${violations.length} violations)`,
				);
			db.exec('COMMIT;');
		} catch (error) {
			db.exec('ROLLBACK;');
			throw error;
		} finally {
			db.exec('PRAGMA foreign_keys=ON;');
		}

		return {
			db_path,
			dry_run: false,
			migrated,
			deduplicated,
			resources_removed: stale_resources.length,
			cache_cleared: stale_cache.length,
		};
	} finally {
		db.close();
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	let db_path = default_db_path();
	let dry_run = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === '--dry-run') dry_run = true;
		else if (arg === '--db' && args[i + 1])
			db_path = resolve(args[++i]!);
		else if (!arg.startsWith('-')) db_path = resolve(arg);
		else {
			console.error(
				'Usage: node tools/migrate-svarness-archive.ts [--db <path>] [--dry-run]',
			);
			process.exit(1);
		}
	}
	const result = migrate_svarness_archive(db_path, { dry_run });
	console.log(JSON.stringify(result, null, 2));
}
