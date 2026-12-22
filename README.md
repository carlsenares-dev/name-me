# name-me

**A Claude Code plugin: Claude gives its own session a short, fixed name, such as `webshop`.** The name shows when the
reply ends, and Claude changes it when you move on to another topic. You don't type anything.

[![Newest Claude Code](https://github.com/carlsenares-dev/name-me/actions/workflows/newest.yml/badge.svg)](https://github.com/carlsenares-dev/name-me/actions/workflows/newest.yml)

The badge shows the weekly test with the newest Claude Code on macOS, Windows and Linux.

## Why you might want it

If you work in one session at a time, you don't need it. With several sessions, the name is how you and Claude find the
right one:

- **You** see it on the prompt bar, in the terminal's title and in the list of `/resume`. In the same project,
  `claude --resume webshop` brings you back.
- **Other sessions** use it as the address when they send a message: "ask `webshop` whether the import is done".

Without the plugin, Claude Code names a new session after its folder, for example `my-app-3f`, and then gives it a title
that sums up your first prompt. Unless you accept a plan, that title doesn't follow when you move on to something else.
You can type `/rename` in every session, each time the topic changes. With name-me, Claude does that for you:

| You | Name of the session |
| --- | --- |
| start Claude Code in `my-app` | `my-app-3f` |
| "The checkout of the web shop fails for guests." | `webshop-checkout` |
| "Thanks. Now let's write the newsletter." | `newsletter` |
| `/clear` | `newsletter`, until the next topic |
| `/rename spring-sale` | `spring-sale`, and Claude leaves it alone |

## Install

In Claude Code:

```
/plugin install name-me --marketplace carlsenares-dev/name-me
```

It needs Claude Code 2.1.333 or later (`claude --version`) and nothing else: no packages, no build step, no shell
scripts. Sessions that are already open need `/reload-plugins` or a restart. When you install it, Claude Code may note that
a hook could approve or rewrite tool calls. The plugin's hook only answers calls of its own tool.

The plugin gives Claude one tool, `name_session`. Two things help it work without you:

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

## A word in front of every name

With the option `prefix` set to `mac`, the topic "webshop" gives `mac-webshop`. That helps when you use several machines.
It is empty by default. Set it in your settings:

```json
{ "pluginConfigs": { "name-me@name-me": { "options": { "prefix": "mac" } } } }
```

## The rules

- **Your names stay.** Claude can't change a name you gave with `/rename` or `--name`, or any other title that the
  plugin can't tell to be its own or Claude Code's.
- **No doubles.** A name that another running session on this machine has is refused, and Claude is told to pick a more
  specific one.
- **Short.** Lowercase letters, digits and hyphens, at most 40 with the prefix, starting with a letter or digit. Upper
  case is lowered, white space and underscores become hyphens, accents are dropped. Anything else is refused, and Claude
  is told what to change.
- **Only the session itself.** Subagents can't name it, and the tool is only there in interactive sessions.

Every rename shows in the conversation as `/rename <name>`, because that is the command the plugin runs.

## Good to know

The plugin reads Claude Code's own records of running sessions to see which name a session has and who gave it. Their
format is undocumented and can change with any version. Then the plugin could stop working or, at worst, replace a name
you gave. The weekly test is there to notice that.

Tested with Claude Code 2.1.354 on macOS in sessions with Claude. The tests on GitHub, the weekly one too, use a local
stand-in for the model. So whether Claude names a session by itself on Windows and Linux is not tested, and neither are
names in the Claude app.

[Details](docs/details.md): the files it keeps, all known limits, and how to test it.

## Licence

MIT
