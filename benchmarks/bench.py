#!/usr/bin/env python3
"""Light benchmark runner: memory, startup and key-to-paint latency of stock Pi and Light over a fixture matrix.

`bench.py run MATRIX.json` runs every cell (host x extension count) of the matrix and writes one JSON result plus a
Markdown report; `bench.py report RESULT.json` re-renders the report. Method, matrix format and gates:
benchmarks/README.md. Everything OS-specific (macOS or Linux) is in benchmarks/procmem.py.
"""

import argparse
import hashlib
import json
import os
import shutil
import signal
import statistics
import subprocess as sp
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import procmem

OS = procmem.current()  # the one OS-specific seam: process listing and per-process memory
REPO = Path(__file__).resolve().parents[1]
PROVIDER = REPO / "tests/real-extensions/provider.mjs"
LOCK = REPO / "host/package-lock.json"
CLOCK = time.monotonic_ns
MODEL = "synthetic-v1"
WIDTH, HEIGHT = 100, 30
POLL_S = 0.002
TIMEOUT_S = 120
NAP_QUIET_MS = 60_000  # lightd's default quiet period before a session naps (NAP_AFTER_IDLE_MS in src/config.rs)
WAKE_KEYS, WAKE_RETRY_S = 3, 5  # a napped session gets up to this many keys, this many seconds apart
NAP_FAST_MS = 2_000  # what the latency phase sets, so each wake need not wait a minute
PI_PIN, NODE_PIN = "1.9.0", "v24.16.0"
READY = "FIXTURE-READY"
MIB = 1024 * 1024
HOSTS = ("stock", "dedicated", "shared")
PHASES = ("startup", "memory", "churn", "latency")
KEYS = "abcdefghijklmnop"
SAMPLES = 3  # memory samples per measurement; the median is kept
GATE_SESSIONS = 10
GATES = {"footprint_ratio": 2.0, "p99_ms": 100.0, "retained_mib": 1.0}


def command(argv, env=None, cwd=None, check=True, timeout=30):
    return sp.run(
        [str(a) for a in argv], env=env, cwd=cwd, check=check, timeout=timeout, text=True, capture_output=True
    )


def ms(delta_ns):
    return round(delta_ns / 1e6, 3)


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def executable(value):
    found = shutil.which(str(value))
    if not found:
        raise SystemExit(f"Executable not found: {value}")
    return Path(found).resolve()


def real_node(value):
    """Resolve version-manager shims to the real binary so process trees contain no wrapper shell."""
    return Path(command([executable(value), "-p", "process.execPath"]).stdout.strip()).resolve()


def loadavg():
    return [round(v, 2) for v in os.getloadavg()]


def median(values):
    return statistics.median(values) if values else None


def pctl(values, q):
    values = sorted(values)
    return values[min(len(values) - 1, round(q * (len(values) - 1)))] if values else None


# ---------------------------------------------------------------- process accounting


def tree(roots, home):
    """Whole process tree of `roots` plus detached daemons carrying the sandbox HOME; see procmem.build_tree."""
    return procmem.build_tree(OS.rows(), roots, OS.env_pids(home))


def role(row, broker, hosts):
    if row["name"] == "lightd":
        return "broker"
    if row["name"] == "light":
        return "client"
    if row["pid"] in hosts:
        return "host" if broker else "pi"
    return "daemon" if row["outside"] else "child"


def memory(roots, home, broker=None, hosts=(), attempts=3):
    """Sum RSS and the OS memory metric (OS.metric) over the whole tree. Short-lived processes can exit between the
    listing and the read, and zombies (`<defunct>`, not yet reaped) have no memory to read; both are left out and
    named in `vanished`."""
    for attempt in range(attempts):
        rows = tree(roots, home)
        values = OS.read([r["pid"] for r in rows])
        missing = {r["pid"] for r in rows} - values.keys()
        live = {pid for pid, (_, _, name) in OS.rows().items() if name != procmem.ZOMBIE}
        if missing & live:
            if attempt == attempts - 1:
                names = [f"{r['pid']} {r['name']}" for r in rows if r["pid"] in missing]
                raise RuntimeError(f"{OS.metric} could not read live processes: {names}")
            time.sleep(0.5)
            continue
        names = {r["pid"]: r["name"] for r in rows}
        vanished = [f"{r['name']} (child of {names.get(r['ppid'], r['ppid'])})" for r in rows if r["pid"] in missing]
        rows = [r for r in rows if r["pid"] in values]
        by_role = {}
        for row in rows:
            row["footprint_bytes"] = values[row["pid"]]
            row["role"] = role(row, broker, hosts)
            by_role[row["role"]] = by_role.get(row["role"], 0) + row["footprint_bytes"]
        return {
            "footprint_bytes": sum(values.values()),
            "rss_kib": sum(r["rss_kib"] for r in rows),
            "by_role": by_role,
            "processes": rows,
            "vanished": vanished,
        }


# ---------------------------------------------------------------- one sandbox per cell


class Sandbox:
    """A synthetic HOME with the cell's extensions in settings.json; caches live inside it so cold means empty."""

    def __init__(self, root, packages):
        self.root = root
        self.home, self.tmp, self.cache = root / "home", root / "tmp", root / "vm-cache"
        agent = self.home / ".pi/agent"
        agent.mkdir(parents=True, mode=0o700)
        settings = {
            "tuiMode": "fullscreen",
            "quietStartup": True,
            "fullscreenExitOutput": "resume-hint",
            "packages": [str(p) for p in packages],
        }
        (agent / "settings.json").write_text(json.dumps(settings, indent=2))
        self.clear_caches()

    def clear_caches(self):
        """Empty TMPDIR (Pi's jiti cache) and LIGHT_VM_CACHE (the shared host's transform cache)."""
        for d in (self.tmp, self.cache):
            shutil.rmtree(d, ignore_errors=True)
            d.mkdir(mode=0o700)

    def kill_strays(self):
        for pid in OS.env_pids(self.home):
            try:
                os.kill(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass


class Cohort:
    """One broker (Light) or none (stock), one tmux server, and the sessions opened in it, each in its own pane."""

    def __init__(self, args, sandbox, host, tag, extensions=()):
        self.args, self.sandbox, self.host = args, sandbox, host
        self.extensions = [arg for path in extensions for arg in ("--extension", path)]
        self.root = Path(tempfile.mkdtemp(prefix=f"{tag}-", dir=sandbox.root))
        self.broker = None
        self.slots, self.seen = [], set()
        self.socket = f"lb{os.getpid()}"
        home = sandbox.home
        self.env = {
            "HOME": str(home),
            "USERPROFILE": str(home),
            "XDG_CONFIG_HOME": str(home / ".config"),
            "XDG_DATA_HOME": str(home / ".local/share"),
            "XDG_CACHE_HOME": str(home / ".cache"),
            "XDG_STATE_HOME": str(home / ".local/state"),
            "TMPDIR": str(sandbox.tmp),
            "SHELL": "/bin/sh",
            "LANG": OS.lang,
            "LC_ALL": OS.lang,
            "TZ": "UTC",
            "TERM": "xterm-256color",
            "COLORTERM": "truecolor",
            "PI_OFFLINE": "1",
            "PI_SKIP_VERSION_CHECK": "1",
            "LIGHT_SOCKET": str(self.root / "l.sock"),
            "LIGHT_NODE": str(args.node),
            "LIGHT_HOST_MODEL": host if host != "stock" else "dedicated",
            "LIGHT_VM_CACHE": str(sandbox.cache),
            "PATH": f"{args.node.parent}:/usr/bin:/bin:/usr/sbin:/sbin",
        }
        self.tmux_args = [str(args.tmux), "-L", self.socket, "-f", "/dev/null"]

    # --- plumbing
    def tmux(self, *words, check=True):
        return command([*self.tmux_args, *words], self.env, self.root, check=check)

    def light(self, *words):
        result = command([self.args.light, *words], self.env, self.root, check=False)
        if result.returncode != 0:
            raise RuntimeError(f"light {' '.join(words)} failed: {result.stdout.strip()} {result.stderr.strip()}")
        return json.loads(result.stdout)

    def start(self):
        self.tmux("new-session", "-d", "-s", "control", "-x", WIDTH, "-y", HEIGHT, "/bin/sleep", "86400")
        for option, value in (("default-terminal", "xterm-256color"), ("status", "off"), ("remain-on-exit", "on")):
            self.tmux("set-option", "-g", option, value)
        if self.host == "stock":
            return
        with (self.root / "lightd.log").open("wb") as log:
            self.broker = sp.Popen(
                [self.args.lightd], cwd=self.root, env=self.env, stdin=sp.DEVNULL, stdout=log, stderr=sp.STDOUT
            )
        limit = CLOCK() + TIMEOUT_S * 10**9
        while CLOCK() < limit and self.broker.poll() is None:
            if Path(self.env["LIGHT_SOCKET"]).is_socket():
                try:
                    if self.light("ls", "--json").get("sessions") == []:
                        return
                except RuntimeError:
                    pass
            time.sleep(0.02)
        raise RuntimeError(f"broker did not start: {(self.root / 'lightd.log').read_text()[-1000:]}")

    def stop(self):
        try:
            if self.broker and self.broker.poll() is None:
                self.broker.terminate()
                try:
                    self.broker.wait(timeout=10)
                except sp.TimeoutExpired:
                    self.broker.kill()
                    self.broker.wait()
        finally:
            self.tmux("kill-server", check=False)
            time.sleep(0.2)
            for pid in self.seen:  # anything we measured must not outlive the cohort
                try:
                    os.kill(pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
            self.sandbox.kill_strays()

    def screen(self, slot):
        return self.tmux("capture-pane", "-p", "-t", slot["pane"]).stdout

    def dead(self, slot):
        return self.tmux("display-message", "-p", "-t", slot["pane"], "#{pane_dead}").stdout.strip() == "1"

    def send(self, slot, *keys, literal=False):
        self.tmux("send-keys", "-t", slot["pane"], *(("-l",) if literal else ()), *keys)

    def visible(self, slot, markers, since, timeout=TIMEOUT_S):
        """ms from `since` until every marker is on the pane's screen."""
        frame = ""
        while CLOCK() < since + timeout * 10**9:
            frame = self.screen(slot)
            if all(m in frame for m in markers):
                return ms(CLOCK() - since)
            if self.dead(slot):
                status = self.tmux("display-message", "-p", "-t", slot["pane"], "#{pane_dead_status}").stdout.strip()
                history = self.tmux("capture-pane", "-p", "-J", "-S", "-200", "-t", slot["pane"]).stdout.strip()
                raise RuntimeError(f"{slot['name']} exited ({status}) before {markers}: {history[-1500:]!r}")
            time.sleep(POLL_S)
        raise RuntimeError(f"no {markers} in {slot['name']} after {timeout}s: {frame.strip()[-1500:]!r}")

    def settled(self, slot):
        path = slot["control"] / "events.jsonl"
        return path.read_text().count('"type":"settled"') if path.exists() else 0

    def wait_for(self, predicate, what, timeout=TIMEOUT_S):
        limit = CLOCK() + timeout * 10**9
        while not predicate():
            if CLOCK() > limit:
                raise RuntimeError(f"timed out waiting for {what}")
            time.sleep(0.02)

    # --- sessions
    def open(self):
        """Start one session in a new pane; ms from launch until the fixture's READY status is painted."""
        ordinal = len(self.slots) + 1
        name = f"s{ordinal:02d}"
        slot = {"name": name, "marker": f"m{ordinal:02d}", "cwd": self.root / name, "control": self.root / f"{name}-c"}
        for d in (slot["cwd"], slot["control"]):
            d.mkdir(mode=0o700)
        pi = [
            "--offline",
            "--no-context-files",
            "--extension",
            PROVIDER,
            *self.extensions,
            "--provider",
            "light-fixture",
            "--model",
            MODEL,
        ]
        id_file = self.root / f"{name}.id"
        target = [self.args.node, self.args.pi] if self.host == "stock" else [self.args.light, "--"]
        launcher = [sys.executable, Path(__file__).resolve(), "_launch", id_file if self.host != "stock" else "-"]
        started = CLOCK()
        pane, pid = self.tmux(
            "new-session",
            "-d",
            "-s",
            name,
            "-x",
            WIDTH,
            "-y",
            HEIGHT,
            "-c",
            slot["cwd"],
            "-e",
            f"PI_TEST_CONTROL={slot['control']}",
            "-P",
            "-F",
            "#{pane_id} #{pane_pid}",
            *launcher,
            *target,
            *pi,
        ).stdout.split()
        slot.update(pane=pane, pid=int(pid))
        self.slots.append(slot)
        slot["start_ms"] = self.visible(slot, [READY, MODEL], started)
        if self.host != "stock":
            self.wait_for(lambda: id_file.exists() and id_file.read_text().strip(), f"{name} session id")
            slot["id"] = id_file.read_text().strip()
        return slot

    def turn(self, slot):
        """One completed `fixture long` turn (256 KiB reply), until the agent settles."""
        prompt = f"fixture long {slot['marker']}"
        before = self.settled(slot)
        self.send(slot, prompt, literal=True)
        self.visible(slot, [prompt], CLOCK())
        started = CLOCK()
        self.send(slot, "Enter")
        self.visible(slot, [f"{slot['marker']}-complete", READY], started)
        self.wait_for(lambda: self.settled(slot) > before, f"{slot['name']} to settle")
        slot["turn_ms"] = ms(CLOCK() - started)

    def close(self, slot):
        """/quit, as a user would; wait for the pane to exit and (Light) the broker to drop the session."""
        self.send(slot, "/quit", literal=True)
        self.visible(slot, ["/quit"], CLOCK())
        self.send(slot, "Enter")
        self.wait_for(lambda: self.dead(slot), f"{slot['name']} to exit")
        if self.host != "stock":
            self.wait_for(lambda: slot["id"] not in self.ids(), f"broker to drop {slot['name']}")
        slot["closed"] = True

    def ids(self):
        return {row["id"] for row in self.light("ls", "--json")["sessions"]}

    def renderer(self, slot):
        rows = {row["id"]: row for row in self.light("ls", "--json")["sessions"]}
        return rows[slot["id"]].get("renderer")

    def nap_quiet(self, quiet_ms=None):
        """Have the running lightd nap sessions after `quiet_ms` of quiet (its default when None) via `light reload`."""
        env = dict(self.env)
        if quiet_ms is not None:
            env["LIGHT_NAP_IDLE_MS"] = str(quiet_ms)
        result = command([self.args.light, "reload"], env, self.root, check=False)
        if result.returncode != 0:
            raise RuntimeError(f"light reload failed: {result.stdout.strip()} {result.stderr.strip()}")

    def nap_wake(self, slot):
        """Leave the session alone until lightd naps it (after a quiet period, whatever has focus), then type a key
        and time the renderer's return. A key that does not wake the session is typed again (a user would); returns
        (ms from the first key, keys typed)."""
        self.wait_for(lambda: self.renderer(slot) == "napped", f"{slot['name']} to nap")
        started = CLOCK()
        for typed in range(1, WAKE_KEYS + 1):
            self.send(slot, "x", literal=True)
            limit = CLOCK() + WAKE_RETRY_S * 10**9
            while self.renderer(slot) != "awake":
                if CLOCK() > limit:
                    break
                time.sleep(0.02)
            else:
                return ms(CLOCK() - started), typed
        row = {r["id"]: r for r in self.light("ls", "--json")["sessions"]}.get(slot["id"])
        log = (self.root / "lightd.log").read_text()[-600:]
        raise RuntimeError(
            f"{slot['name']} did not wake after {WAKE_KEYS} keys; session {row}; lightd.log ends: {log!r}"
        )

    def live(self):
        return [s for s in self.slots if not s.get("closed")]

    def measure(self, label, samples=SAMPLES):
        """Settle, then take `samples` whole-tree samples a second apart and keep the median (V8 GC timing moves
        single samples by tens of MiB); every total is kept in `samples_bytes`."""
        time.sleep(self.args.settle)
        taken = []
        for i in range(samples):
            if i:
                time.sleep(1)
            roots = [s["pid"] for s in self.live()]
            hosts = set(roots)
            if self.broker:
                roots.append(self.broker.pid)
                hosts = {pid for pid, (parent, _, _) in OS.rows().items() if parent == self.broker.pid}
            taken.append(memory(roots, self.sandbox.home, self.broker and self.broker.pid, hosts))
            self.seen |= {row["pid"] for row in taken[-1]["processes"]}
        sample = sorted(taken, key=lambda t: t["footprint_bytes"])[len(taken) // 2]
        sample.update(
            phase=label,
            sessions=len(self.live()),
            samples_bytes=[t["footprint_bytes"] for t in taken],
            loadavg=loadavg(),
        )
        return sample


class Typist(threading.Thread):
    """Types into one session while `during(action)` runs; each sample is ms from `send-keys` until the key is painted."""

    def __init__(self, cohort, slot):
        super().__init__(daemon=True)
        self.cohort, self.slot = cohort, slot
        self.active, self.done, self.busy = threading.Event(), threading.Event(), threading.Lock()
        self.samples, self.error = [], None

    def run(self):
        while not self.done.is_set() and not self.error:
            if self.active.wait(0.05):
                with self.busy:
                    if self.active.is_set():
                        try:
                            self.round()
                        except Exception as error:  # noqa: BLE001 -- surfaced by during()
                            self.error = error

    def round(self):
        cohort, slot = self.cohort, self.slot
        prefix = f"kp{slot['marker']}-"
        cohort.send(slot, prefix, literal=True)
        cohort.visible(slot, [prefix], CLOCK())
        text = prefix
        for char in KEYS:
            if not self.active.is_set():
                break
            text += char
            started = CLOCK()
            cohort.send(slot, char, literal=True)
            self.samples.append(cohort.visible(slot, [text], started))
        cohort.send(slot, "C-u")
        cohort.wait_for(lambda: prefix not in cohort.screen(slot), "draft to clear")

    def during(self, action):
        """Run action() while typing; return (its result, the key-to-paint samples taken meanwhile)."""
        first = len(self.samples)
        self.active.set()
        try:
            result = action()
        finally:
            self.active.clear()
            with self.busy:  # the round in flight finishes and clears its draft
                pass
        if self.error:
            raise RuntimeError(f"typist failed: {self.error}")
        return result, self.samples[first:]

    def finish(self):
        self.done.set()
        self.join(timeout=TIMEOUT_S)


# ---------------------------------------------------------------- one cell


def run_cell(args, matrix, host, count, packages):
    cell = {"host": host, "extensions": count, "errors": [], "loadavg_before": loadavg()}
    started = time.time()
    root = Path(tempfile.mkdtemp(prefix="lb-", dir="/tmp"))
    sandbox = Sandbox(root, packages[:count])
    phases, top = matrix["phases"], max(matrix["sessions"])
    try:
        if "startup" in phases:
            cell["startup"] = startup(args, sandbox, host, matrix["startupRuns"])
        if {"memory", "churn", "latency"} & set(phases):
            if "startup" not in phases:
                startup(args, sandbox, host, 0)  # memory is measured with warm caches, as after any first start
            fill(args, matrix, sandbox, host, top, cell)
    except Exception as error:  # noqa: BLE001 -- a failed cell is recorded, the matrix continues
        cell["errors"].append(f"{type(error).__name__}: {error}"[:2000])
    finally:
        sandbox.kill_strays()
        if not args.keep:
            shutil.rmtree(root, ignore_errors=True)
    cell["loadavg_after"] = loadavg()
    cell["seconds"] = round(time.time() - started, 1)
    return cell


def startup(args, sandbox, host, runs):
    """Cold: empty caches, fresh broker and host. Warm: same, with the caches the previous start wrote. The cold
    start's footprint is kept too: filling the shared host's transform cache can leave its heap far larger."""
    out = {"cold_ms": None, "cold_footprint_bytes": None, "warm_ms": []}
    sandbox.clear_caches()
    for run in range(runs + 1):
        cohort = Cohort(args, sandbox, host, f"start{run}")
        try:
            cohort.start()
            slot = cohort.open()
            if run == 0:
                out["cold_ms"] = slot["start_ms"]
                out["cold_footprint_bytes"] = cohort.measure("cold")["footprint_bytes"]
            else:
                out["warm_ms"].append(slot["start_ms"])
        finally:
            cohort.stop()
    return out


def fill(args, matrix, sandbox, host, top, cell):
    """Open sessions one by one up to `top` (one turn each), sample memory at each checkpoint, then churn.

    With the latency phase, the first session is typed into while each later session starts (and, Light, while
    sessions wake from a nap); typing stops for memory samples."""
    phases, checkpoints = matrix["phases"], set(matrix["sessions"])
    cohort = Cohort(args, sandbox, host, "fill")
    cell["memory"], cell["fill"] = [], []
    typist = None
    try:
        cohort.start()
        latency = {"start": [], "wake": [], "wake_ms": [], "wake_keys": []}
        for k in range(1, top + 1):
            if typist:
                slot, samples = typist.during(cohort.open)
                latency["start"] += samples
            else:
                slot = cohort.open()
            cohort.turn(slot)
            cell["fill"].append({"session": k, "start_ms": slot["start_ms"], "turn_ms": slot["turn_ms"]})
            if k == 1 and "latency" in phases:
                typist = Typist(cohort, slot)
                typist.start()
            if k in checkpoints:
                cell["memory"].append(cohort.measure("awake"))
        if typist:
            if host != "stock":
                # Memory samples are done; only the wakes run with a short quiet period, and it is put back after.
                cohort.nap_quiet(NAP_FAST_MS)
                latency["nap_quiet_ms"] = NAP_FAST_MS
                try:
                    for slot in cohort.live()[1 : 1 + matrix["wakes"]]:
                        (wake_ms, keys), samples = typist.during(lambda s=slot: cohort.nap_wake(s))
                        latency["wake_ms"].append(wake_ms)
                        latency["wake_keys"].append(keys)
                        latency["wake"] += samples
                finally:
                    cohort.nap_quiet()
            cell["latency"] = latency
        if "churn" in phases:
            cell["churn"] = churn(cohort, matrix["churnRounds"])
    finally:
        if typist:
            typist.finish()
        cohort.stop()


def slope(points):
    """Least-squares slope of y over x and its standard error, or (None, None) with too few points."""
    n = len(points)
    if n < 2:
        return None, None
    mx, my = sum(x for x, _ in points) / n, sum(y for _, y in points) / n
    sxx = sum((x - mx) ** 2 for x, _ in points)
    b = sum((x - mx) * (y - my) for x, y in points) / sxx
    if n < 3:
        return b, None
    residual = sum((y - my - b * (x - mx)) ** 2 for x, y in points)
    return b, (residual / (n - 2) / sxx) ** 0.5


def churn(cohort, rounds):
    """Open one extra session and sample, then `rounds` times close that session, open a fresh one in its place,
    run its turn and sample. Closing the session just opened keeps the replacement like for like: the oldest
    session (the latency typist) is larger, and idle sessions shrink as V8 trims their heaps. Retained memory per
    closed session is the slope of footprint over sessions closed so far, so one noisy sample cannot decide it.
    Then close half the sessions and sample again."""
    slot = cohort.open()
    cohort.turn(slot)
    totals = [(0, cohort.measure("churn-base")["footprint_bytes"])]
    after = None
    for i in range(1, rounds + 1):
        cohort.close(slot)
        slot = cohort.open()
        cohort.turn(slot)
        after = cohort.measure("churned")
        totals.append((i, after["footprint_bytes"]))
    per_closed, stderr = slope(totals)
    live = cohort.live()
    for closing in live[: len(live) // 2]:
        cohort.close(closing)
    return {
        "rounds": rounds,
        "totals_bytes": [t for _, t in totals],
        "retained_per_closed_bytes": per_closed,
        "retained_stderr_bytes": stderr,
        "after": after,
        "closed_half": cohort.measure("closed-half"),
    }


# ---------------------------------------------------------------- matrix and main


def load_matrix(path):
    path = Path(path).resolve()
    matrix = json.loads(path.read_text())
    defaults = {"phases": list(PHASES), "startupRuns": 3, "churnRounds": 10, "wakes": 3, "settleSeconds": 5}
    unknown = set(matrix) - {"name", "description", "extensionSet", "hosts", "extensions", "sessions", *defaults}
    if unknown:
        raise SystemExit(f"{path}: unknown matrix keys {sorted(unknown)}")
    matrix = {**defaults, **matrix}
    for key in ("name", "extensionSet", "hosts", "extensions", "sessions"):
        if key not in matrix:
            raise SystemExit(f"{path}: missing {key!r}")
    if set(matrix["hosts"]) - set(HOSTS) or set(matrix["phases"]) - set(PHASES):
        raise SystemExit(f"{path}: hosts must be among {HOSTS}, phases among {PHASES}")
    set_path = (path.parent / matrix["extensionSet"]).resolve()
    extension_set = json.loads(set_path.read_text())
    base = (set_path.parent / extension_set.get("root", ".")).resolve()
    packages = [(base / p).resolve() for p in extension_set["packages"]]
    missing = [str(p) for p in packages if not (p / "package.json").exists()]
    if missing:
        raise SystemExit(f"extension packages not installed ({set_path}): {missing[:3]}; see benchmarks/README.md")
    if max(matrix["extensions"]) > len(packages):
        raise SystemExit(f"{path}: asks for {max(matrix['extensions'])} extensions, the set has {len(packages)}")
    matrix["extensionSetPath"] = str(set_path)
    matrix["packages"] = [
        {"path": str(p), **{k: json.loads((p / "package.json").read_text())[k] for k in ("name", "version")}}
        for p in packages
    ]
    return matrix, packages


def check_pins(args):
    version = json.loads((args.pi.parent.parent / "package.json").read_text())["version"]
    locked = json.loads(LOCK.read_text())["packages"]["node_modules/@earendil-works/pi-coding-agent"]["version"]
    if version != PI_PIN or locked != PI_PIN:
        raise SystemExit(f"Pi must be {PI_PIN} (installed {version}, locked {locked})")
    node = command([args.node, "--version"]).stdout.strip()
    if node != NODE_PIN:
        raise SystemExit(f"Node must be {NODE_PIN}, got {node} ({args.node})")


def metadata(args, matrix):
    artifacts = {"pi_cli": args.pi, "host_lock": LOCK, "runner": __file__, "provider": PROVIDER}
    if set(matrix["hosts"]) - {"stock"}:
        artifacts.update(light=args.light, lightd=args.lightd)
    commit = command(["git", "rev-parse", "--short", "HEAD"], cwd=REPO, check=False).stdout.strip()
    dirty = bool(command(["git", "status", "--porcelain"], cwd=REPO, check=False).stdout.strip())
    return {
        "utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "platform": OS.platform,
        "metric": OS.metric,
        "host": OS.host_info(),
        "pi": PI_PIN,
        "node": NODE_PIN,
        "git_head": commit + ("-dirty" if dirty else ""),
        "sha256": {key: digest(path) for key, path in artifacts.items()},
        "argv": sys.argv,
        "python": sys.version.split()[0],
        "tmux": command([args.tmux, "-V"]).stdout.strip(),
        "terminal": {"cols": WIDTH, "rows": HEIGHT, "poll_s": POLL_S},
        "loadavg_start": loadavg(),
    }


def result_name(matrix_name):
    """Matrix name plus platform, so results from different metrics never share a file name (`ci-linux` has it)."""
    return matrix_name if matrix_name.endswith(f"-{OS.platform}") else f"{matrix_name}-{OS.platform}"


def run(args):
    matrix, packages = load_matrix(args.matrix)
    if args.hosts:
        matrix["hosts"] = [h for h in matrix["hosts"] if h in args.hosts]
    if args.settle is not None:
        matrix["settleSeconds"] = args.settle
    args.settle = matrix["settleSeconds"]
    args.node, args.tmux = real_node(args.node), executable(args.tmux)
    args.pi = Path(args.pi).resolve()
    args.light, args.lightd = Path(args.light).resolve(), Path(args.lightd).resolve()
    check_pins(args)
    if set(matrix["hosts"]) - {"stock"} and not (args.light.exists() and args.lightd.exists()):
        raise SystemExit(f"missing {args.light} or {args.lightd}; run `cargo build --release`")
    out = (
        Path(args.out)
        if args.out
        else REPO / "benchmarks/results" / f"{datetime.now():%Y-%m-%d}-{result_name(matrix['name'])}.json"
    )
    if out.exists():
        raise SystemExit(f"refusing to overwrite {out}")
    out.parent.mkdir(parents=True, exist_ok=True)
    result = {"schema": 1, "meta": metadata(args, matrix), "matrix": matrix, "cells": []}
    for count in matrix["extensions"]:
        for host in matrix["hosts"]:
            print(f"[bench] {host} with {count} extensions, up to {max(matrix['sessions'])} sessions", flush=True)
            cell = run_cell(args, matrix, host, count, packages)
            result["cells"].append(cell)
            for error in cell["errors"]:
                print(f"[bench]   failed: {error[:300]}", flush=True)
            out.write_text(json.dumps(result, indent=1))  # partial results survive an interrupted run
    result["meta"]["loadavg_end"] = loadavg()
    result["meta"]["skipped"] = OS.skipped()
    out.write_text(json.dumps(result, indent=1))
    report_path = out.with_suffix(".md")
    report_path.write_text(report(result))
    print(f"[bench] wrote {out} and {report_path}")
    return 1 if any(c["errors"] for c in result["cells"]) else 0


# ---------------------------------------------------------------- report


def mib(value):
    return "–" if value is None else f"{value / MIB:,.0f}"


def fmt(value, digits=0, suffix=""):
    return "–" if value is None else f"{value:,.{digits}f}{suffix}"


def footprint_at(cells, host, count, sessions):
    for cell in cells:
        if cell["host"] == host and cell["extensions"] == count:
            for row in cell.get("memory", []):
                if row["sessions"] == sessions:
                    return row["footprint_bytes"]
    return None


def cell_for(cells, host, count):
    return next((c for c in cells if c["host"] == host and c["extensions"] == count), None)


def gates(result):
    """Rows (extension count, gate, measured, pass) for the shared host; None when the run did not measure it."""
    cells, out = result["cells"], []
    for count in result["matrix"]["extensions"]:
        shared, dedicated = (footprint_at(cells, h, count, GATE_SESSIONS) for h in ("shared", "dedicated"))
        ratio = dedicated / shared if shared and dedicated else None
        out.append(
            (count, f"footprint ≥{GATES['footprint_ratio']:.0f}× lower than dedicated at {GATE_SESSIONS}", ratio)
        )
        cell = cell_for(cells, "shared", count) or {}
        lat = cell.get("latency")
        p99 = pctl(lat["start"] + lat["wake"], 0.99) if lat else None
        out.append((count, f"p99 key-to-paint < {GATES['p99_ms']:.0f} ms while sessions start or wake", p99))
        churned = cell.get("churn")
        retained = churned and churned["retained_per_closed_bytes"]
        retained = retained / MIB if retained is not None else None
        out.append((count, f"retained < ~{GATES['retained_mib']:.0f} MiB per closed session", retained))
    return out


def verdict(name, value):
    if value is None:
        return "not measured"
    if name.startswith("footprint"):
        return "pass" if value >= GATES["footprint_ratio"] else "fail"
    if name.startswith("p99"):
        return "pass" if value < GATES["p99_ms"] else "fail"
    return "pass" if value < GATES["retained_mib"] else "fail"


def retyped(lat):
    """'n of m' wakes that needed more than one key, or '–' for results from before keys were counted."""
    keys = lat.get("wake_keys")
    return f"{sum(k > 1 for k in keys)} of {len(keys)}" if keys else "–"


def report(result):
    meta, matrix, cells = result["meta"], result["matrix"], result["cells"]
    hosts, counts, sessions = matrix["hosts"], matrix["extensions"], sorted(matrix["sessions"])
    names = {"stock": "Stock Pi", "dedicated": "Light, dedicated", "shared": "Light, shared"}
    out = [
        f"# Light benchmark: {matrix['name']}, {meta['utc'][:10]}",
        "",
        (
            f"Commit `{meta['git_head']}`, Pi {meta['pi']}, Node {meta['node']}, {procmem.describe_host(meta)}. "
            f"Memory metric: {procmem.LABELS[procmem.metric_of(result)]}. Load average at start "
            f"{meta['loadavg_start']}, at end {meta.get('loadavg_end', '–')}. "
            f"Settle {matrix['settleSeconds']} s before each memory sample."
        ),
        "",
        "## Gates (shared host)",
        "",
        "| extensions | gate | measured | result |",
        "|---:|---|---:|---|",
    ]
    for count, name, value in gates(result):
        shown = (
            fmt(value, 2, "×") if name.startswith("footprint") else fmt(value, 1, " MiB" if "MiB" in name else " ms")
        )
        out.append(f"| {count} | {name} | {shown} | {verdict(name, value)} |")
    out += [
        "",
        f"## Memory: whole-tree {procmem.LABELS[procmem.metric_of(result)]}, MiB (awake, one turn per session)",
        "",
    ]
    for count in counts:
        out += [f"### {count} extensions", "", "| host | " + " | ".join(f"{n} sessions" for n in sessions) + " |"]
        out.append("|---|" + "---:|" * len(sessions))
        for host in hosts:
            out.append(
                f"| {names[host]} | " + " | ".join(mib(footprint_at(cells, host, count, n)) for n in sessions) + " |"
            )
        for host in [h for h in ("dedicated", "stock") if h in hosts and "shared" in hosts]:
            ratios = []
            for n in sessions:
                a, b = footprint_at(cells, host, count, n), footprint_at(cells, "shared", count, n)
                ratios.append(fmt(a / b, 2, "×") if a and b else "–")
            out.append(f"| shared vs {names[host].lower()} | " + " | ".join(ratios) + " |")
        out.append("")
    top = sessions[-1]
    out += [
        f"### Where it sits at {top} sessions (MiB by role)",
        "",
        "| extensions | host | " + " | ".join(ROLES) + " |",
    ]
    out.append("|---:|---|" + "---:|" * len(ROLES))
    for count in counts:
        for host in hosts:
            row = next(
                (r for r in (cell_for(cells, host, count) or {}).get("memory", []) if r["sessions"] == top), None
            )
            if row:
                out.append(
                    f"| {count} | {names[host]} | " + " | ".join(mib(row["by_role"].get(r)) for r in ROLES) + " |"
                )
    out += [
        "",
        "## Startup, ms from launch to the first painted frame",
        "",
        "| extensions | host | cold | warm (median) | warm runs | next sessions (median) | cold footprint, MiB |",
        "|---:|---|---:|---:|---:|---:|---:|",
    ]
    for count in counts:
        for host in hosts:
            cell = cell_for(cells, host, count) or {}
            st = cell.get("startup") or {}
            later = [r["start_ms"] for r in cell.get("fill", [])[1:]]
            out.append(
                f"| {count} | {names[host]} | {fmt(st.get('cold_ms'))} | {fmt(median(st.get('warm_ms', [])))} | "
                f"{len(st.get('warm_ms', []))} | {fmt(median(later))} | {mib(st.get('cold_footprint_bytes'))} |"
            )
    out += [
        "",
        "## Close and churn",
        "",
        (
            "| extensions | host | rounds | before, MiB | after churn, MiB | retained per closed session, MiB "
            "(slope ± s.e.) | after closing half, MiB |"
        ),
        "|---:|---|---:|---:|---:|---:|---:|",
    ]
    for count in counts:
        for host in hosts:
            ch = (cell_for(cells, host, count) or {}).get("churn")
            if ch:
                retained, stderr = ch["retained_per_closed_bytes"], ch["retained_stderr_bytes"]
                retained = "–" if retained is None else fmt(retained / MIB, 2)
                if stderr is not None:
                    retained += f" ± {fmt(stderr / MIB, 2)}"
                out.append(
                    f"| {count} | {names[host]} | {ch['rounds']} | {mib(ch['totals_bytes'][0])} | "
                    f"{mib(ch['totals_bytes'][-1])} | {retained} | "
                    f"{mib(ch['closed_half']['footprint_bytes'])} ({ch['closed_half']['sessions']} open) |"
                )
    out += [
        "",
        "## Key-to-paint while another session starts or wakes, ms",
        "",
        "Wakes ran with sessions napping after "
        + f"{NAP_FAST_MS / 1000:g} s of quiet (lightd's default is {NAP_QUIET_MS // 1000} s, which every other phase ran with).",
        "",
        "| extensions | host | while starting: n / p50 / p99 | while waking: n / p50 / p99 | wake, median ms | wakes needing a second key |",
        "|---:|---|---|---|---:|---:|",
    ]
    for count in counts:
        for host in hosts:
            lat = (cell_for(cells, host, count) or {}).get("latency")
            if lat:
                cols = [
                    f"{len(v)} / {fmt(pctl(v, 0.5), 1)} / {fmt(pctl(v, 0.99), 1)}" if v else "–"
                    for v in (lat["start"], lat["wake"])
                ]
                out.append(
                    f"| {count} | {names[host]} | {cols[0]} | {cols[1]} | {fmt(median(lat['wake_ms']))} | {retyped(lat)} |"
                )
    failed = [c for c in cells if c["errors"]]
    if failed:
        out += ["", "## Failed cells", ""]
        out += [f"- {names[c['host']]}, {c['extensions']} extensions: `{e[:400]}`" for c in failed for e in c["errors"]]
    out += [
        "",
        "## Extensions",
        "",
        ", ".join(f"{i + 1}. `{p['name']}@{p['version']}`" for i, p in enumerate(matrix["packages"])),
        "",
        "Method: benchmarks/README.md. Raw data: the JSON file beside this report.",
        "",
    ]
    return "\n".join(out)


ROLES = ("broker", "host", "pi", "client", "child", "daemon")


# ---------------------------------------------------------------- entry points


def launch(id_file, argv):
    """Pane entry point: hand `light` a file descriptor for the granted session ID, then exec the target."""
    if id_file != "-":
        fd = os.open(id_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.set_inheritable(fd, True)
        os.environ["LIGHT_ID_FD"] = str(fd)
    os.execv(argv[0], argv)


def main():
    if len(sys.argv) > 2 and sys.argv[1] == "_launch":
        launch(sys.argv[2], sys.argv[3:])
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    run_parser = sub.add_parser("run", help="run a matrix; writes RESULT.json and RESULT.md")
    run_parser.add_argument("matrix", help="matrix JSON (benchmarks/matrix/*.json or your own)")
    run_parser.add_argument("--out", help="result JSON path (default benchmarks/results/<date>-<name>-<platform>.json)")
    run_parser.add_argument("--hosts", nargs="+", choices=HOSTS, help="run only these hosts from the matrix")
    run_parser.add_argument("--settle", type=float, help="seconds to wait before each memory sample")
    run_parser.add_argument("--keep", action="store_true", help="keep each cell's sandbox under /tmp")
    run_parser.add_argument("--node", default="node")
    run_parser.add_argument("--tmux", default="tmux")
    run_parser.add_argument("--pi", default=REPO / "host/node_modules/@earendil-works/pi-coding-agent/dist/cli.js")
    run_parser.add_argument("--light", default=REPO / "target/release/light")
    run_parser.add_argument("--lightd", default=REPO / "target/release/lightd")
    report_parser = sub.add_parser("report", help="render the Markdown report of a result JSON")
    report_parser.add_argument("result")
    args = parser.parse_args()
    if args.command == "report":
        sys.stdout.write(report(json.loads(Path(args.result).read_text())))
        return 0
    return run(args)


if __name__ == "__main__":
    sys.exit(main())
