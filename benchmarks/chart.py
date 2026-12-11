#!/usr/bin/env python3
"""Render the headline memory chart (one SVG, light and dark) from bench.py result JSON.

    benchmarks/chart.py RESULT.json [MORE.json ...] [--extensions 20] [--out memory.svg]

Memory awake, whole process tree, against sessions open: one line for stock Pi and one for Light's shared host, the
value at each line's end, and how many times less Light's shared host uses than stock Pi at the largest session count. Later files override
earlier ones cell by cell, so a rerun of one host can be layered on a full run. The subtitle names the memory metric
(macOS phys_footprint or Linux PSS + swap); results measured with different metrics are refused, not mixed.
"""

import argparse
import json
import sys
from html import escape
from pathlib import Path

import procmem

GB = 1024**3  # binary, as Activity Monitor counts
W, H = 820, 430
LEFT, RIGHT, TOP, BOTTOM = 80, 640, 60, 360
# host, label, css class, extra polyline attributes. Light's dedicated host is left out: it runs one Pi process per
# session, as stock Pi does, and its line sat on stock Pi's.
SERIES = [
    ("stock", "Stock Pi", "stock", ""),
    ("shared", "Light", "shared", ' stroke-width="4"'),
]
FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif"
CALLOUT = 'stroke-width="1.5" stroke-dasharray="3 3"'
BIG = 'font-size="22" font-weight="700" text-anchor="end"'
SMALL = 'font-size="12" text-anchor="end"'
STYLE = """
    .bg{fill:#ffffff}.fg{fill:#1f2328}.muted{fill:#656d76}.grid{stroke:#d0d7de}
    .stock{stroke:#8c959f}.shared{stroke:#bf3989}
    .stockf{fill:#8c959f}.sharedf{fill:#bf3989}
    @media (prefers-color-scheme: dark){
      .bg{fill:#0d1117}.fg{fill:#e6edf3}.muted{fill:#8d96a0}.grid{stroke:#30363d}
      .stock{stroke:#6e7681}.shared{stroke:#ff7bb8}
      .stockf{fill:#6e7681}.sharedf{fill:#ff7bb8}
    }
  """


def metric_of(results):
    """The one metric all `results` were measured with; mixing macOS and Linux numbers would chart two quantities."""
    metrics = {procmem.metric_of(r) for r in results}
    if len(metrics) > 1:
        raise ValueError(f"results use different memory metrics: {sorted(metrics)}; chart one platform at a time")
    return metrics.pop() if metrics else procmem.DEFAULT_METRIC


def points(results, extensions):
    """{host: {sessions: footprint_bytes}} for awake memory at `extensions`; later results win."""
    metric_of(results)
    series = {}
    for result in results:
        for cell in result["cells"]:
            if cell["extensions"] != extensions:
                continue
            for sample in cell.get("memory", []):
                if sample.get("phase", "awake") == "awake":
                    series.setdefault(cell["host"], {})[sample["sessions"]] = sample["footprint_bytes"]
    return series


def gb(value):
    return f"{value / GB:.1f} GB"


def times(ratio):
    return f"{ratio:.0f}×" if ratio >= 10 or abs(ratio - round(ratio)) < 0.05 else f"{ratio:.1f}×"


def spread(ys, gap=22, low=TOP - 6, high=BOTTOM):
    """Move label baselines apart by at least `gap`, keeping their order and staying within [low, high]."""
    order = sorted(range(len(ys)), key=lambda i: ys[i])
    placed = [ys[i] for i in order]
    for k in range(1, len(placed)):
        placed[k] = max(placed[k], placed[k - 1] + gap)
    overflow = placed[-1] - high if placed else 0
    if overflow > 0:
        placed = [y - overflow for y in placed]
    for k in range(len(placed)):
        placed[k] = max(placed[k], low + k * gap)
    out = [0.0] * len(ys)
    for k, i in enumerate(order):
        out[i] = placed[k]
    return out


def render(series, extensions, note="", metric=procmem.DEFAULT_METRIC):
    hosts = [s for s in SERIES if series.get(s[0])]
    if not hosts:
        raise ValueError(f"no awake memory samples at {extensions} extensions")
    max_sessions = max(n for host, *_ in hosts for n in series[host])
    top_gb = max(v for host, *_ in hosts for v in series[host].values()) / GB
    step = next(s for s in (0.25, 0.5, 1, 2, 5, 10, 20, 50) if top_gb / s <= 6)
    ticks = int(top_gb // step) + 1
    x = lambda n: LEFT + (RIGHT - LEFT) * n / max_sessions
    y = lambda b: BOTTOM - (BOTTOM - TOP) * b / GB / (ticks * step)
    sessions = sorted({n for host, *_ in hosts for n in series[host]})
    plural = "" if extensions == 1 else "s"
    ext = f"Same {extensions} public extension{plural} in every session" if extensions else "No extensions"
    subtitle = f"{ext} · whole process tree · {procmem.LABELS[metric]}"
    out = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" font-family="{FONT}">',
        f"  <style>{STYLE}</style>",
        f'  <rect class="bg" width="{W}" height="{H}" rx="8"/>',
        f'  <text class="fg" x="{LEFT}" y="32" font-size="20" font-weight="600">Memory with N Pi sessions open</text>',
        f'  <text class="muted" x="{LEFT}" y="52" font-size="13">{escape(subtitle)}</text>',
        '  <g class="grid" stroke-width="1">',
    ]
    for t in range(ticks + 1):
        dash = ' stroke-dasharray="2 4"' if t == ticks else ""
        out.append(
            f'    <line x1="{LEFT}" x2="{RIGHT}" y1="{y(t * step * GB):.1f}" y2="{y(t * step * GB):.1f}"{dash}/>'
        )
    out.append("  </g>")
    out.append('  <g class="muted" font-size="12" text-anchor="end">')
    for t in range(ticks + 1):
        out.append(f'    <text x="{LEFT - 10}" y="{y(t * step * GB) + 4:.1f}">{t * step:g}{" GB" if t else ""}</text>')
    out.append("  </g>")
    out.append('  <g class="muted" font-size="12" text-anchor="middle">')
    for n in sessions:
        out.append(f'    <text x="{x(n):.1f}" y="{BOTTOM + 20}">{n}</text>')
    out.append(f'    <text x="{(LEFT + RIGHT) / 2:.0f}" y="{BOTTOM + 42}">sessions open</text>')
    if note:
        out.append(f'    <text x="{W - 16}" y="{H - 12}" text-anchor="end">{escape(note)}</text>')
    out.append("  </g>")
    out.append('  <g fill="none" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">')
    for host, _, cls, extra in hosts:
        pts = " ".join(f"{x(n):.1f},{y(v):.1f}" for n, v in sorted(series[host].items()))
        out.append(f'    <polyline class="{cls}" points="{pts}"{extra}/>')
    out.append("  </g>")
    out.append("  <g>")
    for host, _, cls, _ in hosts:
        r = 5 if host == "shared" else 4
        for n, v in sorted(series[host].items()):
            out.append(f'    <circle class="{cls}f" cx="{x(n):.1f}" cy="{y(v):.1f}" r="{r}"/>')
    out.append("  </g>")
    # End labels: each line's last point, nudged apart so close lines stay readable.
    ends = [(host, label, cls, *max(series[host].items())) for host, label, cls, _ in hosts]
    label_ys = spread([y(v) + 4 for *_, v in ends])
    out.append('  <g font-size="13">')
    for (host, label, cls, n, v), ly in zip(ends, label_ys):
        lx = x(n) + 12
        if host == "shared":
            out.append(
                f'    <text class="fg" x="{lx:.1f}" y="{ly:.1f}" font-weight="600">{escape(label)} '
                f'<tspan class="{cls}f">{gb(v)}</tspan></text>'
            )
        else:
            out.append(
                f'    <text class="muted" x="{lx:.1f}" y="{ly:.1f}">{escape(label)} '
                f'<tspan font-weight="600">{gb(v)}</tspan></text>'
            )
    out.append("  </g>")
    stock, shared = series.get("stock", {}), series.get("shared", {})
    hi, lo = (
        (y(stock[max_sessions]), y(shared[max_sessions]))
        if max_sessions in stock and max_sessions in shared
        else (0, 0)
    )
    if lo - hi > 60:  # room for the callout between the lines
        cx = x(max_sessions) - 40
        mid = (hi + lo) / 2
        ratio = stock[max_sessions] / shared[max_sessions]  # the callout spans stock Pi down to shared
        out += [
            "  <g>",
            f'    <line class="shared" x1="{cx:.1f}" x2="{cx:.1f}" y1="{hi + 6:.1f}" y2="{lo - 6:.1f}" {CALLOUT}/>',
            f'    <text class="sharedf" x="{cx - 10:.1f}" y="{mid:.1f}" {BIG}>{times(ratio)} less</text>',
            f'    <text class="muted" x="{cx - 10:.1f}" y="{mid + 19:.1f}" {SMALL}>at {max_sessions} sessions</text>',
            "  </g>",
        ]
    out.append("</svg>")
    return "\n".join(out) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("results", nargs="+", help="bench.py result JSON files; later ones override earlier cells")
    parser.add_argument("--extensions", type=int, help="extension count to chart (default: the largest in the data)")
    parser.add_argument("--out", help="SVG path (default: stdout)")
    args = parser.parse_args()
    results = [json.loads(Path(p).read_text()) for p in args.results]
    extensions = args.extensions
    if extensions is None:
        extensions = max(c["extensions"] for r in results for c in r["cells"] if c.get("memory"))
    metric = metric_of(results)
    meta = results[-1]["meta"]
    note = f"{meta['utc'][:10]} · Pi {meta['pi']} · {procmem.describe_model(meta)}".strip(" ·")
    svg = render(points(results, extensions), extensions, note, metric)
    if args.out:
        Path(args.out).write_text(svg)
    else:
        sys.stdout.write(svg)
    return 0


if __name__ == "__main__":
    sys.exit(main())
