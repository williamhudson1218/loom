---
name: terminals
description: Use when the person asks you to open a terminal, run something in a terminal, start a dev server or watcher they can see, tail logs, or fill in a command for them to run - "open a terminal", "start the server in a terminal", "put the command in the terminal for me", "what does the terminal say". Drives the terminals attached to this chat in Loom with `loom term`.
---

# Terminals on this chat

A Loom chat can have terminals attached to it, shown as tabs beside Chat. The person and you share them: both
can type, and both see the output. They close with the chat, and reopen when it is resumed.

```bash
loom term list                              # id, running or idle, what it runs, directory
loom term new --run "yarn dev"              # open one and run a command
loom term new --type "yarn db:migrate"      # open one with the command filled in, NOT run
loom term run 3 "yarn dev --port 3001"      # run in terminal 3 (must be at its prompt)
loom term type 3 "git push origin main"     # fill in only; the person presses Enter
loom term read 3 --lines 100                # the end of its output
loom term keys 3 C-c                        # keys for what is running: C-c stops it, y Enter answers it
loom term close 3                           # --stop when something is still running
```

Quote the command as one argument, so `&&`, pipes and variables reach the terminal and not your own shell.

## When to use one

- Something long-running the person will want to watch or stop: a dev server, a watcher, a log tail.
- A command the person should run: an interactive sign-in, or anything that needs their yes. Use `type`,
  then say which terminal it is in and that Enter runs it.
- **Not** for your ordinary commands. Your own Bash tool gives you the output and exit code directly.

## Rules

- `run` counts as running the command yourself. Whatever needs the person's approval still needs it: use `type`.
- Run `loom term list` first and reuse an idle terminal you opened, rather than piling up tabs.
- Only stop, answer or close what you started, unless the person asks. The other terminals are theirs.
- `run` and `type` clear anything already on the prompt, and refuse while something is running.
- `run` returns at once. Read the output after a moment before you say it worked.
- Check whether a dev server is already up before you start another.
- Close the terminals you opened for a one-off once you are done with them.
