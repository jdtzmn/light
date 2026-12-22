import assert from 'node:assert/strict';
import test from 'node:test';
import { checkDependencies, fingerprint, functionText, parseRef, refText } from '../patcher/fingerprint.mjs';
import { piDistUrl } from '../patcher/index.mjs';

test('a ref names a function, a method of a class, or one in another package', () => {
  assert.deepEqual(parseRef('core/x.js#load'), { file: 'core/x.js', name: 'load' });
  assert.deepEqual(parseRef('modes/y.js#Mode.init'), { file: 'modes/y.js', owner: 'Mode', name: 'init' });
  assert.deepEqual(parseRef('@scope/pkg:tui.js#$x'), { package: '@scope/pkg', file: 'tui.js', name: '$x' });
  for (const bad of ['load', 'x.js', 'x.js#', 'x.js#a.b.c', 'x.ts#a']) {
    assert.throws(() => parseRef(bad), TypeError, bad);
  }
});

const source = [
  'import { a } from "./a.js";',
  'export async function load(path, options = {}) {',
  '    if (options.fast) {',
  '        return a(path);',
  '    }',
  '    return a(path, options);',
  '}',
  'function loadAll(paths) {',
  '    return paths.map(load);',
  '}',
  'export class Mode {',
  '    static create() {',
  '        return new Mode();',
  '    }',
  '    async init() {',
  '        await load("x");',
  '        this.ui.onResize(() => {',
  '            this.init();',
  '        });',
  '    }',
  '    get size() {',
  '        return this._size;',
  '    }',
  '    set size(value) {',
  '        this._size = value;',
  '    }',
  '}',
  'class Other {',
  '    init() {',
  '        return 1;',
  '    }',
  '}',
  '',
].join('\n');

test('functionText takes a declaration to the brace closing it at the same indentation', () => {
  const lines = source.split('\n');
  assert.equal(functionText(source, { name: 'load' }), lines.slice(1, 7).join('\n'));
  assert.equal(functionText(source, { name: 'loadAll' }), lines.slice(7, 10).join('\n'));
  assert.equal(functionText(source, { name: 'create', owner: 'Mode' }), lines.slice(11, 14).join('\n'));
  assert.equal(functionText(source, { name: 'gone' }), undefined);
  assert.equal(functionText(source, { name: 'load', owner: 'Gone' }), undefined);
});

test('a method is found within its class, a callback calling it is no declaration, and accessors are taken together', () => {
  const lines = source.split('\n');
  assert.equal(functionText(source, { name: 'init', owner: 'Mode' }), lines.slice(14, 20).join('\n'));
  assert.equal(functionText(source, { name: 'init', owner: 'Other' }), lines.slice(28, 31).join('\n'));
  // Without a class, every method of the name.
  assert.equal(functionText(source, { name: 'init' }), [...lines.slice(14, 20), ...lines.slice(28, 31)].join('\n'));
  assert.equal(functionText(source, { name: 'size', owner: 'Mode' }), lines.slice(20, 26).join('\n'));
});

test('a fingerprint changes with any change to the text', () => {
  const text = functionText(source, { name: 'load' });
  assert.match(fingerprint(text), /^[0-9a-f]{12}$/);
  assert.equal(fingerprint(text), fingerprint(functionText(source, { name: 'load' })));
  assert.notEqual(fingerprint(text), fingerprint(text.replace('options.fast', 'options.quick')));
  assert.notEqual(fingerprint(text), fingerprint(text.replace('    return a', '   return a')));
});

test('checkDependencies reads refs from the installed Pi and its packages, reporting a changed or missing one', () => {
  const dist = piDistUrl();
  const loader = 'core/extensions/loader.js#loadExtensionModule';
  const tui = '@earendil-works/pi-tui:tui.js#TuiBase.requestRender';
  assert.match(refText(loader, dist), /^async function loadExtensionModule\(/);
  assert.match(refText(tui, dist), /^ {4}requestRender\(/);
  const found = fingerprint(refText(loader, dist));
  assert.deepEqual(
    checkDependencies(
      { [loader]: found, [tui]: '000000000000', 'core/gone.js#x': '000000000000', 'utils/paths.js#gone': '0' },
      dist,
    ),
    [
      { ref: loader, declared: found, found },
      { ref: tui, declared: '000000000000', found: fingerprint(refText(tui, dist)) },
      { ref: 'core/gone.js#x', declared: '000000000000', found: undefined },
      { ref: 'utils/paths.js#gone', declared: '0', found: undefined },
    ],
  );
  assert.deepEqual(checkDependencies(undefined, dist), []);
});
