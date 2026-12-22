"""Run directly on Linux; fixtures never start Electron or a real provider."""

import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest


HELPER = Path(__file__).with_name("run-linux-smoke-stage.py")
DETACH = """
import subprocess, sys, time
from pathlib import Path
grandchild = subprocess.Popen(
    [sys.executable, '-c', sys.argv[2], sys.argv[1]],
    start_new_session=True)
deadline = time.monotonic() + 2
while not Path(sys.argv[1]).is_file() and time.monotonic() < deadline:
    time.sleep(.02)
assert Path(sys.argv[1]).is_file()
if sys.argv[3] == 'timeout':
    time.sleep(30)
"""
CHILD = """
import os, signal, sys, time
from pathlib import Path
signal.signal(signal.SIGTERM, signal.SIG_IGN)
Path(sys.argv[1]).write_text(str(os.getpid()))
time.sleep(30)
"""


@unittest.skipUnless(sys.platform == "linux", "Linux subreaper")
class StageTest(unittest.TestCase):
    def run_stage(self, seconds, *command):
        return subprocess.run([sys.executable, str(HELPER), str(seconds), "test stage", "--",
                               *command], timeout=12, capture_output=True, text=True)

    def test_success_and_explicit_failure_keep_distinct_exit_codes(self):
        for status in [0, 17]:
            with self.subTest(status=status):
                result = self.run_stage(2, sys.executable, "-c", f"raise SystemExit({status})")
                self.assertEqual(result.returncode, status, result)
                self.assertIn("START: test stage", result.stdout)
                self.assertNotIn("TIMEOUT", result.stdout)

    def test_missing_command_is_not_timeout_or_cleanup_failure(self):
        result = self.run_stage(2, "/no-such-owned-stage-command")
        self.assertEqual(result.returncode, 126, result)

    def check_detached(self, mode, expected):
        with tempfile.TemporaryDirectory() as tmp:
            stamp = Path(tmp) / "pid"
            sibling = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"],
                                       start_new_session=True)
            try:
                result = self.run_stage(2, sys.executable, "-c", DETACH, str(stamp), CHILD, mode)
                self.assertEqual(result.returncode, expected, result)
                self.assertEqual("TIMEOUT" in result.stdout, mode == "timeout")
                with self.assertRaises(ProcessLookupError):
                    os.kill(int(stamp.read_text()), 0)
                self.assertIsNone(sibling.poll(), "Supervisor touched an unrelated process")
            finally:
                sibling.terminate()
                sibling.wait(timeout=2)

    def test_timeout_reaps_term_ignoring_detached_descendant(self):
        self.check_detached("timeout", 124)

    def test_success_also_reaps_leftover_detached_descendant(self):
        self.check_detached("success", 0)

    def test_term_is_reported_after_reaping_detached_descendants(self):
        with tempfile.TemporaryDirectory() as tmp:
            stamp = Path(tmp) / "pid"
            stage = subprocess.Popen([sys.executable, str(HELPER), "20", "cancel", "--",
                                      sys.executable, "-c", DETACH, str(stamp), CHILD, "timeout"],
                                     start_new_session=True, stdout=subprocess.PIPE, text=True)
            try:
                deadline = time.monotonic() + 3
                while not stamp.is_file() and time.monotonic() < deadline:
                    time.sleep(.02)
                self.assertTrue(stamp.is_file())
                stage.terminate()
                stdout, _ = stage.communicate(timeout=10)
                self.assertEqual(stage.returncode, 128 + signal.SIGTERM, stdout)
                with self.assertRaises(ProcessLookupError):
                    os.kill(int(stamp.read_text()), 0)
            finally:
                if stage.poll() is None:
                    stage.kill()
                    stage.communicate(timeout=2)


if __name__ == "__main__":
    unittest.main()
