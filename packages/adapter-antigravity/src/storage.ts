import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { InputError } from '../../core/src/errors.ts';
import { digest, max_file_bytes } from '../../core/src/files.ts';
import type { ImportUnit, JsonObject } from '../../core/src/types.ts';

/** Verified summarystore_meta.schema_version values for conversation_summaries.db. */
export const summary_schema_versions = [4];

const summary_columns = [
	'conversation_id',
	'title',
	'workspace_uris',
	'parent_conversation_id',
	'spawner_conversation_id',
	'agent_name',
	'status',
	'non_top_level',
];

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

async function open_summaries(root: string) {
	const path = join(root, 'conversation_summaries.db');
	let info;
	try {
		info = await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT')
			return undefined;
		throw error;
	}
	if (!info.isFile() || info.isSymbolicLink())
		throw new InputError(
			'unsupported',
			'Expected a regular Antigravity SQLite database, not a symlink',
		);
	const db = new DatabaseSync(path, {
		readOnly: true,
		allowExtension: false,
	});
	try {
		db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000; BEGIN;');
		const version = has_columns(db, 'summarystore_meta', [
			'key',
			'value',
		])
			? db
					.prepare(
						"SELECT value FROM summarystore_meta WHERE key='schema_version'",
					)
					.get()?.value
			: undefined;
		if (
			!summary_schema_versions.includes(Number(version)) ||
			!has_columns(db, 'conversation_summaries', summary_columns)
		)
			throw new InputError(
				'unsupported',
				`Expected Antigravity summary schema version ${summary_schema_versions.join(' or ')}; other versions are unsupported`,
			);
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

export function locate_transcript(transcript_path: string) {
	const logs = dirname(transcript_path);
	const system_generated = dirname(logs);
	const conversation_dir = dirname(system_generated);
	const brain = dirname(conversation_dir);
	if (
		basename(transcript_path) !== 'transcript_full.jsonl' ||
		basename(logs) !== 'logs' ||
		basename(system_generated) !== '.system_generated' ||
		basename(brain) !== 'brain'
	)
		throw new InputError(
			'invalid',
			'Invalid Antigravity transcript path',
		);
	const conversation_id = basename(conversation_dir);
	if (!conversation_id.trim())
		throw new InputError(
			'invalid',
			'Invalid Antigravity conversation ID',
		);
	return { root: dirname(brain), conversation_id };
}

export async function read_summary(
	root: string,
	conversation_id: string,
): Promise<JsonObject | null> {
	const db = await open_summaries(root);
	if (!db) return null;
	try {
		const row = db
			.prepare(
				`SELECT conversation_id, title, workspace_uris,
					parent_conversation_id, spawner_conversation_id,
					agent_name, status, non_top_level
				FROM conversation_summaries WHERE conversation_id=?`,
			)
			.get(conversation_id);
		return row ?? null;
	} finally {
		db.close();
	}
}

async function assert_no_symlink(path: string) {
	const info = await lstat(path);
	if (info.isSymbolicLink())
		throw new InputError(
			'unsupported',
			'Symlinks in source trees are not supported',
		);
	return info;
}

export async function discover(root: string): Promise<ImportUnit[]> {
	// Validate conversation_summaries.db upfront when present.
	const summaries = await open_summaries(root);
	summaries?.close();

	const brain = join(root, 'brain');
	const brain_info = await assert_no_symlink(brain);
	if (!brain_info.isDirectory())
		throw new InputError(
			'unsupported',
			'Expected an Antigravity brain directory',
		);

	const entries = await readdir(brain, { withFileTypes: true });
	const units: ImportUnit[] = [];
	for (const entry of entries) {
		if (entry.name.startsWith('.')) continue;
		const conversation_dir = join(brain, entry.name);
		if (entry.isSymbolicLink())
			throw new InputError(
				'unsupported',
				'Symlinks in source trees are not supported',
			);
		if (!entry.isDirectory()) continue;
		const system_dir = join(conversation_dir, '.system_generated');
		const logs_dir = join(system_dir, 'logs');
		const transcript = join(logs_dir, 'transcript_full.jsonl');
		try {
			await assert_no_symlink(system_dir);
			await assert_no_symlink(logs_dir);
			const info = await assert_no_symlink(transcript);
			if (info.isFile())
				units.push({ key: transcript, locators: [transcript] });
		} catch (error) {
			if (
				['ENOENT', 'ENOTDIR'].includes(
					(error as NodeJS.ErrnoException).code ?? '',
				)
			)
				continue;
			throw error;
		}
	}
	return units.sort((a, b) => a.key.localeCompare(b.key));
}

export async function fingerprint(
	unit: ImportUnit,
): Promise<string | undefined> {
	if (unit.locators.length !== 1) return undefined;
	const transcript_path = unit.locators[0]!;
	const { root, conversation_id } =
		locate_transcript(transcript_path);
	const info = await lstat(transcript_path, { bigint: true });
	if (
		!info.isFile() ||
		info.isSymbolicLink() ||
		info.size > BigInt(max_file_bytes)
	)
		throw new InputError(
			'unsupported',
			'Expected a regular file of at most 64 MiB',
		);
	const summary = await read_summary(root, conversation_id);
	const meta_hash = digest(
		JSON.stringify(
			summary
				? {
						title: summary.title,
						workspace_uris: summary.workspace_uris,
						parent_conversation_id: summary.parent_conversation_id,
						spawner_conversation_id: summary.spawner_conversation_id,
						agent_name: summary.agent_name,
						non_top_level: summary.non_top_level,
					}
				: null,
		),
	);
	return [
		info.dev,
		info.ino,
		info.size,
		info.mtimeNs,
		info.ctimeNs,
		info.mode,
		meta_hash,
	].join(':');
}
