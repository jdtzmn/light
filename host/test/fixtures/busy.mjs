// A dependency block.mjs and also-busy.mjs share, as extensions share a hoisted package.
export function busy(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end);
}
