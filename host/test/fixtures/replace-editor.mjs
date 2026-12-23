// Test extension: puts an editor of its own in Pi's place (setEditorComponent) when the session starts, as pi-zentui
// and pi-image-view do. It is a CustomEditor, as theirs are, and draws EDITOR-REPLACED under itself so a test can see
// that it is the one on screen.
import { CustomEditor } from '@earendil-works/pi-coding-agent';

class ReplacedEditor extends CustomEditor {
  render(width) {
    return [...super.render(width), 'EDITOR-REPLACED'.slice(0, width)];
  }
}

export default function replaceEditor(pi) {
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.setEditorComponent((tui, theme, keybindings) => new ReplacedEditor(tui, theme, keybindings));
  });
}
