// CommonJS: require() of a built-in and a relative file, import() of an ES module.
const path = require('node:path');
const { describe } = require('./lib/describe.cjs');

module.exports = async function (pi) {
  const { word } = await import('./lib/word.mjs');
  pi.registerCommand(word, { description: describe(path.sep), handler: async () => {} });
};
