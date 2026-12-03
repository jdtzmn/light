#!/usr/bin/env python3
"""Live memory/latency benchmark: stock Pi vs Light (awake, detached, napped) at N=1/5/10 sessions.

Needs Python 3, tmux, macOS `footprint`, the locked Pi 1.7.0 install in host/node_modules, pinned Node,
and (for Light modes) `cargo build --release` plus host/light-host.mjs. Everything runs in a synthetic
sandbox HOME with the fixture provider (no network) on a dedicated tmux socket (`-L light-bench`).
"""

import argparse
import hashlib
import json
import os
import re
import shlex
import shutil
import signal
import statistics
import subprocess as sp
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
FIXTURE = REPO / "tests/fixtures/provider.mjs"
LOCK = REPO / "host/package-lock.json"
CLOCK = time.monotonic_ns
MODEL = "synthetic-v1"
WIDTH, HEIGHT = 100, 30
POLL_S = 0.002
TIMEOUT_S = 60
PI_PIN, NODE_PIN = "1.7.0", "v24.16.0"
READY = "FIXTURE-READY"
TMUX_SOCKET = "light-bench"
MAX_SESSIONS = 10
MIB = 1024 * 1024
ANSI = re.compile(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")


def parallel(func, items):
    with ThreadPoolExecutor(max_workers=len(items)) as pool:
        return list(pool.map(func, items))


def command(argv, env=None, cwd=None, check=True, timeout=15):
    return sp.run(
        [str(a) for a in argv],
        env=env,
        cwd=cwd,
        check=check,
        timeout=timeout,
        text=True,
        capture_output=True,
    )


def ms(delta_ns):
    return round(delta_ns / 1e6, 3)


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def executable(value):
    found = shutil.which(value)
    if not found:
        raise SystemExit(f"Executable not found: {value}")
    return Path(found).resolve()


def real_node(value):
    """Resolve version-manager shims to the real binary so process trees contain no wrapper shell."""
    found = executable(value)
    return Path(command([found, "-p", "process.execPath"]).stdout.strip()).resolve()


# ---------------------------------------------------------------- process accounting


def processes(roots):
    rows = {}
    for line in command(["/bin/ps", "-axw", "-o", "pid=,ppid=,rss=,comm="]).stdout.splitlines():
        pid, parent, rss, name = line.split(maxsplit=3)
        rows[int(pid)] = (int(parent), int(rss), Path(name).name)
    missing = set(roots) - rows.keys()
    if missing:
        raise RuntimeError(f"process roots vanished during sample: {sorted(missing)}")
    pids = set(roots)
    while True:
        children = {pid for pid, (parent, _, _) in rows.items() if parent in pids}
        if children <= pids:
            return [
                {"pid": pid, "ppid": rows[pid][0], "rss_kib": rows[pid][1], "name": rows[pid][2]}
                for pid in sorted(pids)
            ]
        pids |= children


def footprints(pids):
    argv = ["/usr/bin/footprint", "--format", "bytes", "--noCategories"]
    for pid in pids:
        argv += ["--pid", str(pid)]
    result = command(argv, check=False, timeout=30)
    parts = re.split(r"^[^\n]+ \[(\d+)\]: [^\n]+$", result.stdout, flags=re.MULTILINE)
    values = {}
    for pid, block in zip(parts[1::2], parts[2::2]):
        match = re.search(r"^\s*phys_footprint:\s+(\d+) B$", block, re.MULTILINE)
        if match:
            values[int(pid)] = int(match[1])
    if values.keys() != set(pids):
        raise RuntimeError(
            f"incomplete footprint sample: expected {sorted(pids)}, got {sorted(values)}; {result.stderr.strip()[-300:]}"
        )
    return values


def memory(roots, attempts=3):
    """Sum RSS and phys_footprint over the whole tree below `roots`; retry if the tree changes mid-sample."""
    for attempt in range(attempts):
        try:
            rows = processes(roots)
            values = footprints([r["pid"] for r in rows])
            if {r["pid"] for r in rows} != {r["pid"] for r in processes(roots)}:
                raise RuntimeError("process set changed during memory sample")
            for row in rows:
                row["physical_footprint_bytes"] = values[row["pid"]]
            return {
                "roots": roots,
                "rows": rows,
                "rss_kib": sum(r["rss_kib"] for r in rows),
                "physical_footprint_bytes": sum(values.values()),
            }
        except RuntimeError:
            if attempt == attempts - 1:
                raise
            time.sleep(0.5)


# ---------------------------------------------------------------- cohort


class Cohort:
    """N sessions in tmux panes: mode is stock | light | floor (a bare `cat` to calibrate the probe)."""

    def __init__(self, args, root, count, mode):
        self.args, self.root, self.mode = args, root, mode
        self.stub = mode == "light" and args.host.name == "stub-host.mjs"
        self.broker = None
        self.seen_pids = set()
        home, tmp, storage = (root / v for v in ("home", "tmp", "storage"))
        for d in (home, tmp):
            d.mkdir(mode=0o700)
        self.env = {
            "HOME": str(home),
            "USERPROFILE": str(home),
            "XDG_CONFIG_HOME": str(home / "config"),
            "XDG_DATA_HOME": str(home / "data"),
            "XDG_CACHE_HOME": str(home / "cache"),
            "XDG_STATE_HOME": str(home / "state"),
            "TMPDIR": str(tmp),
            "SHELL": "/bin/sh",
            "LANG": "en_US.UTF-8",
            "LC_ALL": "en_US.UTF-8",
            "TZ": "UTC",
            "TERM": "xterm-256color",
            "COLORTERM": "truecolor",
            "PI_OFFLINE": "1",
            "PI_SKIP_VERSION_CHECK": "1",
            "LIGHT_SOCKET": str(root / "l.sock"),
            "LIGHT_NODE": str(args.node),
            "LIGHT_STORAGE_ROOT": str(storage),
            "PATH": f"{args.node.parent}:/usr/bin:/bin:/usr/sbin:/sbin",
        }
        self.tmux_args = [str(args.tmux), "-L", TMUX_SOCKET, "-f", "/dev/null", "-N"]
        self.slots = []
        for ordinal in range(1, count + 1):
            name = f"bench-{ordinal:02d}"
            cwd, agent, sessions, control = (
                root / f"{name}{suffix}" for suffix in ("", "-agent", "-sessions", "-control")
            )
            for d in (cwd, agent, sessions, control):
                d.mkdir(mode=0o700)
            settings = {"tuiMode": "fullscreen", "quietStartup": True, "fullscreenExitOutput": "resume-hint"}
            (agent / "settings.json").write_text(json.dumps(settings))
            self.slots.append(
                {
                    "name": name,
                    "marker": f"m{ordinal:02d}",
                    "cwd": cwd,
                    "agent": agent,
                    "sessions": sessions,
                    "control": control,
                    "screen_log": root / f"{name}.raw",
                    "id_file": root / f"{name}.grant",
                    "expected": ["ready"] if self.stub else [name, READY, MODEL],
                    "result": {"name": name},
                }
            )

    # --- tmux / light plumbing
    def tmux(self, *args, check=True, allow_start=False):
        prefix = self.tmux_args[:-1] if allow_start else self.tmux_args
        return command([*prefix, *args], self.env, self.root, check=check)

    def light(self, *words):
        result = command([self.args.light, *words], self.env, self.root, check=False)
        if result.returncode != 0:
            raise RuntimeError(f"light {' '.join(words)} failed: {result.stdout.strip()} {result.stderr.strip()}")
        return json.loads(result.stdout)

    def start_broker(self):
        self.env["LIGHT_PI_HOST"] = str(self.args.host)
        with (self.root / "lightd.log").open("wb") as log:
            self.broker = sp.Popen(
                [self.args.lightd], cwd=self.root, env=self.env, stdin=sp.DEVNULL, stdout=log, stderr=sp.STDOUT
            )
        limit = CLOCK() + TIMEOUT_S * 10**9
        while CLOCK() < limit and self.broker.poll() is None:
            if Path(self.env["LIGHT_SOCKET"]).is_socket():
                try:
                    if self.light("list").get("sessions") == []:
                        return
                except RuntimeError:
                    pass
            time.sleep(0.02)
        raise RuntimeError(f"isolated broker did not start: {(self.root / 'lightd.log').read_text()[-1000:]}")

    def pane(self, slot, argv):
        pane, pid = self.tmux(
            "new-session",
            "-d",
            "-s",
            slot["name"],
            "-x",
            str(WIDTH),
            "-y",
            str(HEIGHT),
            "-c",
            str(slot["cwd"]),
            "-e",
            f"PI_TEST_CONTROL={slot['control']}",
            "-P",
            "-F",
            "#{pane_id} #{pane_pid}",
            *map(str, argv),
        ).stdout.split()
        slot.update(pane=pane, pid=int(pid))
        self.pipe(slot)

    def pipe(self, slot):
        self.tmux("pipe-pane", "-O", "-t", slot["pane"], f"/bin/cat >> {shlex.quote(str(slot['screen_log']))}")

    def pane_dead(self, slot):
        return self.tmux("display-message", "-p", "-t", slot["pane"], "#{pane_dead}").stdout.strip() == "1"

    def screen(self, slot):
        return self.tmux("capture-pane", "-p", "-t", slot["pane"]).stdout

    def raw_since(self, slot, offset):
        with slot["screen_log"].open("rb") as stream:
            stream.seek(offset)
            return ANSI.sub(b"", stream.read())

    def visible(self, slot, markers, since, raw_offset=None, raw_markers=None):
        """ms until all markers are on the tmux screen (and, when raw_offset is set, were re-emitted after it)."""
        frame = ""
        while CLOCK() < since + TIMEOUT_S * 10**9:
            frame = self.screen(slot)
            fresh = raw_offset is None or all(
                m.encode() in self.raw_since(slot, raw_offset) for m in (raw_markers or markers)
            )
            if fresh and all(marker in frame for marker in markers):
                return ms(CLOCK() - since)
            if self.pane_dead(slot):
                raise RuntimeError(f"{slot['name']} pane exited before {markers}: {frame.strip()[-1500:]!r}")
            time.sleep(POLL_S)
        raise RuntimeError(f"no {markers} in {slot['name']} after {TIMEOUT_S}s: {frame.strip()[-1500:]!r}")

    def send(self, slot, *keys, literal=False):
        self.tmux("send-keys", "-t", slot["pane"], *(("-l",) if literal else ()), *keys)

    def settled_events(self, slot):
        path = slot["control"] / "events.jsonl"
        return path.read_text().count('"type":"settled"') if path.exists() else 0

    # --- lifecycle
    def pi_args(self, slot):
        if self.stub:
            return []
        return [
            "--offline",
            "--agent-dir",
            slot["agent"],
            "--session-dir",
            slot["sessions"],
            "--no-extensions",
            "--no-skills",
            "--no-themes",
            "--no-context-files",
            "--no-prompt-templates",
            "--extension",
            FIXTURE,
            "--provider",
            "light-fixture",
            "--model",
            MODEL,
            "--tools",
            "fixture_dialog",
        ]

    def start(self):
        if self.mode == "light":
            self.start_broker()
        self.tmux(
            "new-session",
            "-d",
            "-s",
            "control",
            "-x",
            str(WIDTH),
            "-y",
            str(HEIGHT),
            "/bin/sleep",
            str(TIMEOUT_S * 80),
            allow_start=True,
        )
        self.tmux("set-option", "-g", "default-terminal", "xterm-256color")
        self.tmux("set-option", "-g", "status", "off")
        self.tmux("set-option", "-g", "remain-on-exit", "on")
        if self.mode == "floor":
            slot = self.slots[0]
            slot["expected"] = []
            self.pane(slot, ["/bin/cat"])
            time.sleep(0.5)
            return
        gate = self.root / "start"
        for slot in self.slots:
            launcher = [
                sys.executable,
                Path(__file__).resolve(),
                "--gate",
                gate,
                slot["id_file"] if self.mode == "light" else "-",
            ]
            target = [self.args.node, self.args.pi] if self.mode == "stock" else [self.args.light, "new", "--"]
            self.pane(slot, [*launcher, *target, *self.pi_args(slot)])
        released = CLOCK()
        gate.touch()
        timings = parallel(lambda s: self.visible(s, s["expected"], released), self.slots)
        for slot, timing in zip(self.slots, timings):
            slot["result"]["start_to_ready_frame_ms"] = timing
            if self.mode == "light":
                slot["id"] = slot["id_file"].read_text().strip()
                if not slot["id"]:
                    raise RuntimeError(f"missing granted ID in {slot['name']}")
        if self.mode == "light":
            self.expect_states(renderer="awake", attached=True)

    def workload(self):
        """One completed `fixture long` turn per session, agent settled (fixture logs agent_settled)."""
        if self.stub:  # the stub host is not Pi: no prompt, no transcript, no PTY echo
            return

        def turn(slot):
            prompt = f"fixture long {slot['marker']}"
            before = self.settled_events(slot)
            self.send(slot, prompt, literal=True)
            self.visible(slot, [prompt], CLOCK())
            self.send(slot, "Enter")
            reply = f"{slot['marker']}-complete"
            started = CLOCK()
            self.visible(slot, [reply, READY], started)
            while self.settled_events(slot) <= before:
                if CLOCK() > started + TIMEOUT_S * 10**9:
                    raise RuntimeError(f"agent never settled in {slot['name']}")
                time.sleep(0.02)
            slot["result"]["turn_ms"] = ms(CLOCK() - started)
            slot["expected"].append(reply)

        parallel(turn, self.slots)

    def roots(self, clients=True):
        roots = [self.broker.pid] if self.broker else []
        if clients or not self.broker:
            roots += [s["pid"] for s in self.slots if not self.pane_dead(s)]
        return roots

    def measure(self, label, clients=True):
        time.sleep(self.args.settle)
        sample = memory(self.roots(clients))
        for row in sample["rows"]:
            self.seen_pids.add(row["pid"])
        if self.mode == "light":
            hosts = [r for r in sample["rows"] if r["ppid"] == self.broker.pid]
            if len(hosts) < len(self.slots):
                raise RuntimeError(f"{label}: found {len(hosts)} broker children for {len(self.slots)} sessions")
        sample["label"] = label
        return sample

    def key_to_paint(self, slot):
        """ms from `tmux send-keys` start until the typed character shows in capture-pane (probe floor included)."""
        keys, text = self.args.keys, f"kp-{slot['marker']}-"
        self.send(slot, text, literal=True)
        self.visible(slot, [*slot["expected"], text], CLOCK())
        timings = []
        for char in "abcdefghijklmnopqrst"[:keys]:
            text += char
            started = CLOCK()
            self.send(slot, char, literal=True)
            timings.append(self.visible(slot, [text], started))
        self.send(slot, "C-u")
        limit = CLOCK() + TIMEOUT_S * 10**9
        while f"kp-{slot['marker']}-" in self.screen(slot):
            if CLOCK() > limit:
                raise RuntimeError(f"failed to clear draft in {slot['name']}")
            time.sleep(POLL_S)
        return timings

    def paints(self):
        if self.stub:
            return []
        return [t for slot in self.slots for t in self.key_to_paint(slot)]

    # --- light state machine
    def expect_states(self, renderer, attached, timeout=TIMEOUT_S):
        limit = CLOCK() + timeout * 10**9
        while True:
            listed = self.light("list")["sessions"]
            rows = {row["id"]: row for row in listed}
            ids = {s["id"] for s in self.slots}
            if rows.keys() == ids and all(
                (r.get("renderer"), r.get("attached")) == (renderer, attached) for r in rows.values()
            ):
                return listed
            if CLOCK() > limit:
                raise RuntimeError(f"expected {renderer}/attached={attached}, broker says {listed!r}")
            time.sleep(0.02)

    def transition(self, verb, slot):
        response = self.light(verb, slot["id"])
        if response.get("op") != "ok":
            raise RuntimeError(f"light {verb} rejected {slot['name']}: {response!r}")

    def reattach(self, slot):
        offset = slot["screen_log"].stat().st_size
        started = CLOCK()
        self.tmux("respawn-pane", "-k", "-t", slot["pane"], str(self.args.light), "attach", slot["id"])
        slot["pid"] = int(self.tmux("display-message", "-p", "-t", slot["pane"], "#{pane_pid}").stdout)
        self.pipe(slot)
        markers = self.repaint_markers(slot)
        return self.visible(slot, markers if self.stub else slot["expected"], started, offset, markers)

    def repaint_markers(self, slot):
        return ["[redraw"] if self.stub else [slot["expected"][-1], READY]

    def wake(self, slot):
        offset = slot["screen_log"].stat().st_size
        started = CLOCK()
        self.transition("wake", slot)
        markers = ["[woke]"] if self.stub else self.repaint_markers(slot)
        return self.visible(slot, markers if self.stub else slot["expected"], started, offset, markers)

    def phase(self, row, name, func):
        """Run one phase; a failure is recorded and aborts the rest of this cohort's phases."""
        try:
            row[name] = func()
            return True
        except Exception as error:  # noqa: BLE001 -- any phase failure is recorded, not fatal
            row.setdefault("errors", []).append({"phase": name, "error": f"{type(error).__name__}: {error}"[:1500]})
            return False

    def sample(self):
        row = {"sessions": [s["result"] for s in self.slots]}
        if self.mode == "floor":
            self.start()
            row["key_to_paint_ms"] = self.paints()
            return row
        self.start()
        mem, lat = {}, {}
        row["memory"], row["latency"] = mem, lat
        if not self.phase(mem, "idle", lambda: self.measure("idle")):  # fresh start, empty transcript
            return row
        self.workload()
        for slot in self.slots:
            slot["result"]["id"] = slot.get("id")
        if not self.phase(mem, "awake", lambda: self.measure("awake")):
            return row
        self.phase(lat, "awake_key_to_paint_ms", self.paints)
        if self.mode == "stock":
            return row
        for slot in self.slots:
            slot["result"]["id"] = slot["id"]
        ok = self.phase(mem, "awake_detached", lambda: self.detach_all_and_measure("awake_detached"))
        ok = ok and self.phase(lat, "reattach_ms", lambda: parallel(self.reattach, self.slots))
        ok = ok and self.phase(lat, "nap_ms", self.nap_all)
        ok = ok and self.phase(mem, "napped", lambda: self.measure("napped"))
        ok = ok and self.phase(lat, "wake_ms", lambda: parallel(self.wake, self.slots))
        ok = ok and self.phase(lat, "woken_state", lambda: self.expect_states("awake", True))
        ok = ok and self.phase(mem, "woken", lambda: self.measure("woken"))
        ok = ok and self.phase(lat, "woken_key_to_paint_ms", self.paints)
        ok = ok and self.phase(lat, "renap_ms", self.nap_all)
        ok and self.phase(mem, "napped_detached", lambda: self.detach_all_and_measure("napped_detached"))
        return row

    def nap_all(self):
        started = CLOCK()
        parallel(lambda s: self.transition("nap", s), self.slots)
        self.expect_states("napped", True)
        return ms(CLOCK() - started)

    def detach_all_and_measure(self, label):
        parallel(lambda s: self.transition("detach", s), self.slots)
        self.expect_states("awake" if label == "awake_detached" else "napped", False)
        deadline = CLOCK() + 15 * 10**9
        while not all(self.pane_dead(s) for s in self.slots):
            if CLOCK() > deadline:
                raise RuntimeError("attached clients did not exit after detach")
            time.sleep(0.05)
        return self.measure(label, clients=False)

    def close(self):
        try:
            if self.broker and self.broker.poll() is None:
                try:
                    for entry in self.light("list")["sessions"]:
                        try:
                            self.light("kill", entry["id"])
                        except RuntimeError:
                            pass
                except RuntimeError:
                    pass
                self.broker.terminate()
                try:
                    self.broker.wait(timeout=5)
                except sp.TimeoutExpired:
                    self.broker.kill()
                    self.broker.wait()
        finally:
            self.tmux("kill-server", check=False)
            time.sleep(0.2)
            for pid in self.seen_pids:  # anything we measured must not outlive the cohort
                try:
                    os.kill(pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass


# ---------------------------------------------------------------- main


def metadata(args):
    host = {
        "system": sys.platform,
        "machine": os.uname().machine,
        "release": os.uname().release,
        "logical_cpus": os.cpu_count(),
    }
    if sys.platform == "darwin":
        for key in ("hw.memsize", "hw.model", "machdep.cpu.brand_string"):
            host[key] = command(["/usr/sbin/sysctl", "-n", key]).stdout.strip()
        host["macos"] = command(["/usr/bin/sw_vers", "-productVersion"]).stdout.strip()
    artifacts = {"pi_cli": args.pi, "host_lock": LOCK, "driver": __file__, "fixture": FIXTURE}
    if not args.stock_only:
        artifacts.update(light=args.light, lightd=args.lightd, pi_host=args.host)
    commit = command(["git", "rev-parse", "--short", "HEAD"], cwd=REPO, check=False).stdout.strip()
    return {
        "host": host,
        "pi": PI_PIN,
        "node": NODE_PIN,
        "node_path": str(args.node),
        "git_head": commit,
        "sha256": {key: digest(path) for key, path in artifacts.items()},
        "argv": sys.argv,
        "settle_s": args.settle,
        "counts": args.counts,
        "reps": args.reps,
        "keys_per_session": args.keys,
        "pi_host_path": None if args.stock_only else str(args.host),
        "terminal": {
            "name": "xterm-256color",
            "cols": WIDTH,
            "rows": HEIGHT,
            "tmux": command([args.tmux, "-V"]).stdout.strip(),
            "tmux_socket": TMUX_SOCKET,
            "poll_s": POLL_S,
        },
        "python": sys.version.split()[0],
        "workload": "one `fixture long <marker>` turn per session",
    }


def exec_gated(gate, id_file, argv):
    if id_file != "-":
        fd = os.open(id_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.set_inheritable(fd, True)
        os.environ["LIGHT_ID_FD"] = str(fd)
    limit = CLOCK() + TIMEOUT_S * 10**9
    while not Path(gate).exists() and CLOCK() < limit:
        time.sleep(0.002)
    if not Path(gate).exists():
        raise SystemExit("benchmark gate not released")
    os.execv(argv[0], argv)


def median(values):
    return statistics.median(values) if values else None


def pctl(values, q):
    values = sorted(values)
    return values[min(len(values) - 1, round(q * (len(values) - 1)))] if values else None


def fmt(value, digits=1):
    return "–" if value is None else f"{value:.{digits}f}"


CONFIGS = [
    ("stock", "idle"),
    ("light", "idle"),
    ("stock", "awake"),
    ("light", "awake"),
    ("light", "awake_detached"),
    ("light", "napped"),
    ("light", "woken"),
    ("light", "napped_detached"),
]
CONFIG_NAMES = {
    ("stock", "idle"): "stock, fresh start (empty transcript)",
    ("light", "idle"): "light, fresh start (empty transcript)",
    ("stock", "awake"): "stock (N pi in tmux)",
    ("light", "awake"): "light-awake (attached)",
    ("light", "awake_detached"): "light-awake-detached",
    ("light", "napped"): "light-napped (attached)",
    ("light", "woken"): "light-woken (after wake)",
    ("light", "napped_detached"): "light-napped-detached",
}


def role(row, broker_pid):
    if row["name"] == "lightd":
        return "broker"
    if row["name"] == "light":
        return "client"
    if row["ppid"] == broker_pid:
        return "host"
    return "pi" if broker_pid is None else "other"


def report(rows, meta, path):
    samples = [r for r in rows if r.get("kind") == "sample"]
    counts = sorted({r["concurrency"] for r in samples if r["mode"] != "floor"})

    def collect(mode, phase, n, metric):
        out = []
        for r in samples:
            m = r.get("memory", {}).get(phase)
            if r["mode"] == mode and r["concurrency"] == n and m:
                out.append(metric(m))
        return out

    def table(title, metric, per_session=False):
        lines = [
            f"### {title}",
            "",
            "| config | " + " | ".join(f"N={n}" for n in counts) + " |",
            "|---|" + "---:|" * len(counts),
        ]
        for key in CONFIGS:
            cells = []
            for n in counts:
                vals = collect(*key, n, metric)
                v = median(vals)
                cells.append(f"{fmt(v / n if per_session else v)} (n={len(vals)})" if vals else "–")
            if any(c != "–" for c in cells):
                lines.append(f"| {CONFIG_NAMES[key]} | " + " | ".join(cells) + " |")
        return lines + [""]

    rss = lambda m: m["rss_kib"] / 1024
    fp = lambda m: m["physical_footprint_bytes"] / MIB
    out = [
        f"# Light vs stock Pi benchmark, {meta['utc'][:10]}",
        "",
        *(
            [
                "> **Stub host** (`tests/fixtures/stub-host.mjs`): light rows prove plumbing only, they are not Pi and not comparable to stock.",
                "",
            ]
            if (meta.get("pi_host_path") or "").endswith("stub-host.mjs")
            else []
        ),
        (
            "Medians over repetitions (`n` = repetitions that completed the phase). Whole process trees: "
            "stock = N `pi` Node processes; light = `lightd` + N host Node processes (+ N `light` attach clients when attached). "
            "The tmux server is excluded from every config."
        ),
        "",
    ]
    out += table("Total RSS, MiB", rss) + table("Total phys_footprint, MiB (macOS `footprint`)", fp)
    out += table("phys_footprint per session, MiB", fp, per_session=True)
    if counts:
        base = {n: median(collect("stock", "awake", n, fp)) for n in counts}
        out += [
            "### phys_footprint vs stock (same N)",
            "",
            "| config | " + " | ".join(f"N={n}" for n in counts) + " |",
            "|---|" + "---:|" * len(counts),
        ]
        for key in CONFIGS:
            if key == ("stock", "awake"):
                continue
            cells = []
            for n in counts:
                v = median(collect(*key, n, fp))
                cells.append(f"{v / base[n]:.2f}x" if v and base.get(n) else "–")
            if any(c != "–" for c in cells):
                out.append(f"| {CONFIG_NAMES[key]} | " + " | ".join(cells) + " |")
        out.append("")
        top = counts[-1]
        out += [
            f"### Where the footprint sits at N={top} (median MiB phys_footprint by role)",
            "",
            "| config | broker | hosts / pi | attach clients | other |",
            "|---|---:|---:|---:|---:|",
        ]
        for key in CONFIGS:
            per_role = {k: [] for k in ("broker", "host", "pi", "client", "other")}
            for r in samples:
                m = r.get("memory", {}).get(key[1])
                if r["mode"] == key[0] and r["concurrency"] == top and m:
                    broker = next((x["pid"] for x in m["rows"] if x["name"] == "lightd"), None)
                    sums = {k: 0 for k in per_role}
                    for x in m["rows"]:
                        sums[role(x, broker)] += x["physical_footprint_bytes"] / MIB
                    for k, v in sums.items():
                        per_role[k].append(v)
            if per_role["broker"]:
                f = {k: fmt(median(per_role[k])) for k in ("broker", "client", "other")}
                out.append(
                    f"| {CONFIG_NAMES[key]} | {f['broker']} | {fmt(median([a + b for a, b in zip(per_role['host'], per_role['pi'])]))} | {f['client']} | {f['other']} |"
                )
        out.append("")

    def lat(mode, field, n=None):
        vals = []
        for r in samples:
            if r["mode"] == mode and (n is None or r["concurrency"] == n):
                v = r.get("latency", {}).get(field) if mode != "floor" else r.get(field)
                vals += [x for x in (v if isinstance(v, list) else [v]) if isinstance(x, (int, float))]
        return vals

    loads = [r["loadavg_before"][0] for r in samples if r.get("loadavg_before")]
    if loads:
        out += [
            (
                f"Machine load average (1 min) before each cohort: median {fmt(median(loads))}, max {fmt(max(loads))} "
                f"on {meta['host'].get('logical_cpus')} logical CPUs; a busy machine inflates latency, not memory."
            ),
            "",
        ]
    out += [
        "### Latency, ms (samples pooled across sessions and repetitions)",
        "",
        (
            "Key-to-paint = `tmux send-keys` process start until `tmux capture-pane` shows the character; the "
            "`cat` row is the floor of this probe (tmux + PTY echo, no Pi), so subtract it to estimate Pi's own share."
        ),
        "",
        "| metric | N | median | p95 | samples |",
        "|---|---:|---:|---:|---:|",
    ]
    floor = lat("floor", "key_to_paint_ms")
    out.append(f"| probe floor (`cat` pane) | 1 | {fmt(median(floor))} | {fmt(pctl(floor, 0.95))} | {len(floor)} |")
    for mode, field, label in [
        ("stock", "awake_key_to_paint_ms", "key-to-paint, stock"),
        ("light", "awake_key_to_paint_ms", "key-to-paint, light-awake"),
        ("light", "woken_key_to_paint_ms", "key-to-paint, light after wake"),
        ("light", "nap_ms", "nap (command until broker reports napped, all sessions)"),
        ("light", "wake_ms", "wake (`light wake` until correct frame repainted)"),
        ("light", "reattach_ms", "re-attach to awake session until correct frame"),
    ]:
        for n in counts:
            vals = lat(mode, field, n)
            if vals:
                out.append(f"| {label} | {n} | {fmt(median(vals))} | {fmt(pctl(vals, 0.95))} | {len(vals)} |")
    startup = [
        (mode, n, [s.get("start_to_ready_frame_ms") for s in r["sessions"] if s.get("start_to_ready_frame_ms")])
        for r in samples
        for mode, n in [(r["mode"], r["concurrency"])]
        if mode in ("stock", "light")
    ]
    for mode in ("stock", "light"):
        for n in counts:
            vals = [v for m, k, vs in startup if m == mode and k == n for v in vs]
            if vals:
                out.append(
                    f"| start until ready frame, {mode} (all N started at once) | {n} | {fmt(median(vals))} | {fmt(pctl(vals, 0.95))} | {len(vals)} |"
                )
    out.append("")
    errors = [(r["mode"], r["concurrency"], e) for r in samples for e in r.get("errors", [])] + [
        (r["mode"], r["concurrency"], {"phase": "cohort", "error": r["error"]}) for r in samples if r.get("error")
    ]
    if errors:
        out += (
            ["### Failed phases", ""] + [f"- {m} N={n} `{e['phase']}`: {e['error'][:300]}" for m, n, e in errors] + [""]
        )
    out += [
        "## Method",
        "",
        (
            f"- Pi {meta['pi']}, Node {meta['node']} (`{meta['node_path']}`), tmux `{meta['terminal']['tmux']}` on dedicated socket "
            f"`-L {meta['terminal']['tmux_socket']}`, terminal {meta['terminal']['cols']}x{meta['terminal']['rows']} xterm-256color, "
            f"git `{meta['git_head']}`."
        ),
        (
            f"- Host: {meta['host'].get('hw.model')}, {meta['host'].get('machdep.cpu.brand_string')}, macOS {meta['host'].get('macos')}, "
            f"{int(meta['host'].get('hw.memsize', 0)) // 2**30} GiB."
        ),
        (
            "- Fixture provider (`tests/fixtures/provider.mjs`, no network); synthetic sandbox HOME/agent/session dirs under /tmp; "
            "one distinct cwd per session; identical Pi args in every mode "
            "(`--offline --agent-dir D --session-dir S --no-extensions --no-skills --no-themes --no-context-files --no-prompt-templates "
            f"--extension tests/fixtures/provider.mjs --provider light-fixture --model {MODEL} --tools fixture_dialog`)."
        ),
        (
            "- Workload per session: type `fixture long mNN`, Enter, wait for `mNN-complete` on screen and the fixture's `agent_settled` event; "
            f"then settle {meta['settle_s']} s before each memory sample."
        ),
        (
            "- Memory: `ps` process tree below the roots (stock: pane processes; light: `lightd` + attached `light` clients, "
            "hosts are broker children) summed for RSS and `/usr/bin/footprint --format bytes --noCategories` `phys_footprint`."
        ),
        (
            "- Phase order per light cohort: awake attached -> key-to-paint -> detach all (awake-detached) -> re-attach -> nap all -> "
            "napped (attached) -> `light wake` -> woken -> key-to-paint -> nap + detach (napped-detached)."
        ),
        (
            "- Wake/re-attach latency requires the marker text to be re-emitted into the pane after the command (raw `pipe-pane` stream, ANSI stripped) "
            "as well as visible in `capture-pane`, so a stale screen cannot satisfy it. Resolution ~ the capture-pane poll cost (see the probe floor)."
        ),
        "",
        "Raw data: `" + path.with_suffix(".jsonl").name + "`.",
        "",
        "Command:",
        "",
        "```",
        " ".join(shlex.quote(a) for a in meta["argv"]),
        "```",
        "",
    ]
    path.write_text("\n".join(out))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--pi", default=str(REPO / "host/node_modules/.bin/pi"), help="Pi installed by the host npm lock"
    )
    parser.add_argument(
        "--node",
        default=os.environ.get("LIGHT_NODE", "node"),
        help=f"Node {NODE_PIN} (defaults to $LIGHT_NODE, else PATH)",
    )
    parser.add_argument("--tmux", default="tmux")
    parser.add_argument("--light", default=str(REPO / "target/release/light"))
    parser.add_argument("--lightd", default=str(REPO / "target/release/lightd"))
    parser.add_argument(
        "--host",
        type=Path,
        help="host entry (default $LIGHT_PI_HOST, else host/light-host.mjs; "
        "falls back to tests/fixtures/stub-host.mjs with a warning if the real host is missing)",
    )
    parser.add_argument("--stock-only", action="store_true", help="diagnostic: skip the light modes")
    parser.add_argument("--counts", nargs="+", type=int, choices=[1, 5, 10], default=[1, 5, 10])
    parser.add_argument("--reps", type=int, default=3, help="repetitions per (mode, N); the report takes medians")
    parser.add_argument("--keys", type=int, default=5, choices=range(1, 21), help="timed keystrokes per session")
    parser.add_argument("--settle", type=float, default=5, help="seconds to wait before each memory sample")
    parser.add_argument("--quick", action="store_true", help="smoke mode: N=1, 1 rep, short settle, 3 keys")
    parser.add_argument(
        "--output", type=Path, help="JSONL path (default benchmarks/results/<date>.jsonl; never overwritten)"
    )
    parser.add_argument("--report", type=Path, help="only regenerate the Markdown report from this JSONL, then exit")
    args = parser.parse_args()
    if args.report:
        rows = [json.loads(line) for line in args.report.read_text().splitlines()]
        report(rows[1:], rows[0], args.report.with_suffix(".md"))
        return
    if args.quick:
        args.counts, args.reps, args.settle, args.keys = [1], 1, 2, 3
    args.pi, args.tmux = map(executable, (args.pi, args.tmux))
    args.node = real_node(args.node)
    package = json.loads((args.pi.parents[2] / "package.json").read_text())
    lock = json.loads(LOCK.read_text())["packages"]["node_modules/@earendil-works/pi-coding-agent"]
    if (package.get("name"), package.get("version"), lock.get("version")) != (
        "@earendil-works/pi-coding-agent",
        PI_PIN,
        PI_PIN,
    ):
        parser.error(f"--pi must resolve to the locked published Pi {PI_PIN} CLI")
    if command([args.node, "--version"]).stdout.strip() != NODE_PIN:
        parser.error(f"--node must resolve to {NODE_PIN}")
    if len(set(args.counts)) != len(args.counts) or max(args.counts) > MAX_SESSIONS:
        parser.error("counts cannot repeat or exceed 10 sessions")
    if not args.stock_only:
        args.light, args.lightd = map(executable, (args.light, args.lightd))
        if args.host is None:
            args.host = Path(os.environ.get("LIGHT_PI_HOST") or REPO / "host/light-host.mjs")
            if not args.host.exists():
                print(
                    f"warning: {args.host} missing, benchmarking the stub host (plumbing only, no Pi)", file=sys.stderr
                )
                args.host = REPO / "tests/fixtures/stub-host.mjs"
        args.host = args.host.resolve(strict=True)
    if command([args.tmux, "-L", TMUX_SOCKET, "list-sessions"], check=False).returncode == 0:
        parser.error(f"tmux socket -L {TMUX_SOCKET} already has a server; refusing to share it")
    if args.output is None:
        results = REPO / "benchmarks/results"
        results.mkdir(exist_ok=True)
        stem = datetime.now().strftime("%Y-%m-%d") + ("-quick" if args.quick else "")
        args.output = results / f"{stem}.jsonl"
        suffix = 1
        while args.output.exists() or args.output.with_suffix(".md").exists():
            suffix += 1
            args.output = results / f"{stem}-{suffix}.jsonl"

    def stop(signum, _):
        raise KeyboardInterrupt(f"interrupted by signal {signum}")

    signal.signal(signal.SIGTERM, stop)
    meta = {"kind": "meta", "schema": 3, "utc": datetime.now(timezone.utc).isoformat(), **metadata(args)}
    rows = [meta]
    with args.output.open("x", encoding="utf-8") as output:

        def record(row):
            rows.append(row)
            output.write(json.dumps(row, separators=(",", ":")) + "\n")
            output.flush()

        output.write(json.dumps(meta, separators=(",", ":")) + "\n")
        output.flush()
        try:
            plan = [("floor", 1)] + [
                (m, n) for n in args.counts for m in ("stock", "light") if not (args.stock_only and m == "light")
            ]
            for rep in range(1, args.reps + 1):
                for mode, count in plan if rep % 2 else plan[:1] + plan[1:][::-1]:
                    with tempfile.TemporaryDirectory(prefix="lb-", dir="/tmp") as tmp:
                        cohort = Cohort(args, Path(tmp), count, mode)
                        row = {
                            "kind": "sample",
                            "mode": mode,
                            "rep": rep,
                            "concurrency": count,
                            "loadavg_before": os.getloadavg(),
                        }
                        print(f"rep {rep}/{args.reps}: {mode} N={count}", flush=True)
                        try:
                            row.update(cohort.sample())
                        except Exception as error:  # noqa: BLE001 -- a failed cohort is recorded and the run continues
                            row["error"] = f"{type(error).__name__}: {error}"[:1500]
                        finally:
                            cohort.close()
                        record({**row, "loadavg_after": os.getloadavg()})
        finally:
            report(rows[1:], meta, args.output.with_suffix(".md"))
            print(f"wrote {args.output} and {args.output.with_suffix('.md')}")


if __name__ == "__main__":
    if len(sys.argv) >= 5 and sys.argv[1] == "--gate":
        exec_gated(sys.argv[2], sys.argv[3], sys.argv[4:])
    main()
