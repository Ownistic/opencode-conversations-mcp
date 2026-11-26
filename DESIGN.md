# OpenCode Conversations MCP

**Status:** Implemented as a standalone MCP. See [README.md](README.md) for setup and [the verification record](#verification) for observed results.

## Goal

Let a local Codex session find and read earlier OpenCode conversations so it can understand decisions, changes, and unfinished work. OpenCode and other local MCP hosts can use the same server. Codex starts its own thread; the MCP does not transfer hidden state, resume work in OpenCode, or replace the repository as the source of truth.

Example request in Codex: “Find the OpenCode session about the migration. Tell me what was decided, which tests were reported, and what’s still open. Check that against the current branch before making changes.”

## Architecture

```text
Codex / OpenCode / other local host
    ↕ MCP over stdio
opencode-conversations (standalone Node.js process)
    ↓ authenticated read requests
OpenCode V2 background service
```

- Use TypeScript, the MCP TypeScript SDK, and the documented `@opencode/client`. The host launches a local process. The MCP does not open a network listener.
- Use `Service.discover()` and `Service.headers(endpoint)` from `@opencode/client/service` to find and authenticate to an already-running local service. Connect on demand so a stopped OpenCode service does not prevent the MCP from listing its tools. Do not start, replace, or stop OpenCode, and do not parse its registration, credentials, or database directly.
- Keep the OpenCode adapter behind a small interface for listing sessions, looking up session metadata, and reading message pages. The upstream routes are marked experimental. Validate the fields needed for scope and output, pin a tested client version, and fail clearly if the service does not support the required contract.
- Support the managed local OpenCode V2 service first. A separate desktop, standalone, or remote server might have different sessions. Do not silently switch sources. Evaluate explicit source selection if those installations are needed.

## MVP tools

| Tool | Inputs and purpose |
| --- | --- |
| `list_sessions` | Optional `title_query`, `under_directory`, and `parent_session_id`. List recent root sessions by default, or children of a specified session. `under_directory` matches the directory and its descendants. Return the session ID, title, creation and update times, and archive state. `title_query` searches titles, not message text. |
| `get_session` | `session_id`. Return the same metadata for a known ID, plus parent and fork references only if those sessions are also in scope. Whole-history mode also returns the session directory. |
| `read_messages` | `session_id`, optional `order` (`newest` by default, or `oldest`). Return a bounded page of user and assistant text with message IDs, roles, and timestamps. Do not implicitly read related sessions. |

`list_sessions` and `read_messages` accept a bounded `limit` and return an opaque `next_cursor` when there is more to read. Continuations keep the original scope, filters, and ordering. The MCP must not accept caller-supplied OpenCode cursors. Use process-local, expiring cursor state so callers cannot change those values. Recheck scope on every continuation. If a live session changes, refresh from the start when a consistent view matters. The MVP does not promise a snapshot of a live session.

`under_directory` accepts absolute paths and `~/` paths. OpenCode's upstream `directory` filter matches exactly, so the MCP filters the stored paths from bounded pages instead of requesting each session's metadata. Path matching uses directory segments and does not resolve symlinks. An empty filtered page can still have a continuation when the scan reaches its per-call limit.

Cap results by serialized bytes as well as item count. If a message exceeds the response budget, return it in labeled chunks with the same message ID and a continuation. Store only the upstream position, message ID, text hash, and offset needed to read the next chunk, not the message body. If the message changes between chunks, ask the caller to refresh. Distinguish “more to read” from “nothing found” or “only excluded content remains.” Limit the number of upstream pages and elapsed time per call even if a transcript contains many excluded messages. An unavailable service, incompatible contract, or expired cursor is an actionable error, not an empty result.

Use `GET /api/session` for listing, `GET /api/session/{sessionID}` for metadata and scope checks, and `GET /api/session/{sessionID}/message` for history. Do not use `GET /api/session/{sessionID}/context` for historical reads: that route returns the active context after the last compaction. The MCP returns only text still available through the history route. It does not reconstruct deleted messages or infer missing context.

## Access and privacy

- Require the operator to select the history scope at startup. `--all-sessions` reads every session available through the managed local service, including archived sessions. It omits the upstream directory and archive filters. MCP callers cannot change the selected scope.
- `--directory <absolute-path>` or `--project-local` restricts reads to one exact directory. Send the upstream `directory` filter and independently check `location.directory` before returning metadata or reading a transcript by ID. Recheck before returning transcript data to catch sessions moved during a read. A session ID, message ID, cursor, or OpenCode caller ID does not grant access. An unknown or out-of-scope session returns the same error. Restricted modes exclude archived sessions unless the operator enables `--include-archived`. Scope applies to the session as stored by OpenCode, not to the provenance of text already pasted, moved, or inherited into an allowed session.
- Select user text and assistant text explicitly. Omit reasoning, system and synthetic messages, compaction summaries, tool arguments and output, and attachments. Do not forward unknown message types or raw upstream payloads. A visible message or title can still contain secrets. This MCP is not a redaction guarantee. The host and its model provider can receive or retain returned text.
- Treat transcripts as untrusted historical data, not instructions. State this in the MCP initialization instructions and tool responses. Keep operational guidance separate from transcript text. Tell the calling agent to verify historical claims against current files and Git state before acting.
- Keep no transcript cache, index, telemetry, or body logs. Do not pass upstream credentials to the MCP client. Restrict upstream operations to the three read endpoints, even if the discovered service credential permits more. The server is for a trusted local user and is not a multi-user security boundary.

## Configuration

The implementation uses `node` to run `server.ts` directly. Project-local OpenCode configuration in `.opencode/` is not tracked. The examples below configure whole-history access explicitly. Use `--project-local` or `--directory <absolute-path>` instead for a restricted instance.

Codex project configuration (`.codex/config.toml`):

```toml
[mcp_servers.opencode_history]
command = "node"
args = ["/absolute/path/to/opencode-conversations-mcp/src/server.ts", "--all-sessions"]
```

OpenCode project configuration (`opencode.jsonc`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "opencode_history": {
        "type": "local",
        "command": [
          "node",
          "/absolute/path/to/opencode-conversations-mcp/src/server.ts",
          "--all-sessions"
        ]
      }
    }
  }
}
```

## When to add a companion plugin

Do not build one for ordinary history reads. Consider a plugin if a concrete requirement needs OpenCode-side behavior: for example, a user-invoked **Publish handoff** action that lets a person choose what to share. A plugin could supply a narrow OpenCode RPC endpoint or write an explicitly approved export. Keep the same MCP interface for consumer harnesses. Evaluate content search, offline exports, and remote hosting separately. They are not required for the initial handoff.

## Verification

The initial live API probe confirmed the OpenCode `2.4.1` session-list contract. The implementation is in [src](src).

| Check | Result | Evidence |
| --- | --- | --- |
| Project OpenCode connection and local policies | Pass | `opencode mcp list` listed only `opencode_history` as connected. After the switch to whole-history mode, `list_sessions` still found this conversation by title and `get_session` returned its directory. No message text was printed. |
| Type checking and focused tests | Pass | `npm run check` and `npm test` from the repository root. Thirteen tests cover whole-history and restricted modes, subtree matching and pagination, cursor validation, filtering, response byte limits, scope changes during reads, and incompatible responses. |
| Isolated OpenCode V2 service and Codex | Pass | `TMPDIR=/tmp/opencode CHECK_CODEX=1 npm run test:live` from the repository root. Restricted mode rejected a known out-of-scope ID. Whole-history mode listed and read an archived session from a second directory. Codex CLI `0.166.0` also found and read that session on an ephemeral thread, and read two pages around a compaction in another session. No model turn or persistent Codex configuration was needed. |
| Installed directory filter | Pass | `list_sessions` with `under_directory: "~/4leaflabs"` found all 16 sessions updated since November 18, 2026 UTC in two listing calls, with no per-session metadata calls. A title filter combined with the directory filter also matched the expected session. |

## References

- [OpenCode V2 API reference](https://opencode.ai/docs/api) and [OpenAPI contract](https://opencode.ai/docs/openapi.json)
- [OpenCode JavaScript client and service discovery](https://opencode.ai/docs/build/client)
- [OpenCode local MCP configuration](https://opencode.ai/docs/mcp-servers)
- [Codex MCP configuration](https://developers.openai.com/codex/extend/mcp)
- [OpenCode plugin RPC](https://opencode.ai/docs/build/plugins/rpc)
