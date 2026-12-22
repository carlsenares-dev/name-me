# Details of name-me

The [README](../README.md) says what the plugin does and how to install it.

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

## Tests

The tests of the code run with:

```
claude plugin test /path/to/name-me
```

`python tests/real-sessions.py` checks the plugin in real, hidden Claude Code sessions, in a home folder of their own.
It takes about a minute and needs no login, as a small local server takes the model's place. On Windows it also needs
`pip install pywinpty`.

GitHub runs both on macOS, Windows and Linux: on every change with the version of Claude Code the README names, and once
a week with the newest one. GitHub pauses the weekly run when nothing has changed in the repository for 60 days; the
badge in the README may then be out of date.
