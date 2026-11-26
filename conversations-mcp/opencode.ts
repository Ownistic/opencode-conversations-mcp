import { OpenCode, isInvalidCursorError, isSessionNotFoundError, type OpenCodeClient } from '@opencode/client';
import { Service } from '@opencode/client/service';
import { z } from 'zod';
import { HistoryError, type HistorySource, type Message } from './history.ts';

export const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const timestamp = z.number().min(0).max(8.64e15);
const session = z.object({
  id: identifier,
  title: z.string().optional(),
  location: z.object({ directory: z.string() }),
  time: z.object({ created: timestamp, updated: timestamp, archived: timestamp.optional() }),
  parentID: identifier.optional(),
  fork: z.object({ sessionID: identifier }).optional(),
}).transform(row => ({
  id: row.id, directory: row.location.directory, title: row.title, createdAt: row.time.created,
  updatedAt: row.time.updated, archived: row.time.archived !== undefined, parentId: row.parentID, forkId: row.fork?.sessionID,
}));

const time = z.object({ created: timestamp });
const messageType = z.object({ type: z.string() });
const userMessage = z.object({ id: identifier, time, text: z.string() });
const assistantMessage = z.object({ id: identifier, time, content: z.array(z.unknown()) });
const assistantText = z.object({ text: z.string() });
const cursor = z.string().min(1).max(16_384).nullable().optional();
const cursors = z.object({ next: cursor });
const sessionPage = z.object({ data: z.array(session), cursor: cursors });
const messagePage = z.object({ data: z.array(z.unknown()), cursor: cursors });

function decode<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new HistoryError('incompatible_service');
  return result.data;
}

function visibleMessage(input: unknown): Message | undefined {
  const { type } = decode(messageType, input);
  if (type === 'user') {
    const row = decode(userMessage, input);
    return row.text ? { id: row.id, role: 'user', createdAt: row.time.created, text: row.text } : undefined;
  }
  if (type !== 'assistant') return undefined;
  const row = decode(assistantMessage, input);
  const text = row.content.flatMap(part => decode(messageType, part).type === 'text' ? [decode(assistantText, part).text] : []).join('\n');
  return text ? { id: row.id, role: 'assistant', createdAt: row.time.created, text } : undefined;
}

async function discoverClient(): Promise<OpenCodeClient> {
  let endpoint;
  try {
    endpoint = await Service.discover();
  } catch {
    throw new HistoryError('service_unavailable');
  }
  if (!endpoint) throw new HistoryError('service_unavailable');
  return OpenCode.make({
    baseUrl: endpoint.url,
    headers: Service.headers(endpoint),
    fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }),
  });
}

export function openCodeSource(signal: AbortSignal, connect = discoverClient): HistorySource {
  let pending: Promise<OpenCodeClient> | undefined;
  async function request<T>(fn: (client: OpenCodeClient) => Promise<T>) {
    try {
      signal.throwIfAborted();
      const client = await (pending ??= connect());
      signal.throwIfAborted();
      return await fn(client);
    } catch (error) {
      if (signal.aborted) throw new HistoryError('timeout');
      if (error instanceof HistoryError) throw error;
      if (isSessionNotFoundError(error)) return undefined;
      if (isInvalidCursorError(error)) throw new HistoryError('invalid_cursor');
      const reason = error instanceof Error && 'reason' in error ? error.reason : undefined;
      if (reason === 'MalformedResponse' || reason === 'UnsupportedContentType' || reason === 'UnexpectedStatus') {
        throw new HistoryError('incompatible_service');
      }
      if (reason === 'Transport') throw new HistoryError('service_unavailable');
      throw new HistoryError('request_failed');
    }
  }

  return {
    async list(filter, limit, cursor) {
      const data = await request(client => client.session.list(cursor ? { cursor, limit } : {
        directory: filter.directory, order: 'desc', limit, parentID: filter.parentId,
        search: filter.titleQuery, archived: filter.includeArchived ? undefined : false,
      }, { signal }));
      if (!data) throw new HistoryError('incompatible_service');
      const page = decode(sessionPage, data);
      return { rows: page.data, next: page.cursor.next ?? undefined };
    },
    async get(sessionID) {
      const data = await request(client => client.session.get({ sessionID }, { signal }));
      return data === undefined ? undefined : decode(session, data);
    },
    async messages(sessionID, limit, order, cursor) {
      const data = await request(client => client.message.list({
        sessionID, limit, ...(cursor ? { cursor } : { order }),
      }, { signal }));
      if (!data) throw new HistoryError('session_not_found');
      const page = decode(messagePage, data);
      return { rows: page.data.map(visibleMessage), next: page.cursor.next ?? undefined };
    },
  };
}
