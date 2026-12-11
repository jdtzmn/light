import { defineConfig } from 'vitepress'

const repo = 'https://github.com/jdtzmn/light'

// DOCS_BASE lets a build serve from another path later, such as one site per release.
const base = process.env.DOCS_BASE ?? '/light/'

export default defineConfig({
  title: 'Light',
  description: 'Run many Pi coding agents in a fraction of the memory',
  lang: 'en-US',
  base,
  cleanUrls: true,
  // Design docs and benchmark reports stay in the repository; the pages that mention them link to GitHub.
  srcExclude: ['plans/**', 'benchmarks/**'],
  themeConfig: {
    nav: [
      { text: 'Getting started', link: '/getting-started/installation', activeMatch: '/getting-started/' },
      { text: 'Guides', link: '/guides/using-light', activeMatch: '/guides/' },
      { text: 'Concepts', link: '/concepts/how-it-works', activeMatch: '/concepts/' },
      { text: 'Reference', link: '/reference/configuration', activeMatch: '/reference/' },
      { text: 'Releases', link: `${repo}/releases` },
      { text: 'Contributing', link: `${repo}/blob/main/CONTRIBUTING.md` },
    ],
    sidebar: [
      {
        text: 'Getting started',
        items: [
          { text: 'Installation', link: '/getting-started/installation' },
          { text: 'Quick start', link: '/getting-started/quick-start' },
          { text: 'Coming from Pi', link: '/getting-started/coming-from-pi' },
        ],
      },
      {
        text: 'Guides',
        items: [
          { text: 'Using Light', link: '/guides/using-light' },
          { text: 'Upgrading', link: '/guides/upgrading' },
        ],
      },
      {
        text: 'Concepts',
        items: [
          { text: 'How it works', link: '/concepts/how-it-works' },
          { text: 'Host models', link: '/concepts/host-models' },
        ],
      },
      {
        text: 'Reference',
        items: [
          { text: 'Configuration', link: '/reference/configuration' },
          { text: 'Troubleshooting', link: '/reference/troubleshooting' },
        ],
      },
    ],
    socialLinks: [{ icon: 'github', link: repo }],
    search: { provider: 'local' },
    editLink: { pattern: `${repo}/edit/main/docs/:path`, text: 'Edit this page on GitHub' },
    outline: { level: [2, 3] },
  },
})
