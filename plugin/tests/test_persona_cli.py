"""`loom persona lessons` and `loom persona whoami`: argument checks and a Loom that is not running."""
import http.server
import json
import os
import subprocess
import sys
import threading
import unittest

from helpers import LOOM_BIN, HomeCase


class PersonaCli(HomeCase):
    def run_cli(self, *args):
        return subprocess.run([sys.executable, LOOM_BIN] + list(args), capture_output=True, text=True, env=os.environ)

    def test_lessons_need_one_to_three_nonempty_lessons(self):
        for args in ([], ["  "], ["one", ""], ["a", "b", "c", "d"]):
            r = self.run_cli("persona", "lessons", *args)
            self.assertEqual(r.returncode, 2, (args, r.stderr))
        self.assertIn("at most 3", self.run_cli("persona", "lessons", "a", "b", "c", "d").stderr)

    def test_a_lesson_is_at_most_300_characters(self):
        r = self.run_cli("persona", "lessons", "x" * 301)
        self.assertEqual(r.returncode, 2)
        self.assertIn("300", r.stderr)
        # 300 passes the check (then fails only because Loom is down).
        self.assertEqual(self.run_cli("persona", "lessons", "x" * 300).returncode, 3)

    def test_lessons_say_so_when_loom_is_down(self):
        r = self.run_cli("persona", "lessons", "Run the linter before pushing acme/web.")
        self.assertEqual(r.returncode, 3)
        self.assertIn("not reachable", r.stderr)

    def test_whoami_says_so_when_loom_is_down(self):
        r = self.run_cli("persona", "whoami")
        self.assertEqual(r.returncode, 3)
        self.assertIn("not reachable", r.stderr)

    def test_unknown_subcommand_is_a_usage_error(self):
        self.assertEqual(self.run_cli("persona").returncode, 2)
        self.assertEqual(self.run_cli("persona", "nope").returncode, 2)


class PersonaCliAgainstLoom(HomeCase):
    """A stand-in server: the CLI posts the trimmed lessons and reports the route's answer."""

    def setUp(self):
        HomeCase.setUp(self)
        seen = self.seen = []
        owner = self.owner = {"agent": True}

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _send(self, code, body):
                raw = json.dumps(body).encode()
                self.send_response(code)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
                seen.append(("POST", self.path, body))
                if owner["agent"]:
                    self._send(200, {"ok": True, "persona_id": "p1", "added": len(body["lessons"])})
                else:
                    self._send(404, {"ok": False, "error": "no agent owns that chat"})

            def do_GET(self):
                seen.append(("GET", self.path, None))
                self._send(200, {"ok": True, "persona": {"handle": "kit", "name": "Kit", "area": "acme/web"} if owner["agent"] else None})

        self.srv = http.server.HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        os.environ["LOOM_PORT"] = str(self.srv.server_address[1])
        with open(os.path.join(self.home, "cli-token"), "w") as f:
            f.write("tok")

    def run_cli(self, *args):
        return subprocess.run([sys.executable, LOOM_BIN] + list(args), capture_output=True, text=True, env=os.environ)

    def test_lessons_are_trimmed_and_posted_with_the_session(self):
        r = self.run_cli("persona", "lessons", "  Prefer small PRs.  ", "Keep CI green.")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("kept 2 lessons", r.stdout)
        self.assertEqual(self.seen[0], ("POST", "/api/cli/persona/lessons", {"session_id": "sess-1", "lessons": ["Prefer small PRs.", "Keep CI green."]}))

    def test_a_chat_without_an_agent_gets_a_clear_message(self):
        self.owner["agent"] = False
        r = self.run_cli("persona", "lessons", "x")
        self.assertEqual(r.returncode, 4)
        self.assertIn("does not belong to an agent", r.stderr)
        self.assertIn("ordinary chat", self.run_cli("persona", "whoami").stdout)

    def test_whoami_names_the_agent(self):
        r = self.run_cli("persona", "whoami")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("@kit (Kit)", r.stdout)
        self.assertEqual(self.seen[0], ("GET", "/api/cli/persona/whoami?session_id=sess-1", None))


if __name__ == "__main__":
    unittest.main()
