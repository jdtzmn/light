// A shared CommonJS module for test/session-layers.test.mjs.
class Tool {
  run() {
    return 'stock';
  }
}
module.exports = { Tool, helpers: { go: () => 'stock' } };
