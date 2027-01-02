import { fileURLToPath } from 'node:url';
import {
	tally_unindexed,
	tool_call_text,
} from '../../adapter-shared/src/evidence.ts';
import {
	antigravity_step_schema,
	antigravity_summary_schema,
	validate_source,
} from '../../adapter-shared/src/schemas.ts';
import { InputError } from '../../core/src/errors.ts';
import { read_snapshot } from '../../core/src/files.ts';
import { all_parts, iso_timestamp } from '../../core/src/readers.ts';
import type {
	Adapter,
	JsonObject,
	Message,
	RecordLine,
	Transcript,
} from '../../core/src/types.ts';
import { validate } from '../../core/src/validation.ts';
import {
	discover,
	fingerprint,
	locate_transcript,
	read_summary,
} from './storage.ts';

/**
 * Antigravity CLI wraps explicit user prompts in `<USER_REQUEST>...</USER_REQUEST>`
 * followed by `<ADDITIONAL_METADATA>` and optional `<USER_SETTINGS_CHANGE>`.
 * Unwrap the request body for searchable dialogue while preserving raw JSON.
 */
function unwrap_user_request(content: string): string {
	const open = content.indexOf('<USER_REQUEST>');
	if (open === -1) return content;
	const start = open + '<USER_REQUEST>'.length;
	const close = content.indexOf('</USER_REQUEST>', start);
	if (close === -1) return content;
	let body = content.slice(start, close);
	if (body.startsWith('\r\n')) body = body.slice(2);
	else if (body.startsWith('\n')) body = body.slice(1);
	if (body.endsWith('\r\n')) body = body.slice(0, -2);
	else if (body.endsWith('\n')) body = body.slice(0, -1);
	return body;
}

function project_from_uris(uris: string[]): string {
	for (const uri of uris) {
		if (!uri.trim()) continue;
		if (uri.startsWith('file://')) {
			try {
				return fileURLToPath(uri);
			} catch {
				return uri;
			}
		}
		return uri;
	}
	return '';
}

function clean_metadata(value: string | undefined): string | null {
	const trimmed = value?.trim();
	return trimmed ? trimmed.slice(0, 4096) : null;
}

export function parse_antigravity(
	records: RecordLine[],
	conversation_id: string,
	summary_row?: JsonObject | null,
): Transcript {
	if (!records.length)
		throw new InputError(
			'invalid',
			'Antigravity transcript contains no records',
		);
	const summary = summary_row
		? validate(
				antigravity_summary_schema,
				summary_row,
				'Antigravity summary',
			)
		: null;
	if (summary && summary.conversation_id !== conversation_id)
		throw new InputError(
			'invalid',
			'Antigravity summary conversation_id does not match transcript',
		);

	const parent_session =
		clean_metadata(summary?.parent_conversation_id) ??
		clean_metadata(summary?.spawner_conversation_id);
	const steps = records.map(({ value, byte_offset, raw_json }) => ({
		step: validate_source(
			antigravity_step_schema,
			value,
			'Antigravity',
			byte_offset,
		),
		byte_offset,
		raw_json: raw_json ?? JSON.stringify(value),
	}));

	let previous_step = -1;
	for (const { step } of steps) {
		if (step.step_index <= previous_step)
			throw new InputError(
				'unsupported',
				'Antigravity step_index values must be strictly increasing',
			);
		previous_step = step.step_index;
	}

	const first_timestamp = iso_timestamp(steps[0]!.step.created_at);
	if (!first_timestamp)
		throw new InputError(
			'invalid',
			'Antigravity transcript has no valid timestamp',
		);

	const result: Transcript = {
		native_id: conversation_id,
		project: summary ? project_from_uris(summary.workspace_uris) : '',
		title: clean_metadata(summary?.title),
		parent_session,
		timestamp: first_timestamp,
		messages: [],
		parts: [],
		links: [],
		unindexed_records: 0,
		records: [],
	};

	let previous: string | null = null;
	let unknown_state = false;
	const pending_calls: { call_key: string; native_id: string }[] = [];

	for (const { step, byte_offset, raw_json } of steps) {
		const key = String(byte_offset);
		const step_id = String(step.step_index);
		const timestamp = iso_timestamp(step.created_at);
		const in_progress = step.status === 'RUNNING';
		result.records!.push({
			key,
			native_id: step_id,
			native_type: step.type,
			timestamp,
			source_order: byte_offset,
			raw_json,
		});

		const add = (
			kind: string,
			role: string,
			content: string,
			pointer: string,
			parent = previous,
			suffix = pointer,
		): Message | undefined => {
			if (!content.trim()) return;
			const part: Message = {
				native_id:
					kind === 'message'
						? step_id
						: JSON.stringify([step_id, kind, suffix]),
				parent_id: parent,
				kind,
				role,
				content,
				timestamp,
				source_order: byte_offset,
				active: true,
				turn_id: null,
				record_key: key,
				json_pointer: pointer,
			};
			if (in_progress) part.state = 'in_progress';
			(kind === 'message' ? result.messages : result.parts!).push(
				part,
			);
			return part;
		};

		if (step.type === 'USER_INPUT') {
			pending_calls.length = 0;
			const text = unwrap_user_request(step.content ?? '');
			const message = add('message', 'user', text, '/content');
			if (message) previous = message.native_id;
		} else if (step.type === 'PLANNER_RESPONSE') {
			if (step.thinking)
				add('reasoning', 'assistant', step.thinking, '/thinking');
			if (step.content) {
				const message = add(
					'message',
					'assistant',
					step.content,
					'/content',
				);
				if (message) previous = message.native_id;
			}
			for (const [i, call] of (step.tool_calls ?? []).entries()) {
				const call_key = `${step.step_index}:${i}`;
				const pointer = `/tool_calls/${i}`;
				const added = add(
					'tool_call',
					'assistant',
					call.args !== undefined
						? tool_call_text(call.name, call.args)
						: call.name,
					pointer,
					previous,
					call_key,
				);
				if (added) {
					pending_calls.push({
						call_key,
						native_id: added.native_id,
					});
					result.links!.push({
						record_key: key,
						kind: 'tool_call',
						namespace: 'call',
						target: call_key,
					});
				}
			}
		} else if (step.type === 'GENERIC') {
			const paired = pending_calls.shift();
			const content = step.content ?? '';
			const text =
				step.error && !content.includes(step.error)
					? [content, step.error].filter(Boolean).join('\n')
					: content;
			const pointer = content.trim() ? '/content' : '/error';
			const added = add(
				'tool_result',
				'tool',
				text,
				pointer,
				paired?.native_id ?? previous,
			);
			if (added && paired)
				result.links!.push({
					record_key: key,
					kind: 'tool_result_for',
					namespace: 'call',
					target: paired.call_key,
				});
		} else if (step.type === 'SYSTEM_MESSAGE') {
			add('context', 'system', step.content ?? '', '/content');
		} else if (step.type === 'CHECKPOINT') {
			pending_calls.length = 0;
			add('summary', 'system', step.content ?? '', '/content');
		} else {
			unknown_state = true;
		}
	}

	if (parent_session && result.records?.[0])
		result.links!.push({
			record_key: result.records[0].key,
			kind: 'child_session',
			namespace: 'session',
			target: parent_session,
		});
	if (unknown_state)
		for (const part of all_parts(result)) part.state = 'unknown';

	tally_unindexed(result);
	return result;
}

export const antigravity_adapter: Adapter = {
	agent: 'antigravity',
	parser_version: 1,
	discover,
	fingerprint,
	async read(unit, previous) {
		if (unit.locators.length !== 1)
			throw new InputError(
				'invalid',
				'Antigravity unit requires one transcript input',
			);
		const path = unit.locators[0]!;
		const { root, conversation_id } = locate_transcript(path);
		const snapshot = await read_snapshot(path, previous);
		const summary = await read_summary(root, conversation_id);
		return {
			sessions: [
				parse_antigravity(snapshot.records, conversation_id, summary),
			],
			append: snapshot.append,
			inputs: [
				{
					path,
					hash: snapshot.hash,
					byte_offset: snapshot.byte_offset,
					partial: snapshot.partial,
				},
			],
		};
	},
};
