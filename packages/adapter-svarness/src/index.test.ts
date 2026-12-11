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
	message,
	messages,
	put_event,
	put_message,
	put_session,
	put_tool,
	requests,
	schema,
	session,
	session_id,
	started,
	tool,
	tools,
} from './fixtures.ts';
import { parse_svarness, svarness_adapter } from './index.ts';
const options = { limit: 100, offset: 0, context: 2 };
const full = () => ({
	session: session(),
	messages: messages(),
	requests: requests(),
	tools: tools(),
	events: events(),
});

test('dialogue, parts and tool calls keep turn order, turn times and original rows', () => {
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
	// Tool calls sit between the prompt and the reply that used them.
	expect(parsed.parts!.map((m) => m.kind)).toEqual([
		'tool_call',
		'tool_result',
		'tool_call',
		'tool_call',
		'reasoning',
		'operation',
		'operation',
		'operation',
	]);
	expect(parsed.parts![1]).toMatchObject({
		content: 'tooloutputneedle schema details',
		parent_id: parsed.parts![0]!.native_id,
	});
	expect(parsed.parts![0]!.content).toBe(
		'read\n{"path":"schema.ts"}',
	);
	// A pruned event leaves the call's name; run_command output is the command part.
	expect(parsed.parts![3]!.content).toBe('list');
	expect(parsed.parts![5]!.content).toBe(
		'pnpm test\ncommandneedle 12 passed',
	);
	expect(parsed.parts![6]!.content).toBe(
		'applied src/changedneedle.ts',
	);
	expect(parsed.parts![4]!.timestamp).toBe(
		new Date(started + 100).toISOString(),
	);
	const orders = parsed.records!.map((r) => r.source_order);
	expect(orders).toEqual([...orders].sort((a, b) => a - b));
	expect(parsed.records!.map((r) => r.native_type)).toEqual([
		'session',
		'user',
		'tool_call',
		'tool_call',
		'tool_call',
		'assistant',
		'user',
		'assistant',
	]);
	const reply = messages()[1]!;
	const preserved = parsed.records![5]!;
	expect(JSON.parse(preserved.raw_json)).toEqual({
		...reply,
		parts_json: JSON.parse(reply.parts_json!),
	});
	expect(preserved.raw_json).toContain(reply.parts_json!);
	expect(JSON.parse(parsed.records![2]!.raw_json)).toEqual({
		tool_call: tools()[0],
		event: {
			...events()[0],
			payload_json: JSON.parse(events()[0]!.payload_json),
		},
	});
	expect(JSON.parse(parsed.records![4]!.raw_json).event).toBeNull();
	// The widget part is retained raw only.
	expect(parsed.unindexed_records).toBe(1);
});

test('a store without telemetry or events still imports dated by the session', () => {
	const parsed = parse_svarness({
		session: session(),
		messages: messages(),
	});
	expect(parsed.messages).toHaveLength(4);
	expect(parsed.messages.every((m) => m.timestamp === null)).toBe(
		true,
	);
	expect(parsed.timestamp).toBe(
		new Date(session().updated).toISOString(),
	);
	expect(parsed.parts!.map((m) => m.kind)).toEqual([
		'reasoning',
		'operation',
		'operation',
		'operation',
	]);
});

test('agents, branches and compaction summaries are explicit', () => {
	const agent = parse_svarness({
		session: {
			...session(),
			agent_of: 'coordinator',
			agent_name: 'reviewer',
		},
		messages: [
			message(0, 0, 'user', 'Continue', {
				compaction: { summary: 'summaryneedle earlier turns' },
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
	{ messages: [messages()[0]!, messages()[0]!] },
	{ requests: [{ turn_ordinal: 0, started_at: -1, ended_at: 1 }] },
	{ tools: [{ ...tool(0, 'c', 'read'), call_id: '' }] },
	{
		events: [
			{
				...event(1, 'call_read', {}),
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

test('live WAL snapshots catch growth, rewinds and malformed rows; pruned events keep archived tool evidence', async () => {
	const root = temp_dir('omni-svarness-');
	const path = join(root, 'state.db');
	let writer: DatabaseSync | undefined = create_fixture(path);
	const archive = new Archive(':memory:');
	const source = source_config('svarness', root);
	try {
		put_session(writer, '22222222-2222-4222-8222-222222222222', {
			agent_of: session_id,
			agent_name: 'reviewer',
		});
		const main_bytes = readFileSync(path);
		const wal_bytes = readFileSync(path + '-wal');
		expect(
			await sync(archive, [source], [svarness_adapter]),
		).toMatchObject({ status: 'ok', sessions_updated: 2 });
		expect(readFileSync(path)).toEqual(main_bytes);
		expect(readFileSync(path + '-wal')).toEqual(wal_bytes);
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

		// svarness prunes old events; an unchanged session is not reimported.
		writer.exec('DELETE FROM events');
		expect(
			await sync(archive, [source], [svarness_adapter]),
		).toMatchObject({ sessions_updated: 0, files_skipped: 2 });
		expect(
			archive.search('tooloutputneedle', tool_scope),
		).toHaveLength(1);

		// A new call arrives with its event and row together.
		put_tool(writer, tool(0, 'call_new', 'read', 1));
		put_event(
			writer,
			event(9, 'call_new', {
				arguments: { path: 'b.ts' },
				output: 'growthoutputneedle',
			}),
		);
		put_message(writer, message(2, 0, 'user', 'growthneedle'));
		expect(
			await sync(archive, [source], [svarness_adapter]),
		).toMatchObject({ sessions_updated: 1, files_skipped: 1 });
		expect(archive.search('growthneedle', scoped)).toHaveLength(1);
		expect(
			archive.search('growthoutputneedle', tool_scope),
		).toHaveLength(1);

		// A rewind trims the later turns and rewrites the reply in place.
		writer
			.prepare('DELETE FROM turns WHERE session_id=? AND ordinal>0')
			.run(session_id);
		writer
			.prepare(
				'DELETE FROM tool_calls WHERE session_id=? AND turn_ordinal>0',
			)
			.run(session_id);
		put_message(
			writer,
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

		writer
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
		writer.close();
		writer = undefined;
		rmSync(path);
		expect(
			(await sync(archive, [source], [svarness_adapter])).status,
		).toBe('partial');
		expect(archive.search('correctedneedle', scoped)).toHaveLength(1);
		expect(
			focused_read(archive, ref, 0, 0, 1000).results[0]!
				.source_status,
		).toBe('missing');
	} finally {
		writer?.close();
		archive.close();
	}
});

test('the same session id in two workspaces imports as two sessions', async () => {
	const root = temp_dir('omni-svarness-workspaces-');
	const writer = create_fixture(join(root, 'state.db'));
	const archive = new Archive(':memory:');
	try {
		writer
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
		writer.close();
		archive.close();
	}
});

test('uncommitted writes stay invisible', async () => {
	const root = temp_dir('omni-svarness-concurrent-');
	const writer = create_fixture(join(root, 'state.db'));
	try {
		const unit = (await svarness_adapter.discover(root))[0]!;
		const before = await svarness_adapter.fingerprint!(unit);
		writer.exec('BEGIN');
		put_message(
			writer,
			message(1, 1, 'assistant', 'uncommittedneedle'),
		);
		expect(await svarness_adapter.fingerprint!(unit)).toBe(before);
		writer.exec('COMMIT');
		expect(await svarness_adapter.fingerprint!(unit)).not.toBe(
			before,
		);
	} finally {
		writer.close();
	}
});

test('other history versions, foreign databases and symlinks are explicitly unsupported', async () => {
	const root = temp_dir('omni-svarness-versions-');
	const path = join(root, 'state.db');
	create_fixture(path, 10).close();
	await expect(svarness_adapter.discover(root)).rejects.toThrow(
		'other versions are unsupported',
	);
	rmSync(path);
	const foreign = new DatabaseSync(path);
	foreign.exec('CREATE TABLE sessions(id TEXT)');
	foreign.close();
	await expect(svarness_adapter.discover(root)).rejects.toThrow(
		'other versions are unsupported',
	);
	rmSync(path);
	// History alone, without the telemetry and observability modules.
	const bare = new DatabaseSync(path);
	bare.exec(schema);
	bare.exec(
		"DROP TABLE model_requests; DROP TABLE tool_calls; DROP TABLE events; INSERT INTO schema_versions VALUES ('history', 9)",
	);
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
	create_fixture(target).close();
	symlinkSync(target, path);
	await expect(svarness_adapter.discover(root)).rejects.toThrow(
		'not a symlink',
	);
});
