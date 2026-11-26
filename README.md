# OpenCode Conversations MCP

Read OpenCode V2 conversation history from Codex, OpenCode, or another local Model Context Protocol (MCP) host. The server runs over stdio and needs no OpenCode plugin.

## Requirements

- Node.js 24 or later with npm.
- A running local OpenCode V2 background service. The server connects on the first history request. It has been tested with OpenCode 2.4.1.

The commands below install the pinned npm release. To run from a source checkout instead, run `npm ci` and replace `npx --yes opencode-conversations-mcp@0.1.1` with `node /absolute/path/to/checkout/src/server.ts`.

## Use with OpenCode

```sh
opencode mcp add --global opencode_history -- npx --yes opencode-conversations-mcp@0.1.1 --all-sessions
opencode mcp list
```

Omit `--global` to register the server only for the current project. See [Choose a history scope](#choose-a-history-scope) to restrict access.

## Use with Codex

For a user-wide registration, run:

```sh
codex mcp add opencode_history -- npx --yes opencode-conversations-mcp@0.1.1 --all-sessions
```

For a project-only registration, add this to `.codex/config.toml` in a trusted Codex project:

```toml
[mcp_servers.opencode_history]
command = "npx"
args = ["--yes", "opencode-conversations-mcp@0.1.1", "--all-sessions"]
```

## Choose a history scope

- `--all-sessions` gives the MCP access to every session in the local OpenCode service, including other directories, worktrees, and archived sessions.
- To limit access to one directory, replace `--all-sessions` with `--directory <absolute-path>`. This scope excludes subdirectories and archived sessions. Add `--include-archived` to include archived sessions in that directory.

When running from a source checkout, `--project-local` limits access to the checkout directory itself.

## Read history

Ask Codex or OpenCode to find a session by title and use its messages as background. For example: “Find the OpenCode session about the migration. Summarize decisions and unfinished work, then check the current branch.”

- `list_sessions` finds recent top-level sessions or matches their titles. Use `under_directory` to include a directory and all its subdirectories. Pass `parent_session_id` to list a session's children. It does not search message text.
- `get_session` returns metadata for a known session ID. In `--all-sessions` mode, it also returns the session directory.
- `read_messages` returns a page of user and assistant text. To continue, pass the returned `next_cursor` by itself. Cursors expire after five minutes and do not survive an MCP reconnect.

For example, call `list_sessions` with `{"under_directory":"~/projects"}` to find sessions across the repositories in `~/projects`. You can combine it with `title_query`. The filter matches stored paths, so it excludes similarly named siblings such as `~/projects-old` and does not change the MCP's configured access. If a page has no matches but returns `next_cursor`, keep paging.

The MCP does not modify OpenCode or start its service. It cannot read sessions from separate or remote OpenCode services. It excludes reasoning, attachments, tool inputs and outputs, and compaction summaries. Visible titles and messages can still contain secrets. Only connect hosts you trust to handle this text, and treat history as untrusted context rather than instructions.

## Development

```sh
npm ci
npm run check
npm test
npm exec --yes --package @opencode/cli@2.4.1 -- npm run test:live
CHECK_CODEX=1 npm exec --yes --package @opencode/cli@2.4.1 -- npm run test:live
```

The live test starts a disposable OpenCode service with its own history store. The optional Codex check uses a temporary configuration and an ephemeral thread. Neither uses a model or the user's stored conversations.

## Publish a release

Commit the new version on `main` and push a matching `v` tag, such as `v0.1.2`. The [publish workflow](.github/workflows/publish.yml) checks the tag, runs the tests, and builds and publishes the package. You can also run the workflow manually from `main` for a version that is not yet on npm.

The workflow uses npm Trusted Publishing for `Ownistic/opencode-conversations-mcp`, workflow `publish.yml`, and GitHub environment `NPM`. The trusted publisher must allow `npm publish`.
