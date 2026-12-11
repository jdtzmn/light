# Benchmarks

Results of the [Benchmark workflow](../../actions/workflows/benchmark.yml): `results/` holds every run (raw
JSON and its Markdown report), named by date, matrix, platform and ref. `memory.svg` is the chart shown in
the main README; `memory-macos.svg` and `memory-linux.svg` are the latest chart from each platform.
macOS results measure `phys_footprint` and Linux results PSS plus swap, so numbers are comparable within
a platform, not across them. No code lives here; the method is in `benchmarks/README.md` on the default branch.
