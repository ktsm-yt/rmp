#!/usr/bin/env python3
"""Red Marker Page の注釈を受け取るローカル受信箱。

  rmp-inbox.py serve                 # resident (launchd): store each send under ~/.rmp-inbox/new, notify
  rmp-inbox.py read                  # untargeted sends + sends whose target session is surely gone
  rmp-inbox.py read --session <sid>  # the same + sends for this Claude session
  rmp-inbox.py read --ticket <T>     # exactly one send
  rmp-inbox.py read --all            # everything unread (rescue)
  rmp-inbox.py read --draft <tabId>  # tab's unsent draft, without changing it
  rmp-inbox.py point <T> <n>[,<n>...] [note]  # frame parts n of send T's parts list on the user's page
  rmp-inbox.py answer <T> <n> [text]  # Claude's answer beside mark n of send T (text from stdin when not given)
  rmp-inbox.py hook-session          # Claude Code SessionStart hook: register this session
  rmp-inbox.py hook-prompt           # Claude Code UserPromptSubmit hook: register + tell of unread sends

A send may name its target Claude session in the X-RMP-To header (session UUID, the same
value as CLAUDE_CODE_SESSION_ID). Targeted sends land in new/<sid>/, untargeted ones in new/.
Reading moves the file to read/ (flat), so a send is read once. When it cannot be told whether
a target session is alive (ps or ~/.claude/sessions broken), plain read leaves targeted sends alone.

HTTP (127.0.0.1 only, extension origin only):
  POST /done      body: annotation array -> 200 {ticket, where}
  POST /draft     body: {tabId, url, title, annotations} -> 200 {tabId}
  POST /status    body: {"ticket": T}    -> 200 {ticket, status: new|read|missing}
  POST /deliver   body: {sid, ticket}    -> 200 {ok, via: "herdr"} after typing `/rmp T` + Enter into the
                  herdr pane of sid's Claude (without rmv); 409 "<word>: why" when a check fails (check_pane),
                  404 when T is not unread in new/<sid>/. Each ticket is typed at most once.
  POST /point     body: {"ticket": T}    -> 200 {ticket, point: {seq, numbers, note} | null}, the latest
                  `point` for T. The extension polls this after a send and frames those parts on the page.
                  Handing a point out is recorded in points/<T>.served, so `point` can say whether a page took it.
  POST /threads   body: {url}            -> 200 {threads: [{ticket, title, sid, marks: [{n, kind, comment, selector,
                  pageRect, waiting, messages: [{from, at, text}]}]}]}, the open marks of every conversation on that
                  page (url without #). Handing Claude's answers out is recorded in threads/<T>.served (as /point).
  POST /threads/close body: {ticket, n, url} -> 200 {ok}; 404 when that page has no such open mark. The last one
                  closed removes the conversation.
  POST /reply     body: {ticket, n, text, url, replyId} -> 200 {ticket: T2, sid, where}: a new send of kind "reply"
                  for the conversation's own target (new/<sid>/), delivered like any send. The same replyId gives
                  the same T2 again.
  GET  /sessions?url=<tab url>[&last=<sid>] -> live Claude sessions + a guess at the target

The first annotation of a send may carry `parts` (the page's headings, links, buttons and fields, numbered
from 1 in document order: [{n, kind, text}]) and `partsTotal` (how many there were before the extension's
cap). read prints them under the send, so Claude can answer "where is X?" with a number and `point` it.

A send whose marks carry `pageRect` (the mark's place on the page; the extension adds it outside PDFs) gets a
conversation, threads/<T>.json: the page keeps the sent marks, Claude answers each with `answer`, and the user's
replies come back as sends of kind "reply". Conversations untouched for 30 days are dropped.
Every read-modify-write of a conversation holds threads/.lock (flock: `answer` runs in another process).

Hooks read the hook JSON on stdin (session_id, cwd) and keep a registry
~/.rmp-inbox/sessions/<sid>.json. GET /sessions lists a registered session with delivery "next"
(its next prompt mentions the send), any other with "manual" (the user pastes /rmp <ticket>).
A headless `claude -p` is not listed: it has no input box to deliver to. Neither is a session Orca itself
runs (its Bots and dispatched workers).
When rmv (127.0.0.1:4310) is running, GET /sessions lays its own GET /sessions over that list:
label (herdr pane name), head (first 40 chars of the latest reply) and deliverable
(rmv can reach its terminal). rmv only adds to sessions already listed here, never adds a session,
and is given 0.6 s: when it is stopped or slow the list is the same as without it (deliverable false).
Without rmv's label, a session whose Claude runs in a herdr pane gets that pane's name, and "direct"
says the inbox can try typing into the pane itself (POST /deliver), so the extension offers "now".
hook-prompt only mentions unread sends in new/<sid>/ ("あなた宛ての赤ペン N 件: /rmp <ticket>", plus a
note not to read them until the user types /rmp) and never marks them read. A hook exits 0 and prints nothing else once Python runs it. That alone does
not keep a prompt unblocked: `python3 <missing file>` exits 2, which blocks a UserPromptSubmit
prompt, so install.sh prints the wiring as `[ -f <this file> ] && /usr/bin/python3 <this file> ... || true`.

Only the Red Marker Page extension origins may talk to it: any web page can reach 127.0.0.1, and what
lands here is read into Claude's context, so a page must not be able to forge annotations.

Environment (tests): RMP_INBOX_PORT, RMP_INBOX_ROOT, RMP_CLAUDE_SESSIONS, RMP_INBOX_NO_NOTIFY=1,
RMP_RMV_URL (rmv's base URL, default http://127.0.0.1:4310), RMP_HERDR_BIN (herdr, default
/opt/homebrew/bin/herdr), RMP_INBOX_ORIGINS (comma-separated
extension origins, overriding the two built-in extension IDs).
Keep this file runnable by the macOS system python3 (3.9).
"""
import base64
import binascii
import calendar
import fcntl
import json
import os
import re
import subprocess
import sys
import threading
import time
import urllib.request
import socketserver
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

PORT = int(os.environ.get("RMP_INBOX_PORT") or 8766)
MAX_BODY = 30 * 1024 * 1024  # pen screenshots ride along as JPEG data URLs
DEFAULT_ORIGINS = (
    "chrome-extension://kgdkanfbaiakfcncpfdllehhenoplheg",
    # Firefox picks a random UUID per profile; pin this one in about:config extensions.webextensions.uuids.
    "moz-extension://e9f3dda0-0bd4-4cb6-b23c-243a430e4c3c",
)
ALLOWED_ORIGINS = frozenset(
    origin.strip() for origin in os.environ.get("RMP_INBOX_ORIGINS", ",".join(DEFAULT_ORIGINS)).split(",") if origin.strip()
)
ROOT = Path(os.environ.get("RMP_INBOX_ROOT") or Path.home() / ".rmp-inbox")
NEW, READ, IMAGES, DRAFTS = ROOT / "new", ROOT / "read", ROOT / "images", ROOT / "drafts"
POINTS = ROOT / "points"  # <ticket>.json: the latest `point` for that send
THREADS = ROOT / "threads"  # <ticket>.json: one send's marks and the conversation on each
MAX_PARTS = 1000  # the extension caps its list lower (overlay/point.ts); this only bounds what is stored
REGISTRY = ROOT / "sessions"  # <sid>.json written by the hooks
CLAUDE_SESSIONS = Path(os.environ.get("RMP_CLAUDE_SESSIONS") or Path.home() / ".claude" / "sessions")
RMV_PORT = 4310
RMV_URL = (os.environ.get("RMP_RMV_URL") or f"http://127.0.0.1:{RMV_PORT}").rstrip("/")
# The extension gives the whole GET /sessions 0.8 s. rmv's first answer after 5 s idle (its cache
# cold, no viewer open) measured 0.24 s; later ones 0.01 s. 0.6 s leaves room for a busy Mac.
RMV_TIMEOUT = 0.6

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
TICKET_RE = re.compile(r"^\d{8}-\d{6}-\d{6}$")
SID_PATH_RE = re.compile(
    r"^/private/tmp/claude-\d+/[^/]+/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(/|$)"
)
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}


def notify(message):
    if os.environ.get("RMP_INBOX_NO_NOTIFY") == "1":
        return
    message = message.replace("\\", "\\\\").replace('"', '\\"')
    script = f'display notification "{message}" with title "Red Marker Page" sound name "Glass"'
    subprocess.run(["osascript", "-e", script], check=False)


# ---------- Claude sessions (~/.claude/sessions/<pid>.json) ----------


def _process_table():
    """pid -> (ppid, start time in the C locale and UTC, the format of procStart)."""
    try:
        out = subprocess.run(
            ["/bin/ps", "-axo", "pid=,ppid=,lstart="],
            capture_output=True,
            text=True,
            check=False,
            env={**os.environ, "LC_ALL": "C", "TZ": "UTC"},
        ).stdout
    except OSError:
        return {}
    table = {}
    for line in out.splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3 and parts[0].isdigit() and parts[1].isdigit():
            table[int(parts[0])] = (int(parts[1]), " ".join(parts[2].split()))
    return table


LSTART_RE = re.compile(r"^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d\d:\d\d:\d\d \d{4}$")


def _lstart(text):
    """procStart / ps lstart (C locale, UTC) as epoch seconds, or None for any other format."""
    if not LSTART_RE.match(text):
        return None
    try:
        return calendar.timegm(time.strptime(text, "%a %b %d %H:%M:%S %Y"))
    except (ValueError, OverflowError):
        return None


def _session_files():
    """[(path, data)] for every <pid>.json; data is None when the file does not parse.
    Raises OSError when the folder cannot be listed."""
    out = []
    for f in CLAUDE_SESSIONS.iterdir():
        if not re.fullmatch(r"\d+\.json", f.name):
            continue
        try:
            out.append((f, json.loads(f.read_text())))
        except (OSError, ValueError):
            out.append((f, None))
    return out


def _file_state(f, data, procs):
    """(sid, pid, state) for one session file. state:
      live    kind "interactive", the pid is alive and is the process that wrote the file
      dead    the pid is not running
      reused  procStart is in the known format (ps lstart) and the running pid started later
      unknown the pid is alive but the file cannot be read as above (kind renamed, procStart
              reformatted, sessionId missing; the format is not public)
    """
    data = data if isinstance(data, dict) else {}
    try:
        pid = int(data.get("pid") or f.stem)
    except (ValueError, TypeError):
        pid = int(f.stem)
    sid = str(data.get("sessionId") or "").lower()
    sid = sid if UUID_RE.match(sid) else ""
    if pid not in procs:
        return sid, pid, "dead"
    started = " ".join(str(data.get("procStart") or "").split())
    running = procs[pid][1]
    if started and started != running:
        was, now = _lstart(started), _lstart(running)
        # A reused pid always belongs to a process that started after the file was written.
        if was is not None and now is not None and now > was:
            return sid, pid, "reused"
        return sid, pid, "unknown"
    if data.get("kind") == "interactive" and sid:
        return sid, pid, "live"
    return sid, pid, "unknown"


def _live_from(files, procs):
    """{sid: session} for the interactive sessions among files whose process wrote the file."""
    sessions = {}
    for f, data in files:
        sid, pid, state = _file_state(f, data, procs)
        if state != "live":
            continue
        sessions[sid] = {
            "sid": sid,
            "pid": pid,
            "cwd": data.get("cwd") or "",
            "name": data.get("name") or "",
            "status": data.get("status") or "",
            "updatedAt": data.get("updatedAt") or data.get("startedAt") or 0,
        }
    return sessions


def live_sessions(procs=None):
    """Interactive Claude sessions whose process is still the one that wrote the file."""
    procs = _process_table() if procs is None else procs
    try:
        files = _session_files()
    except OSError:
        return {}
    return _live_from(files, procs)


def ended_targets(sids, me=""):
    """(ended, unsure): which of sids clearly ended, and which could not be checked.

    Fails closed. A send meant for another session must not be read here just because this
    check broke, so every sid is unsure unless all of these hold:
      - ps worked (the table lists this very process),
      - the sessions folder could be listed and every <pid>.json in it parsed,
      - at least one session passed the pid + procStart test. read runs inside a live Claude
        session, so a working check always finds one; finding none means ps or the file format
        changed (procStart reformatted, kind renamed), not that everyone exited,
      - the reader's own session (--session / CLAUDE_CODE_SESSION_ID), if known, is among them.
    Then, one sid at a time (another Claude version may be running next to this one and write
    its files differently, so one readable file says nothing about the others):
      - a sid that some file names counts as ended only when every such file points at a dead
        pid or at a pid reused by a later process. A live pid with an unknown kind or procStart
        format makes the sid unsure, never ended,
      - a sid that no file names counts as ended (Claude deletes <pid>.json on exit) unless some
        file with a live pid has no readable sessionId: that file may be the target's.
    The hooks' registry is laid over this with the same rule GET /sessions lists by
    (session_view), so a sid the list offers is never ended here: a listed sid is live (a running
    headless `claude -p` is not listed, yet its (b) file keeps it from counting as ended), and a sid
    whose registered process is still running is unsure unless that process has clearly moved on
    to another sid (its (b) file and its latest hook both name the other one).
    """
    sids = set(sids)
    procs = _process_table()
    if os.getpid() not in procs:
        return set(), sids
    try:
        files = _session_files()
    except OSError:
        return set(), sids
    if any(data is None for _, data in files):
        return set(), sids  # unreadable or half-written: it may be the target's file
    states = [_file_state(f, data, procs) for f, data in files]
    listed, held = session_view(procs, files)
    live = {sid for sid, _, state in states if state == "live"} | set(listed)
    me = me or str(os.environ.get("CLAUDE_CODE_SESSION_ID") or "").strip().lower()
    if not live or (UUID_RE.match(me) and me not in live):
        return set(), sids
    opaque = any(not sid and state not in ("dead", "reused") for sid, _, state in states)
    ended, unsure = set(), set()
    for target in sids:
        named = [state for sid, _, state in states if sid == target]
        if target in listed or "live" in named:
            continue  # alive: GET /sessions offers it, or its (b) file vouches for it
        if target in held:
            unsure.add(target)
        elif named:
            if all(state in ("dead", "reused") for state in named):
                ended.add(target)
            else:
                unsure.add(target)
        elif opaque:
            unsure.add(target)
        else:
            ended.add(target)
    return ended, unsure


# ---------- The hooks' registry (~/.rmp-inbox/sessions/<sid>.json) ----------


def registry_entries():
    """[entry] for every well-formed registry file; anything unreadable is skipped."""
    out = []
    try:
        files = list(REGISTRY.glob("*.json"))
    except OSError:
        return out
    for f in files:
        try:
            data = json.loads(f.read_text())
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict) or data.get("sid") != f.stem or not UUID_RE.match(f.stem):
            continue
        pid = data.get("pid")
        out.append(
            {
                "sid": f.stem,
                "cwd": data.get("cwd") if isinstance(data.get("cwd"), str) else "",
                "pid": pid if isinstance(pid, int) and pid > 1 else None,
                "procStart": str(data.get("procStart") or ""),
                "updatedAt": data.get("updatedAt") if isinstance(data.get("updatedAt"), int) else 0,
            }
        )
    return out


def _entry_alive(entry, procs):
    """The registered pid is still the process that ran the hook (the hook wrote ps's own lstart)."""
    pid = entry["pid"]
    return pid is not None and pid in procs and bool(entry["procStart"]) and procs[pid][1] == entry["procStart"]


HEADLESS_ENTRYPOINTS = ("sdk-cli", "orca")


def session_view(procs, files=None):
    """(listed, held): the one liveness rule shared by GET /sessions and read's ended check.

    listed: live sessions, ~/.claude/sessions (b) with the registry (a) laid over it,
    - a sid the registry knows gets delivery "next" (the hooks are wired for it) unless the entry's
      process has ended, others "manual",
    - a registered pid that is alive (pid + the ps start time the hook wrote) is listed even when
      its (b) file cannot vouch for it (procStart reformatted, sessionId missing), but only while
      that file exists and says kind "interactive",
    - a headless `claude -p` (its file says entrypoint "sdk-cli"; foyer's `claude -p --resume` too) is
      never listed, from the file or from the registry: its file says kind "interactive" as well, but
      it has no input box, and RMP joins the browser to Claude windows. read still counts it as alive
      while it runs (ended_targets): a send to it stays unread until the process exits,
    - so is a session Orca itself runs (entrypoint "orca": its Bots and dispatched workers, driven through
      the SDK). A claude the user types into in an Orca terminal says "cli" and stays listed,
    - when one Claude process shows up under two sids, the sid its hook reported last wins: the
      hooks run on every SessionStart (/clear, /resume) and prompt, so they follow the conversation.
    Each item carries "cwds" (the (b) cwd and the hook's cwd) for the cwd guess.

    held: sids not listed whose registered process is still running, except a sid whose process
    has clearly moved on (the sid listed for that pid is both its latest hook's and its (b) file's).
    read must not count these as ended: a send to them may still be wanted there.
    """
    if files is None:
        try:
            files = _session_files()
        except OSError:
            files = []
    from_files = _live_from(files, procs)
    # ponytail: entrypoint is not a public format; if Claude renames it, headless sessions show up again
    # (as before this check). For sdk-cli, then fall back to HEADLESS_RE on the plain ps command line, as claude_panes does.
    headless = {int(f.stem) for f, data in files if isinstance(data, dict) and data.get("entrypoint") in HEADLESS_ENTRYPOINTS}
    sessions = {sid: {**s, "cwds": [s["cwd"]] if s["cwd"] else [], "delivery": "manual"}
                for sid, s in from_files.items() if s["pid"] not in headless}
    entries = registry_entries()
    by_sid = {}
    for e in entries:
        if e["updatedAt"] >= by_sid.get(e["sid"], {"updatedAt": -1})["updatedAt"]:
            by_sid[e["sid"]] = e
    alive = [e for e in by_sid.values() if _entry_alive(e, procs)]
    latest_by_pid = {}
    for e in alive:
        if e["updatedAt"] >= latest_by_pid.get(e["pid"], {"updatedAt": -1})["updatedAt"]:
            latest_by_pid[e["pid"]] = e
    interactive = {int(f.stem) for f, data in files if isinstance(data, dict) and data.get("kind") == "interactive"} - headless
    sid_by_pid = {s["pid"]: sid for sid, s in sessions.items()}
    for pid, e in latest_by_pid.items():
        old = sid_by_pid.get(pid)
        if old == e["sid"] or e["sid"] in sessions or (not old and pid not in interactive):
            continue
        base = sessions.pop(old) if old else {"pid": pid, "name": "", "status": "", "updatedAt": 0, "cwd": "", "cwds": []}
        sessions[e["sid"]] = {**base, "sid": e["sid"], "cwd": base["cwd"] or e["cwd"]}
    for sid, s in sessions.items():
        e = by_sid.get(sid)
        if not e:
            continue
        # An entry whose registered process has ended was left by an earlier process (the session was
        # resumed in a new one): wired hooks would have rewritten it at that SessionStart, so nothing
        # says the next prompt will bring the notice. A pid not known yet (SessionStart ran before
        # the (b) file was written) still counts: the hooks did run for this session.
        if e["pid"] is None or _entry_alive(e, procs):
            s["delivery"] = "next"
        if e["cwd"] and e["cwd"] not in s["cwds"]:
            s["cwds"].append(e["cwd"])
        s["updatedAt"] = max(s["updatedAt"] or 0, e["updatedAt"])
    held = set()
    for e in alive:
        if e["sid"] in sessions:
            continue
        winner = latest_by_pid[e["pid"]]["sid"]
        moved_on = winner in sessions and from_files.get(winner, {}).get("pid") == e["pid"]
        if not moved_on:
            held.add(e["sid"])
    return sessions, held


def listed_sessions(procs):
    """Live sessions for GET /sessions (see session_view)."""
    return session_view(procs)[0]


def session_label(sid):
    info = live_sessions().get(sid)
    if info and info["name"]:
        return info["name"]
    return sid[:8]


# ---------- Guessing the target from the tab URL ----------

_LISTEN_MEMO = {}  # port -> (time, [pid, ...])
_MEMO_LOCK = threading.Lock()


def listener_pids(port):
    now = time.monotonic()
    with _MEMO_LOCK:
        hit = _LISTEN_MEMO.get(port)
        if hit and now - hit[0] < 10:
            return hit[1]
    try:
        out = subprocess.run(
            ["/usr/sbin/lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-t"],
            capture_output=True,
            text=True,
            check=False,
        ).stdout
    except OSError:
        out = ""
    pids = sorted({int(p) for p in out.split() if p.isdigit()})  # IPv4 and IPv6 give the same pid
    with _MEMO_LOCK:
        _LISTEN_MEMO[port] = (now, pids)
    return pids


def process_cwd(pid):
    try:
        out = subprocess.run(
            ["/usr/sbin/lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"],
            capture_output=True,
            text=True,
            check=False,
        ).stdout
    except OSError:
        return ""
    for line in out.splitlines():
        if line.startswith("n"):
            return line[1:]
    return ""


def realpath(p):
    try:
        return os.path.realpath(p)
    except (OSError, ValueError):
        return p


def url_target(url):
    """('file', path) / ('port', n) / ('external', None) / (None, None) for a tab URL."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return None, None
    if parts.scheme == "file":
        return "file", unquote(parts.path)
    if parts.scheme not in ("http", "https"):
        return None, None
    host = (parts.hostname or "").lower()
    try:
        port = parts.port or (443 if parts.scheme == "https" else 80)
    except ValueError:
        return None, None
    if host in LOCAL_HOSTS:
        if port == RMV_PORT and parts.path == "/file":
            p = (parse_qs(parts.query).get("p") or [""])[0]
            return ("file", p) if p.startswith("/") else (None, None)
        return "port", port
    return "external", None


def cwd_matches(path, sessions, reason):
    """Sessions whose cwd contains path, as (cwd length, sid, reason); '/' is never a match."""
    path = realpath(path)
    found = []
    for s in sessions.values():
        best = 0
        for raw in s.get("cwds") or [s["cwd"]]:
            cwd = realpath(raw) if raw else ""
            if not cwd or cwd == "/":
                continue
            if path == cwd or path.startswith(cwd.rstrip("/") + "/"):
                best = max(best, len(cwd))
        if best:
            found.append((best, s["sid"], reason))
    return found


def guess(url, sessions, procs):
    """Exact matches ([(sid, kind, reason)]) and cwd prefix matches ([(len, sid, reason)])."""
    exact, prefix = [], []
    kind, value = url_target(url)
    if kind == "file":
        m = SID_PATH_RE.match(realpath(value))
        if m and m.group(1) in sessions:
            exact.append((m.group(1), "sid-path", "このページは Claude セッションの作業フォルダにある"))
        prefix += cwd_matches(value, sessions, "このページのフォルダ")
    elif kind == "port":
        by_pid = {s["pid"]: s["sid"] for s in sessions.values()}
        for pid in listener_pids(value):
            cur, hit = pid, None
            for _ in range(10):
                if cur in by_pid:
                    hit = by_pid[cur]
                    break
                nxt = procs.get(cur, (0, ""))[0]
                if nxt <= 1:
                    break
                cur = nxt
            if hit:
                exact.append((hit, "pid", f"このポート ({value}) を開いた Claude"))
                continue
            cwd = process_cwd(pid)
            if cwd and cwd != "/":
                prefix += cwd_matches(cwd, sessions, f"このポート ({value}) を開いたプロセスのフォルダ")
    # External URLs carry nothing to match on; the list stays newest first.
    seen, uniq = set(), []
    for item in exact:
        if item[0] not in seen:
            seen.add(item[0])
            uniq.append(item)
    return uniq, prefix


# ---------- rmv's session list (rmv v0.18.0+) ----------

_NO_PROXY = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def rmv_sessions():
    """{sid: {label, head, deliverable}} from rmv's GET /sessions; {} when rmv is stopped, slow,
    too old to have the route, or answers anything unexpected. deliverable needs rmv's own
    x-rmv-live: ok (rmv v0.18 以前は x-rmx-live): with "unknown" rmv could not check its terminals and live is a guess."""
    try:
        with _NO_PROXY.open(f"{RMV_URL}/sessions", timeout=RMV_TIMEOUT) as r:
            checked = (r.headers.get("x-rmv-live") or r.headers.get("x-rmx-live")) == "ok"  # x-rmx-live は rmv v0.18 以前
            data = json.loads(r.read(2_000_000))
    except Exception:  # noqa: BLE001 - any failure means "no overlay"
        return {}
    out = {}
    for e in data if isinstance(data, list) else []:
        sid = e.get("sid") if isinstance(e, dict) else None
        if not isinstance(sid, str) or not UUID_RE.match(sid.lower()) or sid.lower() in out:
            continue
        label, head = e.get("label"), e.get("head")
        out[sid.lower()] = {
            "label": label[:200] if isinstance(label, str) else "",
            "head": head[:200] if isinstance(head, str) else "",
            "deliverable": checked and e.get("live") is True and e.get("deliverable") is True,
        }
    return out


def rmv_sessions_within(seconds):
    """Start rmv_sessions() beside the caller's own work. The returned function waits for it until
    `seconds` after the start and gives {} if it is not back by then."""
    box = []
    deadline = time.monotonic() + seconds
    t = threading.Thread(target=lambda: box.append(rmv_sessions()), daemon=True)
    t.start()

    def result():
        t.join(max(0.0, deadline - time.monotonic()))
        return box[0] if box else {}

    return result


# ---------- herdr panes (direct delivery without rmv) ----------
# The checks below are copied from rmv's server.ts (extCheck / checkHerdrPane / inputDraft / draftOnScreen /
# dropDim), made stricter where rmv lets a send through: anything that cannot be read stops the send.
# A change in herdr's CLI or Claude Code's input box needs fixing here and in rmv; until then it only
# turns "now" into "manual", never into a send to the wrong place.

HERDR_BIN = os.environ.get("RMP_HERDR_BIN") or "/opt/homebrew/bin/herdr"  # launchd's PATH has no /opt/homebrew/bin
HERDR_PANE_RE = re.compile(r"^[A-Za-z0-9][\w:.-]*$")  # a leading "-" would turn into a flag
HERDR_TIMEOUT = 1.5
HERDR_LIST_TIMEOUT = 0.4  # GET /sessions: the extension waits 0.8 s for the whole list
DELIVERED = ROOT / "delivered"  # delivered/<ticket>: claimed before typing, so a ticket is typed once
DELIVER_BUDGET = 5.0  # the extension waits 10 s; the checks must be over before that, typing included
_DELIVER_LOCK = threading.Lock()  # ponytail: one delivery at a time; per-pane locks if that ever queues up


def _env_value(command, key):
    m = re.search(rf"(?:^|\s){key}=(\S+)", command)
    return m.group(1) if m else None


def _proc_commands(pids):
    """{pid: `ps -E` line (command + environment)} for the pids still running; None when ps fails."""
    if not pids:
        return {}
    try:
        # errors="replace": another process's environment may hold bytes that are not UTF-8
        out = subprocess.run(["/bin/ps", "-Eww", "-o", "pid=,command=", "-p", ",".join(str(p) for p in pids)],
                             capture_output=True, text=True, errors="replace", check=False, timeout=HERDR_TIMEOUT).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    found = {}
    for line in out.splitlines():
        m = re.match(r"^\s*(\d+)\s+(.*)$", line)
        if m:
            found[int(m.group(1))] = m.group(2)
    return found


# rmv's claudeProcs: Claude processes are told apart by their command line. A headless `claude -p` started from a
# pane's Claude (Bash tool, workflows) inherits the pane's environment and writes a <pid>.json that also says
# "interactive", but it has no input box in that pane. GET /sessions leaves these out by the file's entrypoint
# (session_view); this command-line check is what keeps them from being typed into.
HEADLESS_RE = re.compile(r"daemon|bg-pty-host|bg-spare|(?:^|\s)(?:-p|--print)(?:\s|$)")


def claude_panes():
    """{pid: (pane, socket) or None} for every interactive Claude process (the command is claude, not headless);
    None when ps fails. The command line comes from plain ps: in `ps -E` it runs into the environment."""
    try:
        out = subprocess.run(["/bin/ps", "-axo", "pid=,command="], capture_output=True, text=True, errors="replace",
                             check=False, timeout=HERDR_TIMEOUT).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    pids, seen = [], set()
    for line in out.splitlines():
        m = re.match(r"^\s*(\d+)\s+(\S+)(.*)$", line)
        if not m:
            continue
        seen.add(int(m.group(1)))
        if os.path.basename(m.group(2)) == "claude" and not HEADLESS_RE.search(m.group(3)):
            pids.append(int(m.group(1)))
    commands = _proc_commands(pids)
    if commands is None or os.getpid() not in seen:  # ps that does not list this process did not work
        return None
    return {pid: herdr_place(commands[pid]) for pid in pids if pid in commands}


def herdr_place(command):
    """(pane, socket) of a Claude started inside herdr, or None. Both must be well-formed: the socket
    picks the herdr session (named sessions number their panes from w1:p1 again)."""
    if not command or _env_value(command, "HERDR_ENV") != "1":
        return None
    pane, sock = _env_value(command, "HERDR_PANE_ID"), _env_value(command, "HERDR_SOCKET_PATH")
    if not pane or not HERDR_PANE_RE.match(pane) or not sock or not sock.startswith("/"):
        return None
    return pane, sock


def herdr(args, sock, timeout=HERDR_TIMEOUT):
    """(exit code, stdout) of one herdr command aimed at sock, or None when it cannot run."""
    try:
        r = subprocess.run([HERDR_BIN, *args], capture_output=True, text=True, errors="replace", check=False,
                           timeout=timeout, env={**os.environ, "HERDR_SOCKET_PATH": sock})
    except (OSError, subprocess.SubprocessError):
        return None
    return r.returncode, r.stdout


def listed_pane(pid, deadline):
    """Read one listed Claude's pane within the deadline shared by all sessions."""
    def ps(*flags):
        # equivalent: time.monotonic() >= deadline → False because: past the deadline communicate() gets a negative timeout and raises at once, so the answer is still "".
        # equivalent: time.monotonic() >= deadline → time.monotonic() > deadline because: only the very instant of the deadline differs, and ps cannot answer with no time left.
        if time.monotonic() >= deadline:
            return ""
        with subprocess.Popen(["/bin/ps", *flags, "-o", "command=", "-p", str(pid)],
                              # equivalent: , stderr=subprocess.DEVNULL → (消す) because: the answer is read from stdout only; this just keeps ps out of the server's log.
                              # equivalent: , text=True → (消す) because: errors= already turns on text mode.
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, errors="replace") as proc:
            try:
                out, _ = proc.communicate(timeout=deadline - time.monotonic())
            except subprocess.TimeoutExpired:
                proc.kill()
                return ""
            # equivalent: out.partition("\n")[0] if proc.returncode == 0 else "" → (out.partition("\n")[0]) because: ps prints nothing to stdout when it fails.
            return out.partition("\n")[0] if proc.returncode == 0 else ""

    try:
        # Only plain ps separates the command line from the environment for the headless check.
        m = re.match(r"\s*(\S+)(.*)", ps("-ww"))
        if m and os.path.basename(m.group(1)) == "claude" and not HEADLESS_RE.search(m.group(2)):
            return herdr_place(ps("-Eww"))
    except OSError:
        pass
    return None


def herdr_overlay(sessions):
    """{sid: {label, direct}} for listed sessions whose Claude runs in a herdr pane with Claude in it.
    direct is only "the inbox may try"; /deliver checks everything again right before typing.
    Run `herdr pane list` once per socket; failures leave the session out."""
    # On macOS, ps -p with two or more pids costs as much as scanning all processes.
    deadline = time.monotonic() + HERDR_TIMEOUT
    # Under CPU load, per-pid ps kept up at 15 sessions but slower at 20, so cap it at 10 for headroom.
    if len(sessions) > 10:
        claude = claude_panes() or {}
        places = {sid: claude.get(s.get("pid")) for sid, s in sessions.items()}
    else:
        pids = {sid: s["pid"] for sid, s in sessions.items() if s.get("pid")}
        with ThreadPoolExecutor() as pool:
            places = dict(zip(pids, pool.map(lambda pid: listed_pane(pid, deadline), pids.values())))
    panes = {}
    for sock in {p[1] for p in places.values() if p}:
        r = herdr(["pane", "list"], sock, HERDR_LIST_TIMEOUT)
        try:
            items = json.loads(r[1])["result"]["panes"] if r and r[0] == 0 else []
        except (ValueError, KeyError, TypeError):
            items = []
        for item in items if isinstance(items, list) else []:
            if isinstance(item, dict) and isinstance(item.get("pane_id"), str):
                panes[(item["pane_id"], sock)] = item
    out = {}
    for sid, place in places.items():
        item = panes.get(place) if place else None
        if item and item.get("agent") == "claude":
            label = item.get("label")
            out[sid] = {"label": label[:200] if isinstance(label, str) else "", "direct": True}
    return out


def drop_dim(line):
    """One `herdr pane read --format ansi` line without its faint (SGR 2) text and escape sequences.
    The 2 inside a colour (38;2;r;g;b) is not faint. Same as rmv's dropDim."""
    dim, out = False, []
    pattern = r"\x1b\[([0-9;:]*)m|\x1b\[[0-9;:?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|([^\x1b]+)"
    for m in re.finditer(pattern, line):
        if m.group(2) is not None:
            if not dim:
                out.append(m.group(2))
            continue
        if m.group(1) is None:
            continue
        ps = re.split(r"[;:]", m.group(1))
        i = 0
        while i < len(ps):
            p = ps[i]
            if p in ("", "0", "22"):
                dim = False
            elif p == "2":
                dim = True
            elif p in ("38", "48", "58"):
                nxt = ps[i + 1] if i + 1 < len(ps) else None
                i += 2 if nxt == "5" else 4 if nxt == "2" else 0
            i += 1
    return "".join(out)


def draft_on_screen(lines):
    """Claude Code's input box = between the last two rules (lines starting with ───), its first line
    starting with ❯ (older versions >). True = something typed / False = empty / None = no box found.
    ponytail: reads the screen's look; a new input box shape gives None (do not type). Same as rmv's draftOnScreen."""
    rules = [i for i, line in enumerate(lines) if re.match(r"^\s*─{3}", line)]
    if len(rules) < 2:
        return None
    box = lines[rules[-2] + 1:rules[-1]]
    if not box or not re.match(r"^\s*[❯>]", box[0]):
        return None
    return re.sub(r"\s", "", re.sub(r"^\s*[❯>]", "", "".join(box))) != ""


class Refuse(Exception):
    """409 whose text starts with the word the extension reads (the same words as rmv's /ext/deliver)."""


def check_pane(sid):
    """(pane, socket) to type /rmp into, after the same checks as rmv's extCheck. Raises Refuse otherwise:
      not live    no live interactive Claude runs sid, or it is not in a herdr pane with Claude in it
      stale       a Claude in that pane runs another conversation (/clear, /resume before the next prompt)
      permission  a permission / question dialog is open (the ticket's first digit would pick an option)
      draft       the input box holds half-typed text (it and /rmp would go out as one prompt)
      unverified  ps, a session file, herdr or the screen could not be read
    rmv also reads its own permission files; the inbox has none and relies on herdr's agent_status and
    the session file's status instead, and refuses when either cannot be read (rmv lets those through)."""
    procs = _process_table()
    if os.getpid() not in procs:
        raise Refuse("unverified: ps が失敗し、宛先の会話を確かめられない")
    try:
        files = _session_files()
    except OSError:
        raise Refuse("unverified: Claude のセッションの記録を読めない")
    if any(data is None for _, data in files):
        raise Refuse("unverified: 読めないセッションの記録がある (宛先のものかもしれない)")
    records = {}  # pid -> (data, sid, state) for the session files of running processes
    for f, data in files:
        file_sid, pid, state = _file_state(f, data, procs)
        if state not in ("dead", "reused"):
            records[pid] = (data, file_sid, state)
    target = [pid for pid, (_, file_sid, state) in records.items() if file_sid == sid and state == "live"]
    if len(target) != 1:
        raise Refuse("not live: 宛先の会話を動かしている Claude が見つからない")
    claude = claude_panes()
    if claude is None:
        raise Refuse("unverified: ps が失敗し、宛先の pane を確かめられない")
    if target[0] not in claude:
        raise Refuse("not live: 宛先の会話は入力欄のある Claude で動いていない (claude -p など)")
    place = claude[target[0]]
    if not place:
        raise Refuse("not live: 宛先の Claude は herdr の pane の中にいない")
    for pid, where in claude.items():
        if where != place:
            continue
        data, file_sid, state = records.get(pid, ({}, "", "missing"))
        if state != "live":
            raise Refuse(f"unverified: pane の Claude (pid {pid}) の記録を読めない")
        if file_sid != sid:
            raise Refuse("stale: この pane では別の会話が開かれている")
        if data.get("status") == "waiting":
            raise Refuse("permission pending: 宛先の Claude が許可か入力を待っている")
    pane, sock = place
    r = herdr(["pane", "get", pane], sock)
    if r is None:
        raise Refuse("unverified: herdr を呼べない")
    try:
        info = json.loads(r[1])["result"]["pane"] if r[0] == 0 else None
    except (ValueError, KeyError, TypeError):
        raise Refuse("unverified: herdr の pane の情報を読めない")
    if not isinstance(info, dict):
        raise Refuse(f"not live: herdr pane {pane} が無い")
    if info.get("agent") != "claude":
        raise Refuse(f"not live: herdr pane {pane} に Claude が居ない")  # a bare shell would run /rmp as a command
    status = info.get("agent_status")
    if not isinstance(status, str):
        raise Refuse("unverified: herdr pane の状態を読めない")
    if status == "blocked":
        raise Refuse("permission pending: 宛先の Claude が許可か入力を待っている")
    r = herdr(["pane", "read", pane, "--source", "visible", "--format", "ansi"], sock)
    draft = draft_on_screen([drop_dim(line) for line in r[1].split("\n")]) if r and r[0] == 0 else None
    if draft is None:
        raise Refuse("unverified: 宛先の入力欄を読めず、書きかけがあるか確かめられない")
    if draft:
        raise Refuse("draft: 宛先の入力欄に書きかけがある")
    return pane, sock


def deliver(sid, ticket):
    """(status, text) for POST /deliver: type `/rmp <ticket>` + Enter into sid's herdr pane.
    Only a ticket that sits unread in new/<sid>/ is typed, and each ticket at most once (delivered/<ticket>
    is created before typing and never removed, so a failed send is not retried either)."""
    started = time.monotonic()
    status, path = find_ticket(ticket)
    if status != "new" or path != NEW / sid / f"{ticket}.json":
        return 404, "unknown ticket: その会話宛ての未読の注釈ではない"
    with _DELIVER_LOCK:
        if (DELIVERED / ticket).exists():
            return 409, "already: この注釈はもう打ち込んだ"
        try:
            pane, sock = check_pane(sid)
        except Refuse as why:
            return 409, str(why)
        except Exception:  # noqa: BLE001 - a check that broke is a check that did not pass
            return 409, "unverified: 確かめの途中で失敗した"
        # The extension stops waiting after 10 s and falls back to "manual": typing after that sends the cue twice.
        if time.monotonic() - started > DELIVER_BUDGET:
            return 409, "unverified: 確かめに時間がかかりすぎた"
        DELIVERED.mkdir(parents=True, exist_ok=True)
        try:
            os.close(os.open(DELIVERED / ticket, os.O_CREAT | os.O_EXCL | os.O_WRONLY))
        except FileExistsError:
            return 409, "already: この注釈はもう打ち込んだ"
        # How rmv types into herdr (server.ts herdrSend): the text with send-text and Enter as a key with
        # send-keys, sent apart. No `--` before the text: herdr would type the `--` too, and text starting
        # with "-h" is not taken as a flag (measured by rmv 2026-10-13). Enter only after the text went in.
        r = herdr(["pane", "send-text", pane, f"/rmp {ticket}"], sock)
        if not r or r[0] != 0:
            return 502, "herdr send-text failed"
        r = herdr(["pane", "send-keys", pane, "enter"], sock)
        if not r or r[0] != 0:
            return 502, "herdr send-keys failed"
        return 200, None


def sessions_for(url, last=""):
    rmv = rmv_sessions_within(RMV_TIMEOUT)
    procs = _process_table()
    sessions = listed_sessions(procs)
    exact, prefix = guess(url, sessions, procs) if url else ([], [])
    match = {}
    for sid, kind, reason in exact:
        match.setdefault(sid, {"kind": kind, "reason": reason})
    best_prefix = {}
    for length, sid, reason in prefix:
        if sid not in match and length > best_prefix.get(sid, (0, ""))[0]:
            best_prefix[sid] = (length, reason)
    for sid, (length, reason) in best_prefix.items():
        match[sid] = {"kind": "cwd", "reason": reason, "length": length}
    # Default target: 1. a single exact match, 2. the previous target if alive,
    # 3. a single longest cwd match. Ties give no default (parallel work in one repo is the
    # case where a wrong guess hurts most).
    default, default_reason = None, None
    if len(exact) == 1:
        default, default_reason = exact[0][0], match[exact[0][0]]["reason"]
    elif not exact and last in sessions:
        default, default_reason = last, "前回の宛先"
    elif not exact and best_prefix:
        top = max(length for length, _ in best_prefix.values())
        tops = [sid for sid, (length, _) in best_prefix.items() if length == top]
        if len(tops) == 1:
            default, default_reason = tops[0], match[tops[0]]["reason"]

    def order(s):
        sid = s["sid"]
        rank = 0 if sid in match and match[sid]["kind"] != "cwd" else 1 if sid in match else 2
        if rank == 2 and sid == last:
            rank = 1.5
        return (rank, -match.get(sid, {}).get("length", 0), -(s["updatedAt"] or 0))

    try:
        panes = herdr_overlay(sessions)  # runs while rmv's answer is on its way
    except Exception:  # noqa: BLE001 - the list must come back even when the herdr lookup breaks
        panes = {}
    over = rmv()
    items = []
    for s in sorted(sessions.values(), key=order):
        item = {k: v for k, v in s.items() if k != "cwds"}
        extra = over.get(s["sid"], {})
        # rmv adds to a listed session only; an empty label / head leaves the name to the extension.
        for key in ("label", "head"):
            if extra.get(key):
                item[key] = extra[key]
        pane = panes.get(s["sid"], {})
        if pane.get("label") and "label" not in item:
            item["label"] = pane["label"]  # the herdr pane name, as rmv shows it
        item["deliverable"] = bool(extra.get("deliverable"))
        item["direct"] = bool(pane.get("direct"))  # the inbox itself may type into its herdr pane (POST /deliver)
        items.append({**item, "match": match.get(s["sid"]), "last": s["sid"] == last})
    return {"sessions": items, "default": default, "defaultReason": default_reason}


# ---------- Store / status ----------


_TICKET_LOCK = threading.Lock()  # POST /done runs on several threads (ThreadingHTTPServer)


def ticket_stem(ns):
    """YYYYMMDD-HHMMSS-NNNNNN from one clock reading (ns since the epoch, local time)."""
    return f"{time.strftime('%Y%m%d-%H%M%S', time.localtime(ns // 10**9))}-{ns // 1000 % 10**6:06d}"


def new_ticket():
    """A stem no stored send uses. Call it under _TICKET_LOCK and store the file before releasing it,
    or two threads can pick the same stem and the second rename replaces the first send."""
    while True:
        stem = ticket_stem(time.time_ns())
        if find_ticket(stem) == (None, None):
            return stem


def find_ticket(ticket):
    """('new', path) / ('read', path) / (None, None)."""
    if not TICKET_RE.match(ticket or ""):
        return None, None
    name = f"{ticket}.json"
    for path in [NEW / name, *NEW.glob(f"*/{name}")]:
        if path.is_file():
            return "new", path
    if (READ / name).is_file():
        return "read", READ / name
    return None, None


def store(annotations, sid, thread=None, replies=()):
    """(ticket, where). With thread, its conversation file is written first; with replies (the reply annotations
    of this send), each is added to its conversation next; the send file is placed last, so `read` never sees it
    before its conversations are written. When anything fails, the conversations are put back as they were and
    the new one removed, and OSError is raised with nothing stored.
    With thread or replies, the caller holds thread_lock() (taken before _TICKET_LOCK, never the other way)."""
    folder = NEW / sid if sid else NEW
    folder.mkdir(parents=True, exist_ok=True)
    tmp = folder / f".send-{os.getpid()}-{threading.get_ident()}.json"
    tmp.write_text(json.dumps(annotations, ensure_ascii=False))
    # The name is picked and taken in one step: only complete files ever carry a ticket name.
    try:
        with _TICKET_LOCK:
            ticket = new_ticket()
            before = {}  # conversation ticket -> its text before this send added to it
            try:
                if thread is not None:
                    save_thread(ticket, thread)
                for a in replies:
                    add_saved_reply(a, ticket, before)
                tmp.rename(folder / f"{ticket}.json")
            except OSError:
                for base, text in before.items():
                    try:
                        (THREADS / f"{base}.json").write_text(text)
                    except OSError:
                        print(f"rmp-inbox: send {ticket} failed and conversation {base} could not be put back", file=sys.stderr)
                if thread is not None:
                    drop_thread(ticket)
                raise
    except OSError:
        tmp.unlink(missing_ok=True)
        raise
    return ticket, f"new/{sid}" if sid else "new"


def add_saved_reply(a, ticket, before):
    """A reply saved on the page and sent with /done: added to mark displayNumber of conversation `thread`, unless
    that mark is closed or gone or the reply is already there (it stays in the send either way)."""
    base = a["thread"]
    data = load_thread(base)
    mark = next((m for m in data["marks"] if m.get("n") == a["displayNumber"] and not m.get("closed")), None) if data else None
    if mark is None or any(x.get("replyId") == a["replyId"] for m in data["marks"] for x in m.get("messages") or []):
        return
    before.setdefault(base, (THREADS / f"{base}.json").read_text())
    mark.setdefault("messages", []).append(
        {"from": "user", "at": int(time.time() * 1000), "text": a["comment"], "ticket": ticket, "replyId": a["replyId"]})
    save_thread(base, data)


def replies_fit_their_pages(replies):
    """False when a reply names a conversation of another page (the url is the sender's, set by the background)."""
    for a in replies:
        data = load_thread(a["thread"])
        if data is not None and data.get("url") != page_url(a.get("url", "")):
            return False
    return True


def valid_annotations(annotations):
    if not isinstance(annotations, list) or len(annotations) > 200:
        return False
    for annotation in annotations:
        if not isinstance(annotation, dict) or not isinstance(annotation.get("kind"), str):
            return False
        if not isinstance(annotation.get("displayNumber"), int) or isinstance(annotation["displayNumber"], bool):
            return False
        if annotation["kind"] == "reply" and not valid_reply(annotation):
            return False
        for key in ("comment", "text", "url", "title"):
            if key in annotation and not isinstance(annotation[key], str):
                return False
        element = annotation.get("element")
        if "element" in annotation:
            if not isinstance(element, dict) or any(key in element and not isinstance(element[key], str) for key in ("selector", "text")):
                return False
        image = annotation.get("image")
        if "image" in annotation:
            if not isinstance(image, str) or not image.startswith("data:image/jpeg;base64,"):
                return False
            try:
                base64.b64decode(image.split(",", 1)[1], validate=True)
            except (ValueError, binascii.Error):
                return False
        if "parts" in annotation and not valid_parts(annotation["parts"]):
            return False
        total = annotation.get("partsTotal")
        if "partsTotal" in annotation and (not isinstance(total, int) or isinstance(total, bool) or total < 0):
            return False
        for key in ("imageRect", "pageRect"):
            rect = annotation.get(key)
            if key in annotation and (not isinstance(rect, dict) or any(not isinstance(rect.get(k), (int, float)) or isinstance(rect.get(k), bool) for k in ("x", "y", "width", "height"))):
                return False
    return True


def valid_reply(a):
    """A reply saved beside a sent mark: which conversation and mark, its id, its words; never a mark of its own."""
    text = a.get("comment")
    return (isinstance(a.get("thread"), str) and bool(TICKET_RE.match(a["thread"]))
            and isinstance(a.get("replyId"), str) and bool(UUID_RE.match(a["replyId"]))
            and isinstance(text, str) and bool(text.strip()) and len(text) <= MAX_TEXT
            and not any(key in a for key in ("pageRect", "image", "element")))


def valid_parts(parts):
    if not isinstance(parts, list) or len(parts) > MAX_PARTS:
        return False
    for part in parts:
        if not isinstance(part, dict) or not isinstance(part.get("n"), int) or isinstance(part["n"], bool):
            return False
        if not all(isinstance(part.get(key), str) for key in ("kind", "text")):
            return False
    return True


def draft_path(tab_id):
    return DRAFTS / f"{tab_id}.json"


# ---------- Conversations beside the marks (threads/<ticket>.json) ----------

THREAD_DAYS = 30  # a conversation untouched this long is dropped when a page asks
MAX_TEXT = 4000  # characters (code points) per answer / reply
THREAD_BODY = 64 * 1024  # 4000 characters of Japanese or emoji, escaped as JSON, plus a long URL


def page_url(url):
    """The page a conversation belongs to: the URL without its #fragment."""
    return str(url).split("#", 1)[0]


@contextmanager
def thread_lock():
    """One holder at a time, across processes (the resident inbox and `answer`) and threads: every holder opens
    the lock file itself, so flock tells them apart."""
    THREADS.mkdir(parents=True, exist_ok=True)
    with open(THREADS / ".lock", "a") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        yield  # closing the file releases it


def load_thread(ticket):
    """The conversation dict, or None (missing, unreadable, or a version this file does not know)."""
    try:
        data = json.loads((THREADS / f"{ticket}.json").read_text())
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) and data.get("v") == 1 and isinstance(data.get("marks"), list) else None


def save_thread(ticket, data):
    THREADS.mkdir(parents=True, exist_ok=True)
    data["updatedAt"] = int(time.time() * 1000)
    tmp = THREADS / f".{ticket}-{os.getpid()}-{threading.get_ident()}.json"
    tmp.write_text(json.dumps(data, ensure_ascii=False))
    tmp.replace(THREADS / f"{ticket}.json")


def drop_thread(ticket):
    for name in (f"{ticket}.json", f"{ticket}.served"):
        (THREADS / name).unlink(missing_ok=True)


def new_thread(annotations, sid):
    """The conversation for a send from a page, or None. Only the new extension adds pageRect (and not in PDFs),
    so sends from PDFs and from older extensions get none."""
    annotations = [a for a in annotations if a.get("kind") != "reply"]  # replies go to their own conversations
    if not any("pageRect" in a for a in annotations):
        return None
    first = annotations[0]
    marks = []
    for a in annotations:
        mark = {"n": a["displayNumber"], "kind": a["kind"], "comment": a.get("comment", ""),
                "selector": (a.get("element") or {}).get("selector", ""), "closed": False, "messages": []}
        if "pageRect" in a:
            mark["pageRect"] = a["pageRect"]
        marks.append(mark)
    return {"v": 1, "url": page_url(first.get("url", "")), "title": first.get("title", ""), "sid": sid, "marks": marks}


def open_mark(data, n, url):
    """Mark n of the conversation when it is still open and belongs to the page at url; None otherwise."""
    if data is None or data.get("url") != page_url(url):
        return None
    return next((m for m in data["marks"] if m.get("n") == n and not m.get("closed")), None)


def threads_for(url):
    """([thread], {ticket: newest Claude seq in it}) for POST /threads. Drops conversations untouched for THREAD_DAYS."""
    url = page_url(url)
    old = int(time.time() * 1000) - THREAD_DAYS * 86400 * 1000
    out, seqs = [], {}
    with thread_lock():
        for f in sorted(THREADS.glob("*.json")):
            data = load_thread(f.stem) if TICKET_RE.match(f.stem) else None
            if data is None:
                continue
            if not isinstance(data.get("updatedAt"), int) or data["updatedAt"] < old:
                drop_thread(f.stem)
                continue
            if data.get("url") != url:
                continue
            was_read = find_ticket(f.stem)[0] == "read"
            marks = []
            for m in data["marks"]:
                if m.get("closed"):
                    continue
                msgs = m.get("messages") or []
                answered = [x.get("seq") or 0 for x in msgs if x.get("from") == "claude"]
                # Waiting for Claude: the user has the last word, or the send was read and nothing came back yet.
                waiting = (bool(msgs) and msgs[-1].get("from") == "user") or (not answered and was_read)
                marks.append({**{k: m[k] for k in ("n", "kind", "comment", "selector", "pageRect") if k in m},
                              "waiting": waiting,
                              "messages": [{k: x.get(k) for k in ("from", "at", "text")} for x in msgs]})
                if answered:
                    seqs[f.stem] = max(seqs.get(f.stem, 0), *answered)
            if marks:
                out.append({"ticket": f.stem, "title": data.get("title", ""), "sid": data.get("sid", ""), "marks": marks})
    return out, seqs


def thread_served(ticket):
    try:
        return int((THREADS / f"{ticket}.served").read_text())
    except (OSError, ValueError):
        return 0


def mark_thread_served(seqs):
    """The page was handed Claude's answers up to seq. Only ever moves forward (two asks may finish out of order)."""
    with thread_lock():
        for ticket, seq in seqs.items():
            if seq <= thread_served(ticket) or not (THREADS / f"{ticket}.json").is_file():
                continue
            tmp = THREADS / f".{ticket}-{os.getpid()}-{threading.get_ident()}.served"
            tmp.write_text(str(seq))
            tmp.replace(THREADS / f"{ticket}.served")


def close_mark(ticket, n, url):
    """200 / 404 for POST /threads/close. Closing the last open mark removes the conversation."""
    with thread_lock():
        data = load_thread(ticket)
        mark = open_mark(data, n, url)
        if mark is None:
            return 404
        mark["closed"] = True
        if all(m.get("closed") for m in data["marks"]):
            drop_thread(ticket)
        else:
            save_thread(ticket, data)
    return 200


def add_reply(ticket, n, text, url, reply_id):
    """(status, payload, created) for POST /reply. The reply send (T2) is stored first and removed again when the
    conversation cannot take the reply. Raises OSError when nothing was stored."""
    with thread_lock():
        data = load_thread(ticket)
        mark = open_mark(data, n, url)
        if mark is None:
            return 404, None, False
        sid = data.get("sid") or ""
        for m in data["marks"]:  # the extension's resend of one reply: hand back the send made the first time
            for x in m.get("messages") or []:
                if x.get("replyId") == reply_id:
                    return 200, {"ticket": x.get("ticket"), "sid": sid, "where": f"new/{sid}" if sid else "new"}, False
        send = [{"kind": "reply", "displayNumber": n, "thread": ticket, "comment": text,
                 "url": data["url"], "title": data.get("title", "")}]
        t2, where = store(send, sid)
        mark.setdefault("messages", []).append(
            {"from": "user", "at": int(time.time() * 1000), "text": text, "ticket": t2, "replyId": reply_id})
        try:
            save_thread(ticket, data)
        except OSError:
            ((NEW / sid if sid else NEW) / f"{t2}.json").unlink(missing_ok=True)
            raise
    return 200, {"ticket": t2, "sid": sid, "where": where}, True


THREAD_ROUTES = ("/threads", "/threads/close", "/reply")
POST_ROUTES = ("/done", "/draft", "/status", "/deliver", "/point", *THREAD_ROUTES)


class Handler(BaseHTTPRequestHandler):
    def _allowed(self):
        return self.headers.get("Origin") in ALLOWED_ORIGINS

    def _reply(self, code, payload=None):
        if code == 403:
            # serve.log names the origin to add to RMP_INBOX_ORIGINS (Firefox: moz-extension://<per-profile UUID>).
            sys.stderr.write(f"403 {self.command} {urlsplit(self.path).path} Origin={self.headers.get('Origin')!r}\n")
        body = b"" if payload is None else json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(code)
        self._cors()
        if payload is not None:
            self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _text(self, code, text):
        """A refusal the extension tells apart by its first word (see check_pane)."""
        body = text.encode()
        self.send_response(code)
        self._cors()
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _cors(self):
        # Firefox applies CORS to extension fetches despite host permissions (measured 2026-10-30, Zen:
        # status 200 but the body blocked). Only allowed origins get the header, so web pages still cannot read.
        if self._allowed():
            self.send_header("Access-Control-Allow-Origin", self.headers["Origin"])
            self.send_header("Vary", "Origin")

    def do_OPTIONS(self):
        """Preflight for Firefox: X-RMP-To on /done is not a simple header."""
        if urlsplit(self.path).path not in ("/sessions", *POST_ROUTES) or not self._allowed():
            self._reply(403)
            return
        self.send_response(204)
        self._cors()
        self.send_header("Access-Control-Allow-Methods", "GET, POST")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-RMP-To")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _body(self, limit):
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return None
        if not 0 < n <= limit:
            return None
        return self.rfile.read(n)

    def _allowed_read(self):
        """GET /sessions: Chrome sends no Origin on a service worker's GET (measured 2026-10-23,
        Sec-Fetch-Site: none), so a GET without Origin is let through when it cannot come from a
        web page: Sec-Fetch-Site is absent (not a browser) or "none" (not page-initiated), and Host
        is this loopback port (blocks DNS rebinding). The reply has no CORS header either way."""
        origin = self.headers.get("Origin")
        if origin is not None:
            return origin in ALLOWED_ORIGINS
        site = self.headers.get("Sec-Fetch-Site")
        host = (self.headers.get("Host") or "").lower()
        return site in (None, "none") and host in (f"127.0.0.1:{PORT}", f"localhost:{PORT}")

    def do_GET(self):
        parts = urlsplit(self.path)
        if parts.path != "/sessions" or not self._allowed_read():
            self._reply(403)
            return
        q = parse_qs(parts.query)
        url = (q.get("url") or [""])[0]
        last = (q.get("last") or [""])[0].lower()
        self._reply(200, sessions_for(url, last if UUID_RE.match(last) else ""))

    def do_POST(self):
        if self.path not in POST_ROUTES or not self._allowed():
            self._reply(403)
            return
        raw = self._body(MAX_BODY if self.path in ("/done", "/draft") else THREAD_BODY if self.path in THREAD_ROUTES else 4096)
        if raw is None:
            self._reply(400)
            return
        try:
            payload = json.loads(raw)
        except ValueError:
            self._reply(400)
            return
        if self.path in THREAD_ROUTES:
            try:
                self._thread_route(payload if isinstance(payload, dict) else {})
            except OSError:
                self._reply(500)
            return
        if self.path == "/deliver":
            # Only {sid, ticket}: the text typed is built here from the ticket, never taken from the request.
            ok = isinstance(payload, dict) and set(payload) == {"sid", "ticket"}
            sid, ticket = (payload.get("sid"), payload.get("ticket")) if ok else (None, None)
            if not isinstance(sid, str) or not UUID_RE.match(sid) or not isinstance(ticket, str) or not TICKET_RE.match(ticket):
                self._reply(400)
                return
            code, text = deliver(sid, ticket)
            if code == 200:
                self._reply(200, {"ok": True, "via": "herdr"})
            else:
                self._text(code, text)
            return
        if self.path in ("/status", "/point"):
            ticket = payload.get("ticket") if isinstance(payload, dict) else None
            if not isinstance(ticket, str) or not TICKET_RE.match(ticket):
                self._reply(400)
                return
            if self.path == "/point":
                point = latest_point(ticket)
                self._reply(200, {"ticket": ticket, "point": point})
                if point and isinstance(point.get("seq"), int):
                    mark_served(ticket, point["seq"])
                return
            status, _ = find_ticket(ticket)
            self._reply(200, {"ticket": ticket, "status": status or "missing"})
            return
        if self.path == "/draft":
            if not isinstance(payload, dict):
                self._reply(400)
                return
            tab_id = payload.get("tabId")
            annotations = payload.get("annotations")
            if (not isinstance(tab_id, int) or isinstance(tab_id, bool) or tab_id <= 0
                    or any(key in payload and not isinstance(payload[key], str) for key in ("url", "title"))
                    or not valid_annotations(annotations)):
                self._reply(400)
                return
            path = draft_path(tab_id)
            if annotations:
                path.parent.mkdir(parents=True, exist_ok=True)
                tmp = path.parent / f".{tab_id}-{os.getpid()}-{threading.get_ident()}.json"
                tmp.write_text(json.dumps({"url": payload.get("url", ""), "title": payload.get("title", ""), "annotations": annotations}, ensure_ascii=False))
                tmp.replace(path)
            else:
                path.unlink(missing_ok=True)
            self._reply(200, {"tabId": tab_id})
            return
        if not valid_annotations(payload):
            self._reply(400)
            return
        header = self.headers.get("X-RMP-To")
        to = (header or "").strip().lower()
        if header is not None and not UUID_RE.match(to):
            self._reply(400)
            return
        sid = to
        if not payload:
            self._reply(200, {"ticket": None, "where": None})
            return
        replies = [a for a in payload if a["kind"] == "reply"]
        try:
            with thread_lock():
                if not replies_fit_their_pages(replies):
                    self._reply(400)
                    return
                ticket, where = store(payload, sid, new_thread(payload, sid), replies)
        except OSError:
            self._reply(500)
            return
        self._reply(200, {"ticket": ticket, "where": where})
        count = len(payload)

        def tell():
            target = f" → {session_label(sid)}" if sid else ""
            of = f" (うち返信 {len(replies)} 件) " if replies else ""
            notify(f"注釈 {count} 件{of}を受信{target}。/rmp {ticket}")

        threading.Thread(target=tell, daemon=True).start()

    def _thread_route(self, p):
        """POST /threads, /threads/close, /reply. url is the page's own (the background takes it from the sender
        frame), so a page cannot ask for or answer another page's conversation."""
        url = p.get("url")
        if not isinstance(url, str) or not url:
            self._reply(400)
            return
        if self.path == "/threads":
            threads, seqs = threads_for(url)
            self._reply(200, {"threads": threads})
            if seqs:
                mark_thread_served(seqs)
            return
        ticket, n = p.get("ticket"), p.get("n")
        if not isinstance(ticket, str) or not TICKET_RE.match(ticket) or not isinstance(n, int) or isinstance(n, bool):
            self._reply(400)
            return
        if self.path == "/threads/close":
            code = close_mark(ticket, n, url)
            self._reply(code, {"ok": True} if code == 200 else None)
            return
        text, reply_id = p.get("text"), p.get("replyId")
        if (not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT
                or not isinstance(reply_id, str) or not UUID_RE.match(reply_id)):
            self._reply(400)
            return
        code, body, created = add_reply(ticket, n, text, url, reply_id)
        self._reply(code, body)
        if created:
            sid, t2 = body["sid"], body["ticket"]

            def tell():
                target = f" → {session_label(sid)}" if sid else ""
                notify(f"印 {n} への返信{target}。/rmp {t2}")

            threading.Thread(target=tell, daemon=True).start()

    def log_message(self, *args):
        pass


# ---------- read ----------


CONTROL_RE = re.compile(r"[\x00-\x1f\x7f\u2028\u2029]+")


def flat(value):
    """Page-derived text on one line, so it cannot forge '=== ' headers or 'コメント:' lines in read output."""
    return CONTROL_RE.sub(" ", str(value))


def describe(a, stem):
    element = a.get("element") or {}
    target = a.get("text") or element.get("text", "")[:80]
    selector = element.get("selector", "")
    # The comment is the user's own words: keep its line breaks, indented under the header.
    comment = str(a.get("comment", "")).replace("\r\n", "\n").replace("\n", "\n      ")
    line = f"[{flat(a.get('displayNumber'))}] {flat(a.get('kind'))} {flat(selector)} 「{flat(target)}」\n    コメント: {comment}"
    image = a.get("image", "")
    if image.startswith("data:image/jpeg;base64,"):
        path = IMAGES / f"{stem}-{a.get('displayNumber')}.jpg"
        path.write_bytes(base64.b64decode(image.split(",", 1)[1]))
        r = a.get("imageRect") or {}
        line += f"\n    画像: {path} (印を付けた時の画面。ペンなら描いた線も写る。印の範囲は画像の x={r.get('x')} y={r.get('y')} {r.get('width')}x{r.get('height')} px)"
    return line


def indented(text):
    """The user's or Claude's own words: line breaks kept, indented like コメント: so no line can pass for a header."""
    return str(text).replace("\r\n", "\n").replace("\n", "\n      ")


def answer_line(ticket, n):
    return f"    返事 (印の横に出す): python3 {Path(__file__).resolve()} answer {ticket} {flat(n)} <<'EOF' … EOF"


def print_reply_body(stem, a, answer=True):
    """One reply typed beside a mark: the conversation before this reply, the reply, and the answer line (always
    the conversation's own ticket). Shared by /reply sends, replies sent with marks, and drafts."""
    base, n = str(a.get("thread", "")), a.get("displayNumber")
    thread = load_thread(base) if TICKET_RE.match(base) else None
    mark = next((m for m in thread["marks"] if m.get("n") == n), None) if thread else None
    if mark:
        print(f"  これまでの会話 (印 {flat(n)}):")
        print(f"    あなた (印のコメント): {indented(mark.get('comment', ''))}")
        for x in mark.get("messages") or []:
            if (x.get("replyId") == a["replyId"]) if a.get("replyId") else x.get("ticket") == stem:
                break
            who = "Claude (前の返事)" if x.get("from") == "claude" else "あなた"
            print(f"    {who}: {indented(x.get('text', ''))}")
    print(f"  今回の返信 (あなた): {indented(a.get('comment', ''))}")
    if mark and not mark.get("closed"):
        if answer:
            print(answer_line(base, n))
    else:
        print("  (この会話は閉じられています。返事はチャットに書く)")


def print_send(f, note=""):
    anns = json.loads(f.read_text())
    first = anns[0] if anns else {}
    if len(anns) == 1 and first.get("kind") == "reply":  # one reply sent from its card (/reply)
        print(f"=== {f.stem} 印 {flat(first.get('displayNumber'))} への返信 (元 {flat(first.get('thread', ''))}){note} "
              f"{flat(first.get('title', ''))}\n{flat(first.get('url', ''))}")
        print_reply_body(f.stem, first)
        return
    replies = sum(a.get("kind") == "reply" for a in anns)
    count = f"印 {len(anns) - replies} 件・返信 {replies} 件" if replies else f"{len(anns)} 件"
    print(f"=== {f.stem} ({count}){note} {flat(first.get('title', ''))}\n{flat(first.get('url', ''))}")
    thread = load_thread(f.stem)
    open_marks = {m.get("n") for m in thread["marks"] if not m.get("closed")} if thread else set()
    for a in anns:
        if a.get("kind") == "reply":
            print(f"印 {flat(a.get('displayNumber'))} への返信 (会話 {flat(a.get('thread', ''))})")
            print_reply_body(f.stem, a)
            continue
        print(describe(a, f.stem))
        if a.get("displayNumber") in open_marks:
            print(answer_line(f.stem, a["displayNumber"]))
    parts = first.get("parts")
    if isinstance(parts, list) and parts:
        total = first.get("partsTotal") or len(parts)
        cut = f"。ページには {total} 個あり、先頭から {len(parts)} 個で打ち切り" if total > len(parts) else ""
        print(f"  部品一覧 (送った時のページの見出し・リンク・ボタン・入力欄 {len(parts)} 個{cut}):")
        for part in parts:
            print(f"    #{flat(part.get('n'))} {flat(part.get('kind'))} 「{flat(part.get('text'))}」")
        print(f"  ページの場所を示す時: python3 {Path(__file__).resolve()} point {f.stem} <番号> [ひとこと]")


def latest_point(ticket):
    try:
        point = json.loads((POINTS / f"{ticket}.json").read_text())
    except (OSError, ValueError):
        return None
    return point if isinstance(point, dict) else None


def served_seq(ticket):
    try:
        return int((POINTS / f"{ticket}.served").read_text())
    except (OSError, ValueError):
        return 0


def mark_served(ticket, seq):
    """The page asked and was handed this point (written only when it changes: the page asks every 3 s)."""
    if served_seq(ticket) == seq:
        return
    tmp = POINTS / f".{ticket}-{os.getpid()}-{threading.get_ident()}.served"
    tmp.write_text(str(seq))
    tmp.replace(POINTS / f"{ticket}.served")


# The page asks every 3 s; a little over one round, so a live page is seen and a gone one is not waited on long.
POINT_WAIT = float(os.environ.get("RMP_POINT_WAIT") or 8)


def point(args):
    """point <ticket> <n>[,<n>...] [note]: the extension that sent <ticket> frames those parts and scrolls to the first."""
    ticket = args[0] if args else ""
    _, path = find_ticket(ticket)
    if path is None:
        sys.exit(f"ticket {ticket or '（未指定）'} の注釈はありません (形式は YYYYMMDD-HHMMSS-NNNNNN)")
    try:
        anns = json.loads(path.read_text())
        parts = anns[0].get("parts") if anns else None
    except (OSError, ValueError, AttributeError):
        parts = None
    if not isinstance(parts, list) or not parts:
        sys.exit(f"ticket {ticket} には部品一覧がありません (部品一覧を添えない版の拡張か、PDF から送った分です)")
    numbers = []
    for word in (args[1] if len(args) > 1 else "").split(","):
        if not word.strip().isdigit():
            sys.exit("番号を 1 つ以上、カンマ区切りで渡してください (例: point <ticket> 12 または 12,15)")
        numbers.append(int(word))
    known = {part.get("n") for part in parts if isinstance(part, dict)}
    unknown = [n for n in numbers if n not in known]
    if unknown:
        sys.exit(f"番号 {', '.join(map(str, unknown))} は部品一覧にありません (1〜{len(parts)})")
    note = " ".join(args[2:])[:200]
    POINTS.mkdir(parents=True, exist_ok=True)
    tmp = POINTS / f".{ticket}-{os.getpid()}.json"
    tmp.write_text(json.dumps({"seq": time.time_ns(), "numbers": numbers, "note": note}, ensure_ascii=False))
    seq = json.loads(tmp.read_text())["seq"]
    tmp.replace(POINTS / f"{ticket}.json")
    where = f"{ticket} の #{', #'.join(map(str, numbers))}"
    # Writing the file says nothing about the page (2026-11-17: a stale extension never asked, and this said "出します").
    deadline = time.time() + POINT_WAIT
    while served_seq(ticket) < seq and time.time() < deadline:
        time.sleep(0.25)
    if served_seq(ticket) >= seq:
        print(f"ページが受け取りました: {where} に赤枠を出しています")
    else:
        print(f"ページがまだ受け取っていません ({POINT_WAIT:g} 秒待ちました): {where}\n"
              "送ったタブを閉じた、送ってから 30 分を過ぎた、拡張を読み込み直していない (古い版のまま) のどれかです。"
              "赤枠が見えているかを user に確かめ、見えなければ場所を文で伝えてください (受け取れない理由はページの右上にも出ます)")


def thread_of(ticket):
    """The conversation a ticket belongs to: its own, or for a reply send, the send it replies to."""
    if (THREADS / f"{ticket}.json").is_file():
        return ticket
    _, path = find_ticket(ticket)
    try:
        first = json.loads(path.read_text())[0]
        if first.get("kind") == "reply" and TICKET_RE.match(str(first.get("thread"))):
            return first["thread"]
    except (AttributeError, OSError, ValueError, IndexError, KeyError, TypeError):
        pass
    return ticket


def answer(args):
    """answer <ticket> <n> [text]: Claude's answer beside mark n (text from stdin when not given)."""
    ticket = args[0] if args else ""
    if not TICKET_RE.match(ticket):
        sys.exit(f"ticket {ticket or '（未指定）'} の形が違います (YYYYMMDD-HHMMSS-NNNNNN)")
    if len(args) < 2 or not args[1].isdigit():
        sys.exit("印の番号を 1 つ渡してください (例: answer <ticket> 1)")
    n = int(args[1])
    text = (" ".join(args[2:]) if len(args) > 2 else sys.stdin.read()).strip()
    if not text:
        sys.exit("返事の本文がありません (引数か標準入力で渡してください)")
    if len(text) > MAX_TEXT:
        sys.exit(f"返事が長すぎます ({len(text)} 字。{MAX_TEXT} 字まで)")
    base = thread_of(ticket)
    seq = time.time_ns()
    with thread_lock():  # read again under the lock: a close may have removed it meanwhile; never recreate it
        data = load_thread(base)
        if data is None:
            sys.exit(f"この会話は閉じられています ({base}。会話の無い送信 (PDF・古い版の拡張から送った分) も同じ)。返事はチャットに書いてください")
        mark = next((m for m in data["marks"] if m.get("n") == n), None)
        if mark is None:
            sys.exit(f"印 {n} は {base} にありません")
        if mark.get("closed"):
            sys.exit(f"印 {n} は閉じられています ({base})。返事はチャットに書いてください")
        mark.setdefault("messages", []).append({"from": "claude", "at": int(time.time() * 1000), "text": text, "seq": seq})
        save_thread(base, data)
    where = f"{base} の印 {n}"
    deadline = time.time() + POINT_WAIT  # outside the lock: /threads takes it to record what it handed out
    while thread_served(base) < seq and time.time() < deadline:
        time.sleep(0.25)
    if thread_served(base) >= seq:
        print(f"ページが受け取りました: {where} の横に返事を出しています")
    else:
        print(f"保存しました。ページはまだ受け取っていません ({POINT_WAIT:g} 秒待ちました): {where}\n"
              "answer をもう一度打たないでください (同じ返事が 2 つ並びます。ページが次に問い合わせた時に出ます)。\n"
              "送ったタブを閉じた、再読み込みした後まだ注釈キーを押していない、拡張を読み込み直していない (古い版のまま) のどれかです。"
              "送ったタブを開いて注釈キーを押してもらうよう、user に 1 行で頼んでください")


def consume(files, notes=None, notify_race=False):
    for f in sorted(files, key=lambda p: p.name):
        target = READ / f.name
        try:
            f.rename(target)
        except FileNotFoundError:
            if notify_race:
                print(f"=== {f.stem} (別の読み手が先に読みました)")
            continue
        except OSError:
            continue
        try:
            print_send(target, (notes or {}).get(f, ""))
        except Exception:
            print(f"=== {f.stem} (読めませんでした: {target})")


def sends_in(folder):
    """Stored sends only: a send is written to a dot-file first and renamed when complete."""
    return sorted(f for f in folder.glob("*.json") if TICKET_RE.match(f.stem))


def targeted():
    """{sid: [file, ...]} for every new/<sid>/ folder that has unread sends."""
    out = {}
    for d in NEW.iterdir():
        if d.is_dir() and UUID_RE.match(d.name):
            files = sends_in(d)
            if files:
                out[d.name] = files
    return out


def read(args):
    valid_args = not args or args == ["--all"] or (len(args) == 2 and args[0] in ("--ticket", "--session", "--draft") and not args[1].startswith("--"))
    # ponytail: malformed arguments must not fall through to a real read that marks notes as read
    if not valid_args:
        print(__doc__.strip())
        return
    untargeted = sends_in(NEW)
    by_sid = targeted()
    if args and args[0] == "--draft":
        tab_id = args[1] if len(args) == 2 else ""
        if not tab_id.isdigit() or int(tab_id) <= 0:
            print(f"タブ {tab_id or '（未指定）'} の下書きはありません")
            return
        try:
            draft = json.loads(draft_path(tab_id).read_text())
        except (OSError, ValueError):
            print(f"タブ {tab_id} の下書きはありません。もう一度試してください")
            return
        if not isinstance(draft, dict) or not isinstance(draft.get("annotations"), list):
            print(f"タブ {tab_id} の下書きはありません。もう一度試してください")
            return
        annotations = draft.get("annotations", [])
        print(f"=== 下書き タブ {tab_id} ({len(annotations)} 件) {draft.get('title', '')}\n{draft.get('url', '')}")
        for annotation in annotations:
            if isinstance(annotation, dict) and annotation.get("kind") == "reply":
                print(f"印 {flat(annotation.get('displayNumber'))} への返信 (会話 {flat(annotation.get('thread', ''))}、未送信)")
                print_reply_body(f"draft-{tab_id}", annotation, answer=False)
            else:
                print(describe(annotation, f"draft-{tab_id}"))
        return
    if args and args[0] == "--ticket":
        ticket = args[1] if len(args) > 1 else ""
        status, path = find_ticket(ticket)
        if status == "new":
            consume([path], notify_race=True)
        elif status == "read":
            print_send(path, " (既読)")
        else:
            print(f"ticket {ticket} の注釈はありません (形式は YYYYMMDD-HHMMSS-NNNNNN)")
        return
    if args and args[0] == "--all":
        files = untargeted + [f for fs in by_sid.values() for f in fs]
        if not files:
            print("未読の注釈はありません")
            return
        notes = {f: f" (宛先 {sid[:8]})" for sid, fs in by_sid.items() for f in fs}
        consume(files, notes)
        return
    me = ""
    if args and args[0] == "--session":
        me = (args[1] if len(args) > 1 else "").strip().lower()
        if not UUID_RE.match(me):
            print("(セッション ID が取れなかったので、宛先なしの分と、宛先のセッションが終了済みの分だけを読みます)")
            me = ""
    files = list(untargeted)
    if me:
        files += by_sid.pop(me, [])
    # Without --session, sends for the session named by the environment are this reader's own:
    # they are not read here, but they must not be counted as another session's.
    env_me = str(os.environ.get("CLAUDE_CODE_SESSION_ID") or "").strip().lower()
    mine = len(by_sid.pop(env_me, [])) if not me and UUID_RE.match(env_me) else 0
    ended, unsure = ended_targets(set(by_sid), me) if by_sid else (set(), set())
    notes = {}
    for sid in sorted(ended):
        for f in by_sid.pop(sid):
            files.append(f)
            notes[f] = f" (宛先 {sid[:8]} は終了済み)"
    unknown = sum(len(fs) for sid, fs in by_sid.items() if sid in unsure)
    others = sum(len(fs) for sid, fs in by_sid.items() if sid not in unsure)
    if files:
        consume(files, notes)
    else:
        print("未読の注釈はありません")
    if unknown:
        print(f"(宛先のセッションが生きているか確かめられなかったので、宛先付き {unknown} 件は読んでいません。全部読むなら read --all)")
    if mine:
        print(f"(このセッション宛て {mine} 件は読んでいません。read --session \"$CLAUDE_CODE_SESSION_ID\" で読みます)")
    if others:
        print(f"(他のセッション宛て {others} 件は読んでいません。全部読むなら read --all)")


# ---------- Claude Code hooks (hook-session / hook-prompt) ----------


def _hook_input():
    """(sid, cwd, payload) from the hook JSON on stdin; sid is "" when it is not a session UUID."""
    if sys.stdin is None or sys.stdin.isatty():
        return "", "", {}
    payload = json.loads(sys.stdin.read() or "{}")
    if not isinstance(payload, dict):
        return "", "", {}
    sid = str(payload.get("session_id") or "").strip().lower()
    cwd = payload.get("cwd") if isinstance(payload.get("cwd"), str) else ""
    return (sid if UUID_RE.match(sid) else ""), (cwd if cwd.startswith("/") else ""), payload


def _claude_ancestor():
    """(pid, procStart) of the interactive Claude process running this hook, or (None, "").

    Walks up from the nearest ancestor and stops at the first Claude: a process that has a
    ~/.claude/sessions/<pid>.json, is named claude, or is $CLAUDE_PID. Nothing further up counts,
    so a headless `claude -p` started inside an interactive session (Bash tool, workflows) can
    never borrow the interactive parent's pid, even when it inherited the parent's CLAUDE_PID.
    That nearest Claude is taken only when its <pid>.json says kind "interactive"; otherwise
    (headless, or the file is not written yet at SessionStart) the pid stays unknown and the
    next prompt's hook looks again.
    """
    try:
        out = subprocess.run(
            ["/bin/ps", "-axo", "pid=,ppid=,lstart=,comm="],
            capture_output=True,
            text=True,
            check=False,
            env={**os.environ, "LC_ALL": "C", "TZ": "UTC"},
        ).stdout
    except OSError:
        return None, ""
    table = {}
    for line in out.splitlines():
        parts = line.split(None, 7)  # pid ppid + lstart (5 words) + comm
        if len(parts) == 8 and parts[0].isdigit() and parts[1].isdigit():
            table[int(parts[0])] = (int(parts[1]), " ".join(parts[2:7]), parts[7])
    env_pid = str(os.environ.get("CLAUDE_PID") or "")
    env_pid = int(env_pid) if env_pid.isdigit() else None
    cur = os.getppid()
    for _ in range(10):
        if cur <= 1 or cur not in table:
            break
        f = CLAUDE_SESSIONS / f"{cur}.json"
        if f.is_file() or os.path.basename(table[cur][2]) == "claude" or cur == env_pid:
            try:
                data = json.loads(f.read_text())
            except (OSError, ValueError):
                return None, ""
            if isinstance(data, dict) and data.get("kind") == "interactive":
                return cur, table[cur][1]
            return None, ""
        cur = table[cur][0]
    return None, ""


def register(sid, cwd, event):
    """Write registry/<sid>.json. The pid is looked up on SessionStart and whenever none is kept yet
    (the nearest Claude was not interactive, or its <pid>.json was not written yet); otherwise kept."""
    REGISTRY.mkdir(parents=True, exist_ok=True)
    path = REGISTRY / f"{sid}.json"
    try:
        old = json.loads(path.read_text())
    except (OSError, ValueError):
        old = {}
    old = old if isinstance(old, dict) else {}
    pid, started = old.get("pid"), old.get("procStart") or ""
    if event == "SessionStart" or not isinstance(pid, int):
        pid, started = _claude_ancestor()  # /resume in another process moves the sid
    data = {
        "sid": sid,
        "cwd": cwd or old.get("cwd") or "",
        "pid": pid,
        "procStart": started,
        "event": event,
        "updatedAt": int(time.time() * 1000),
    }
    tmp = REGISTRY / f".{sid}-{os.getpid()}.json"
    tmp.write_text(json.dumps(data, ensure_ascii=False))
    tmp.rename(path)


def prune_registry():
    """Drop entries whose process has ended, or that never got a pid and are a day old: every
    `claude -p` (workflows, delegation) leaves one of those, and every GET /sessions reads them all."""
    procs = _process_table()
    if os.getpid() not in procs:
        return  # ps is not working: keep everything
    day_ago = int(time.time() * 1000) - 24 * 3600 * 1000
    for e in registry_entries():
        dead = (e["pid"] is not None and not _entry_alive(e, procs)) or (e["pid"] is None and e["updatedAt"] < day_ago)
        if dead:
            try:
                (REGISTRY / f"{e['sid']}.json").unlink()
            except OSError:
                pass


def unread_notice(sid):
    """「あなた宛ての赤ペン N 件: /rmp <ticket> … (…)」, or "" when new/<sid>/ holds nothing.

    The note in brackets is the one rule Claude needs before it decides anything: the /rmp skill's
    own text is only read once the skill runs, and running it reads the sends and marks them read."""
    folder = NEW / sid
    files = sends_in(folder) if folder.is_dir() else []
    if not files:
        return ""
    tickets = " ".join(f"/rmp {f.stem}" for f in files[:5])
    more = f" ほか {len(files) - 5} 件" if len(files) > 5 else ""
    return (
        f"あなた宛ての赤ペン {len(files)} 件: {tickets}{more}"
        " (user が /rmp と打つまで読まない。今の依頼に関係なければ、返事の最後に 1 行で伝えるだけ)"
    )


def hook(mode):
    """Never block the prompt: every failure is swallowed and the exit status is 0."""
    try:
        sid, cwd, payload = _hook_input()
        if not sid:
            return
        event = str(payload.get("hook_event_name") or ("SessionStart" if mode == "hook-session" else "UserPromptSubmit"))
        try:
            register(sid, cwd, event)
        except Exception:
            pass
        if mode == "hook-session":
            if event == "SessionStart":
                prune_registry()
            return
        prompt = str(payload.get("prompt") or "").lstrip()
        if prompt.startswith("/rmp"):
            return  # the user is reading it right now
        notice = unread_notice(sid)
        if notice:
            # ASCII-escaped JSON: the hook's stdout encoding is not guaranteed to be UTF-8.
            print(json.dumps({"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": notice}}))
    except Exception:
        pass


class Server(ThreadingHTTPServer):
    # HTTPServer.server_bind looks up the host name of 127.0.0.1 (socket.getfqdn) before it listens. Where the reverse
    # lookup is slow that holds the start for ~35 s (GitHub's macOS runners, measured 2026-11-19). The name is unused here.
    def server_bind(self):
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    if mode in ("hook-session", "hook-prompt"):
        hook(mode)
        return
    NEW.mkdir(parents=True, exist_ok=True)
    READ.mkdir(parents=True, exist_ok=True)
    IMAGES.mkdir(parents=True, exist_ok=True)
    if mode == "serve":
        Server(("127.0.0.1", PORT), Handler).serve_forever()
    elif mode == "read":
        read(sys.argv[2:])
    elif mode == "point":
        point(sys.argv[2:])
    elif mode == "answer":
        answer(sys.argv[2:])
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
