import {
	obj,
	readable,
	str,
	tally_unindexed,
	tool_call_text,
} from '../../adapter-shared/src/evidence.ts';
import {
	svarness_event_schema,
	svarness_parts_schema,
	svarness_request_schema,
	svarness_row_schema,
	svarness_session_schema,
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
// observability.db.
const command_tool = 'run_command';

const iso = (milliseconds: number) =>
	new Date(milliseconds).toISOString();

const maybe_iso = (value: unknown, fallback: string | null) =>
	typeof value === 'number' &&
	Number.isSafeInteger(value) &&
	value >= 0 &&
	Number.isFinite(new Date(value).getTime())
		? iso(value)
		: fallback;

/** Re-embed a JSON text column as JSON, keeping its exact bytes. */
function unpacked(row: JsonObject, column: string) {
	const { [column]: json, ...columns } = row;
	if (typeof json !== 'string') return JSON.stringify(row);
	const head = JSON.stringify(columns).slice(0, -1);
	return `${head}${head === '{' ? '' : ','}${JSON.stringify(column)}:${json}}`;
}

/** Interpret one saved session from history.db with optional observability events. */
export function parse_svarness(
	input: Pick<Snapshot, 'session' | 'messages'> &
		Partial<Pick<Snapshot, 'requests' | 'events'>>,
): Transcript {
	const s = validate(
		svarness_session_schema,
		input.session,
		'svarness session',
	);
	// Validate message rows and parts upfront so saved_request timestamps and
	// durable tool_context call IDs are known before merging observability events.
	const validated_messages = input.messages.map((native, index) => {
		const row = validate_row(
			svarness_row_schema,
			native,
			'svarness message',
			index + 1,
		);
		const parts = row.parts_json
			? validate_row(
					svarness_parts_schema,
					row.parts_json,
					'svarness message parts',
					index + 1,
				)
			: null;
		return { native, row, parts };
	});

	// Turn timing: prefer durable saved_request in history.db, fall back to
	// observability.db request events.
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
	const durable_calls = new Set<string>();
	for (const { row, parts } of validated_messages) {
		if (!parts) continue;
		if (row.role === 'assistant' && parts.saved_request) {
			first = Math.min(first, parts.saved_request.started_at);
			const existing = turns.get(row.turn_ordinal);
			turns.set(row.turn_ordinal, {
				started: existing
					? existing.started < iso(parts.saved_request.started_at)
						? existing.started
						: iso(parts.saved_request.started_at)
					: iso(parts.saved_request.started_at),
				ended: iso(parts.saved_request.ended_at),
			});
		}
		if (row.role === 'assistant' && parts.tool_context) {
			for (const entry of parts.tool_context.messages) {
				if (
					entry.role === 'assistant' &&
					Array.isArray(entry.content)
				) {
					for (const item of entry.content) {
						const block = obj(item);
						const id = str(block.id);
						if (block.type === 'toolCall' && id)
							durable_calls.add(id);
					}
				}
			}
		}
	}

	const events = (input.events ?? [])
		.map((native, index) => ({
			native,
			event: validate_row(
				svarness_event_schema,
				native,
				'svarness event',
				index + 1,
			),
		}))
		.filter(({ event }) => !durable_calls.has(event.call_id));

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
		suffix = pointer,
	): Message | undefined => {
		if (!content.trim()) return;
		const added: Message = {
			native_id:
				kind === 'message'
					? record.id
					: JSON.stringify([record.id, kind, suffix]),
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

	let next_event = 0;
	/** Supplemental observability tool events up to `turn`, placed before that turn's reply. */
	const add_events = (turn: number) => {
		for (; next_event < events.length; next_event++) {
			const { native, event } = events[next_event]!;
			if (event.turn_ordinal > turn) return;
			order++;
			const payload = event.payload_json;
			const name =
				event.tool_name ?? str(payload.name) ?? 'unknown_tool';
			const ended_at = event.ts;
			const started_at =
				event.duration_ms !== null && event.duration_ms !== undefined
					? Math.max(0, ended_at - event.duration_ms)
					: ended_at;
			const record = {
				key: `event:${event.turn_ordinal}:${event.sequence}:${event.id}`,
				id: event.call_id,
			};
			result.records!.push({
				key: record.key,
				native_id: event.call_id,
				native_type: 'tool_end',
				timestamp: iso(started_at),
				source_order: order,
				raw_json: unpacked(native, 'payload_json'),
			});
			const call = part(
				record,
				'tool_call',
				'assistant',
				'arguments' in payload
					? tool_call_text(name, payload.arguments)
					: name,
				'arguments' in payload
					? '/payload_json/arguments'
					: '/tool_name',
				iso(started_at),
			)!;
			result.links!.push({
				record_key: record.key,
				kind: 'tool_call',
				namespace: 'call',
				target: event.call_id,
			});
			if (name === command_tool || !('output' in payload)) continue;
			const output = part(
				record,
				'tool_result',
				'tool',
				typeof payload.output === 'string'
					? payload.output
					: JSON.stringify(payload.output),
				'/payload_json/output',
				iso(ended_at),
				call.native_id,
			);
			if (output)
				result.links!.push({
					record_key: record.key,
					kind: 'tool_result_for',
					namespace: 'call',
					target: event.call_id,
				});
		}
	};

	const seen = new Set<string>();
	for (const { native, row, parts } of validated_messages) {
		const id = `${row.turn_ordinal}:${row.ordinal}`;
		if (seen.has(id))
			throw new InputError(
				'unsupported',
				'svarness turn and message ordinals must be unique',
			);
		seen.add(id);
		const turn = turns.get(row.turn_ordinal);
		const user = row.role === 'user';
		if (!user) add_events(row.turn_ordinal);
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
		if (!parts) continue;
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
			for (const [i, run] of (parts.commands ?? []).entries())
				part(
					record,
					'operation',
					'user',
					[run.command, run.output].filter(Boolean).join('\n'),
					`/parts_json/commands/${i}`,
					at(run.started_at),
				);
			continue;
		}
		if (parts.tool_context) {
			const calls = new Map<string, Message>();
			for (const [
				m,
				entry,
			] of parts.tool_context.messages.entries()) {
				const entry_stamp = maybe_iso(entry.timestamp, stamp);
				if (
					entry.role === 'assistant' &&
					Array.isArray(entry.content)
				) {
					for (const [b, item] of entry.content.entries()) {
						const block = obj(item);
						if (block.type !== 'toolCall') continue;
						const call_id = str(block.id);
						const name = str(block.name);
						if (!name) continue;
						const pointer = `/parts_json/tool_context/messages/${m}/content/${b}`;
						const added = part(
							record,
							'tool_call',
							'assistant',
							'arguments' in block
								? tool_call_text(name, block.arguments)
								: name,
							pointer,
							entry_stamp,
						);
						if (added && call_id) {
							calls.set(call_id, added);
							result.links!.push({
								record_key: record.key,
								kind: 'tool_call',
								namespace: 'call',
								target: call_id,
							});
						}
					}
				} else if (entry.role === 'toolResult') {
					const call_id = str(entry.toolCallId);
					const name = str(entry.toolName);
					if (name === command_tool && parts.commands?.length)
						continue;
					const content = readable(entry.content);
					const pointer = `/parts_json/tool_context/messages/${m}/content`;
					const paired = call_id ? calls.get(call_id) : undefined;
					const added = part(
						record,
						'tool_result',
						'tool',
						content,
						pointer,
						entry_stamp,
						paired?.native_id ?? previous,
					);
					if (added && call_id)
						result.links!.push({
							record_key: record.key,
							kind: 'tool_result_for',
							namespace: 'call',
							target: call_id,
						});
				}
			}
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
	// Supplemental tool calls of a turn whose reply is not saved yet.
	add_events(Infinity);
	tally_unindexed(result);
	return result;
}

export const svarness_adapter: Adapter = {
	agent: 'svarness',
	parser_version: 2,
	discover,
	async fingerprint(unit) {
		return (await snapshot(unit, false)).hash;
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
