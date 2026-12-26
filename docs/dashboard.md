# Dashboard

A local web page for the bot's owner. When it starts, the bot prints a link such as:

```
Dashboard: http://127.0.0.1:8787/#token=…
```

Open that link. Every restart creates a new token, so use the most recently printed link.

## What you can do

- **Chat:** read the history and send messages (Ctrl or ⌘ + Enter sends).
- **Instructions:** edit and save how the bot behaves, or discard unsaved changes.
- **Memory:** add memories, or forget them.
- **Skills and routines:** turn each on or off, and read routine drafts.
- **Approvals:** review each pending tool call and its arguments, then approve or deny it. Results stay listed until you reload the page.

The page refreshes every few seconds while it is visible. Unsaved instruction edits are not overwritten.

## Security

- The token is as powerful as the owner: anyone with the link can chat, change instructions and approve tools. Do not share it or captured console output.
- The token is carried in the URL fragment, which browsers do not send to servers. The page removes it from the address bar and keeps it for that browser tab only.
- Requests with an unfamiliar `Host` header or from another origin are refused, which blocks DNS rebinding and cross-site requests.
- The server speaks plain HTTP. Keep it on `127.0.0.1`. To reach it from another machine, use an SSH tunnel with the same port on both ends, for example `ssh -L 8787:127.0.0.1:8787 your-server`.
- Listening on `0.0.0.0` or `::` exposes the unencrypted token to the network; access then works only by IP address or `localhost`. Reverse proxies that change the host or add HTTPS are not supported.
