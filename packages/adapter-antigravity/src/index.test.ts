import { appendFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { Archive } from '../../core/src/database.ts';
import { source_config } from '../../core/src/files.ts';
import { focused_read, raw_read } from '../../core/src/read.ts';
import { message_ref } from '../../core/src/refs.ts';
import { sync } from '../../core/src/sync.ts';
import { temp_dir } from '../../core/src/test-support.ts';
import type { RecordLine } from '../../core/src/types.ts';
import {
	conversation_id,
	create_fixture,
	put_summary,
	steps,
	subagent_id,
	subagent_steps,
	summary,
	transcript_path,
	workspace,
	write_transcript,
} from './fixtures.ts';
import { antigravity_adapter, parse_antigravity } from './index.ts';

const options = { limit: 100, offset: 0, context: 2 };
const lines_of = (items: Record<string, unknown>[]): RecordLine[] =>
	items.map((value, index) => ({
		value,
		byte_offset: index * 100,
		raw_json: JSON.stringify(value),
	}));

test('unwraps user requests, pairs tool calls with generic results, and retains thinking, checkpoints and raw envelopes', () => {
	const parsed = parse_antigravity(
		lines_of(steps()),
		conversation_id,
		summary(),
	);
	expect(parsed.native_id).toBe(conversation_id);
	expect(parsed.project).toBe(workspace);
	expect(parsed.title).toBe('Antigravity migration plan');
	expect(parsed.parent_session).toBeNull();
	expect(parsed.timestamp).toBe('2026-12-31T12:00:00.000Z');
	expect(parsed.messages.map((m) => m.content)).toEqual([
		'Prepare the database',
		'Use antigravityneedle migrations safely',
		'Confirm the final checks',
		'All checks confirmed',
	]);
	// Dialogue links across intervening tool/system/checkpoint steps.
	expect(parsed.messages[1]!.parent_id).toBe('0');
	expect(parsed.messages[2]!.parent_id).toBe('5');
	expect(parsed.parts!.map((p) => p.kind)).toEqual([
		'reasoning',
		'tool_call',
		'tool_call',
		'tool_result',
		'tool_result',
		'context',
		'summary',
	]);
	expect(parsed.parts![1]!.content).toContain('read_file');
	expect(parsed.parts![3]).toMatchObject({
		kind: 'tool_result',
		role: 'tool',
		parent_id: parsed.parts![1]!.native_id,
	});
	expect(parsed.parts![4]).toMatchObject({
		kind: 'tool_result',
		state: 'in_progress',
		parent_id: parsed.parts![2]!.native_id,
	});
	expect(parsed.parts![5]).toMatchObject({
		kind: 'context',
		role: 'system',
	});
	expect(parsed.parts![6]).toMatchObject({
		kind: 'summary',
		role: 'system',
	});
	// Raw record still preserves <ADDITIONAL_METADATA> and <USER_SETTINGS_CHANGE>.
	expect(parsed.records![0]!.raw_json).toContain(
		'Hidden setting note',
	);
	expect(parsed.unindexed_records).toBe(0);
});

test('subagents link to parent sessions and unfamiliar step types mark unknown state', () => {
	const sub = parse_antigravity(
		lines_of(subagent_steps()),
		subagent_id,
		summary(subagent_id, {
			title: '',
			agent_name: 'research',
			parent_conversation_id: conversation_id,
			spawner_conversation_id: conversation_id,
			nesting_depth: 1,
			non_top_level: 1,
		}),
	);
	expect(sub.title).toBeNull();
	expect(sub.parent_session).toBe(conversation_id);
	expect(sub.links).toEqual([
		{
			record_key: '0',
			kind: 'child_session',
			namespace: 'session',
			target: conversation_id,
		},
	]);
	expect(sub.messages.map((m) => m.content)).toEqual([
		'subagentanswerneedle Schema audit passed',
	]);
	expect(sub.parts![0]).toMatchObject({
		kind: 'context',
		role: 'system',
	});

	const unfamiliar = parse_antigravity(
		lines_of([
			...steps().slice(0, 1),
			{
				step_index: 1,
				source: 'MODEL',
				type: 'FUTURE_STEP_TYPE',
				status: 'DONE',
				created_at: '2026-12-31T12:00:09Z',
				content: 'future data',
			},
		]),
		conversation_id,
	);
	expect(unfamiliar.messages[0]!.state).toBe('unknown');
	expect(unfamiliar.unindexed_records).toBe(1);
});

test.each([
	{
		items: [
			{
				step_index: 0,
				source: 'USER_EXPLICIT',
				type: 'USER_INPUT',
				status: 'DONE',
				created_at: 'not-a-date',
				content: 'private payload',
			},
		],
	},
	{
		items: [
			{
				step_index: -1,
				source: 'USER_EXPLICIT',
				type: 'USER_INPUT',
				status: 'DONE',
				created_at: '2026-12-31T12:00:00Z',
				content: 'private payload',
			},
		],
	},
	{
		items: [
			{
				step_index: 0,
				source: 'MODEL',
				type: 'PLANNER_RESPONSE',
				status: 'DONE',
				created_at: '2026-12-31T12:00:00Z',
				tool_calls: [{ name: '', args: 'private payload' }],
			},
		],
	},
	{
		items: [
			steps()[0]!,
			{
				...steps()[0]!,
				content: 'private payload duplicate index',
			},
		],
	},
])(
	'rejects malformed steps without logging private payloads %#',
	({ items }) => {
		let thrown: unknown;
		try {
			parse_antigravity(lines_of(items), conversation_id);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
		expect(String(thrown)).not.toContain('private payload');
	},
);

test('sync handles repeat sync, growth, title changes, malformed lines, and source removal', async () => {
	const root = temp_dir('omni-antigravity-');
	const fixture = create_fixture(root);
	const archive = new Archive(':memory:');
	const source = source_config('antigravity', root);
	try {
		write_transcript(root, subagent_id, subagent_steps());
		put_summary(
			fixture.db!,
			summary(subagent_id, {
				title: '',
				agent_name: 'research',
				parent_conversation_id: conversation_id,
				spawner_conversation_id: conversation_id,
				nesting_depth: 1,
				non_top_level: 1,
			}),
		);
		expect(
			await sync(archive, [source], [antigravity_adapter]),
		).toMatchObject({ status: 'ok', sessions_updated: 2 });
		expect(
			await sync(archive, [source], [antigravity_adapter]),
		).toMatchObject({
			status: 'ok',
			sessions_updated: 0,
			files_skipped: 2,
		});

		const scoped = {
			...options,
			session: conversation_id,
			kind: 'message',
		};
		const hit = archive.recall('antigravityneedle', scoped)[0]!;
		const ref = message_ref(hit);
		expect(hit.before.map((m) => m.content)).toEqual([
			'Prepare the database',
		]);
		expect(hit.after.map((m) => m.content)).toEqual([
			'Confirm the final checks',
			'All checks confirmed',
		]);
		// Metadata wrapper is absent from dialogue search but preserved in raw JSON.
		expect(archive.search('Hidden setting note', scoped)).toEqual([]);
		expect(
			raw_read(archive, message_ref(hit.before[0]!), 0, 4000)
				.results[0]!.content,
		).toContain('Hidden setting note');

		const tool_hit = archive.search('tooloutputneedle', {
			...options,
			session: conversation_id,
			kind: 'tool_result',
		})[0]!;
		expect(
			focused_read(archive, message_ref(tool_hit), 1, 0, 1000)
				.messages[0]!.kind,
		).toBe('tool_call');

		// Title update in conversation_summaries.db triggers a re-sync even
		// without changing transcript_full.jsonl.
		put_summary(
			fixture.db!,
			summary(conversation_id, {
				title: 'Renamed Antigravity session',
			}),
		);
		expect(
			await sync(archive, [source], [antigravity_adapter]),
		).toMatchObject({
			status: 'ok',
			sessions_updated: 1,
			files_skipped: 1,
		});
		expect(
			archive.sessions({ ...options, session: conversation_id })[0]!
				.title,
		).toBe('Renamed Antigravity session');

		// Append-only transcript growth imports new messages.
		const file = transcript_path(root, conversation_id);
		appendFileSync(
			file,
			JSON.stringify({
				step_index: 9,
				source: 'USER_EXPLICIT',
				type: 'USER_INPUT',
				status: 'DONE',
				created_at: '2026-12-31T12:00:09Z',
				content:
					'<USER_REQUEST>\ngrowthneedle follow-up\n</USER_REQUEST>',
			}) + '\n',
		);
		expect(
			await sync(archive, [source], [antigravity_adapter]),
		).toMatchObject({
			status: 'ok',
			sessions_updated: 1,
			files_skipped: 1,
		});
		expect(archive.search('growthneedle', scoped)).toHaveLength(1);

		// Malformed appended line keeps the last successful import intact.
		appendFileSync(file, '{malformed private payload\n');
		const failed = await sync(
			archive,
			[source],
			[antigravity_adapter],
		);
		expect(failed.status).toBe('partial');
		expect(JSON.stringify(failed.issues)).not.toContain(
			'private payload',
		);
		expect(archive.search('growthneedle', scoped)).toHaveLength(1);

		// Source removal keeps archived content retrievable and marks the file missing.
		rmSync(file);
		expect(
			await sync(archive, [source], [antigravity_adapter]),
		).toMatchObject({ status: 'ok' });
		expect(archive.search('antigravityneedle', scoped)).toHaveLength(
			1,
		);
		expect(
			focused_read(archive, ref, 0, 0, 1000).results[0]!.path_status,
		).toBe('missing');
	} finally {
		fixture.close();
		archive.close();
	}
});

test('missing conversation_summaries.db is allowed; unsupported summary schema and symlinks are rejected', async () => {
	const root = temp_dir('omni-antigravity-bare-');
	create_fixture(root, { summaries: false }).close();
	const units = await antigravity_adapter.discover(root);
	expect(units).toHaveLength(1);
	const read = await antigravity_adapter.read(units[0]!);
	expect(read.sessions[0]!.project).toBe('');
	expect(read.sessions[0]!.title).toBeNull();

	const bad_version = temp_dir('omni-antigravity-v99-');
	create_fixture(bad_version, { schema_version: 99 }).close();
	await expect(
		antigravity_adapter.discover(bad_version),
	).rejects.toThrow('other versions are unsupported');

	const symlinked = temp_dir('omni-antigravity-symlink-');
	create_fixture(symlinked, { summaries: false }).close();
	const target = join(symlinked, 'other');
	write_transcript(symlinked, 'real', steps());
	symlinkSync(
		join(symlinked, 'brain', 'real'),
		join(symlinked, 'brain', 'linked'),
	);
	await expect(
		antigravity_adapter.discover(symlinked),
	).rejects.toThrow('Symlinks');
	expect(target).toBeTruthy();
});
