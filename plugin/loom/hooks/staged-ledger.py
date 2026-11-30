#!/usr/bin/env python3
"""PreToolUse + PostToolUse hook on Bash: record which files a chat stages, as it stages them.

Loom attributes a ship repo's changed files to the chat that touched them by parsing
transcripts, which cannot resolve `xargs git add < list.txt` or loops over shell variables.
Staging itself is the reliable signal, so this hook snapshots the index before a Bash call
that could change it (PreToolUse), diffs it afterwards (PostToolUse) and appends each newly
staged path to $LOOM_HOME/staged/<session>.jsonl as {"at": <ms>, "path": <absolute>}.
Loom merges that ledger into the chat's edits (src/sessionscan.ts, chatEditedFiles).

Gated: only commands that mention git together with add/rm/mv/restore/stage, `xargs` with
git, or --pathspec-from-file, and only when the working directory (or `git -C` / a leading
`cd`) is inside a git repo. Subagent Bash calls attribute to the parent chat: a transcript
under <session>/subagents/ names the parent session. Never blocks and never fails the call.
"""
import json
import os
import re
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _common as c  # noqa: E402

SID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
GIT = re.compile(r"\bgit\b")
VERB = re.compile(r"\b(?:add|rm|mv|restore|stage)\b")
XARGS_GIT = re.compile(r"\bxargs\b.*\bgit\b")
TIMEOUT = 4


def wanted(cmd):
    if not cmd:
        return False
    if "--pathspec-from-file" in cmd:
        return True
    if XARGS_GIT.search(cmd):
        return True
    return bool(GIT.search(cmd) and VERB.search(cmd))


def unquote(s):
    return os.path.expanduser(s.strip("\"'"))


def command_dir(cmd, cwd):
    """Directory the command's git runs in: `git -C <d>`, else the cwd moved by leading `cd`s."""
    m = re.search(r"\bgit\s+-C\s+(\"[^\"]+\"|'[^']+'|\S+)", cmd)
    if m:
        d = unquote(m.group(1))
        return d if os.path.isabs(d) else os.path.join(cwd or "", d)
    d = cwd or ""
    for x in re.finditer(r"(?:^|[;&|(\n]\s*)cd\s+(\"[^\"]+\"|'[^']+'|[^\s;&|]+)", cmd):
        t = unquote(x.group(1))
        d = t if os.path.isabs(t) else os.path.join(d, t)
    return os.path.normpath(d) if d else ""


def git(args, cwd):
    r = subprocess.run(["git"] + args, cwd=cwd, capture_output=True, timeout=TIMEOUT, check=False)
    if r.returncode != 0:
        return None
    return r.stdout


def snapshot(cwd):
    """(repo top-level, set of staged repo-relative paths), or None outside a repo."""
    top = git(["rev-parse", "--show-toplevel"], cwd)
    if not top:
        return None
    top = top.decode("utf-8", "replace").strip()
    out = git(["diff", "--cached", "--name-only", "-z"], top)
    if out is None:
        return None
    names = set(p for p in out.decode("utf-8", "replace").split("\0") if p)
    return top, names


def session_of(data):
    """The chat this call belongs to; a subagent's transcript sits under <session>/subagents/."""
    tp = data.get("transcript_path") or ""
    parts = tp.replace("\\", "/").split("/")
    if "subagents" in parts:
        i = len(parts) - 1 - parts[::-1].index("subagents")
        if i >= 1 and SID.match(parts[i - 1]):
            return parts[i - 1]
    sid = data.get("session_id") or ""
    return sid if SID.match(sid) else ""


def pre_path(key):
    return os.path.join(c.loom_home(), "staged", ".pre", key + ".json")


def main():
    if os.environ.get("CLAUDE_CODE_ENTRYPOINT", "cli") != "cli":
        return 0
    data = json.load(sys.stdin)
    if data.get("tool_name") != "Bash":
        return 0
    cmd = str((data.get("tool_input") or {}).get("command") or "")
    sid = session_of(data)
    key = str(data.get("tool_use_id") or "")
    if not sid or not SID.match(key) or not wanted(cmd):
        return 0
    cwd = command_dir(cmd, data.get("cwd") or "")
    if not cwd or not os.path.isdir(cwd):
        return 0
    event = data.get("hook_event_name")
    if event == "PreToolUse":
        snap = snapshot(cwd)
        if snap is None:
            return 0
        os.makedirs(os.path.dirname(pre_path(key)), mode=0o700, exist_ok=True)
        with open(pre_path(key), "w") as f:
            json.dump({"top": snap[0], "names": sorted(snap[1])}, f)
    elif event == "PostToolUse":
        try:
            with open(pre_path(key)) as f:
                before = json.load(f)
        except (OSError, ValueError):
            return 0
        try:
            os.remove(pre_path(key))
        except OSError:
            pass
        snap = snapshot(before["top"])
        if snap is None:
            return 0
        added = sorted(snap[1] - set(before["names"]))
        if not added:
            return 0
        now = int(time.time() * 1000)
        os.makedirs(os.path.join(c.loom_home(), "staged"), mode=0o700, exist_ok=True)
        with open(os.path.join(c.loom_home(), "staged", sid + ".jsonl"), "a") as f:
            for p in added:
                f.write(json.dumps({"at": now, "path": os.path.join(snap[0], p)}) + "\n")
    return 0


if __name__ == "__main__":
    try:
        main()
    except BaseException as e:  # a hook must never fail the tool call
        if not isinstance(e, SystemExit):
            try:
                c.log("staged-ledger: %r" % (e,))
            except BaseException:
                pass
    sys.exit(0)
