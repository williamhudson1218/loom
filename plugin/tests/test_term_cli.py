"""loom term: argument handling, and what reaches Loom."""
import contextlib
import importlib.machinery
import importlib.util
import io
import unittest
from unittest import mock

from helpers import LOOM_BIN, HomeCase

loader = importlib.machinery.SourceFileLoader("loom_cli_term", LOOM_BIN)
spec = importlib.util.spec_from_loader("loom_cli_term", loader)
cli = importlib.util.module_from_spec(spec)
loader.exec_module(cli)


class Term(HomeCase):
    def run_term(self, *args, reply=None):
        out, err, code = io.StringIO(), io.StringIO(), 0
        with mock.patch.object(cli.c, "http", return_value=reply or {"ok": True, "id": 7, "terminals": []}) as http:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                try:
                    cli.main(["term"] + list(args))
                except SystemExit as e:
                    code = e.code
        return code, out.getvalue(), http

    def test_a_command_keeps_its_own_flags(self):
        _, _, http = self.run_term("run", "3", "yarn dev --port 3001 && echo ok")
        self.assertEqual(http.call_args[0][2], {"id": 3, "text": "yarn dev --port 3001 && echo ok", "run": True, "session": "sess-1", "agent": "claude"})
        _, _, http = self.run_term("run", "3", "echo", "a b", "--json")
        self.assertEqual(http.call_args[0][2]["text"], "echo 'a b' --json")

    def test_type_never_runs(self):
        _, out, http = self.run_term("type", "3", "git push")
        self.assertIs(http.call_args[0][2]["run"], False)
        self.assertIn("not run", out)
        _, _, http = self.run_term("new", "--type", "git push")
        self.assertIs(http.call_args[0][2]["run"], False)

    def test_bad_usage_sends_nothing(self):
        for args in ([], ["run", "3"], ["run", "x", "ls"], ["new", "--run"], ["new", "ls"], ["new", "--run", "a", "--type", "b"],
                     ["read", "3", "--lines", "x"], ["close", "3", "--force"], ["keys", "3"]):
            code, _, http = self.run_term(*args)
            self.assertEqual((args, code, http.called), (args, 2, False))

    def test_without_loom_fails_cleanly(self):
        with contextlib.redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit) as e:
            cli.main(["term", "list"])
        self.assertEqual(e.exception.code, 3)
        self.assertIn("not reachable", err.getvalue())


if __name__ == "__main__":
    unittest.main()
