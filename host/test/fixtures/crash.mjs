// Test extension: `/crash oom|exit|throw` misbehaves the way a buggy extension or tool could.
export default function crash(pi) {
  pi.registerCommand('crash', {
    description: 'Crash this session',
    handler: async args => {
      const mode = args.trim();
      if (mode === 'exit') process.exit(7);
      if (mode === 'throw')
        setTimeout(() => {
          throw new Error('fixture crash');
        });
      if (mode === 'oom') {
        const hoard = [];
        for (;;) hoard.push(new Array(1e6).fill(hoard.length));
      }
    },
  });
}
