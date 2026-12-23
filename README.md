# name-me

**A plugin for Claude Code and Codex: each session gives itself a short, fixed name, such as `webshop`.** The model picks
it from the topic, and changes it when you move on to another one. You don't type anything.

[![Newest versions](https://github.com/carlsenares-dev/name-me/actions/workflows/newest.yml/badge.svg)](https://github.com/carlsenares-dev/name-me/actions/workflows/newest.yml)

The badge shows the weekly test with the newest Claude Code (macOS, Windows, Linux) and the newest Codex (macOS, Linux).

## Why you might want it

If you work in one session at a time, you don't need it. With several sessions, the name is how you find the right one:
you see it beside the prompt, in the terminal's title and in the list of `/resume`. `claude --resume webshop` or
`codex resume webshop` brings you back. In Claude Code it is also the address other sessions use when they send a message:
"ask `webshop` whether the import is done".

Without the plugin, both programs title a session after your first prompt. That title is longer and doesn't follow when
you move on to something else (in Claude Code only when you accept a plan). You can type `/rename` in every session, each
time the topic changes. With name-me, the model does that for you:

| You | Name of the session |
| --- | --- |
| "The checkout of the web shop fails for guests." | `webshop-checkout` |
| "Thanks. Now let's write the newsletter." | `newsletter` |
| `/rename spring-sale` | `spring-sale`, and the model leaves it alone |

## Install in Claude Code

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

## Install in Codex

In a terminal:

```
codex plugin marketplace add carlsenares-dev/name-me
codex plugin add name-me@name-me
```

It works in the Codex CLI on macOS and Linux, tested with Codex 0.172.0 to 0.180.0, and needs Python 3.9 or later as
`python3`. Sessions you start after that have it.

In one try each, GPT-6.2 Sol and GPT-6.3 Astra named their session in the first reply without being asked, and Sol again
when the topic changed. Codex didn't ask for approval. The name shows at once, while the model still works on its reply.

## A word in front of every name

With the prefix `mac`, the topic "webshop" gives `mac-webshop`. That helps when you use several machines. There is none by
default. For Claude Code, set it in your settings:

```json
{ "pluginConfigs": { "name-me@name-me": { "options": { "prefix": "mac" } } } }
```

For Codex, put it in a file:

```
mkdir -p ~/.codex/name-me && echo mac > ~/.codex/name-me/prefix
```

## The rules

- **Your names stay.** The model can't change a name you gave with `/rename` or `--name`, or any other title that the
  plugin can't tell to be its own or an automatic one.
- **No doubles.** A name that another open session on this machine has is refused, and the model is told to pick a more
  specific one. Claude Code and Codex don't see each other's names.
- **Short.** Lowercase letters, digits and hyphens, at most 40 with the prefix, starting with a letter or digit. Upper
  case is lowered, white space and underscores become hyphens, accents are dropped. Anything else is refused, and the
  model is told what to change.
- **Only the session itself.** Subagents can't name it.

In Claude Code the name shows when the reply ends, and every rename appears in the conversation as `/rename <name>`,
because that is the command the plugin runs. After a `/clear` the name stays until the next topic.

## Good to know

The plugin reads the programs' own records to see which name a session has and who gave it. Their format is undocumented
and can change with any version. Then the plugin could stop working or, at worst, replace a name you gave. The weekly
test is there to notice that.

Tried on macOS with real models, with Claude Code 2.1.354 and Codex 0.179.0. The tests on GitHub, the weekly one too, use
a local stand-in for the model. So whether a session names itself on Windows and Linux is not tested. Neither are the
Claude app, the Codex app, the Codex extensions for editors, and Codex on Windows.

[Details](docs/details.md): the files it keeps, all known limits, and how to test it.

## Licence

name-me is open source under the [GNU Affero General Public License v3.0 only](LICENSE) (AGPL-3.0-only). You may use,
study, change and share it, also at work. A changed version that you share, or run for others over a network, has to
stay under the same licence, with its source code. Versions up to 0.2.1 were released under the MIT licence.
