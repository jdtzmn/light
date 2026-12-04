// import.meta as an extension sees it. jiti's transform rewrites url, resolve, dirname and filename but leaves
// `main`, so this file only loads through jiti's module fallback (and Light's copy of it).
const meta = {
  url: import.meta.url,
  resolved: import.meta.resolve('./lib/word.mjs'),
  dirname: import.meta.dirname,
  filename: import.meta.filename,
  main: import.meta.main,
};
export default function (pi) {
  pi.registerTool({
    name: 'meta',
    description: 'import.meta',
    parameters: { type: 'object', properties: {} },
    async execute() {
      return { content: [], details: meta };
    },
  });
}
