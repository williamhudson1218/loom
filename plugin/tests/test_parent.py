"""Parent/child chats: `loom route new` names the calling chat, and the placement hook records LOOM_PARENT."""
import http.server
import json
import os
import stat
import subprocess
import sys
import tempfile
import threading
import unittest

from helpers import LOOM_BIN, HOOKS, HomeCase

REPO_HOOK = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "hooks", "record-placement.sh")
PLUGIN_HOOK = os.path.join(HOOKS, "record-placement.sh")


class FakeLoom:
    """A Loom that records every POST and answers with `status`."""

    def __init__(self, status=200):
        self.posts = []
        outer = self

        class H(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get("content-length") or 0)
                outer.posts.append((self.path, json.loads(self.rfile.read(n) or b"{}")))
                body = json.dumps({"ok": status == 200, "detail": "started in x", "pane_id": "%9"}).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        self.srv = http.server.HTTPServer(("127.0.0.1", 0), H)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


def fake_tmux(dirpath, log):
    """A tmux that logs its argv and answers display(-message) with a pane id / pane info."""
    p = os.path.join(dirpath, "tmux")
    with open(p, "w") as f:
        f.write('#!/bin/sh\necho "$@" >> "%s"\ncase "$*" in *pane_pid*) echo "$FAKE_PANE_PID"; exit ;; esac\ncase "$1" in\n  display-message) printf \'sess\\t1\\t0\\t/work\\n\' ;;\n  display) echo %%5 ;;\nesac\n' % log)
    os.chmod(p, os.stat(p).st_mode | stat.S_IEXEC)


class RouteNew(HomeCase):
    def setUp(self):
        super().setUp()
        with open(os.path.join(self.home, "cli-token"), "w") as f:
            f.write("tok")
        self.bin = tempfile.mkdtemp()
        self.log = os.path.join(self.bin, "tmux.log")
        fake_tmux(self.bin, self.log)

    def run_new(self, port, env_over=None, drop=()):
        env = dict(os.environ, LOOM_PORT=str(port), PATH=self.bin + os.pathsep + os.environ["PATH"], HOME=self.home)
        for k in drop:
            env.pop(k, None)
        env.update(env_over or {})
        return subprocess.run([sys.executable, LOOM_BIN, "route", "new", "--project", self.home, "do the thing"], capture_output=True, text=True, env=env)

    def typed(self):
        with open(self.log) as f:
            return [l for l in f.read().splitlines() if l.startswith("send-keys") and "-l" in l]

    def test_sends_the_calling_chat_as_parent(self):
        srv = FakeLoom()
        self.addCleanup(srv.close)
        r = self.run_new(srv.port)
        self.assertEqual(r.returncode, 0, r.stderr)
        path, body = srv.posts[0]
        self.assertEqual(path, "/api/cli/route/new")
        self.assertEqual((body["parent_agent"], body["parent_session"]), ("claude", "sess-1"))

    def test_codex_caller_is_named_codex(self):
        srv = FakeLoom()
        self.addCleanup(srv.close)
        self.run_new(srv.port, {"CODEX_THREAD_ID": "thr-9"}, drop=("CLAUDE_CODE_SESSION_ID",))
        body = srv.posts[0][1]
        self.assertEqual((body["parent_agent"], body["parent_session"]), ("codex", "thr-9"))

    def test_no_session_means_no_parent(self):
        srv = FakeLoom()
        self.addCleanup(srv.close)
        self.run_new(srv.port, drop=("CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"))
        body = srv.posts[0][1]
        self.assertNotIn("parent_agent", body)
        self.assertNotIn("parent_session", body)

    def test_old_loom_fallback_sets_loom_parent_on_the_typed_command(self):
        srv = FakeLoom(status=404)
        self.addCleanup(srv.close)
        r = self.run_new(srv.port)
        self.assertEqual(r.returncode, 0, r.stderr)
        typed = self.typed()
        self.assertEqual(len(typed), 1)
        self.assertIn("LOOM_PARENT=claude:sess-1 claude", typed[0])

    def test_fallback_without_a_session_types_plain_claude(self):
        srv = FakeLoom(status=404)
        self.addCleanup(srv.close)
        self.run_new(srv.port, drop=("CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"))
        typed = self.typed()
        self.assertNotIn("LOOM_PARENT", typed[0])

    def test_unsafe_session_id_is_not_typed(self):
        srv = FakeLoom(status=404)
        self.addCleanup(srv.close)
        self.run_new(srv.port, {"CLAUDE_CODE_SESSION_ID": "x;rm -rf ~"})
        typed = self.typed()
        self.assertNotIn("LOOM_PARENT", typed[0])


class PlacementHook(HomeCase):
    def setUp(self):
        super().setUp()
        self.bin = tempfile.mkdtemp()
        fake_tmux(self.bin, os.path.join(self.bin, "tmux.log"))

    def fire(self, hook, parent=None):
        env = dict(os.environ, TMUX="/tmp/x,1,0", TMUX_PANE="%3", HOME=self.home, PATH=self.bin + os.pathsep + os.environ["PATH"],
                   FAKE_PANE_PID=str(os.getpid()))  # the hook records only a caller running under the pane
        env.pop("LOOM_PARENT", None)
        env.pop("CLAUDE_PLUGIN_ROOT", None)
        env.pop("CODEX_HOME", None)
        if parent is not None:
            env["LOOM_PARENT"] = parent
        payload = json.dumps({"session_id": "kid-1", "transcript_path": "/x/.claude/projects/p/kid-1.jsonl", "cwd": "/work"})
        r = subprocess.run(["bash", hook], input=payload, capture_output=True, text=True, env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        with open(os.path.join(self.home, "placements.jsonl")) as f:
            return [json.loads(l) for l in f.read().splitlines()][-1]

    def check_both(self, parent, expect):
        for hook in (REPO_HOOK, PLUGIN_HOOK):
            with self.subTest(hook=os.path.relpath(hook, os.path.dirname(REPO_HOOK))):
                row = self.fire(hook, parent)
                self.assertEqual(row["session_id"], "kid-1")
                self.assertEqual(row["server"], "1")
                self.assertEqual(row.get("parent"), expect)

    def test_records_a_valid_parent(self):
        self.check_both("claude:5e1f3c2a-0000-4000-8000-123456789abc", "claude:5e1f3c2a-0000-4000-8000-123456789abc")

    def test_no_parent_field_without_loom_parent(self):
        self.check_both(None, None)

    def test_malformed_parent_is_dropped(self):
        for bad in ("claude:a;b", "gpt:abc", "claude:", "nonsense", "claude:$(id)"):
            self.check_both(bad, None)


if __name__ == "__main__":
    unittest.main()
