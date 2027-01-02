import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
	create_fixture as create_svarness,
	session_id,
	workspace,
} from '../packages/adapter-svarness/src/fixtures.ts';
import { svarness_adapter } from '../packages/adapter-svarness/src/index.ts';
import { Archive } from '../packages/core/src/database.ts';
import { source_config } from '../packages/core/src/files.ts';
import { sync } from '../packages/core/src/sync.ts';
import { temp_dir } from '../packages/core/src/test-support.ts';
import { migrate_svarness_archive } from './migrate-svarness-archive.ts';

function seed_legacy_state_db_session(
	archive: Archive,
	svarness_root: string,
	id: string,
	text: string,
) {
	const source = source_config('svarness', svarness_root);
	const legacy_path = join(svarness_root, 'state.db');
	const unit_key = JSON.stringify([legacy_path, workspace, id]);
	archive.register(source, 'available');
	const stored = archive.store(
		source,
		legacy_path,
		{
			native_id: id,
			session_key: JSON.stringify([unit_key, id]),
			project: workspace,
			title: 'Legacy svarness session',
			parent_session: null,
			timestamp: '2026-12-11T00:00:00.000Z',
			unindexed_records: 0,
			records: [
				{
					key: 'message:0:0',
					native_id: '0:0',
					native_type: 'user',
					timestamp: '2026-12-11T00:00:00.000Z',
					source_order: 1,
					raw_json: JSON.stringify({ role: 'user', text }),
				},
			],
			messages: [
				{
					native_id: '0:0',
					parent_id: null,
					role: 'user',
					kind: 'message',
					content: text,
					timestamp: '2026-12-11T00:00:00.000Z',
					source_order: 1,
					active: true,
					turn_id: null,
					record_key: 'message:0:0',
					json_pointer: '/text',
				},
			],
			links: [
				{
					record_key: 'message:0:0',
					kind: 'tool_call',
					namespace: 'call',
					target: 'call_legacy',
				},
			],
		},
		{
			hash: `legacy-${id}`,
			byte_offset: 0,
			partial: false,
			parser_version: 1,
		},
	);
	archive.cache(source, unit_key, 'sig-legacy', {
		sessions: [
			{
				key: id,
				hash: `legacy-${id}`,
				native_id: id,
				session_id: stored.session_id,
				archive_id: stored.archive_id,
				unindexed_records: 0,
			},
		],
		inputs: [
			{
				path: legacy_path,
				hash: `legacy-${id}`,
				byte_offset: 0,
				partial: false,
			},
		],
		parser_version: 1,
	});
}

test('migrates legacy state.db svarness sessions to history.db without duplicates and preserves deleted sessions', async () => {
	const root = temp_dir('omni-migrate-svarness-');
	const svarness_root = join(root, 'svarness');
	const db_path = join(root, 'omnirecall.db');
	const deleted_id = '99999999-9999-4999-8999-999999999999';

	const fixture = create_svarness(temp_dir('omni-svarness-src-'));
	fixture.close();

	// Seed an archive with two legacy state.db sessions: one still in history.db
	// and one that was deleted from history.db.
	const seeded = new Archive(db_path);
	seed_legacy_state_db_session(
		seeded,
		svarness_root,
		session_id,
		'oldstatecontent before sync',
	);
	seed_legacy_state_db_session(
		seeded,
		svarness_root,
		deleted_id,
		'deletedhistoryonly preserved forever',
	);
	seeded.close();

	// Dry run reports planned changes without mutating the database.
	expect(
		migrate_svarness_archive(db_path, { dry_run: true }),
	).toMatchObject({
		dry_run: true,
		migrated: 2,
		deduplicated: 0,
		resources_removed: 1,
		cache_cleared: 2,
	});

	// Real run re-keys both sessions and is idempotent on repeat runs.
	expect(migrate_svarness_archive(db_path)).toMatchObject({
		dry_run: false,
		migrated: 2,
		deduplicated: 0,
		resources_removed: 1,
		cache_cleared: 2,
	});
	expect(migrate_svarness_archive(db_path)).toMatchObject({
		migrated: 0,
		deduplicated: 0,
		resources_removed: 0,
		cache_cleared: 0,
	});

	// Create the split history.db at svarness_root and sync: the migrated session
	// updates in place (no duplicate), and the deleted session remains searchable.
	const { mkdirSync } = await import('node:fs');
	mkdirSync(svarness_root, { recursive: true });
	const live = create_svarness(svarness_root);
	const archive = new Archive(db_path);
	try {
		const source = source_config('svarness', svarness_root);
		expect(
			await sync(archive, [source], [svarness_adapter]),
		).toMatchObject({ status: 'ok', sessions_updated: 1 });
		expect(archive.sessions({ limit: 50, offset: 0 })).toHaveLength(
			2,
		);
		expect(
			archive.search('svarnessneedle', { limit: 10, offset: 0 }),
		).toHaveLength(1);
		expect(
			archive.search('oldstatecontent', { limit: 10, offset: 0 }),
		).toHaveLength(0);
		expect(
			archive.search('deletedhistoryonly', { limit: 10, offset: 0 }),
		).toHaveLength(1);
	} finally {
		live.close();
		archive.close();
	}
});

test('deduplicates legacy state.db sessions when history.db was already synced', async () => {
	const root = temp_dir('omni-migrate-dedup-');
	const svarness_root = join(root, 'svarness');
	const db_path = join(root, 'omnirecall.db');
	const { mkdirSync } = await import('node:fs');
	mkdirSync(svarness_root, { recursive: true });
	const live = create_svarness(svarness_root);
	const archive = new Archive(db_path);
	try {
		seed_legacy_state_db_session(
			archive,
			svarness_root,
			session_id,
			'stalelegacyduplicate',
		);
		await sync(
			archive,
			[source_config('svarness', svarness_root)],
			[svarness_adapter],
		);
		expect(archive.sessions({ limit: 50, offset: 0 })).toHaveLength(
			2,
		);
	} finally {
		live.close();
		archive.close();
	}

	expect(migrate_svarness_archive(db_path)).toMatchObject({
		migrated: 0,
		deduplicated: 1,
	});
	const reopened = new Archive(db_path, true);
	try {
		expect(reopened.sessions({ limit: 50, offset: 0 })).toHaveLength(
			1,
		);
		expect(
			reopened.search('stalelegacyduplicate', {
				limit: 10,
				offset: 0,
			}),
		).toHaveLength(0);
		expect(
			reopened.search('svarnessneedle', { limit: 10, offset: 0 }),
		).toHaveLength(1);
	} finally {
		reopened.close();
	}
});
