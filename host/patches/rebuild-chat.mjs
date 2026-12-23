import { CopyPatch } from '../patcher/copy-patch.mjs';

// A wake redraws the transcript as Pi's rebuildChatFromMessages does, but with the launch notices first.
export default class RebuildChat extends CopyPatch {
  name = 'rebuildChat';
  owner = 'host/controller.mjs';
  why = 'A woken session shows its transcript below the notices it launched with, as a session that never napped does';
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.rebuildChatFromMessages';
  fingerprint = 'e0d849678c3e';
}
