import { readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { Archive } from '../../core/src/database.ts';
import { source_config } from '../../core/src/files.ts';
import { focused_read, raw_read } from '../../core/src/read.ts';
import { message_ref } from '../../core/src/refs.ts';
import { sync } from '../../core/src/sync.ts';
import { temp_dir } from '../../core/src/test-support.ts';
import {
	create_fixture,
	event,
	events,
	history_schema,
	message,
	messages,
	put_message,
	put_session,
	put_tool_event,
	requests,
	session,
	session_id,
	started,
} from './fixtures.ts';
import { parse_svarness, svarness_adapter } from './index.ts';

const options = { limit: 100, offset: 0, context: 2 };
const full = () => ({
	session: session(),
	messages: messages(),
	requests: requests(),
	events: events(),
});

test('dialogue, durable tool_context, parts and supplemental observability events keep turn order and original rows', () => {
	const parsed = parse_svarness(full());
	expect(parsed.messages.map((m) => m.content)).toEqual([
		'Prepare the database',
		'Use svarnessneedle migrations safely',
		'Confirm the final checks',
		'All checks confirmed',
	]);
	expect(parsed.messages.map((m) => m.timestamp)).toEqual(
		[started, started + 4000, started + 5000, started + 6000].map(
			(ms) => new Date(ms).toISOString(),
		),
	);
	expect(parsed.timestamp).toBe(new Date(started).toISOString());
	expect(parsed.messages[1]!.parent_id).toBe('0:0');
	// Supplemental nested event sits before the reply; durable tool_context calls
	// stay on the reply record without duplicating call_read or run_command output.
	expect(parsed.parts!.map((m) => m.kind)).toEqual([
		'tool_call',
		'tool_result',
		'tool_call',
		'tool_call',
		'tool_result',
		'reasoning',
		'operation',
		'operation',
		'operation',
	]);
	expect(parsed.parts![0]!.content).toBe('list\n{"dir":"src"}');
	expect(parsed.parts![1]).toMatchObject({
		content: 'nestedoutputneedle files',
		parent_id: parsed.parts![0]!.native_id,
	});
	expect(parsed.parts![2]!.content).toBe(
		'read\n{"path":"schema.ts"}',
	);
	expect(parsed.parts![4]).toMatchObject({
		content: 'tooloutputneedle schema details',
		parent_id: parsed.parts![2]!.native_id,
	});
	expect(parsed.parts![6]!.content).toBe(
		'pnpm test\ncommandneedle 12 passed',
	);
	expect(parsed.parts![7]!.content).toBe(
		'applied src/changedneedle.ts',
	);
	expect(parsed.parts![5]!.timestamp).toBe(
		new Date(started + 100).toISOString(),
	);
	const orders = parsed.records!.map((r) => r.source_order);
	expect(orders).toEqual([...orders].sort((a, b) => a - b));
	expect(parsed.records!.map((r) => r.native_type)).toEqual([
		'session',
		'user',
		'tool_end',
		'assistant',
		'user',
		'assistant',
	]);
	const reply = messages()[1]!;
	const preserved = parsed.records![3]!;
	expect(JSON.parse(preserved.raw_json)).toEqual({
		...reply,
		parts_json: JSON.parse(reply.parts_json!),
	});
	expect(preserved.raw_json).toContain(reply.parts_json!);
	expect(JSON.parse(parsed.records![2]!.raw_json)).toEqual({
		...events()[1],
		payload_json: JSON.parse(events()[1]!.payload_json),
	});
	// The session row is unindexed; widgets stay raw only inside the indexed reply.
	expect(parsed.unindexed_records).toBe(1);
});

test('history.db alone keeps saved_request timestamps and durable tool_context without observability.db', () => {
	const parsed = parse_svarness({
		session: session(),
		messages: messages(),
	});
	expect(parsed.messages).toHaveLength(4);
	// Turn 0 has saved_request; turn 1 has no saved_request or observability row.
	expect(parsed.messages.map((m) => m.timestamp)).toEqual([
		new Date(started).toISOString(),
		new Date(started + 4000).toISOString(),
		null,
		null,
	]);
	expect(parsed.timestamp).toBe(new Date(started).toISOString());
	expect(parsed.parts!.map((m) => m.kind)).toEqual([
		'tool_call',
		'tool_call',
		'tool_result',
		'reasoning',
		'operation',
		'operation',
		'operation',
	]);
});

test('agents, branches, user commands and compaction summaries are explicit', () => {
	const agent = parse_svarness({
		session: {
			...session(),
			agent_of: 'coordinator',
			agent_name: 'reviewer',
		},
		messages: [
			message(0, 0, 'user', 'Continue', {
				compaction: { summary: 'summaryneedle earlier turns' },
				commands: [
					{
						command: 'git status',
						output: 'clean tree',
						started_at: started + 50,
					},
				],
			}),
		],
	});
	expect(agent.parent_session).toBe('coordinator');
	expect(agent.links).toEqual([
		{
			record_key: 'session',
			kind: 'child_session',
			namespace: 'session',
			target: 'coordinator',
		},
	]);
	expect(agent.parts![0]).toMatchObject({
		kind: 'summary',
		role: 'system',
		content: 'summaryneedle earlier turns',
	});
	expect(agent.parts![1]).toMatchObject({
		kind: 'operation',
		role: 'user',
		content: 'git status\nclean tree',
	});
	const branch = parse_svarness({
		session: { ...session(), parent_id: 'origin', parent_turn: 2 },
		messages: messages(),
	});
	expect(branch.parent_session).toBe('origin');
	expect(branch.links![0]).toMatchObject({
		kind: 'forked_from',
		target: 'origin',
	});
});

test.each([
	{ messages: [message(0, 0, 'system', 'private payload')] },
	{ messages: [{ ...message(0, 0, 'user', 'x'), text: 42 }] },
	{
		messages: [
			{
				...message(0, 0, 'user', 'x'),
				parts_json: '{ malformed private payload',
			},
		],
	},
	{
		messages: [
			message(0, 1, 'assistant', 'x', {
				thinking: { text: 42, note: 'private payload' },
			}),
		],
	},
	{
		messages: [
			message(0, 1, 'assistant', 'x', {
				commands: [{ command: 'private payload' }],
			}),
		],
	},
	{
		messages: [
			message(0, 1, 'assistant', 'x', {
				saved_request: {
					started_at: -1,
					ended_at: 1,
					note: 'private payload',
				},
			}),
		],
	},
	{ messages: [messages()[0]!, messages()[0]!] },
	{ requests: [{ turn_ordinal: 0, started_at: -1, ended_at: 1 }] },
	{
		events: [
			{
				...event(1, 'call_nested', 'list', {}),
				payload_json: '{ malformed private payload',
			},
		],
	},
])(
	'rejects malformed known rows without logging private payloads %#',
	(change) => {
		let thrown: unknown;
		try {
			parse_svarness({ ...full(), ...change } as never);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
		expect(String(thrown)).not.toContain('private payload');
	},
);

test('live WAL snapshots catch growth, rewinds and malformed rows; pruned observability keeps archived evidence', async () => {
	const root = temp_dir('omni-svarness-');
	const history_path = join(root, 'history.db');
	let fixture: ReturnType<typeof create_fixture> | undefined =
		create_fixture(root);
	const archive = new Archive(':memory:');
	const source = source_config('svarness', root);
	try {
		put_session(
			fixture.history,
			fixture.observability,
			'22222222-2222-4222-8222-222222222222',
			{
				agent_of: session_id,
				agent_name: 'reviewer',
			},
		);
		const main_bytes = readFileSync(history_path);
		const wal_bytes = readFileSync(history_path + '-wal');
		expect(
			await sync(archive, [source], [svarness_adapter]),
		).toMatchObject({ status: 'ok', sessions_updated: 2 });
		expect(readFileSync(history_path)).toEqual(main_bytes);
		expect(readFileSync(history_path + '-wal')).toEqual(wal_bytes);
		expect(
			await sync(archive, [source], [svarness_adapter]),
		).toMatchObject({
			status: 'ok',
			sessions_updated: 0,
			files_skipped: 2,
		});
		const scoped = {
			...options,
			session: session_id,
			kind: 'message',
		};
		const hit = archive.recall('svarnessneedle', scoped)[0]!;
		const ref = message_ref(hit);
		expect(hit.before.map((m) => m.content)).toEqual([
			'Prepare the database',
		]);
		expect(hit.after.map((m) => m.content)).toEqual([
			'Confirm the final checks',
			'All checks confirmed',
		]);
		expect(
			JSON.parse(raw_read(archive, ref, 0, 4000).results[0]!.content)
				.parts_json.thinking.text,
		).toContain('reasoningneedle');
		const tool_scope = {
			...options,
			session: session_id,
			kind: 'tool_result',
		};
		const output = archive.search('tooloutputneedle', tool_scope)[0]!;
		expect(
			focused_read(archive, message_ref(output), 1, 0, 1000)
				.messages[0]!.kind,
		).toBe('tool_call');
		expect(
			archive.search('nestedoutputneedle', tool_scope),
		).toHaveLength(1);
		// The command's output is archived once, with the reply.
		expect(
			archive
				.search('commandneedle', scoped)
				.concat(archive.search('commandneedle', tool_scope)),
		).toEqual([]);
		expect(
			archive.search('commandneedle', {
				...options,
				session: session_id,
				kind: 'operation',
			}),
		).toHaveLength(1);

		// svarness prunes old observability events; unchanged sessions are not reimported.
		fixture.observability!.exec('DELETE FROM events');
		expect(
			await sync(archive, [source], [svarness_adapter]),
		).toMatchObject({ sessions_updated: 0, files_skipped: 2 });
		expect(
			archive.search('nestedoutputneedle', tool_scope),
		).toHaveLength(1);

		// A new turn arrives with a new observability event and durable message.
		put_tool_event(
			fixture.observability!,
			event(
				9,
				'call_new',
				'read',
				{
					arguments: { path: 'b.ts' },
					output: 'growthoutputneedle',
				},
				{ turn_ordinal: 1, sequence: 9 },
			),
		);
		put_message(
			fixture.history,
			message(2, 0, 'user', 'growthneedle'),
		);
		expect(
			await sync(archive, [source], [svarness_adapter]),
		).toMatchObject({ sessions_updated: 1, files_skipped: 1 });
		expect(archive.search('growthneedle', scoped)).toHaveLength(1);
		expect(
			archive.search('growthoutputneedle', tool_scope),
		).toHaveLength(1);
		// Durable tool_context survived even after observability.db was wiped.
		expect(
			archive.search('tooloutputneedle', tool_scope),
		).toHaveLength(1);

		// A rewind trims later turns and rewrites the reply in place.
		fixture.history
			.prepare('DELETE FROM turns WHERE session_id=? AND ordinal>0')
			.run(session_id);
		put_message(
			fixture.history,
			message(0, 1, 'assistant', 'correctedneedle current answer'),
		);
		expect(
			(await sync(archive, [source], [svarness_adapter]))
				.sessions_updated,
		).toBe(1);
		expect(archive.search('svarnessneedle', scoped)).toEqual([]);
		expect(archive.search('growthneedle', scoped)).toEqual([]);
		expect(
			focused_read(archive, ref, 0, 0, 1000).messages[0]!.content,
		).toBe('correctedneedle current answer');

		fixture.history
			.prepare(
				"UPDATE messages SET parts_json='{private malformed payload' WHERE text LIKE 'correctedneedle%'",
			)
			.run();
		const failed = await sync(archive, [source], [svarness_adapter]);
		expect(failed.status).toBe('partial');
		expect(JSON.stringify(failed.issues)).not.toContain(
			'private malformed payload',
		);
		expect(
			focused_read(archive, ref, 0, 0, 1000).messages[0]!.content,
		).toBe('correctedneedle current answer');
		fixture.close();
		fixture = undefined;
		rmSync(history_path);
		expect(
			(await sync(archive, [source], [svarness_adapter])).status,
		).toBe('partial');
		expect(archive.search('correctedneedle', scoped)).toHaveLength(1);
		expect(
			focused_read(archive, ref, 0, 0, 1000).results[0]!
				.source_status,
		).toBe('missing');
	} finally {
		fixture?.close();
		archive.close();
	}
});

test('the same session id in two workspaces imports as two sessions', async () => {
	const root = temp_dir('omni-svarness-workspaces-');
	const fixture = create_fixture(root);
	const archive = new Archive(':memory:');
	try {
		fixture.history
			.prepare(
				"INSERT INTO sessions (workspace, id, title, updated) VALUES ('/synthetic/other', ?, 'Other workspace', ?)",
			)
			.run(session_id, started);
		expect(
			await sync(
				archive,
				[source_config('svarness', root)],
				[svarness_adapter],
			),
		).toMatchObject({ status: 'ok', sessions_updated: 2 });
		expect(archive.sessions(options)).toHaveLength(2);
	} finally {
		fixture.close();
		archive.close();
	}
});

test('uncommitted writes stay invisible', async () => {
	const root = temp_dir('omni-svarness-concurrent-');
	const fixture = create_fixture(root);
	try {
		const unit = (await svarness_adapter.discover(root))[0]!;
		const before = await svarness_adapter.fingerprint!(unit);
		fixture.history.exec('BEGIN');
		put_message(
			fixture.history,
			message(1, 1, 'assistant', 'uncommittedneedle'),
		);
		expect(await svarness_adapter.fingerprint!(unit)).toBe(before);
		fixture.history.exec('COMMIT');
		expect(await svarness_adapter.fingerprint!(unit)).not.toBe(
			before,
		);
	} finally {
		fixture.close();
	}
});

test('other schema versions, foreign databases and symlinks are explicitly unsupported; missing observability.db is allowed', async () => {
	const root = temp_dir('omni-svarness-versions-');
	const path = join(root, 'history.db');
	create_fixture(root, { version: 2, observability: false }).close();
	await expect(svarness_adapter.discover(root)).rejects.toThrow(
		'other versions are unsupported',
	);
	rmSync(path);
	const foreign = new DatabaseSync(path);
	foreign.exec(
		'CREATE TABLE sessions(id TEXT); PRAGMA user_version=1;',
	);
	foreign.close();
	await expect(svarness_adapter.discover(root)).rejects.toThrow(
		'other versions are unsupported',
	);
	rmSync(path);
	// history.db alone, without observability.db.
	const bare = new DatabaseSync(path);
	bare.exec(`${history_schema} PRAGMA user_version=1;`);
	bare
		.prepare(
			"INSERT INTO sessions (workspace, id, title, updated) VALUES ('/synthetic/bare', 'bare', 'Bare', ?)",
		)
		.run(started);
	bare.close();
	const unit = (await svarness_adapter.discover(root))[0]!;
	expect((await svarness_adapter.read(unit)).sessions[0]!.title).toBe(
		'Bare',
	);
	rmSync(path);
	const target = join(root, 'target.db');
	const real = new DatabaseSync(target);
	real.exec(`${history_schema} PRAGMA user_version=1;`);
	real.close();
	symlinkSync(target, path);
	await expect(svarness_adapter.discover(root)).rejects.toThrow(
		'not a symlink',
	);
});
