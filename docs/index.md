---
layout: home
title: Light
hero:
  name: Light
  text: Run many Pi coding agents in a fraction of the memory
  tagline: Up to ten sessions share one Node process, so fifteen agents fit in the memory stock Pi needs for about three. Every session is still stock Pi.
  actions:
    - theme: brand
      text: Install
      link: /getting-started/installation
    - theme: alt
      text: Coming from Pi
      link: /getting-started/coming-from-pi
    - theme: alt
      text: GitHub
      link: https://github.com/jdtzmn/light
features:
  - title: A drop-in for pi
    details: Every argument Light doesn't use goes to Pi, so alias pi=light works, and Light and pi resume each other's sessions.
  - title: Checked against stock Pi
    details: Parity tests replay the same scenarios in Light and plain pi and compare the screens cell by cell.
  - title: Sessions stay separate
    details: Each session has its own extension modules, environment, working directory and stdio, even when it shares a process.
  - title: Napping
    details: A session with nothing to draw for 60 s stops rendering to save memory, keeps its last frame on screen, and wakes as soon as Pi draws.
  - title: Protects its neighbours
    details: A session whose extension keeps freezing the others moves to its own process, and light kill can stop a stuck session without touching the rest.
  - title: Upgrades without interruption
    details: A new release runs beside the old one until the old sessions end.
---

<p style="text-align: center; margin-top: 2rem; color: var(--vp-c-text-2)">
These docs follow the main branch; check <code>light --version</code> against the latest release.
</p>
