# Bot templates

A template is a small folder that describes a bot's job. It holds no memories,
chats, credentials, tool grants or enabled schedules, so it can be shared and
forked.

```
bot.yaml                 manifest
IDENTITY.md              who the bot is
SOUL.md                  tone and values
INSTRUCTIONS.md          how it works
skills/<name>/SKILL.md   one procedure per skill
routines/<name>.md       prompt for a scheduled draft
examples/<name>.md       example interaction
```

Bundled: `examples/researcher`, `examples/personal-assistant`,
`examples/code-reviewer`, `examples/social-manager`,
`examples/startup-founder`. None needs an external tool; they work on text you
supply.

## bot.yaml

`bot.yaml` must be written as JSON (a subset of YAML). Comments and other YAML
syntax are rejected.

```json
{
  "schemaVersion": 1,
  "name": "Release notes",
  "skills": [{ "name": "summarize", "description": "Summarize merged changes" }],
  "routines": [{ "name": "friday", "everyMinutes": 10080 }],
  "examples": ["short-release"]
}
```

All five fields are required and no others are allowed. Skill, routine and
example names are lowercase letters, digits and hyphens. Routines carry an
interval only; a template cannot turn one on. A skill describes a procedure and
grants no permission.

## Sources

- A local folder.
- `https://github.com/owner/repo` (the default branch).
- `https://github.com/owner/repo/tree/<ref>/<path>`. `<ref>` is one path
  segment, so use a tag or commit for branches whose names contain `/`. Use a
  full commit hash to pin a revision.

GitHub templates are read as individual files from a public repository. Nothing
is cloned, checked out or run.

## What is refused

- Files the manifest does not name are never read, fetched or exported.
- Symlinks inside the folder and anything that is not a regular file.
- Files over 32 KiB, more than 20 skills, routines or examples, non-UTF-8 text,
  control characters and bidirectional text overrides.
- Text that looks like a private key, API key, access token, password
  assignment or URL with a password.
- Writing into a directory that already exists.

Secret screening is pattern matching. It cannot recognise every credential or
any personal note, so read a template before you share or import it.
