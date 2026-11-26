# OpenCode Conversations MCP

[![npm version](https://badgen.net/npm/v/opencode-conversations-mcp)](https://www.npmjs.com/package/opencode-conversations-mcp)

Give Codex or OpenCode access to your past OpenCode conversations. Your assistant can find an earlier session and read it to recover decisions or pick up unfinished work. Access is read-only and requires no OpenCode plugin.

## Install

You need Node.js 24 or later with npm and a running local OpenCode V2 service. Pick your host below. `npx` downloads the package when your host starts it, so there’s no separate install step.

These examples allow access to all your OpenCode sessions. See [Limit access](#limit-access) to share one directory instead.

### OpenCode

```sh
opencode mcp add --global opencode_history -- npx --yes opencode-conversations-mcp@0.1.1 --all-sessions
opencode mcp list
```

Omit `--global` to register the server only for the current project.

### Codex

```sh
codex mcp add opencode_history -- npx --yes opencode-conversations-mcp@0.1.1 --all-sessions
```

For another local MCP host, use `npx` as the command and pass the same arguments as in the examples.

## Try it

> Find my OpenCode conversation about the migration. What did we decide, and what’s still unfinished?

The server searches session titles and can read user and assistant messages from a matching session. It leaves out reasoning, tool traces, and attachments.

## Limit access

- `--all-sessions` includes other projects, worktrees, and archived sessions in your local OpenCode service.
- Replace `--all-sessions` with `--directory /absolute/path/to/project` to share one exact directory. This excludes subdirectories and archived sessions. Add `--include-archived` to include that directory’s archives.

Only connect hosts you trust with your session titles and messages. They can contain secrets, and the host or its model provider may retain them.

## Development

```sh
npm ci
npm run check
npm test
npm exec --yes --package @opencode/cli@2.4.1 -- npm run test:live
CHECK_CODEX=1 npm exec --yes --package @opencode/cli@2.4.1 -- npm run test:live
```

To run from a source checkout, replace `npx --yes opencode-conversations-mcp@0.1.1` with `node /absolute/path/to/checkout/src/server.ts`. In this setup, `--project-local` limits access to the checkout directory.

For tool inputs and implementation details, see [DESIGN.md](DESIGN.md). To publish a release, commit the new version on `main` and push a matching `v` tag. The [publish workflow](.github/workflows/publish.yml) checks, builds, and publishes the package through npm Trusted Publishing.
