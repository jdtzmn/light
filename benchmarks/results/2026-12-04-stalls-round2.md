# Key-to-paint while another session blocks the loop (2026-12-04T19:32:40+00:00)

Light 81add17, Pi 1.7.0, Node v24.16.0, MacBookPro18,2, 10 CPUs. Load average at start [35.68, 49.62, 45.23], end [37.56, 44.34, 43.98]. 10 rounds per kind, 0 idle session(s) besides the offender and the victim.

Work per round: cpu 300, spawn 300, fs 512, import 1024 (ms of CPU or sleep, MiB of file, KiB of module).

| host | work | offender ms (median) | victim keys | p50 | p99 | max | p99 < 100 ms | log lines | stalls on offender | load avg |
|---|---|--:|--:|--:|--:|--:|---|--:|--:|---|
| dedicated | baseline | – | 105 | 62 | 319 | 408 | **fail** | – | – | 41.27 50.17 45.5 |
| dedicated | cpu | 441 | 89 | 97 | 376 | 381 | **fail** | – | – | 42.15 50.05 45.51 |
| dedicated | spawn | 374 | 123 | 53 | 277 | 540 | **fail** | – | – | 40.87 49.39 45.35 |
| dedicated | fs | 3,419 | 720 | 39 | 223 | 264 | **fail** | – | – | 42.02 48.47 45.19 |
| dedicated | import | 663 | 196 | 41 | 262 | 323 | **fail** | – | – | 40.56 47.8 45.01 |
| shared | baseline | – | 236 | 30 | 140 | 197 | **fail** | 0 | 0 | 40.33 47.18 44.86 |
| shared | cpu | 358 | 126 | 34 | 385 | 409 | **fail** | 1 | 10 (blocker.mjs) | 39.65 46.84 44.77 |
| shared | spawn | 342 | 180 | 25 | 339 | 367 | **fail** | 0 | 10 (blocker.mjs) | 37.91 46.36 44.61 |
| shared | fs | 3,276 | 160 | 28 | 3,498 | 3,897 | **fail** | 0 | 10 (blocker.mjs) | 35.94 44.78 44.11 |
| shared | import | 2,069 | 141 | 30 | 2,555 | 2,838 | **fail** | 3 | 10 (blocker.mjs) | 37.61 44.46 44.02 |
