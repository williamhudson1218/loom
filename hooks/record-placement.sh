#!/bin/bash
# Loom placement hook — runs on SessionStart and UserPromptSubmit.
# Records which tmux pane this agent session lives in, so Loom can mark the chat
# "live" and jump Ghostty to it. Fast, best-effort, never blocks the session.
#
# Installed for BOTH agents: Claude reads it from ~/.claude/settings.json, Codex
# from ~/.codex/hooks.json. Codex's hook payload is Claude-compatible (same
# session_id / transcript_path / cwd / hook_event_name keys), so one script serves
# both — it just has to record WHICH agent it was, since a session id alone is
# ambiguous across the two.
# Outside tmux there is nothing to record. Drain stdin first so the caller writing the payload
# never hits a closed pipe (EPIPE).
if [ -z "$TMUX" ] || [ -z "$TMUX_PANE" ]; then cat >/dev/null 2>&1; exit 0; fi

INPUT=$(cat)
# Emit "<session_id> <agent>". The agent is read off transcript_path: Codex writes
# ~/.codex/sessions/<date>/rollout-<ts>-<id>.jsonl, Claude writes
# ~/.claude/projects/<enc-cwd>/<id>.jsonl. The rollout- basename is Codex-specific,
# and $CODEX_HOME (exported into Codex hook processes) is a second signal.
read -r SID AGENT <<< "$(printf '%s' "$INPUT" | python3 -c 'import sys,json,os
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(0)
sid = d.get("session_id") or ""
if not sid:
    sys.exit(0)
tp = d.get("transcript_path") or ""
base = os.path.basename(tp)
codex = base.startswith("rollout-") or "/.codex/" in tp or bool(os.environ.get("CODEX_HOME"))
print(sid, "codex" if codex else "claude")' 2>/dev/null)"
[ -z "$SID" ] && exit 0
[ -z "$AGENT" ] && AGENT=claude

# Only the pane's own agent may claim the pane. A Claude or Codex process started from
# inside another chat (a headless `claude -p` run by a tool or hook) inherits $TMUX_PANE,
# and its placement would be the newest for the pane, so the chat that really lives there
# would read as not running until its next prompt (a standing watcher chat was replaced
# that way). Walk up from this hook to the pane's process: more than one agent on the
# way means this session is nested; never reaching the pane means $TMUX_PANE was
# inherited by something that is not in the pane. Either way, record nothing. When the
# pane's pid cannot be read, record as before.
PANE_PID=$(tmux display-message -p -t "$TMUX_PANE" '#{pane_pid}' 2>/dev/null)
if [ -n "$PANE_PID" ]; then
  AGENTS=0
  UNDER=0
  P=$PPID
  HOPS=0
  while [ -n "$P" ] && [ "$P" -gt 1 ] 2>/dev/null && [ "$HOPS" -lt 40 ]; do
    if [ "$P" = "$PANE_PID" ]; then UNDER=1; break; fi
    COMM=$(ps -o comm= -p "$P" 2>/dev/null)
    case "${COMM##*/}" in
      claude | claude.exe | codex | [0-9]*.[0-9]*.[0-9]*) AGENTS=$((AGENTS + 1)) ;;
    esac
    P=$(ps -o ppid= -p "$P" 2>/dev/null | tr -d ' ')
    HOPS=$((HOPS + 1))
  done
  [ "$UNDER" = 0 ] && exit 0
  [ "$AGENTS" -gt 1 ] && exit 0
fi

INFO=$(tmux display-message -p -t "$TMUX_PANE" \
  '#{session_name}	#{window_index}	#{pane_index}	#{pane_current_path}' 2>/dev/null)
IFS=$'\t' read -r TS WI PI CWD <<< "$INFO"

# Resolve Loom's data dir the SAME way src/paths.ts does, so the hook and the app
# always agree without any env passing between them (the Finder-launched app can't
# see this shell's env): $LOOM_HOME, else the legacy dir if it exists, else ~/.loom.
if [ -n "$LOOM_HOME" ]; then
  LOOM_DIR="$LOOM_HOME"
elif [ -d "$HOME/.claude/tools/chat-manager" ]; then
  # Legacy single-machine install, where the repo was also the data dir. Kept as a
  # back-compat fallback only; this repo now lives at ~/dev/loom and its data in ~/.loom.
  LOOM_DIR="$HOME/.claude/tools/chat-manager"
else
  LOOM_DIR="$HOME/.loom"
fi
# Legacy shim: once the Loom plugin is installed, its own copy of this hook
# records Claude sessions, so this one (still registered in ~/.claude/settings.json
# on older installs) steps aside to avoid a doubled line. The plugin copy runs with
# CLAUDE_PLUGIN_ROOT set, so it never skips itself. Codex has no plugin: always recorded.
if [ "$AGENT" = "claude" ] && [ -z "$CLAUDE_PLUGIN_ROOT" ] && [ -f "$LOOM_DIR/plugin-state.json" ]; then
  python3 -c 'import json,sys
try:
    v = json.load(open(sys.argv[1])).get("plugin_version")
except Exception:
    sys.exit(1)
sys.exit(0 if isinstance(v, str) and v.strip() else 1)' "$LOOM_DIR/plugin-state.json" 2>/dev/null && exit 0
fi
mkdir -p "$LOOM_DIR" 2>/dev/null
OUT="$LOOM_DIR/placements.jsonl"
# LOOM_PARENT=<agent>:<session id> is set on a chat that another chat started with `loom route new`;
# it is recorded (when well-formed) so Loom can nest the chat under its parent.
python3 -c 'import json,re,sys,time
d = {"agent":sys.argv[7],"session_id":sys.argv[1],"pane_id":sys.argv[2],"tmux_session":sys.argv[3],
  "window_index":sys.argv[4],"pane_index":sys.argv[5],"cwd":sys.argv[6],"ts":int(time.time())}
if re.fullmatch(r"(claude|codex):[A-Za-z0-9][A-Za-z0-9_-]{0,63}", sys.argv[8]):
    d["parent"] = sys.argv[8]
# Pane ids are unique only within one tmux server: $TMUX is "<socket>,<server pid>,<session>".
if re.fullmatch(r"[0-9]+", sys.argv[9]):
    d["server"] = sys.argv[9]
print(json.dumps(d))' \
  "$SID" "$TMUX_PANE" "$TS" "$WI" "$PI" "$CWD" "$AGENT" "${LOOM_PARENT:-}" "$(printf '%s' "$TMUX" | awk -F, '{print $(NF-1)}')" >> "$OUT" 2>/dev/null

exit 0
