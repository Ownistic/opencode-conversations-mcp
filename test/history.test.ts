import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { OpenCode } from '@opencode/client';
import { History, OUTPUT_BYTES, textResult, type HistorySource, type Message, type Session } from '../src/history.ts';
import { openCodeSource } from '../src/opencode.ts';

const directory = '/allowed';
const inScope = { id: 'ses_allowed', directory, title: 'Visible session', createdAt: 1, updatedAt: 2, archived: false };
const outside = { ...inScope, id: 'ses_outside', directory: '/allowed/nested', title: 'Out of scope' };
const archived = { ...inScope, id: 'ses_archived', archived: true };
const message = (id: string, text: string): Message => ({ id, text, role: 'user', createdAt: 1 });

function fixture(overrides: Partial<HistorySource> = {}): HistorySource {
  const rows = [inScope, outside, archived];
  return {
    list: async () => ({ rows }),
    get: async id => rows.find(row => row.id === id),
    messages: async () => ({ rows: [] }),
    ...overrides,
  };
}

test('scope is enforced independently of upstream filters, including parents and direct reads', async () => {
  const history = new History(directory);
  const row = { ...inScope, forkId: outside.id, parentId: archived.id };
  const linked = fixture({ get: async id => [row, outside, archived].find(row => row.id === id) });
  assert.deepEqual((await history.list(linked, {})).sessions.map(row => row.session_id), [inScope.id]);
  for (const id of [outside.id, archived.id, 'ses_absent']) {
    await assert.rejects(history.get(linked, { session_id: id }), { code: 'session_not_found' });
    await assert.rejects(history.list(linked, { parent_session_id: id }), { code: 'session_not_found' });
    await assert.rejects(history.read(linked, { session_id: id }), { code: 'session_not_found' });
  }
  const { session } = await history.get(linked, { session_id: inScope.id });
  assert.equal(session.parent_session_id, undefined);
  assert.equal(session.fork_session_id, undefined);
  assert.equal((await new History(directory, true).get(linked, { session_id: archived.id })).session.archived, true);
});

test('whole-history mode lists and reads every directory and includes archived sessions', async () => {
  const history = new History(null);
  const source = fixture({
    list: async filter => {
      assert.equal(filter.directory, undefined);
      assert.equal(filter.includeArchived, true);
      return { rows: [inScope, outside, archived] };
    },
    messages: async id => ({ rows: [message('msg_fixture', id)] }),
  });
  assert.deepEqual((await history.list(source, {})).sessions.map(row => row.session_id), [inScope.id, outside.id, archived.id]);
  assert.equal((await history.get(source, { session_id: outside.id })).session.directory, outside.directory);
  assert.equal((await history.get(source, { session_id: archived.id })).session.archived, true);
  assert.deepEqual((await history.read(source, { session_id: outside.id })).messages.map(row => row.text), [outside.id]);
});

test('under_directory expands ~, includes descendants, and preserves the directory and title filters across pages', async () => {
  const parent = join(homedir(), 'fixture-org');
  const root = { ...inScope, id: 'ses_root', directory: parent };
  const nested = { ...inScope, id: 'ses_nested', directory: join(parent, 'repo') };
  const deep = { ...inScope, id: 'ses_deep', directory: join(parent, 'repo', 'worktree') };
  const sibling = { ...inScope, id: 'ses_sibling', directory: `${parent}-other` };
  const history = new History(null);
  const source = fixture({
    list: async (filter, limit, cursor) => {
      assert.equal(filter.directory, undefined);
      assert.equal(filter.titleQuery, 'deploy');
      assert.ok(limit > 1);
      assert.ok(cursor === undefined || cursor === 'tail');
      return cursor ? { rows: [deep] } : { rows: [sibling, root, nested], next: 'tail' };
    },
  });
  let result = await history.list(source, { under_directory: '~/fixture-org/', title_query: 'deploy', limit: 1 });
  for (const id of [root.id, nested.id, deep.id]) {
    assert.deepEqual(result.sessions.map(row => row.session_id), [id]);
    if (id === deep.id) break;
    assert.ok(result.next_cursor);
    await assert.rejects(history.list(source, { cursor: result.next_cursor, under_directory: parent }), { code: 'invalid_input' });
    result = await history.list(source, { cursor: result.next_cursor });
  }
  assert.equal(result.next_cursor, null);
});

test('under_directory keeps an empty page resumable when it reaches the scan limit', async () => {
  let calls = 0;
  const sibling = { ...outside, directory: `${inScope.directory}-other` };
  const source = fixture({ list: async (_filter, _limit, cursor) => {
    assert.equal(cursor, calls === 0 ? undefined : `page-${calls}`);
    return ++calls < 5 ? { rows: [sibling], next: `page-${calls}` } : { rows: [inScope] };
  } });
  const history = new History(null);
  const page = await history.list(source, { under_directory: `${inScope.directory}/missing-folder/..`, limit: 1 });
  assert.deepEqual(page.sessions, []);
  assert.equal(calls, 4);
  assert.ok(page.next_cursor);
  const more = await history.list(source, { cursor: page.next_cursor });
  assert.deepEqual(more.sessions.map(row => row.session_id), [inScope.id]);
  assert.equal(more.next_cursor, null);
});

test('under_directory does not widen a restricted MCP and rejects relative paths', async () => {
  const history = new History(directory);
  const source = fixture({ list: async (filter) => {
    assert.equal(filter.directory, directory);
    return { rows: [inScope, outside] };
  } });
  const result = await history.list(source, { under_directory: '/' });
  assert.deepEqual(result.sessions.map(row => row.session_id), [inScope.id]);
  assert.deepEqual((await history.list(source, { under_directory: outside.directory })).sessions, []);
  await assert.rejects(history.list(source, { under_directory: 'relative/path' }), { code: 'invalid_directory' });
});

test('a moved session cannot return transcript data after the read', async () => {
  let reads = 0;
  const source = fixture({
    get: async () => ++reads === 1 ? inScope : { ...inScope, directory: outside.directory },
    messages: async () => ({ rows: [message('msg_hidden', 'private message')] }),
  });
  await assert.rejects(new History(directory).read(source, { session_id: inScope.id }), { code: 'session_not_found' });
  assert.equal(reads, 2);
});

test('opaque cursors keep the original filter and cannot be used by other tools or with new arguments', async () => {
  const history = new History(directory);
  const source = fixture({
    list: async (filter, limit, next) => {
      assert.equal(filter.directory, directory);
      assert.equal(filter.titleQuery, 'test');
      assert.equal(limit, 2);
      return { rows: [inScope], next: next ? undefined : 'upstream-secret' };
    },
  });
  const first = await history.list(source, { title_query: 'test', limit: 2 });
  assert.ok(first.next_cursor);
  assert.notEqual(first.next_cursor, 'upstream-secret');
  await assert.rejects(history.list(source, { cursor: first.next_cursor, limit: 3 }), { code: 'invalid_input' });
  await assert.rejects(history.read(source, { cursor: first.next_cursor }), { code: 'invalid_cursor' });
  await assert.rejects(history.list(source, { cursor: 'upstream-secret' }), { code: 'invalid_cursor' });
  assert.equal((await history.list(source, { cursor: first.next_cursor })).next_cursor, null);
});

test('message pages preserve order and a continuation does not repeat delivered messages', async () => {
  const firstPage = [message('msg_first', 'first'), undefined, message('msg_second', 'second')];
  const source = fixture({
    messages: async (_id, _limit, order, cursor) => {
      assert.equal(order, 'asc');
      return cursor ? { rows: [message('msg_third', 'third')] } : { rows: firstPage, next: 'page2' };
    },
  });
  const history = new History(directory);
  let result = await history.read(source, { session_id: inScope.id, order: 'oldest', limit: 1 });
  for (const id of ['msg_first', 'msg_second', 'msg_third']) {
    assert.deepEqual(result.messages.map(row => row.message_id), [id]);
    if (id === 'msg_third') break;
    assert.ok(result.next_cursor);
    result = await history.read(source, { cursor: result.next_cursor });
  }
  assert.equal(result.status, 'complete');
  assert.equal(result.next_cursor, null);
});

test('response caps handle escaped text, split Unicode safely, and reject edited partial messages', async () => {
  const original = ('🌱\n\\\u0000').repeat(5_000);
  let text = original;
  const source = fixture({ messages: async () => ({ rows: [message('msg_long', text)] }) });
  const history = new History(directory);
  const first = await history.read(source, { session_id: inScope.id });
  assert.ok(first.next_cursor);
  text = `${original}!`;
  await assert.rejects(history.read(source, { cursor: first.next_cursor }), { code: 'history_changed' });
  text = original;
  let page = first;
  let collected = '';
  do {
    assert.ok(Buffer.byteLength(JSON.stringify(textResult(page))) <= OUTPUT_BYTES);
    assert.equal(page.messages.length, 1);
    const chunk = page.messages[0]!;
    assert.equal(chunk.chunk?.offset_utf16, collected.length);
    assert.equal(chunk.text.isWellFormed(), true);
    collected += chunk.text;
    assert.equal(chunk.chunk?.final, !page.next_cursor);
    if (!page.next_cursor) break;
    page = await history.read(source, { cursor: page.next_cursor });
  } while (true);
  assert.equal(collected, original);
});

test('listing bounds its wire size even for long escaped titles and identifiers', async () => {
  const rows: Session[] = Array.from({ length: 12 }, (_, index) => ({
    ...inScope, id: `${index}`.padStart(128, 'a'), title: '\u0000'.repeat(10_000),
    createdAt: 8.64e15, updatedAt: 8.64e15,
  }));
  const result = await new History(directory).list(fixture({ list: async () => ({ rows, next: 'next' }) }), { limit: 12 });
  assert.ok(Buffer.byteLength(JSON.stringify(textResult(result))) <= OUTPUT_BYTES);
  assert.ok(result.sessions.every(row => row.title_truncated));
});

test('scan is bounded and distinguishes excluded content from an empty session', async () => {
  let calls = 0;
  const source = fixture({ messages: async () => ({ rows: [undefined], next: ++calls < 5 ? `page-${calls}` : undefined }) });
  const history = new History(directory);
  const page = await history.read(source, { session_id: inScope.id });
  assert.equal(page.status, 'more');
  assert.equal(calls, 4);
  assert.ok(page.next_cursor);
  assert.equal((await history.read(source, { cursor: page.next_cursor })).status, 'filtered');
  assert.equal((await history.read(fixture(), { session_id: inScope.id })).status, 'empty');
});

test('adapter calls only read endpoints and strips private message data and unknown types', async () => {
  const requests: URL[] = [];
  const client = OpenCode.make({ baseUrl: 'http://example.invalid', fetch: async (input, init) => {
    const request = new Request(input, init);
    assert.equal(request.method, 'GET');
    const url = new URL(request.url);
    requests.push(url);
    const row = { id: inScope.id, time: { created: 1, updated: 2 }, location: { directory }, metadata: 'PRIVATE' };
    const time = { created: 1 };
    if (url.pathname === '/api/session') {
      return Response.json({ data: [row], cursor: { next: url.searchParams.has('cursor') ? null : 'fixture-next-page' } });
    }
    if (url.pathname === `/api/session/${inScope.id}`) return Response.json({ data: row });
    assert.equal(url.pathname, `/api/session/${inScope.id}/message`);
    return Response.json({ data: [
      { id: 'msg_1', type: 'user', time, text: 'public', files: [{ contents: 'PRIVATE' }] },
      { id: 'msg_2', type: 'assistant', time, content: [
        { type: 'reasoning', text: 'PRIVATE' }, { type: 'tool', state: { output: 'PRIVATE' } },
        { type: 'text', text: 'also public', native: 'PRIVATE' },
      ] },
      { id: 'msg_3', type: 'compaction', summary: 'PRIVATE' },
      { id: 'msg_4', type: 'unknown', text: 'PRIVATE' },
    ], cursor: { next: null } });
  } });
  const source = openCodeSource(new AbortController().signal, async () => client);
  const history = new History(directory);
  const first = await history.list(source, { limit: 2 });
  assert.equal(requests[0]?.searchParams.get('directory'), directory);
  assert.equal(requests[0]?.searchParams.get('parentID'), 'null');
  assert.equal(requests[0]?.searchParams.get('archived'), 'false');
  assert.ok(first.next_cursor);
  assert.equal((await history.list(source, { cursor: first.next_cursor })).next_cursor, null);
  assert.equal(requests[1]?.searchParams.get('cursor'), 'fixture-next-page');
  assert.equal(requests[1]?.searchParams.get('limit'), '2');
  const page = await history.read(source, { session_id: inScope.id, order: 'oldest' });
  assert.deepEqual(page.messages.map(row => row.text), ['public', 'also public']);
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE/);
  assert.equal(requests[3]?.searchParams.get('order'), 'asc');
});

test('an incompatible service response does not become an empty result', async () => {
  const client = OpenCode.make({
    baseUrl: 'http://example.invalid',
    fetch: async () => Response.json({ unexpected: 'PRIVATE' }),
  });
  const source = openCodeSource(new AbortController().signal, async () => client);
  await assert.rejects(new History(directory).list(source, {}), { code: 'incompatible_service' });
});
