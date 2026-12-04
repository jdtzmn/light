// Test extension: `/block <ms>` holds the event loop with a busy loop, as a CPU-heavy extension would.
export default function block(pi) {
  pi.registerCommand('block', {
    description: 'Busy-loop for the given milliseconds',
    handler: async args => {
      const end = Date.now() + Number(args.trim() || 400);
      while (Date.now() < end);
    },
  });
}
