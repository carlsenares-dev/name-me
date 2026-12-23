# Details of name-me

The [README](../README.md) says what the plugin does and how to install it.

The two halves share the rules, but no code: `hooks/` is for Claude Code, `codex/` for Codex.

# Claude Code

## The files it keeps

The plugin keeps small text files in the folder `session-names` inside Claude Code's own folder (`~/.claude`, or
`CLAUDE_CONFIG_DIR` when you set it):

- `<session id>.applied` holds the name the session has from the plugin. Scripts of your own can read it.
- `<session id>.wanted` holds a name that was asked for and doesn't show yet.

The plugin knows a name as its own only in the session it gave it to, and after a `/clear` there. A name in these files
counts as the plugin's, whoever wrote it there. When you name a session yourself, both files of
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

# Codex

## How it works

The plugin brings a small server, `codex/server.py`, with the tool `name_session`. Codex starts it with each session and
sends the session's id with every call. The server connects to Codex's background server on your machine, the one that
open windows use, and sets the name there. It connects to nothing else.

With `codex --no-daemon`, or when there is no background server, the tool asks the model to set the name with Codex's own
tool `set_thread_title` instead.

## Whose name it is

Codex notes every name of every session in `session_index.jsonl`, in its folder (`~/.codex`, or `CODEX_HOME` when you set
it). The plugin replaces these names, and no others:

- one it gave the session itself. The folder `name-me` in Codex's folder has a small text file per session with that name;
- a title Codex made up. That is the session's very first name, given at most 30 seconds after a prompt;
- the copy of such a name. A branched session starts with the name of its original, for example after `codex fork` or
  `/cd`. The original keeps its name, and a name you gave stays in the branch too.

You can delete the files of old sessions in `name-me`; the names in those sessions then count as yours.

## Known limits

- The plugin depends on `session_index.jsonl` and on Codex's records of sessions in `sessions`. Their format is
  undocumented and can change with any version, and so can the background server's. When the plugin can't tell who gave a
  name, or when the list and Codex itself disagree on it, the name stays.
- A name you type with `/rename` within 30 seconds after a prompt, while the session has none yet, may be replaced. Type
  it again, and it stays.
- A name you type in the very moment the plugin sets one may be replaced. With `--no-daemon` that moment is a few seconds
  long, as the model takes one more step.
- When Codex took longer than 30 seconds for its title, that title counts as yours. So does one that Codex saves in the
  very moment the plugin sets a name.
- With `--no-daemon` the plugin can't ask Codex itself, so a name of yours that Codex failed to write to the list may be
  replaced.
- When a branch hasn't been named yet and its original gets a new name from the plugin, the name of the branch counts as
  yours.
- When you set `CODEX_HOME`, it has to be a full path. Otherwise the plugin names nothing.
- Typing `/rename` with exactly the name the plugin gave or suggested last doesn't make it yours.
- A session counts as open as long as Codex's background server has it loaded, which can be a while longer than its
  window. Sessions started with `--no-daemon` aren't seen, and two sessions that name themselves in the same moment can
  get the same name.
- When you use `codex exec`, the model may call the tool too. It learns that there is nothing to name, and goes on.

## Check that it works

1. Start Codex with the plugin and send: `Call name_session with the topic "test run" and tell me what it says.`
2. `test-run` appears below the prompt.
3. Type `/rename my own name`, then ask for another name. The model answers that the session keeps yours.

# Tests

| Command | What it checks |
| --- | --- |
| `claude plugin test /path/to/name-me` | the code for Claude Code |
| `python tests/real-sessions.py` | real, hidden Claude Code sessions |
| `python tests/codex_server_test.py` | the server for Codex, with a stand-in for Codex |
| `python tests/real-codex.py` | real, hidden Codex windows (macOS and Linux) |

The two with real sessions use a home folder of their own and need no login, as a small local server takes the model's
place. Each takes a minute at most. `real-sessions.py` also needs `pip install pywinpty` on Windows.

GitHub runs all of them: on every change with Claude Code 2.1.354 and Codex 0.179.0, and once a week with the newest
versions. GitHub pauses the weekly run when nothing has changed in the repository for 60 days; the badge in the README
may then be out of date.
