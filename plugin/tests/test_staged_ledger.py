"""staged-ledger hook: files newly staged by a Bash call are appended to the session's ledger."""
import json
import os
import subprocess
import sys
import tempfile

from helpers import HOOKS, HomeCase


def git(cwd, *args):
    subprocess.run(["git", "-C", cwd] + list(args), check=True, capture_output=True,
                   env=dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t"))


class StagedLedger(HomeCase):
    def setUp(self):
        HomeCase.setUp(self)
        self.repo = os.path.realpath(tempfile.mkdtemp())
        git(self.repo, "init", "-q")
        for n in ("a.ts", "b.ts", "c.ts"):
            with open(os.path.join(self.repo, n), "w") as f:
                f.write(n)

    def tearDown(self):
        subprocess.run(["rm", "-rf", self.repo])

    def fire(self, event, cmd, key="tu1", cwd=None, transcript=None, sid="sess-1"):
        e = dict(os.environ)
        e.pop("CLAUDE_CODE_ENTRYPOINT", None)
        data = {"session_id": sid, "hook_event_name": event, "tool_name": "Bash", "tool_use_id": key,
                "tool_input": {"command": cmd}, "cwd": cwd or self.repo}
        if transcript:
            data["transcript_path"] = transcript
        r = subprocess.run([sys.executable, os.path.join(HOOKS, "staged-ledger.py")], input=json.dumps(data),
                           capture_output=True, text=True, env=e)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout, "")

    def ledger(self, sid="sess-1"):
        p = os.path.join(self.home, "staged", sid + ".jsonl")
        if not os.path.exists(p):
            return []
        with open(p) as f:
            return sorted(json.loads(x)["path"] for x in f if x.strip())

    def stage(self, cmd, **kw):
        self.fire("PreToolUse", cmd, **kw)
        subprocess.run(["bash", "-c", cmd], cwd=self.repo, check=True, capture_output=True)
        self.fire("PostToolUse", cmd, **kw)

    def test_xargs_from_file_records_each_new_path(self):
        git(self.repo, "add", "c.ts")
        with open(os.path.join(self.home, "paths.txt"), "w") as f:
            f.write("a.ts\nb.ts\n")
        self.stage("xargs git add -- < %s/paths.txt" % self.home)
        self.assertEqual(self.ledger(), [os.path.join(self.repo, "a.ts"), os.path.join(self.repo, "b.ts")])

    def test_ungated_commands_do_nothing(self):
        self.stage("ls")
        self.assertFalse(os.path.exists(os.path.join(self.home, "staged")))

    def test_nothing_new_nothing_written(self):
        git(self.repo, "add", "a.ts")
        self.stage("git add a.ts")
        self.assertEqual(self.ledger(), [])

    def test_subagent_transcript_attributes_to_parent(self):
        tp = "/x/projects/p/parent-sess/subagents/agent-1.jsonl"
        self.stage("git add a.ts", transcript=tp, sid="agent-sid")
        self.assertEqual(self.ledger("parent-sess"), [os.path.join(self.repo, "a.ts")])
        self.assertEqual(self.ledger("agent-sid"), [])

    def test_outside_a_repo_and_bad_input_are_silent(self):
        outside = os.path.realpath(tempfile.mkdtemp())
        self.fire("PreToolUse", "git add a", cwd=outside)
        self.fire("PostToolUse", "git add a", cwd=outside)
        r = subprocess.run([sys.executable, os.path.join(HOOKS, "staged-ledger.py")], input="not json",
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 0)
        self.assertEqual(self.ledger(), [])
        os.rmdir(outside)
