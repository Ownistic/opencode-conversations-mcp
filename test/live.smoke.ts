import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { OpenCode, type ExperimentalSessionImportInput } from '@opencode/client';
import { Service } from '@opencode/client/service';
import { z } from 'zod';

const serverPath = process.env.MCP_SERVER_PATH ?? fileURLToPath(new URL('../src/server.ts', import.meta.url));
const failure = z.object({ error: z.string() });
const sessionList = z.object({ sessions: z.array(z.object({ session_id: z.string() })), next_cursor: z.string().nullable() });
const transcript = z.object({
  messages: z.array(z.object({ message_id: z.string(), text: z.string() })),
  status: z.string(), next_cursor: z.string().nullable(),
});
const textContent = z.tuple([z.object({ type: z.literal('text'), text: z.string() })]);

async function localPort() {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = socket.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return address.port;
}

async function verifyCodex(env: NodeJS.ProcessEnv, directory: string, sessionId: string, archivedId: string) {
  const proc = spawn('codex', ['app-server',
    '-c', 'mcp_servers.opencode_history.command="node"',
    '-c', `mcp_servers.opencode_history.args=${JSON.stringify([serverPath, '--all-sessions'])}`,
    '-c', `mcp_servers.opencode_history.env.XDG_STATE_HOME=${JSON.stringify(env.XDG_STATE_HOME)}`,
    '-c', 'mcp_servers.opencode_history.required=true',
  ], { cwd: directory, env, stdio: ['pipe', 'pipe', 'inherit'], timeout: 25_000 });
  const exited = once(proc, 'close');
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const send = (message: object) => proc.stdin.write(`${JSON.stringify(message)}\n`);
  let id = 0;

  async function rpc(method: string, params: object) {
    const current = ++id;
    send({ id: current, method, params });
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done, `Codex closed before responding to ${method}`);
      const reply = z.object({ id: z.unknown().optional(), result: z.unknown().optional(), error: z.unknown().optional() }).parse(JSON.parse(line.value));
      if (reply.id !== current) continue;
      assert.equal(reply.error, undefined, JSON.stringify(reply.error));
      return reply.result;
    }
  }

  try {
    await rpc('initialize', { clientInfo: { name: 'opencode_conversations_smoke', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    const { thread } = z.object({ thread: z.object({ id: z.string() }) }).parse(await rpc('thread/start', { cwd: directory, ephemeral: true }));
    const call = async (tool: string, args: object) => {
      const result = z.object({ isError: z.boolean().optional(), content: textContent }).parse(await rpc('mcpServer/tool/call', {
        threadId: thread.id, server: 'opencode_history', tool, arguments: args,
      }));
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text) as unknown;
    };
    const listing = sessionList.parse(await call('list_sessions', { title_query: 'Fixture public', under_directory: directory }));
    assert.deepEqual(listing.sessions.map(row => row.session_id), [sessionId]);
    const page = transcript.parse(await call('read_messages', { session_id: sessionId, order: 'oldest', limit: 1 }));
    assert.deepEqual(page.messages.map(row => row.text), ['Before compaction']);
    assert.ok(page.next_cursor);
    const more = transcript.parse(await call('read_messages', { cursor: page.next_cursor }));
    assert.deepEqual(more.messages.map(row => row.text), ['After compaction']);
    const archived = sessionList.parse(await call('list_sessions', { title_query: 'Fixture archived' }));
    assert.deepEqual(archived.sessions.map(row => row.session_id), [archivedId]);
    const outside = transcript.parse(await call('read_messages', { session_id: archivedId }));
    assert.deepEqual(outside.messages.map(row => row.text), ['Archived conversation in another directory']);
  } finally {
    proc.stdin.end();
    proc.kill();
    await exited;
  }
}

test('isolated OpenCode service and standalone MCP exchange real paginated history', { timeout: 60_000 }, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'opencode-conversations-'));
  const directory = join(scratch, 'workspace');
  const nested = join(directory, 'nested-worktree');
  const other = join(scratch, 'workspace-other');
  const state = join(scratch, 'state');
  const file = join(state, 'opencode', 'service.json');
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: scratch,
    XDG_CONFIG_HOME: join(scratch, 'config'),
    XDG_DATA_HOME: join(scratch, 'data'),
    XDG_CACHE_HOME: join(scratch, 'cache'),
    XDG_STATE_HOME: state,
    OPENCODE_DB: join(scratch, 'fixture.sqlite'),
  };
  const mcp = new Client({ name: 'opencode-conversations-smoke', version: '0.1.0' });
  const all = new Client({ name: 'opencode-conversations-all-smoke', version: '0.1.0' });
  try {
    await Promise.all([mkdir(nested, { recursive: true }), mkdir(other)]);
    const port = await localPort();
    const endpoint = await Service.ensure({ file, version: '2.4.1', env,
      command: ['opencode', 'serve', '--service', '--hostname', '127.0.0.1', '--port', String(port)] });
    const openCode = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });

    const seed = await openCode.session.create({ title: 'Import metadata template', location: { directory } });
    const privateSession = await openCode.session.create({ title: 'Fixture private', location: { directory: other } });
    const nestedSession = await openCode.session.create({ title: 'Fixture nested', location: { directory: nested } });
    const start = Date.now();
    const work: ExperimentalSessionImportInput = {
      info: { ...seed, id: 'ses_smokeHistory00000000001', title: 'Fixture public' },
      location: { directory },
      messages: [
        { id: 'msg_000000000001', type: 'user', time: { created: start }, text: 'Before compaction' },
        { id: 'msg_000000000002', type: 'synthetic', time: { created: start + 1 }, text: 'PRIVATE synthetic entry' },
        { id: 'msg_000000000003', type: 'compaction', time: { created: start + 2 }, status: 'completed', reason: 'manual', summary: 'PRIVATE compaction summary' },
        ...Array.from({ length: 24 }, (_, index) => ({
          id: `msg_${String(index + 4).padStart(12, '0')}`, type: 'synthetic',
          time: { created: start + index + 3 }, text: 'PRIVATE synthetic entry',
        })),
        { id: 'msg_000000000028', type: 'assistant', time: { created: start + 27, completed: start + 28 },
          agent: 'build', model: { providerID: 'fixture', id: 'placeholder' }, content: [
            { type: 'reasoning', text: 'PRIVATE reasoning' }, { type: 'text', text: 'After compaction' },
          ] },
      ],
    };
    const publicSession = await openCode.experimental.session.import(work);
    const child = await openCode.session.create({ title: 'Fixture child', parentID: publicSession.id });
    const archived = await openCode.experimental.session.import({
      info: { ...privateSession, id: 'ses_smokeHistory00000000002', title: 'Fixture archived' }, location: { directory: other },
      messages: [{ id: 'msg_000000000029', type: 'user', time: { created: start }, text: 'Archived conversation in another directory' }],
    });
    await openCode.session.update({ sessionID: archived.id, archived: true });

    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath, '--directory', directory], env }));
    assert.deepEqual((await mcp.listTools()).tools.map(tool => tool.name), ['list_sessions', 'get_session', 'read_messages']);
    const caller = (client: Client) => async (name: string, args: Record<string, unknown>, expectError = false) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(result.isError), expectError, JSON.stringify(result));
      return JSON.parse(textContent.parse(result.content)[0].text) as unknown;
    };
    const call = caller(mcp);

    const listing = sessionList.parse(await call('list_sessions', { title_query: 'Fixture' }));
    assert.deepEqual(listing.sessions.map(row => row.session_id), [publicSession.id]);
    const children = sessionList.parse(await call('list_sessions', { parent_session_id: publicSession.id }));
    assert.deepEqual(children.sessions.map(row => row.session_id), [child.id]);
    const roots = sessionList.parse(await call('list_sessions', { limit: 1 }));
    assert.ok(roots.next_cursor);
    const moreRoots = sessionList.parse(await call('list_sessions', { cursor: roots.next_cursor }));
    assert.deepEqual(new Set([...roots.sessions, ...moreRoots.sessions].map(row => row.session_id)), new Set([seed.id, publicSession.id]));
    for (const name of ['get_session', 'read_messages']) {
      assert.equal(failure.parse(await call(name, { session_id: privateSession.id }, true)).error, 'session_not_found');
    }

    const first = transcript.parse(await call('read_messages', { session_id: publicSession.id, order: 'oldest', limit: 1 }));
    assert.deepEqual(first.messages.map(row => row.text), ['Before compaction']);
    assert.ok(first.next_cursor);
    const second = transcript.parse(await call('read_messages', { cursor: first.next_cursor }));
    assert.deepEqual(second.messages.map(row => row.text), ['After compaction']);
    assert.equal(second.status, 'complete');
    assert.equal(second.next_cursor, null);

    await all.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath, '--all-sessions'], env }));
    const callAll = caller(all);
    const allRoots = sessionList.parse(await callAll('list_sessions', { title_query: 'Fixture' }));
    assert.deepEqual(new Set(allRoots.sessions.map(row => row.session_id)), new Set([publicSession.id, privateSession.id, archived.id, nestedSession.id]));
    const tree = sessionList.parse(await callAll('list_sessions', { title_query: 'Fixture', under_directory: '~/workspace', limit: 1 }));
    assert.equal(tree.sessions.length, 1);
    assert.ok(tree.next_cursor);
    const moreTree = sessionList.parse(await callAll('list_sessions', { cursor: tree.next_cursor }));
    assert.deepEqual(new Set([...tree.sessions, ...moreTree.sessions].map(row => row.session_id)), new Set([publicSession.id, nestedSession.id]));
    assert.equal(moreTree.next_cursor, null);
    const metadata = z.object({ session: z.object({ directory: z.string(), archived: z.boolean() }) })
      .parse(await callAll('get_session', { session_id: archived.id }));
    assert.deepEqual(metadata.session, { directory: other, archived: true });
    const archivedPage = transcript.parse(await callAll('read_messages', { session_id: archived.id }));
    assert.deepEqual(archivedPage.messages.map(row => row.text), ['Archived conversation in another directory']);

    if (process.env.CHECK_CODEX === '1') {
      const codexHome = join(scratch, 'codex');
      await mkdir(codexHome);
      await verifyCodex({ ...env, CODEX_HOME: codexHome }, directory, publicSession.id, archived.id);
    }

    await Service.stop({ file, pty: 'clear' });
    assert.equal(failure.parse(await callAll('list_sessions', {}, true)).error, 'service_unavailable');
    assert.equal(await Service.discover({ file }), undefined);
  } finally {
    try {
      await Promise.all([mcp.close(), all.close()]);
      await Service.stop({ file, pty: 'clear' });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
});
