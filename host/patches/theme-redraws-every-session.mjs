import { WrapPatch } from '../patcher/wrap-patch.mjs';

// Pi keeps one theme-change callback, which every init points at its own view. In a shared host the theme itself is
// process-wide, so once each session's init has run, a change redraws every live session instead.
// shortcut: /theme in one session restyles all of them (M20); upgrade with per-session themes.
export default class ThemeRedrawsEverySession extends WrapPatch {
  name = 'themeRedrawsEverySession';
  owner = 'host/shared-session.mjs';
  why =
    'A /theme change in one shared-host session restyles them all, so all of them redraw, not only the last started';
  policy = 'degrade';
  warning = 'a /theme change in a shared host redraws only the session started last';
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.init';
  // One callback, replaced by each call: init's own call is what this one overrides.
  dependsOn = { 'modes/interactive/theme/theme.js#onThemeChange': '9a0d37e135f4' };

  // follow() points Pi's theme-change callback at every live session.
  wrap(init, { follow }) {
    return async function (...args) {
      await init.apply(this, args);
      follow();
    };
  }
}
