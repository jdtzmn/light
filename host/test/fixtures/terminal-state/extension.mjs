// Test extension: `/terminal-state` records into $PI_TEST_CONTROL/terminal.json what pi-tui holds about this session's
// terminal: whether the kitty keyboard protocol is on, how it decodes ESC CR, the image protocol and color mode, and
// the cell size, and how Pi's theme draws bold text (chalk's color level).
import {
  getCapabilities,
  getCellDimensions,
  getTerminalColorMode,
  isKittyProtocolActive,
  parseKey,
} from '@earendil-works/pi-tui';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export default function terminalState(pi) {
  pi.registerCommand('terminal-state', {
    description: "Record what pi-tui holds about this session's terminal",
    handler: async (_args, ctx) => {
      const record = {
        kitty: isKittyProtocolActive(),
        escapeEnter: parseKey('\x1b\r'),
        images: getCapabilities().images,
        colorMode: getTerminalColorMode(),
        cell: getCellDimensions(),
        bold: ctx.ui.theme.bold('x'),
      };
      writeFileSync(join(process.env.PI_TEST_CONTROL, 'terminal.json'), JSON.stringify(record));
    },
  });
}
