import json, os, subprocess, sys, tempfile, unittest
from pathlib import Path


class Preflight(unittest.TestCase):
    def test_continue_across_threshold(self):
        with tempfile.TemporaryDirectory() as tmp:
            sessions = Path(tmp) / ".codex/sessions/2026/01/01"
            sessions.mkdir(parents=True)
            tid = "00000000-0000-0000-0000-000000000001"
            log = sessions / (tid + ".jsonl")
            env = dict(os.environ, HOME=tmp, USERPROFILE=tmp, CODEX_THREAD_ID=tid)
            for n, status in [(11999999, "OK"), (12000000, "ADVISORY"), (13000000, "ADVISORY")]:
                row = json.dumps(dict(type="response_item", timestamp="2026-01-01T00:00:00Z",
                                      payload="data:image/png;base64,"), separators=(",", ":")).encode()
                content = row[:-2] + b"A" * (n-len(row)-1) + b'"}\n'
                log.write_bytes(content)
                result = subprocess.check_output([sys.executable, str(Path(__file__).with_name("imagebudget.py"))],
                                                 env=env, text=True)
                self.assertIn(status, result)
                self.assertNotIn("TEXT_ONLY", result)
                self.assertEqual(log.read_bytes(), content)


if __name__ == "__main__":
    unittest.main()
