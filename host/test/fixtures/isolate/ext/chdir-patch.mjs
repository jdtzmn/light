// What graceful-fs does on load: replace process.chdir with a wrapper of the one it found.
const chdir = process.chdir;
process.chdir = function (directory) {
  return chdir.call(process, directory);
};
process.chdir.patchedBy = process.env.LIGHT_ISOLATE_SESSION;
export default function (pi) {
  pi.registerTool({
    name: 'chdir-patch',
    description: "who patched this session's process.chdir",
    parameters: { type: 'object', properties: {} },
    async execute() {
      return { content: [], details: { patchedBy: process.chdir.patchedBy ?? null } };
    },
  });
}
