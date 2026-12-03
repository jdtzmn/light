# Light benchmark: smoke, 2026-12-03

Commit `36c28c6`, Pi 1.7.0, Node v24.16.0, macOS 15.8.2, VirtualMac2,1 (Apple M2 Pro (Virtual), 14 GiB). Load average at start [16.12, 8.64, 3.7], at end [8.41, 9.13, 4.78]. Settle 1 s before each memory sample.

## Gates (shared host)

| extensions | gate | measured | result |
|---:|---|---:|---|
| 0 | footprint ≥2× lower than dedicated at 10 | – | not measured |
| 0 | p99 key-to-paint < 100 ms while sessions start or wake | 227.9 ms | fail |
| 0 | retained < ~1 MiB per closed session | -57.3 MiB | pass |
| 10 | footprint ≥2× lower than dedicated at 10 | – | not measured |
| 10 | p99 key-to-paint < 100 ms while sessions start or wake | 316.8 ms | fail |
| 10 | retained < ~1 MiB per closed session | -185.6 MiB | pass |

## Memory: whole-tree phys_footprint, MiB (awake, one turn per session)

### 0 extensions

| host | 1 sessions | 2 sessions |
|---|---:|---:|
| Stock Pi | 156 | 309 |
| Light, dedicated | 104 | 218 |
| Light, shared | 168 | 200 |
| shared vs light, dedicated | 0.62× | 1.09× |
| shared vs stock pi | 0.93× | 1.54× |

### 10 extensions

| host | 1 sessions | 2 sessions |
|---|---:|---:|
| Stock Pi | 502 | 827 |
| Light, dedicated | 486 | 769 |
| Light, shared | 514 | 522 |
| shared vs light, dedicated | 0.94× | 1.47× |
| shared vs stock pi | 0.98× | 1.58× |

### Where it sits at 2 sessions (MiB by role)

| extensions | host | broker | host | pi | client | child | daemon |
|---:|---|---:|---:|---:|---:|---:|---:|
| 0 | Stock Pi | – | – | 308 | – | – | 1 |
| 0 | Light, dedicated | 2 | 211 | – | 3 | – | 1 |
| 0 | Light, shared | 2 | 194 | – | 3 | – | 1 |
| 10 | Stock Pi | – | – | 822 | – | 5 | 1 |
| 10 | Light, dedicated | 2 | 758 | – | 4 | 5 | 1 |
| 10 | Light, shared | 2 | 512 | – | 3 | 4 | 1 |

## Startup, ms from launch to the first painted frame

| extensions | host | cold | warm (median) | warm runs | next sessions (median) |
|---:|---|---:|---:|---:|---:|
| 0 | Stock Pi | 692 | 547 | 1 | 578 |
| 0 | Light, dedicated | 346 | 378 | 1 | 379 |
| 0 | Light, shared | 885 | 552 | 1 | 156 |
| 10 | Stock Pi | 4,704 | 1,320 | 1 | 1,296 |
| 10 | Light, dedicated | 3,708 | 821 | 1 | 810 |
| 10 | Light, shared | 19,464 | 1,204 | 1 | 531 |

## Close and churn

| extensions | host | rounds | before, MiB | after churn, MiB | retained per closed session, MiB (slope ± s.e.) | after closing half, MiB |
|---:|---|---:|---:|---:|---:|---:|
| 0 | Stock Pi | 1 | 309 | 309 | 0.11 | 156 (1 open) |
| 0 | Light, dedicated | 1 | 218 | 200 | -17.53 | 115 (1 open) |
| 0 | Light, shared | 1 | 200 | 143 | -57.32 | 140 (1 open) |
| 10 | Stock Pi | 1 | 827 | 510 | -317.40 | 321 (1 open) |
| 10 | Light, dedicated | 1 | 769 | 470 | -298.38 | 284 (1 open) |
| 10 | Light, shared | 1 | 522 | 337 | -185.63 | 333 (1 open) |

## Key-to-paint while another session starts or wakes, ms

| extensions | host | while starting: n / p50 / p99 | while waking: n / p50 / p99 | wake, median ms |
|---:|---|---|---|---:|
| 0 | Stock Pi | 44 / 10.9 / 23.6 | – | – |
| 0 | Light, dedicated | 32 / 10.1 / 17.5 | 2 / 10.1 / 12.4 | 18 |
| 0 | Light, shared | 5 / 16.8 / 68.8 | 2 / 54.4 / 227.9 | 36 |
| 10 | Stock Pi | 100 / 11.0 / 15.3 | – | – |
| 10 | Light, dedicated | 59 / 12.2 / 20.4 | 5 / 16.7 / 16.9 | 75 |
| 10 | Light, shared | 8 / 11.1 / 316.8 | – | 55 |

## Extensions

1. `billion-context@0.1.218`, 2. `pi-mcp-adapter@7.0.1`, 3. `pi-web-access@0.48.0`, 4. `pi-subagents@0.90.0`, 5. `pi-sleep-agent@0.8.23`, 6. `openwiki@0.9.0`, 7. `context-mode@2.2.5`, 8. `pi-deltabox@0.1.7`, 9. `@dietrichgebert/ponytail@5.3.3`, 10. `cc-safety-net@2.9.1`, 11. `@juicesharp/rpiv-ask-user-question@2.16.0`, 12. `@tintinweb/pi-subagents@0.26.3`, 13. `pi-rtk-optimizer@0.9.0`, 14. `pi-lens@4.5.3`, 15. `pi-advisor-flow@0.18.0`, 16. `@opengsd/gsd-core@1.24.0`, 17. `pi-simplify@0.2.3`, 18. `@getpipher/vision@0.5.3`, 19. `@plannotator/pi-extension@0.29.17`, 20. `@juicesharp/rpiv-todo@2.16.0`

Method: benchmarks/README.md. Raw data: the JSON file beside this report.
