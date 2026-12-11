"""Process listing and memory reading for bench.py, one backend per OS.

Everything OS-specific lives here, behind three calls: `rows()` lists processes, `env_pids(home)` finds the ones whose
environment has the sandbox HOME, and `read(pids)` returns each one's memory in bytes. The tree walk, roles, phases,
gates and charts are shared. Method: benchmarks/README.md, "What counts as memory".

macOS: `phys_footprint` from /usr/bin/footprint, what Activity Monitor calls Memory.
Linux: `Pss + SwapPss` from /proc/<pid>/smaps_rollup. PSS charges a page shared by n processes 1/n to each, so summing
it over a tree counts shared pages once (RSS counts them n times); SwapPss does the same for swapped-out pages, as
phys_footprint includes compressed memory. The two are not the same quantity: phys_footprint leaves out clean
file-backed pages and PSS includes the resident share of mapped files such as the Node binary. Numbers from the two
metrics are never charted or compared together.
"""

import os
import re
import subprocess as sp
import sys
from pathlib import Path

LABELS = {"phys_footprint": "macOS phys_footprint", "pss": "Linux PSS + swap"}
DEFAULT_PLATFORM, DEFAULT_METRIC = "macos", "phys_footprint"  # results written before this module had neither key
ZOMBIE = "<defunct>"  # rows() names zombies this on every OS: they are listed, but hold no memory to read


def run(argv, check=True, timeout=30):
    return sp.run([str(a) for a in argv], check=check, timeout=timeout, text=True, capture_output=True)


# ---------------------------------------------------------------- shared, pure


def is_tmux(name):
    """The tmux server is `tmux` on macOS and `tmux: server` on Linux, where it retitles itself."""
    return name == "tmux" or name.startswith("tmux:")


def build_tree(rows, roots, env_pids):
    """Rows for `roots` and their descendants, plus processes outside that tree carrying the sandbox HOME
    (daemons that detached and were reparented to init, launchd or a subreaper; the tmux server excluded) and their
    descendants. `rows` is {pid: (ppid, rss_kib, name)}; returns [{pid, ppid, rss_kib, name, outside}] by pid."""
    missing = set(roots) - rows.keys()
    if missing:
        raise RuntimeError(f"process roots vanished during sample: {sorted(missing)}")

    def descend(pids):
        while True:
            children = {pid for pid, (parent, _, _) in rows.items() if parent in pids}
            if children <= pids:
                return pids
            pids |= children

    inside = descend(set(roots))
    outside = descend({p for p in env_pids if p in rows and not is_tmux(rows[p][2])} - inside)
    return [
        {"pid": p, "ppid": rows[p][0], "rss_kib": rows[p][1], "name": rows[p][2], "outside": p in outside}
        for p in sorted(inside | outside)
    ]


def parse_stat(text):
    """(ppid, rss_pages, name) from /proc/<pid>/stat; a zombie's name is ZOMBIE. The command name sits in
    parentheses and may itself contain spaces and parentheses, so fields are counted from the last `)`."""
    close = text.rindex(")")
    name = text[text.index("(") + 1 : close]
    fields = text[close + 2 :].split()  # state ppid pgrp ... rss is the 22nd field after the name
    return int(fields[1]), int(fields[21]), ZOMBIE if fields[0] == "Z" else name


def parse_smaps_rollup(text):
    """Pss + SwapPss in bytes from /proc/<pid>/smaps_rollup, or None when either line is missing."""
    found = dict(re.findall(r"^(Pss|SwapPss):\s+(\d+) kB$", text, re.MULTILINE))
    if len(found) != 2:
        return None
    return (int(found["Pss"]) + int(found["SwapPss"])) * 1024


def environ_has_home(blob, home):
    """Whether a NUL-separated /proc/<pid>/environ blob has HOME=home."""
    return f"HOME={home}".encode() in blob.split(b"\0")


def parse_footprints(text):
    """{pid: bytes} from `footprint --format bytes --noCategories` output for several --pid arguments."""
    parts = re.split(r"^[^\n]+ \[(\d+)\]: [^\n]+$", text, flags=re.MULTILINE)
    values = {}
    for pid, block in zip(parts[1::2], parts[2::2]):
        match = re.search(r"^\s*phys_footprint:\s+(\d+) B$", block, re.MULTILINE)
        if match:
            values[int(pid)] = int(match[1])
    return values


# ---------------------------------------------------------------- backends


class MacOS:
    platform, metric, lang = "macos", "phys_footprint", "en_US.UTF-8"

    def rows(self):
        rows = {}
        for line in run(["/bin/ps", "-axw", "-o", "pid=,ppid=,rss=,comm="]).stdout.splitlines():
            pid, parent, rss, name = line.split(maxsplit=3)
            rows[int(pid)] = (int(parent), int(rss), Path(name).name)
        return rows

    def env_pids(self, home):
        needle = re.compile(rf"(?:^|\s)HOME={re.escape(str(home))}(?:\s|$)")
        out = run(["/bin/ps", "-axwwE", "-o", "pid=,command="]).stdout
        return {int(line.split(maxsplit=1)[0]) for line in out.splitlines() if needle.search(line)}

    def read(self, pids):
        argv = ["/usr/bin/footprint", "--format", "bytes", "--noCategories"]
        for pid in pids:
            argv += ["--pid", str(pid)]
        return parse_footprints(run(argv, check=False, timeout=60).stdout)

    def host_info(self):
        host = {"machine": os.uname().machine, "release": os.uname().release, "logical_cpus": os.cpu_count()}
        for key in ("hw.memsize", "hw.model", "machdep.cpu.brand_string"):
            host[key] = run(["/usr/sbin/sysctl", "-n", key]).stdout.strip()
        host["macos"] = run(["/usr/bin/sw_vers", "-productVersion"]).stdout.strip()
        return host

    def skipped(self):
        return {}


class Linux:
    platform, metric, lang = "linux", "pss", "C.UTF-8"

    def __init__(self):
        self.page_kib = os.sysconf("SC_PAGE_SIZE") // 1024
        self.environ_denied, self.environ_vanished = set(), set()

    @staticmethod
    def pids():
        return [int(name) for name in os.listdir("/proc") if name.isdigit()]

    def rows(self):
        rows = {}
        for pid in self.pids():
            try:
                parent, pages, name = parse_stat(Path(f"/proc/{pid}/stat").read_text())
            except (OSError, ValueError, IndexError):  # exited between listdir and read
                continue
            rows[pid] = (parent, pages * self.page_kib, name)
        return rows

    def env_pids(self, home):
        """Same-user processes only: others' environ is unreadable. Those (and ones that exit mid-scan) are counted
        by pid in `skipped()`, not failed on."""
        found = set()
        for pid in self.pids():
            try:
                blob = Path(f"/proc/{pid}/environ").read_bytes()
            except PermissionError:
                self.environ_denied.add(pid)
            except OSError:
                self.environ_vanished.add(pid)
            else:
                if environ_has_home(blob, home):
                    found.add(pid)
        return found

    def read(self, pids):
        values = {}
        for pid in pids:
            try:
                value = parse_smaps_rollup(Path(f"/proc/{pid}/smaps_rollup").read_text())
            except OSError:
                continue
            if value is not None:
                values[pid] = value
        return values

    def host_info(self):
        host = {"machine": os.uname().machine, "release": os.uname().release, "logical_cpus": os.cpu_count()}
        osrel = Path("/etc/os-release")
        pretty = re.search(r'^PRETTY_NAME="?([^"\n]+)"?$', osrel.read_text(), re.MULTILINE) if osrel.exists() else None
        cpuinfo = re.search(r"^model name\s*:\s*(.+)$", Path("/proc/cpuinfo").read_text(), re.MULTILINE)
        mem = re.search(r"^MemTotal:\s+(\d+) kB$", Path("/proc/meminfo").read_text(), re.MULTILINE)
        host["os"] = pretty[1] if pretty else "Linux"
        host["cpu"] = cpuinfo[1].strip() if cpuinfo else os.uname().machine
        host["memtotal_bytes"] = int(mem[1]) * 1024 if mem else None
        return host

    def skipped(self):
        """Environments the sampler could not read, for the result's meta."""
        return {"environ_denied": len(self.environ_denied), "environ_vanished": len(self.environ_vanished)}


def current():
    if sys.platform == "darwin":
        return MacOS()
    if sys.platform.startswith("linux"):
        return Linux()
    raise SystemExit(f"bench.py measures memory on macOS and Linux, not {sys.platform}")


# ---------------------------------------------------------------- reading saved results


def platform_of(result):
    return result.get("meta", {}).get("platform", DEFAULT_PLATFORM)


def metric_of(result):
    return result.get("meta", {}).get("metric", DEFAULT_METRIC)


def label_of(result):
    return LABELS[metric_of(result)]


def describe_host(meta):
    """One line of runner hardware: OS, machine, CPU model, cores and RAM. The CPU and RAM vary between runners."""
    host = meta["host"]
    cores = f"{host['logical_cpus']} cores"
    if meta.get("platform", DEFAULT_PLATFORM) == "linux":
        ram = f"{round(host['memtotal_bytes'] / 2**30)} GiB" if host.get("memtotal_bytes") else "unknown RAM"
        return f"{host['os']}, kernel {host['release']}, {host['machine']} ({host['cpu']}, {cores}, {ram})"
    return (
        f"macOS {host['macos']}, {host['hw.model']} ({host['machdep.cpu.brand_string']}, {cores}, "
        f"{int(host['hw.memsize']) // 2**30} GiB)"
    )


def describe_model(meta):
    """Short machine name for the chart note: the Mac model, or the Linux CPU."""
    host = meta.get("host", {})
    return host.get("hw.model") or host.get("cpu") or host.get("machine", "")
