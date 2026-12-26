# External tools

Web search and remote MCP tools for the local owner's chat. Nothing is enabled by default.

## Owner config

Create `extensions.json` in the owner home directory (never in a shared bot template):

```json
{
  "webSearch": { "apiKeyEnv": "BRAVE_API_KEY" },
  "mcpServers": {
    "tracker": {
      "url": "https://mcp.example.com/mcp",
      "tokenEnv": "TRACKER_TOKEN",
      "tools": {
        "create_issue": "Open an issue. Arguments: {\"title\": string, \"body\": string}"
      }
    }
  }
}
```

- `webSearch`: enables Brave Search. `apiKeyEnv` defaults to `BRAVE_API_KEY`.
- `mcpServers.<name>.url`: `https`, or `http` on `localhost`, `127.0.0.1` or `[::1]`. No credentials in the URL.
- `tokenEnv`: optional environment variable sent as a bearer token.
- `tools`: the allowlist. Only these names can be called. The model sees each description, so state the arguments there; tool schemas are not fetched from the server.

The file holds variable names, not secrets. It is re-read on every use, so removing a permission also blocks requests already pending.

## Approval

The model can only queue a request (`web_search {query}` or `mcp_call {server, tool, arguments}`). No network traffic happens until you approve it. The pending entry shows exactly what will be sent, including the server URL.

- Requests are stored in `approvals.db` in the owner home and survive restarts. At most 20 can be pending; identical ones are merged.
- Approving runs the request once and shows the result to you. It is not fed back to the model.
- The request is removed before it runs. A failure, timeout or crash is never retried automatically; ask again. A failed call may still have taken effect on the server.
- Approval fails if the permission was removed or the server URL changed.

## Protocol

Search is a `GET` to `https://api.search.brave.com/res/v1/web/search` with `count=5`.

MCP uses Streamable HTTP (protocol `2025-06-18`; `2025-03-26` and `2025-11-25` are accepted). Each approved call is one session: `initialize`, `notifications/initialized`, `tools/call`, then `DELETE` if the server issued an `Mcp-Session-Id`. Replies may be JSON or server-sent events.

Not supported: stdio servers, OAuth, server-initiated requests, stream resumption and non-text content.

Limits: 30 seconds per approved call, 1 MB per response, 20,000 characters displayed. Redirects are refused and control characters are removed from results.
