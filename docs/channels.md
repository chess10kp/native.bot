# Messaging channels

Talk to your bot from Telegram or Discord private messages. Nothing needs a public
address: the service polls both APIs.

## Setup

Set either or both tokens in the environment of the service:

| Variable | Where it comes from |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Telegram `@BotFather`, `/newbot` |
| `DISCORD_BOT_TOKEN` | Discord developer portal, application, Bot |

With neither set, channels are off. For Discord, invite the bot to a server you are
in so that you can message it.

## Pairing

Only paired users get replies. Pair by numeric user id, not by username, which can
change hands.

- Telegram: message the bot. The service logs `ignored DM from unpaired user <id>`.
- Discord: enable Developer Mode, then right-click yourself and choose Copy User ID.

Pair that id on the `telegram` or `discord` channel. Messages sent before pairing are
never answered, so send a new one afterwards.

Groups, server channels, other bots and messages without text are ignored.

## Opting out

A paired user can send `/stop` (or `!stop`) to unpair. The owner can unpair at any
time. Only the owner can pair again.

## Delivery and state

Each message is recorded before the bot works on it, so restarts never run it twice.
If the service dies mid-reply, that message is not retried; send it again. Failed
replies produce a short generic notice, without internal details.

Pairings and cursors are stored under `channels/` in the bot's private home. Do not
commit or share it. Run only one service per home.

Discord is checked every few seconds, one paired user at a time, which suits a
handful of users.
