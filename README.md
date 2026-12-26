# native.bot

A self-hosted assistant with a forkable definition and a private SQLite store. No native.bot account or hosted gateway. Use an OpenAI-compatible chat endpoint, including a local model. Node 24.12+; no runtime npm dependencies. MIT.

## From this checkout

```sh
npm ci
npm pack
npm install -g ./native.bot-0.1.0.tgz
nativebot preview example:personal-assistant
nativebot fork example:personal-assistant my-bot
cd my-bot
nativebot setup                  # asks for the base URL and model ID
nativebot doctor                 # makes a real inference request
nativebot chat                   # /exit to leave
nativebot start                  # open the private Dashboard link printed here
```

Without installing, substitute `node /absolute/path/to/src/cli.ts` for `nativebot`. `nativebot init my-bot` starts from a blank assistant. For an already running Ollama model use `nativebot setup http://127.0.0.1:11434/v1 MODEL_NAME`. For a hosted service supply `MODEL_API_KEY` through your secret manager and run e.g. `nativebot setup https://api.openai.com/v1 gpt-4.1-mini`. Keys are never saved by setup. `MODEL_ID` and `MODEL_BASE_URL` override saved values. Clear or replace the key when changing endpoints. A configured provider receives prompts, relevant history and memory; remote providers may charge you.

## Share the bot, not your data

`nativebot examples` lists five bundled bots. Use `nativebot preview SOURCE` before `nativebot fork SOURCE NEW_FOLDER`. Sources include a local folder or `https://github.com/OWNER/REPO/tree/COMMIT/SUBFOLDER`. Pin a commit for reproducible imports. Fork only copies data; review instructions before running them.

Edit the [template](docs/templates.md) in your editor and restart, or use the [dashboard](docs/dashboard.md) for live instruction edits. **INSTRUCTIONS.md is shared**, including dashboard edits. Keep personal facts in memory. `nativebot export ../shareable` writes only definition files. Read the output for sensitive prose before putting it in a public Git repository. An engine upgrade never pulls third-party template changes. To update a definition, fork the new revision separately, review the diff and merge selected text into your existing bot.

## Operate one bot per folder

`nativebot home` prints the private directory under `~/.native.bot/`, keyed by the real workspace path. `NATIVEBOT_DIR` selects a definition and `NATIVEBOT_HOME` explicitly selects its private directory. Never reuse a home for another bot or put it under version control. Run one service per home. The dashboard binds to loopback on `PORT` (default 8787); its printed link grants owner access. Keep logs private. Do not expose the service directly to the Internet.

```sh
nativebot remember 'Prefer metric units'
nativebot status                 # history, memory IDs, capabilities, drafts, pending actions
nativebot forget 1
nativebot skill daily-plan on
nativebot routine morning-plan on
nativebot tick                   # run due routines now; start also checks every 30 seconds
nativebot pair telegram 12345678
nativebot unpair telegram 12345678
nativebot approve REQUEST_ID     # or deny
```

Skills and routines are paused on a fresh fork. A routine is initially due on activation and produces a private draft, never an outbound post. Forgetting a memory does not erase the transcript. Channel users have separate histories and memory. [Telegram and Discord](docs/channels.md) are optional, private and paired by numeric ID. [Brave Search and HTTP MCP](docs/tools.md) require explicit owner configuration and per-request approval. Results are shown to the owner, not automatically sent to the model. No shell access or autonomous public posting.

## Docker Compose

From the engine checkout, with a previously created bot, use a private writable directory on the host. Set `MODEL_ID`, `MODEL_BASE_URL` and `MODEL_API_KEY` for a hosted endpoint. Loopback inside a container refers to the container itself.

```sh
export BOT_DIR="$(realpath my-bot)" BOT_STATE="$HOME/.native.bot/my-bot-docker"
export BOT_UID="$(id -u)" BOT_GID="$(id -g)"
mkdir -pm 700 "$BOT_STATE"
docker compose up -d --build
docker compose logs assistant
```

Use `docker compose exec assistant node src/cli.ts status` for owner commands. For additional MCP credentials, pass only the required variables through a private Compose override. Keep the 127.0.0.1 port binding.

## Upgrades and recovery

Stop the service. From the bot folder run `nativebot backup /private/new-backup` before replacing the engine. This captures the definition and private state database including messages, memory, drafts and activation flags. Store encrypted; **never share a backup**. Provider settings, pairings, credentials, extension config and pending approvals are deliberately excluded. Reinstall from a new engine checkout using the installation commands or rebuild Compose, keeping the same mounts. Run `nativebot status` and `nativebot doctor` before restarting.

To recover, use the matching engine version with `NATIVEBOT_HOME` unset and `nativebot restore /private/new-backup recovered-bot`. Use a new path, then enter it, review enabled routines, run setup and reconfigure integrations. Only restore trusted backups. To move a workspace, use this procedure or explicitly point the moved definition at its original home.

See [contribution and security reporting](CONTRIBUTING.md). The original branch-aware mention engine remains available as a library; X is not required or connected.
