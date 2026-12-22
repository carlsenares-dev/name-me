# name-me

A Claude Code plugin with which Claude gives its own session a short, fixed name. The name shows when the reply
ends; you don't have to type anything.

## Why

When you run several Claude Code sessions that send each other messages, each one needs a name the others can use as
its address. The titles Claude Code makes by itself are long and can change. With this plugin a session that works on
your web shop is called `webshop`, and stays `webshop` until its topic changes or you name it yourself.

## Install

In Claude Code:

```
/plugin install name-me --marketplace carlsenares-dev/name-me
```

Sessions that are already open need `/reload-plugins` or a restart. The plugin needs nothing else: no packages, no build
step, no shell scripts. When you install it, Claude Code may note that a hook could approve or rewrite tool calls. The
plugin's hook only answers calls of its own tool.

The plugin gives Claude one tool, `name_session`. Two things make it work without you:

- **Allow the tool.** In auto mode Claude Code ran it without a question. In plan mode and in the mode that accepts
  edits it asked first. To allow it for good, add it to your settings:

  ```json
  { "permissions": { "allow": ["mcp__name-me__name_session"] } }
  ```

- **Tell Claude to use it, if it doesn't by itself.** The tool's description asks Claude to name the session. In one
  try each, Opus 5.6 and Sonnet 5.6 did so in their first reply and again when the topic changed. The small model
  Haiku 5.5 mostly answered without naming the session. An instruction of your own helps, for example in your
  `CLAUDE.md`:

  ```
  Name the session with the `name_session` tool once its topic is clear, and again when the topic changes.
  ```

  You can always ask: "name this session".

## The option

`prefix` is a word put in front of every name, for example the machine the session runs on. With `mac` the topic
"webshop" gives `mac-webshop`. It is empty by default. Set it in your settings:

```json
{ "pluginConfigs": { "name-me@name-me": { "options": { "prefix": "mac" } } } }
```

## The rules

- A name has lowercase letters, digits and hyphens, at most 40 with the prefix, and starts with a letter or a digit.
  Upper case is lowered, white space and underscores become hyphens, accents are dropped. Anything else is refused, and
  Claude is told what to change.
- A name you gave yourself, with `/rename` or `--name`, stays. Claude can't change it. The same goes for every title the
  plugin can't tell to be its own or Claude Code's: it knows a name as its own only in the session it gave it to, and
  after a `/clear` there.
- A name that another running session on this machine has is refused, and Claude is told to pick a more specific one.
- Subagents can't name the session. The tool is only there in interactive sessions.

Every rename shows in the conversation as `/rename <name>`, because that is the command the plugin runs.

## Files

The plugin keeps small text files in the folder `session-names` inside Claude Code's own folder (`~/.claude`, or
`CLAUDE_CONFIG_DIR` when you set it):

- `<session id>.applied` holds the name the session has from the plugin. Scripts of your own can read it.
- `<session id>.wanted` holds a name that was asked for and doesn't show yet.

A name in these files counts as the plugin's, whoever wrote it there. When you name a session yourself, both files of
that session are removed. The files of old sessions stay, so that a session you resume can still be renamed. You can
delete them; the names in those sessions then count as yours.

## Known limits

- The plugin depends on Claude Code's own records of running sessions, the files in `sessions` inside Claude Code's
  folder. It reads there which name a session has and whether Claude Code made that name up. The format is undocumented
  and can change with any version. When the plugin finds no record of its session, it renames nothing, and the tool says
  so. After another change of the format it could stop working, or replace a name you gave.
- The check for names of other running sessions is a best effort: what can't be read or checked doesn't block a name.
- When another running session has the name after all, for example because you resume an old session, Claude Code adds
  two words to it, such as `webshop-cozy-lemur`. The plugin keeps that as the session's name.
- When you have already sent the next prompt while Claude replies, the name shows after the reply to that one. While a
  background agent still works, it shows about three seconds after the reply.
- If you send a prompt in the very moment of the rename, the rename waits until the reply to that prompt ends. A name you
  type in the meantime is then replaced. Type it again, and it stays. Normally that moment is a fraction of a second.
  While a background agent works, it is as long as your own hooks for prompts take.
- When the plugin could not save the name it gave, for example on a full disk, that name can later count as yours.
- Typing `/rename` with exactly the name the plugin gave doesn't make it yours.
- A name of yours that ends in ` (Branch)` or ` (Branch 2)`, which is how Claude Code marks a branched session, may be
  replaced.
- When you type `/clear` during the reply in which Claude names the session, the new conversation may not get the name.
  The old one then gets it when you resume it, unless you have named it by then.
- With `CLAUDE_CONFIG_DIR` on a network share, plugins can't read the records, and the tool says so.
- If Claude Code never finishes a rename, later names wait until you restart the session.

## Check that it works

1. Start Claude Code with the plugin and send: `Call name_session with the topic "test run".`
2. When the reply ends, `Session renamed to: test-run` appears, and `test-run` is the session's title.
3. Type `/rename my own name`, then ask for another name. Claude answers that the session keeps yours.

The tests run with:

```
claude plugin test /path/to/name-me
```

`python tests/real-sessions.py` checks it in real, hidden Claude Code sessions, in a home folder of their own. It needs no
login, as a small local server takes the model's place, and about half a minute (on Windows also `pip install pywinpty`).

Tested with Claude Code 2.1.354. On macOS in sessions with Claude; on Windows and Linux with that check, so whether Claude
names a session there by itself is not tested. Naming a session in the Claude app is untested too.

## Licence

MIT
