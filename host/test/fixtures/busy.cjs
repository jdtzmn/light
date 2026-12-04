// A CommonJS dependency block.mjs and also-busy.mjs share, as extensions share a hoisted package. A session
// evaluates CommonJS once, so the second extension to load it finds the first one's record.
exports.busy = ms => {
  const end = Date.now() + ms;
  while (Date.now() < end);
};
