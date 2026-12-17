// Test extension: `/terminal-state` records into $PI_TEST_CONTROL/terminal.json what pi-tui holds about this session's
// terminal: whether the kitty keyboard protocol is on, how it decodes ESC CR, the image protocol and color mode, and
// the cell size.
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
    handler: async () => {
      const record = {
        kitty: isKittyProtocolActive(),
        escapeEnter: parseKey('\x1b\r'),
        images: getCapabilities().images,
        colorMode: getTerminalColorMode(),
        cell: getCellDimensions(),
      };
      writeFileSync(join(process.env.PI_TEST_CONTROL, 'terminal.json'), JSON.stringify(record));
    },
  });
}
