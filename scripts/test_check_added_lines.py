#!/usr/bin/env python3
"""check-added-lines.py の自己試験。小さい repo を一時フォルダに作り、本物の検査を流す。

  python3 scripts/test_check_added_lines.py   (extension で npm ci をした後に打つ)
"""
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("check_added_lines", HERE / "check-added-lines.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)

OLD = "def allowed(name, age):\n    return False\n"
NEW = 'def allowed(name, age):\n{notes}    return name == "a" and age > 1\n'
TESTS = """import importlib.util, unittest
spec = importlib.util.spec_from_file_location("inbox", __file__.replace("test_rmp_inbox", "rmp-inbox"))
inbox = importlib.util.module_from_spec(spec)
spec.loader.exec_module(inbox)
class T(unittest.TestCase):
    def test(self):
        for args, want in {cases}:
            self.assertEqual(inbox.allowed(*args), want)
unittest.main()
"""
YES, NAME, AGE = (("a", 2), True), (("b", 2), False), (("a", 1), False)
NO_NAME = 'name == "a" and age > 1 → (age > 1)'  # NAME の試験だけが気づく壊し方


class Examples(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name)
        self.git("init", "-q")

    def git(self, *args):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *args], cwd=self.repo, check=True)

    def write(self, path, text):
        (self.repo / path).parent.mkdir(parents=True, exist_ok=True)
        (self.repo / path).write_text(text, "utf-8")

    def commit(self):
        self.git("add", ".")
        self.git("commit", "-qm", "x")

    def run_check(self, target="inbox"):
        done = subprocess.run([sys.executable, HERE / "check-added-lines.py", target, "--base", "HEAD"],
                              cwd=self.repo, capture_output=True, encoding="utf-8")
        return done.returncode, done.stdout + done.stderr

    def added(self, cases, *notes, new=NEW):
        """基準のコードに条件を 1 行足した時の、検査の (終了コード, 出力)。"""
        self.write(check.INBOX, OLD)
        self.write("inbox/test_rmp_inbox.py", TESTS.replace("{cases}", repr(cases)))
        self.commit()
        self.write(check.INBOX, new.replace("{notes}", "".join(f"    # equivalent: {note}\n" for note in notes)))
        return self.run_check()

    def test_1_a_condition_no_test_sees_fails_and_is_shown(self):
        code, out = self.added([YES, AGE])
        self.assertEqual(code, 1, out)
        for part in ("落ちない: inbox/rmp-inbox.py:2", '元の字:   name == "a" and age > 1', "壊した後: (age > 1)",
                     "この行を見る試験を足す。動きが同じなら理由を書く", f"# equivalent: {NO_NAME} because: ", "直す所 1、"):
            self.assertIn(part, out)

    def test_2_passes_when_every_sabotage_is_noticed(self):
        code, out = self.added([YES, NAME, AGE])
        self.assertEqual(code, 0, out)
        self.assertIn("試した壊し方 4、落ちた 4 {'受信箱': 4}、落ちない 0、", out)

    def test_3_failing_tests_or_unreadable_code_is_not_a_pass(self):
        code, out = self.added([YES, NAME, AGE, (("a", 2), False)])
        self.assertEqual(code, 2, out)
        self.assertIn("検査の失敗: 壊す前の試験が落ちる", out)
        self.write(check.INBOX, "def allowed(:\n")
        code, out = self.run_check()
        self.assertEqual(code, 2, out)
        self.assertIn("壊し方を作れない", out)

    def test_3_a_test_stopped_for_time_is_not_a_pass_even_if_it_exits_with_0(self):
        child = "import signal, sys, time; signal.signal(signal.SIGTERM, lambda *_: sys.exit(0)); print('up', flush=True); time.sleep(60)"
        (self.repo / "extension").mkdir()
        check.STEPS["slow"] = [("遅い", [sys.executable, "-c", child])]
        self.addCleanup(check.STEPS.pop, "slow")
        self.assertEqual(check.first_failure("slow", self.repo, None, 2), ("時間切れ", "up\n"))

    def test_4_a_note_passes_only_the_sabotage_it_names(self):
        note = f"{NO_NAME} because: every caller passes a."
        code, out = self.added([YES, AGE], note)
        self.assertEqual(code, 0, out)
        self.write("inbox/test_rmp_inbox.py", TESTS.replace("{cases}", repr([YES])))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("落ちない 3、注記 1、直す所 2、", out)

    def test_5_a_note_needs_a_reason_and_a_surviving_sabotage(self):
        code, out = self.added([YES, AGE], f"{NO_NAME} because: ")
        self.assertEqual(code, 1, out)
        self.assertIn("注記に理由が無い: inbox/rmp-inbox.py:2", out)
        self.write("inbox/test_rmp_inbox.py", TESTS.replace("{cases}", repr([YES, NAME, AGE])))
        self.write(check.INBOX, NEW.replace("{notes}", f"    # equivalent: {NO_NAME} because: a test sees it.\n"))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("注記が、落ちない壊し方のどれにも当たらない: inbox/rmp-inbox.py:2", out)

    def test_6_adding_only_a_note_checks_its_line(self):
        self.added([YES, NAME, AGE])
        self.commit()
        self.write(check.INBOX, NEW.replace("{notes}", f"    # equivalent: {NO_NAME} because: a test sees it.\n"))
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn("試した壊し方 4、", out)

    def test_7_screen_lines_are_counted_but_not_run(self):
        self.write("extension/src/overlay/index.ts", "")
        self.commit()
        self.write("extension/src/overlay/index.ts", "a && b;\nc && d;\n")
        code, out = self.run_check("extension")
        self.assertEqual(code, 0, out)
        self.assertIn("画面の足した行が 2 行。ここでは見ていない。手元でこれを打つ: python3 scripts/check-added-lines.py screen -g ", out)
        self.assertIn("試した壊し方 0、", out)
        self.assertEqual(check.target_of("extension/src/overlay/new.ts"), "extension")


class Sabotages(unittest.TestCase):
    """壊し方の一覧そのもの。種類が 1 つ消えても、検査は『全部落ちた』と言ってしまうため。"""

    def found(self, name, text, make):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp).resolve() / name
            path.write_text(text, "utf-8")
            return sorted(f"{one['line']}: {one['was']} → {one['text']}" for one in make(str(path)))

    def test_typescript(self):
        text = """if (a && !b) run(1, 200);
const x = c > 1 ? { ...d } : { e, f };
const y = g ??
  h;
query("p:not(.q)");
"""
        def make(path):
            return json.loads(check.output("node", str(HERE / "sabotage.mjs"), path, "1,2,4,5"))
        self.assertEqual(self.found("x.ts", text, make), sorted([
            "1: a && !b → (a)", "1: a && !b → (!b)", "1: a && !b → true", "1: a && !b → false", "1: !b → !!b",
            "1: run(1, 200); → ;", "1: , 200 → ", "1: 200 → 2000",
            "2: c > 1 → c >= 1", "2: c > 1 ? { ...d } : { e, f } → ({ ...d })", "2: c > 1 ? { ...d } : { e, f } → ({ e, f })",
            "2: ...d → ", "2: { ...d } → d", "2: e,  → ", "2: , f → ",
            "4: g ??\n  h → (g)", '5: query("p:not(.q)"); → ;', "5: :not(.q) → "]))
        with self.assertRaises(SystemExit):  # 壊す所の無い行でも、読めないファイルを合格にしない
            self.found("x.ts", "const a = = b;\n", make)

    def test_python(self):
        text = """if a and not b:
    run(1, limit=20)
x = c if d >= 1 else e
try:
    x = f or \\
        g
except OSError:
    pass
"""
        self.assertEqual(self.found("x.py", text, lambda path: check.python_sabotages(path, {1, 2, 3, 6, 7})), sorted([
            "1: a and not b → (not b)", "1: a and not b → (a)", "1: a and not b → True", "1: a and not b → False", "1: not b → bool(b)",
            "2: run(1, limit=20) → pass", "2: , limit=20 → ", "2: 20 → 200",
            "3: c if d >= 1 else e → (c)", "3: c if d >= 1 else e → (e)", "3: d >= 1 → d > 1",
            "6: f or \\\n        g → (f)", "7: OSError → ZeroDivisionError"]))


if __name__ == "__main__":
    unittest.main()
