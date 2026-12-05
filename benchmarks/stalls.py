#!/usr/bin/env python3
"""Key-to-paint in one Light session while another session's extension does synchronous work (issue #9).

For each host model, `stalls.py run` opens an offender session and a victim session (plus `--idle` more), types into
the victim throughout, and has the offender run each kind of blocking work in benchmarks/blocker.mjs `--rounds`
times: a CPU loop, spawnSync, sync file I/O and a cold import. A quiet window with no work is the baseline. Each
key's sample is ms from tmux `send-keys` until the key is painted, as in bench.py. With the shared host it also
counts the stalls `light status` blamed on the offender session, and whether the last one named the blocker
extension (host/stall-watch.mjs); lightd.log rate-limits repeats of one cause to a count a minute.
Writes RESULT.json and RESULT.md; `stalls.py report RESULT.json` re-renders the Markdown. Setup as bench.py's.
"""

import argparse
import json
import shutil
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path

import bench
from bench import CLOCK, REPO, Cohort, Sandbox, Typist, loadavg, pctl

BLOCKER = Path(__file__).resolve().parent / "blocker.mjs"
# Per round: ms of CPU or sleep, MiB of file, KiB of module source.
WORK = {"cpu": 300, "spawn": 300, "fs": 512, "import": 1024}
HOSTS = ("dedicated", "shared")
PAUSE_S = 0.5
GATE_MS = bench.GATES["p99_ms"]


def stall(cohort, slot, kind, size, n):
    """`/stall kind size` in slot; ms from Enter until its STALL-DONE-n is painted."""
    text = f"/stall {kind} {size}"
    cohort.send(slot, text, literal=True)
    cohort.visible(slot, [text], CLOCK())
    started = CLOCK()
    cohort.send(slot, "Enter")
    return cohort.visible(slot, [f"STALL-DONE-{n}"], started)


def run_host(args, host):
    cell = {"host": host, "loadavg_before": loadavg(), "kinds": {}, "errors": []}
    root = Path(tempfile.mkdtemp(prefix="ls-", dir="/tmp"))
    sandbox = Sandbox(root, [])
    cohort = Cohort(args, sandbox, host, host, extensions=[BLOCKER])
    typist = None
    try:
        cohort.start()
        offender, victim = cohort.open(), cohort.open()
        for _ in range(args.idle):
            cohort.open()
        typist = Typist(cohort, victim)
        typist.start()
        log = cohort.root / "lightd.log"
        done = 0

        def blocked():
            return cohort.light("status", offender["id"]).get("blocked") or {"count": 0}

        for kind in ("baseline", *WORK):
            seen = log.read_text() if log.exists() else ""
            before = blocked()["count"]

            def rounds(kind=kind):
                nonlocal done
                if kind == "baseline":
                    time.sleep(args.rounds * 2 * PAUSE_S)
                    return []
                took = []
                for _ in range(args.rounds):
                    done += 1
                    took.append(stall(cohort, offender, kind, WORK[kind], done))
                    time.sleep(PAUSE_S)
                return took

            took, samples = typist.during(rounds)
            time.sleep(0.5)  # the last stall's log line
            lines = (log.read_text() if log.exists() else "")[len(seen) :].splitlines()
            after = blocked()
            cell["kinds"][kind] = {
                "size": WORK.get(kind),
                "offender_ms": took,
                "samples_ms": samples,
                "stall_lines": [line for line in lines if "event loop blocked" in line],
                "blamed": after["count"] - before,
                "last_extension": after.get("last", {}).get("extension"),
                "loadavg": loadavg(),
            }
            print(f"[stalls] {host} {kind}: p99 {pctl(samples, 0.99)} ms over {len(samples)} keys", flush=True)
    except Exception as error:  # noqa: BLE001 -- recorded, the other host still runs
        cell["errors"].append(f"{type(error).__name__}: {error}"[:2000])
    finally:
        if typist:
            typist.finish()
        cohort.stop()
        shutil.rmtree(root, ignore_errors=True)
    cell["loadavg_after"] = loadavg()
    return cell


def fmt(value):
    return "–" if value is None else f"{value:,.0f}"


def report(result):
    meta = result["meta"]
    out = [
        f"# Key-to-paint while another session blocks the loop ({meta['utc']})",
        "",
        (
            f"Light {meta['git_head']}, Pi {meta['pi']}, Node {meta['node']}, {meta['host']['hw.model']}, "
            f"{meta['host']['logical_cpus']} CPUs. Load average at start {meta['loadavg_start']}, "
            f"end {meta['loadavg_end']}. {result['rounds']} rounds per kind, "
            f"{result['idle']} idle session(s) besides the offender and the victim."
        ),
        "",
        "Work per round: "
        + ", ".join(f"{kind} {size}" for kind, size in result["work"].items())
        + " (ms of CPU or sleep, MiB of file, KiB of module).",
        "",
        (
            "| host | work | offender ms (median) | victim keys | p50 | p99 | max | "
            f"p99 < {GATE_MS:.0f} ms | log lines | stalls on offender | load avg |"
        ),
        "|---|---|--:|--:|--:|--:|--:|---|--:|--:|---|",
    ]
    for cell in result["cells"]:
        for kind, row in cell["kinds"].items():
            samples, took = row["samples_ms"], row["offender_ms"]
            p99 = pctl(samples, 0.99)
            gate = "–" if p99 is None else "pass" if p99 < GATE_MS else "**fail**"
            shared = cell["host"] == "shared"
            logged = len(row["stall_lines"]) if shared else "–"
            named = row["blamed"] and "blocker.mjs" in (row.get("last_extension") or "")
            blamed = f"{row['blamed']}{' (blocker.mjs)' if named else ''}" if shared else "–"
            out.append(
                f"| {cell['host']} | {kind} | {fmt(pctl(took, 0.5))} | {len(samples)} | {fmt(pctl(samples, 0.5))} "
                f"| {fmt(p99)} | {fmt(max(samples, default=None))} | {gate} | {logged} | {blamed} "
                f"| {' '.join(map(str, row['loadavg']))} |"
            )
        for error in cell["errors"]:
            out.append(f"\n{cell['host']} failed: `{error}`")
    return "\n".join(out) + "\n"


def run(args):
    if sys.platform != "darwin":
        raise SystemExit("stalls.py runs on macOS, like bench.py")
    args.node, args.tmux = bench.real_node(args.node), bench.executable(args.tmux)
    args.pi = Path(args.pi).resolve()
    args.light, args.lightd = Path(args.light).resolve(), Path(args.lightd).resolve()
    args.settle = 0
    bench.check_pins(args)
    if not (args.light.exists() and args.lightd.exists()):
        raise SystemExit(f"missing {args.light} or {args.lightd}; run `cargo build --release`")
    out = Path(args.out) if args.out else REPO / "benchmarks/results" / f"{datetime.now():%Y-%m-%d}-stalls.json"
    if out.exists():
        raise SystemExit(f"refusing to overwrite {out}")
    out.parent.mkdir(parents=True, exist_ok=True)
    meta = bench.metadata(args, {"hosts": args.hosts})
    meta["sha256"]["blocker"] = bench.digest(BLOCKER)
    result = {"schema": 1, "meta": meta, "rounds": args.rounds, "idle": args.idle, "work": WORK, "cells": []}
    for host in args.hosts:
        print(f"[stalls] {host}", flush=True)
        result["cells"].append(run_host(args, host))
        out.write_text(json.dumps(result, indent=1))
    result["meta"]["loadavg_end"] = loadavg()
    out.write_text(json.dumps(result, indent=1))
    out.with_suffix(".md").write_text(report(result))
    print(f"[stalls] wrote {out} and {out.with_suffix('.md')}")
    return 1 if any(cell["errors"] for cell in result["cells"]) else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    run_parser = sub.add_parser("run", help="measure; writes RESULT.json and RESULT.md")
    run_parser.add_argument("--out", help="result JSON path (default benchmarks/results/<date>-stalls.json)")
    run_parser.add_argument("--hosts", nargs="+", choices=HOSTS, default=list(HOSTS))
    run_parser.add_argument("--rounds", type=int, default=10, help="blocking commands per kind")
    run_parser.add_argument("--idle", type=int, default=0, help="extra idle sessions on the host")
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
