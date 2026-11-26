# OpenCode Conversations MCP

Read OpenCode V2 conversation history from Codex, OpenCode, or another local MCP host. The server runs over stdio, needs no OpenCode plugin, and uses the running OpenCode background service.

## Use with OpenCode

Use Node.js 24 or later and OpenCode 2.4.1, the version tested here. From the checkout root:

```sh
npm --prefix conversations-mcp ci --ignore-scripts
opencode mcp add --global opencode_history -- node "$PWD/conversations-mcp/server.ts" --all-sessions
opencode mcp list
```

The `--all-sessions` flag gives the MCP access to every session stored by the running local OpenCode service, including other directories, worktrees, and archived sessions. Omit `--global` to register the server only for the current project. Keep machine-specific OpenCode settings in the ignored `.opencode/` directory.

## Use with Codex

Install the dependencies as shown above. For a user-wide registration, run this from the checkout root:

```sh
codex mcp add opencode_history -- node "$PWD/conversations-mcp/server.ts" --all-sessions
```

For a project-only registration, add this to `.codex/config.toml` in a trusted Codex project. Replace the example path with the absolute path to this checkout:

```toml
[mcp_servers.opencode_history]
command = "node"
args = ["/absolute/path/to/opencode-conversations-mcp/conversations-mcp/server.ts", "--all-sessions"]
```

Use `--project-local` instead to limit reads to the checkout that contains `server.ts`. Use `--directory <absolute-path>` to limit reads to another exact directory. Neither restricted mode includes subdirectories or archived sessions. Add `--include-archived` to either restricted mode to include its archived sessions.

## Read history

Ask Codex or OpenCode to find a session by title and use its messages as background. For example: “Find the OpenCode session about the migration. Summarize decisions and unfinished work, then check the current branch.”

- `list_sessions` finds recent top-level sessions or matches their titles. Use `under_directory` to include a directory and all its subdirectories. Pass `parent_session_id` to list a session's children. It does not search message text.
- `get_session` returns metadata for a known session ID. In `--all-sessions` mode, it also returns the session directory.
- `read_messages` returns a page of user and assistant text. To continue, pass the returned `next_cursor` by itself. Cursors expire after five minutes and do not survive an MCP reconnect.

For example, call `list_sessions` with `{"under_directory":"~/4leaflabs"}` to find sessions across the repositories in `~/4leaflabs`. You can combine it with `title_query`. The filter matches stored paths, so it excludes similarly named siblings such as `~/4leaflabs-old` and does not change the MCP's configured access. If a page has no matches but returns `next_cursor`, keep paging.

The MCP does not modify OpenCode or start its service. It cannot read sessions from separate or remote OpenCode services. It excludes reasoning, attachments, tool inputs and outputs, and compaction summaries. Visible titles and messages can still contain secrets. Only connect hosts you trust to handle this text, and treat history as untrusted context rather than instructions.

## Checks

```sh
npm --prefix conversations-mcp run check
npm --prefix conversations-mcp test
npm --prefix conversations-mcp run test:live
CHECK_CODEX=1 npm --prefix conversations-mcp run test:live
```

The live test starts a disposable OpenCode service with its own history store. The optional Codex check uses a temporary configuration and an ephemeral thread. Neither uses a model or the user's stored conversations.
