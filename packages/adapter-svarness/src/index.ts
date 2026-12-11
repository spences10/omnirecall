import {
	tally_unindexed,
	tool_call_text,
} from '../../adapter-shared/src/evidence.ts';
import {
	svarness_event_schema,
	svarness_parts_schema,
	svarness_request_schema,
	svarness_row_schema,
	svarness_session_schema,
	svarness_tool_schema,
	validate_row,
} from '../../adapter-shared/src/schemas.ts';
import { InputError } from '../../core/src/errors.ts';
import type {
	Adapter,
	JsonObject,
	Message,
	Transcript,
} from '../../core/src/types.ts';
import { validate } from '../../core/src/validation.ts';
import { discover, snapshot, type Snapshot } from './storage.ts';

// Its output is already kept with the reply as a command part, which outlives
// the event log.
const command_tool = 'run_command';

const iso = (milliseconds: number) =>
	new Date(milliseconds).toISOString();

/** Re-embed a JSON text column as JSON, keeping its exact bytes. */
function unpacked(row: JsonObject, column: string) {
	const { [column]: json, ...columns } = row;
	if (typeof json !== 'string') return JSON.stringify(row);
	const head = JSON.stringify(columns).slice(0, -1);
	return `${head}${head === '{' ? '' : ','}${JSON.stringify(column)}:${json}}`;
}

/** Interpret one saved session with its telemetry and finished tool events. */
export function parse_svarness(
	input: Pick<Snapshot, 'session' | 'messages'> &
		Partial<Pick<Snapshot, 'requests' | 'tools' | 'events'>>,
): Transcript {
	const s = validate(
		svarness_session_schema,
		input.session,
		'svarness session',
	);
	// Messages carry no time of their own; a turn's requests date it.
	const turns = new Map<number, { started: string; ended: string }>();
	let first = s.updated;
	for (const [index, native] of (input.requests ?? []).entries()) {
		const request = validate_row(
			svarness_request_schema,
			native,
			'svarness request',
			index + 1,
		);
		first = Math.min(first, request.started_at);
		turns.set(request.turn_ordinal, {
			started: iso(request.started_at),
			ended: iso(request.ended_at),
		});
	}
	// The newest finished event for a call; a call ID is unique in a session.
	const events = new Map<
		string,
		{ native: JsonObject; payload: JsonObject }
	>();
	for (const [index, native] of (input.events ?? []).entries()) {
		const event = validate_row(
			svarness_event_schema,
			native,
			'svarness event',
			index + 1,
		);
		events.set(event.call_id, {
			native,
			payload: event.payload_json,
		});
	}
	const result: Transcript = {
		native_id: s.id,
		project: s.workspace,
		title: s.title,
		parent_session: s.agent_of ?? s.parent_id ?? null,
		timestamp: iso(first),
		messages: [],
		parts: [],
		links: [],
		unindexed_records: 0,
		records: [
			{
				key: 'session',
				native_id: s.id,
				native_type: 'session',
				timestamp: iso(s.updated),
				source_order: 0,
				raw_json: JSON.stringify(input.session),
			},
		],
	};
	// An agent ran for its coordinator; a branch was forked from its parent.
	for (const [kind, target] of [
		['child_session', s.agent_of],
		['forked_from', s.parent_id],
	])
		if (typeof target === 'string')
			result.links!.push({
				record_key: 'session',
				kind: String(kind),
				namespace: 'session',
				target,
			});
	let order = 0;
	let previous: string | null = null;
	const part = (
		record: { key: string; id: string },
		kind: string,
		role: string,
		content: string,
		pointer: string,
		timestamp: string | null,
		parent = previous,
	): Message | undefined => {
		if (!content.trim()) return;
		const added: Message = {
			native_id:
				kind === 'message'
					? record.id
					: JSON.stringify([record.id, kind, pointer]),
			parent_id: parent,
			kind,
			role,
			content,
			timestamp,
			source_order: order,
			active: true,
			turn_id: null,
			record_key: record.key,
			json_pointer: pointer,
		};
		(kind === 'message' ? result.messages : result.parts!).push(
			added,
		);
		return added;
	};

	const tools = (input.tools ?? []).map((native, index) => ({
		native,
		tool: validate_row(
			svarness_tool_schema,
			native,
			'svarness tool call',
			index + 1,
		),
	}));
	let next_tool = 0;
	/** Tool calls of the turns up to `turn`, placed before that turn's reply. */
	const add_tools = (turn: number) => {
		for (; next_tool < tools.length; next_tool++) {
			const { native, tool } = tools[next_tool]!;
			if (tool.turn_ordinal > turn) return;
			order++;
			const event = events.get(tool.call_id);
			const payload = event?.payload ?? {};
			const record = {
				key: `tool:${tool.turn_ordinal}:${tool.ordinal}`,
				id: tool.call_id,
			};
			result.records!.push({
				key: record.key,
				native_id: tool.call_id,
				native_type: 'tool_call',
				timestamp: iso(tool.started_at),
				source_order: order,
				raw_json: `{"tool_call":${JSON.stringify(native)},"event":${
					event ? unpacked(event.native, 'payload_json') : 'null'
				}}`,
			});
			const call = part(
				record,
				'tool_call',
				'assistant',
				'arguments' in payload
					? tool_call_text(tool.name, payload.arguments)
					: tool.name,
				'arguments' in payload
					? '/event/payload_json/arguments'
					: '/tool_call/name',
				iso(tool.started_at),
			)!;
			result.links!.push({
				record_key: record.key,
				kind: 'tool_call',
				namespace: 'call',
				target: tool.call_id,
			});
			if (tool.name === command_tool || !('output' in payload))
				continue;
			const output = part(
				record,
				'tool_result',
				'tool',
				typeof payload.output === 'string'
					? payload.output
					: JSON.stringify(payload.output),
				'/event/payload_json/output',
				iso(tool.ended_at),
				call.native_id,
			);
			if (output)
				result.links!.push({
					record_key: record.key,
					kind: 'tool_result_for',
					namespace: 'call',
					target: tool.call_id,
				});
		}
	};

	const seen = new Set<string>();
	for (const [index, native] of input.messages.entries()) {
		const row = validate_row(
			svarness_row_schema,
			native,
			'svarness message',
			index + 1,
		);
		const id = `${row.turn_ordinal}:${row.ordinal}`;
		if (seen.has(id))
			throw new InputError(
				'unsupported',
				'svarness turn and message ordinals must be unique',
			);
		seen.add(id);
		const turn = turns.get(row.turn_ordinal);
		const user = row.role === 'user';
		if (!user) add_tools(row.turn_ordinal);
		order++;
		const stamp = (user ? turn?.started : turn?.ended) ?? null;
		const record = { key: `message:${id}`, id };
		result.records!.push({
			key: record.key,
			native_id: id,
			native_type: row.role,
			timestamp: stamp,
			source_order: order,
			raw_json: unpacked(native, 'parts_json'),
		});
		const message = part(
			record,
			'message',
			row.role,
			row.text,
			'/text',
			stamp,
		);
		if (message) previous = message.native_id;
		if (!row.parts_json) continue;
		const parts = validate_row(
			svarness_parts_schema,
			row.parts_json,
			'svarness message parts',
			index + 1,
		);
		const at = (milliseconds: number | undefined) =>
			milliseconds === undefined ? stamp : iso(milliseconds);
		if (user) {
			// The summary the turns before this message are sent as.
			if (parts.compaction)
				part(
					record,
					'summary',
					'system',
					parts.compaction.summary,
					'/parts_json/compaction/summary',
					stamp,
				);
			continue;
		}
		if (parts.thinking)
			part(
				record,
				'reasoning',
				'assistant',
				parts.thinking.text,
				'/parts_json/thinking/text',
				at(parts.thinking.started_at),
			);
		for (const [i, run] of (parts.commands ?? []).entries())
			part(
				record,
				'operation',
				'tool',
				[run.command, run.output].filter(Boolean).join('\n'),
				`/parts_json/commands/${i}`,
				at(run.started_at),
			);
		for (const [i, change] of (parts.changes ?? []).entries())
			part(
				record,
				'operation',
				'tool',
				`${change.status} ${change.path}`,
				`/parts_json/changes/${i}`,
				stamp,
			);
		if (parts.check)
			part(
				record,
				'operation',
				'tool',
				[parts.check.command, parts.check.output]
					.filter(Boolean)
					.join('\n'),
				'/parts_json/check',
				stamp,
			);
	}
	// Calls of a turn whose reply is not saved yet.
	add_tools(Infinity);
	tally_unindexed(result);
	return result;
}

export const svarness_adapter: Adapter = {
	agent: 'svarness',
	parser_version: 1,
	discover,
	async fingerprint(unit) {
		return (await snapshot(unit)).hash;
	},
	async read(unit) {
		const captured = await snapshot(unit);
		return {
			sessions: [parse_svarness(captured)],
			inputs: [
				{
					path: unit.locators[0]!,
					hash: captured.hash,
					byte_offset: 0,
					partial: false,
				},
			],
		};
	},
};
