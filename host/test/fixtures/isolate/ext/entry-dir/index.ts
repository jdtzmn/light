// Loaded by its directory, as a package manifest's `"extensions": ["./"]` names it.
export default function (pi: { registerCommand(name: string, options: object): void }) {
  pi.registerCommand('entry-dir', { description: 'loaded by directory', handler: async () => {} });
}
