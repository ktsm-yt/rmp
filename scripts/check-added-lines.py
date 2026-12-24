#!/usr/bin/env python3
"""足した行を 1 つずつわざと壊して試験を流し、どの試験も落ちない壊し方があれば失敗にする。

  python3 scripts/check-added-lines.py extension   拡張のうち単体試験で見る行 (PR の CI と同じ)
  python3 scripts/check-added-lines.py inbox       受信箱 (PR の CI と同じ。macOS で)
  python3 scripts/check-added-lines.py screen      画面の行 (CI では流れない。-g '<e2e の名前>' で絞れる)

--base (既定 origin/main) との merge-base から、今の作業中のファイルまでに足した・変えた行を見る (git add 前の新しいファイルと、
消しただけの行は見ない。拡張と画面では、字下げのような空白だけの変更も見ない)。壊すのは一時フォルダの写しの中だけ。落ちない壊し方が出たら、その行を見る試験を足す。
壊しても動きが同じなら、行の真上に壊し方 1 つにつき 1 行の注記を書く (Python は #。貼れる形で出力に出る):
  // equivalent: <元の字> → <壊した後の字> because: <理由>
"""
import argparse
import ast
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from queue import Queue

INBOX = "inbox/rmp-inbox.py"
# e2e でしか見られないファイル。CI では壊さない。並べていない新しいファイルは単体試験で見る側に入る。
SCREEN = {f"extension/src/{name}.ts" for name in (
    "overlay/index", "overlay/anchor", "overlay/point", "overlay/thread", "sidepanel/index", "viewer/index")}

BIN, CPUS = "node_modules/.bin/", os.cpu_count() or 2
BUILD = [("組み上げ", ["node", "build.mjs", *option]) for option in ([], ["--test"], ["--firefox"])]
TYPES = ("型", [BIN + "tsc", "--noEmit", "-p", "."])
STEPS = {
    "extension": [*BUILD, ("単体", [BIN + "vitest", "run", "--bail=1"]), TYPES],
    # -B が無いと、同じ秒に同じ長さの壊し方が続いた時に、Python が前の壊し方の .pyc を使う。
    "inbox": [("受信箱", [sys.executable, "-B", "../inbox/test_rmp_inbox.py", "-f"])],
    "screen": [TYPES, BUILD[1], ("画面", [BIN + "playwright", "test", "-x", "--reporter=line"])],
}
# 受信箱の試験は、同時に流すと偽の Claude が ps 越しに互いに見えて無関係な試験が落ちる。
COPIES = {"extension": max(1, CPUS // 2), "inbox": 1, "screen": max(1, CPUS // 3)}


def stop(message):
    print(f"検査の失敗: {message}", file=sys.stderr)
    sys.exit(2)


def output(*command):
    done = subprocess.run(command, capture_output=True, encoding="utf-8")
    return done.stdout if done.returncode == 0 else stop(f"{' '.join(command[:3])}:\n{done.stderr}")


def target_of(path):
    if path in SCREEN:
        return "screen"
    return "inbox" if path == INBOX else "extension" if re.match(r"extension/(build\.mjs|src/.*\.[cm]?[jt]sx?)$", path) else None


def added_lines(base, target):
    """{path: 足した・変えた行の番号}。空白だけの変更は、字下げで動きが変わる Python の時だけ数える。"""
    found, path = {}, ""
    diff = output("git", "-c", "core.quotepath=off", "diff", "-U0", "-M", *([] if target == "inbox" else ["-w"]),
                  "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", output("git", "merge-base", base, "HEAD").strip())
    for row in diff.split("\n"):
        if m := re.match(r"\+\+\+ b/([^\t]*)", row):
            path = m[1]
        elif (m := re.match(r"@@ \S+ \+(\d+)(?:,(\d+))? @@", row)) and target_of(path):
            found.setdefault(path, set()).update(range(int(m[1]), int(m[1]) + int(m[2] or 1)))
    return found


def python_sabotages(path, wanted):
    code = Path(path).read_bytes()
    tree, out, starts = ast.parse(code), {}, [0]
    for row in code.split(b"\n"):
        starts.append(starts[-1] + len(row) + 1)
    # f"..." の中は、古い Python では位置が正しく出ないので壊さない
    skip = {id(n) for f in ast.walk(tree) if isinstance(f, ast.JoinedStr) for n in ast.walk(f)}

    def span(n):
        return starts[n.lineno - 1] + n.col_offset, starts[n.end_lineno - 1] + n.end_col_offset

    def src(n):
        text = code[slice(*span(n))].decode()
        return f"({text})" if isinstance(n, (ast.BoolOp, ast.IfExp, ast.Lambda, ast.NamedExpr)) else text

    def add(at, where, text):
        was, broken = code[slice(*where)].decode(), code[:where[0]] + text.encode() + code[where[1]:]
        if at.lineno in wanted and was != text:
            ast.parse(broken)
            out[(*where, text)] = {"line": at.lineno, "was": was, "text": text, "code": broken.decode()}

    flip = {ast.Gt: (">", ">="), ast.GtE: (">=", ">"), ast.Lt: ("<", "<="), ast.LtE: ("<=", "<"), ast.Eq: ("==", "!="), ast.NotEq: ("!=", "==")}
    for n in (n for n in ast.walk(tree) if id(n) not in skip):
        if isinstance(n, ast.BoolOp):
            joint = " and " if isinstance(n.op, ast.And) else " or "
            for gone in n.values:
                add(gone, span(n), f"({joint.join(src(v) for v in n.values if v is not gone)})")
        elif isinstance(n, ast.Compare):
            (start, end), sides = span(n), [n.left, *n.comparators]
            for left, op, right in zip(sides, n.ops, n.comparators):
                if type(op) in flip:
                    a, b = span(left)[1], span(right)[0]
                    add(right, (start, end), (code[start:a] + code[a:b].replace(*(t.encode() for t in flip[type(op)]), 1) + code[b:end]).decode())
        elif isinstance(n, ast.If):
            add(n.test, span(n.test), "True")
            add(n.test, span(n.test), "False")
        elif isinstance(n, ast.IfExp):
            add(n, span(n), f"({code[slice(*span(n.body))].decode()})")
            add(n, span(n), f"({code[slice(*span(n.orelse))].decode()})")
        elif isinstance(n, ast.UnaryOp) and isinstance(n.op, ast.Not):
            add(n, span(n), f"bool({src(n.operand)})")
        elif isinstance(n, ast.Constant) and type(n.value) in (int, float) and n.value >= 10:
            add(n, span(n), str(n.value * 10))
        elif isinstance(n, ast.Expr) and not isinstance(n.value, ast.Constant):
            add(n, span(n), "pass")
        elif isinstance(n, ast.Call):
            parts = sorted([*n.args, *n.keywords], key=span)
            for k, after in zip(parts, [*parts[1:], None]):
                if isinstance(k, ast.keyword) and k.arg:
                    start, end = span(k)
                    if k is not parts[0]:  # 前のカンマごと消す
                        start = re.search(rb",(?:\s|\\\n|#[^\n]*\n)*$", code[:start]).start()
                    else:  # 先頭は後ろのカンマごと、次の引数か閉じ括弧の前まで消す
                        end = span(after)[0] if after else span(n)[1] - 1
                    add(k, (start, end), "")
        elif isinstance(n, ast.ExceptHandler) and n.type:
            add(n.type, span(n.type), "ZeroDivisionError")
    return list(out.values())


def sabotages(path, wanted, mark):
    """指定の行の壊し方。name は注記で名指しする字で、同じ行に同じ字の壊し方が並べば番号を付ける。"""
    try:
        found = python_sabotages(path, wanted) if path == INBOX else json.loads(
            output("node", str(Path(__file__).with_name("sabotage.mjs")), path, ",".join(map(str, wanted))))
    except (SyntaxError, ValueError) as error:
        stop(f"{path} の壊し方を作れない: {error}")
    seen = Counter()
    for one in found:
        was, text = (" ".join(re.sub(rf"\n\s*{mark}[^\n]*", "\n", one[key]).split()) or "(消す)" for key in ("was", "text"))
        seen[one["line"], was, text] += 1
        count = seen[one["line"], was, text]
        one.update(path=path, mark=mark, name=f"{was} → {text}" + (f" ({count})" if count > 1 else ""))
    return found


def notes(path, mark):
    """注記の一覧。at は注記が付いたコードの行 (下に続くコメントと空行を飛ばした最初の行)。"""
    rows = Path(path).read_text("utf-8").split("\n")
    for number, row in enumerate(rows, 1):
        if m := re.match(rf"\s*{mark}\s*equivalent:(.*)", row):
            at = next((i for i, below in enumerate(rows[number:], number + 1) if below.strip() and not below.lstrip().startswith(mark)), 0)
            name, _, reason = m[1].partition(" because:")
            yield {"path": path, "note": number, "line": at, "name": " ".join(name.split()), "reason": reason.strip()}


def make_copy(to, target):
    for path in output("git", "ls-files", "-z").split("\0"):
        if Path(path).is_file():
            (to / path).parent.mkdir(parents=True, exist_ok=True)
            (to / path).write_bytes(Path(path).read_bytes())
    (to / "extension").mkdir(exist_ok=True)
    if target != "inbox":  # つなぐだけだと、試験が node_modules に書く控えが元に残る
        output("cp", "-Rc" if sys.platform == "darwin" else "-R", "extension/node_modules", str(to / "extension"))
    return to


def first_failure(target, copy, only, limit=None):
    """最初に落ちた所の (名前, 出力)。全部通れば None。"""
    env = dict(os.environ)
    if target == "screen":  # 手元で動いている herdr に触らせない
        env.update(RMP_HERDR_BIN=str(copy / "no-herdr"), HERDR_SOCKET_PATH=str(copy / "no.sock"), HERDR_ENV="", HERDR_PANE_ID="")
    for name, command in STEPS[target]:
        with tempfile.TemporaryFile("w+", encoding="utf-8", errors="replace") as log:
            child = subprocess.Popen([*command, *(["-g", only] if only and name == "画面" else [])], cwd=copy / "extension",
                                     env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
            try:
                child.wait(limit)
            except subprocess.TimeoutExpired:
                name = "時間切れ"
                os.killpg(child.pid, signal.SIGTERM)  # この試験が起動した物だけが入ったグループ
                try:
                    child.wait(10)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
            if child.wait() or name == "時間切れ":  # 止められた試験が 0 で終わっても、通ったとは数えない
                log.seek(0)
                return name, log.read()
    return None


def try_all(target, only, jobs):
    """壊し方ごとの first_failure。壊す前か、壊し終えて戻した後に試験が落ちるなら、結果を信じず検査の失敗にする。"""
    with tempfile.TemporaryDirectory(prefix="rmp-added-lines-") as root:
        copies = [make_copy(Path(root).resolve() / str(i), target) for i in range(min(COPIES[target], len(jobs)))]
        free, pool = Queue(), ThreadPoolExecutor(len(copies))

        def untouched(when):
            began = time.time()
            for fell in pool.map(lambda copy: first_failure(target, copy, only), copies):
                if fell:
                    stop(f"{when}試験が落ちる ({fell[0]}):\n{fell[1][-4000:]}")
            return time.time() - began

        def attempt(job):
            copy = free.get()
            original = (copy / job["path"]).read_bytes()
            (copy / job["path"]).write_bytes(job["code"].encode())
            fell = first_failure(target, copy, only, limit)
            (copy / job["path"]).write_bytes(original)
            free.put(copy)
            print(f"{'落ちた (' + fell[0] + ')' if fell else '落ちない'}\t{job['path']}:{job['line']}\t{job['name']}", flush=True)
            return fell

        limit = untouched("壊す前の") * 5  # CI で 3 回測ると、拡張は 13 個を壊して 1 つ 1.3〜6.0 秒 (元のまま 3.7〜6.3 秒)、受信箱は 10 個で 1.5〜90.0 秒 (同 73.4〜76.8 秒)。長くても元の 1.2 倍なので、4 倍の余裕がある
        for copy in copies:
            free.put(copy)
        results = list(pool.map(attempt, jobs))
        untouched("壊し終えて元に戻した")
        return results


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("target", choices=STEPS)
    parser.add_argument("--base", default="origin/main")
    parser.add_argument("-g", dest="only", help="screen で流す e2e の名前 (playwright の -g)")
    args = parser.parse_args()
    os.chdir(output("git", "rev-parse", "--show-toplevel").strip())
    began, added = time.time(), added_lines(args.base, args.target)
    unseen = sum(len(lines) for path, lines in added.items() if target_of(path) == "screen")
    if args.target == "extension" and unseen:
        print(f"画面の足した行が {unseen} 行。ここでは見ていない。手元でこれを打つ: "
              "python3 scripts/check-added-lines.py screen -g '<その行を見る e2e の名前>'")

    added, jobs, marks = {path: lines for path, lines in added.items() if target_of(path) == args.target}, [], []
    for path, lines in added.items():
        mark = "#" if path == INBOX else "//"
        written = list(notes(path, mark))
        wanted = lines | {note["line"] for note in written if note["note"] in lines}
        marks += [note for note in written if note["line"] in wanted]
        jobs += sabotages(path, wanted, mark)
    results = try_all(args.target, args.only, jobs) if jobs else []

    def key(one):
        return one["path"], one["line"], one["name"]

    alive, problems = {key(job): job for job, fell in zip(jobs, results) if not fell}, []
    for note in marks:
        if not note["reason"]:
            problems.append(f"注記に理由が無い: {note['path']}:{note['note']}  {note['name']}")
        elif key(note) not in alive:
            problems.append(f"注記が、落ちない壊し方のどれにも当たらない: {note['path']}:{note['note']}  {note['name']}")
    for job in (alive[k] for k in alive.keys() - {key(note) for note in marks}):
        problems.append(f"落ちない: {job['path']}:{job['line']}\n  元の字:   {job['was']}\n  壊した後: {job['text'] or '(消す)'}\n"
                        f"  この行を見る試験を足す。動きが同じなら理由を書く:\n  {job['mark']} equivalent: {job['name']} because: ")
    print("", *problems, sep="\n")
    fell = Counter(result[0] for result in results if result)
    print(f"{args.target}: 足した行 {sum(map(len, added.values()))}、試した壊し方 {len(jobs)}、落ちた {sum(fell.values())}"
          f" {dict(fell)}、落ちない {len(alive)}、注記 {len(marks)}、直す所 {len(problems)}、{time.time() - began:.0f} 秒")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
