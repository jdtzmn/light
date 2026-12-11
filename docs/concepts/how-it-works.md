# How it works

```
  light ──┐                    ┌── Pi session ┐
  light ──┼── lightd (broker) ─┼── Pi session ├── many in one Node process (shared, default)
  light ──┘    unix socket     └── Pi session ┘   or one process each (dedicated, opt-in)
```

Each `light` is a thin client: it connects your terminal to `lightd` over a unix socket. `lightd` runs the Pi
sessions in hosts. The default shared host runs up to ten sessions in one Node process and gives each its own copy of
every extension.

> [!IMPORTANT]
> Sessions in a shared process share one JavaScript thread, so an extension that blocks it (`spawnSync`, a CPU loop)
> pauses the other sessions until it stops. Light reports and moves sessions that do this. If you'd rather not share,
> set `host.model` to `dedicated`. [Host models](host-models.md) has the full list of trade-offs and the memory
> numbers.
