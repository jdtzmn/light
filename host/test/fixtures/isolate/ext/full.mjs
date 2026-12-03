// Registers one of everything the differential test compares.
const tool = name => ({
  name,
  description: name,
  parameters: { type: 'object', properties: {} },
  async execute() {
    return { content: [] };
  },
});

export default function (pi) {
  pi.registerTool(tool('alpha'));
  pi.registerTool(tool('beta'));
  pi.registerCommand('full-a', { description: 'a', handler: async () => {} });
  pi.registerCommand('full-b', { description: 'b', handler: async () => {} });
  pi.on('session_start', () => {});
  pi.on('session_start', () => {});
  pi.on('tool_call', () => {});
  pi.registerMessageRenderer('full-message', () => undefined);
  pi.registerEntryRenderer('full-entry', () => undefined);
  pi.registerFlag('full-flag', { description: 'flag', type: 'boolean', default: false });
  pi.registerShortcut('ctrl+shift+f', { description: 'shortcut', handler: async () => {} });
}
