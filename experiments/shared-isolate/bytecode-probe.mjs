// Does V8 share bytecode between N evaluations of the same source in one isolate?
// node --expose-gc --experimental-vm-modules bytecode-probe.mjs <mode> <n>
// modes: module | module-cached | script | function
import v8 from 'node:v8';
import vm from 'node:vm';

const [mode = 'module', n = '10'] = process.argv.slice(2);
// ~3000 functions, each called once from top level so every one gets compiled.
let body = '';
for (let i = 0; i < 3000; i++) body += `function f${i}(a){let s=0;for(let j=0;j<a;j++){s+=j*${i}%7;if(s>1e9)s=0}return s+'${'x'.repeat(20)}'.length}\n`;
for (let i = 0; i < 3000; i++) body += `f${i}(3);\n`;
const moduleSource = body + 'export const done = true;\n';
const scriptSource = `(function(){${body}return true})`;

const keep = [];
const code = () => { gc(); gc(); const s = v8.getHeapCodeStatistics(); return { bytecode: s.bytecode_and_metadata_size, code: s.code_and_metadata_size }; };
const mib = b => +(b / 1048576).toFixed(2);
let cachedData;
async function once(i) {
  if (mode === 'module' || mode === 'module-cached') {
    const m = new vm.SourceTextModule(moduleSource, { identifier: 'file:///probe.mjs', cachedData });
    if (mode === 'module-cached' && !cachedData) cachedData = m.createCachedData();
    await m.link(() => { throw new Error('no imports'); });
    await m.evaluate();
    keep.push(m);
  } else if (mode === 'script') {
    const fn = new vm.Script(scriptSource, { filename: '/probe.js' }).runInThisContext();
    fn(); keep.push(fn);
  } else if (mode === 'function') {
    const fn = vm.compileFunction(body, [], { filename: '/probe.js' });
    fn(); keep.push(fn);
  }
}
const base = code();
const rows = [];
for (let i = 1; i <= Number(n); i++) {
  await once(i);
  if ([1, 2, 5, 10, 20].includes(i)) { const c = code(); rows.push({ n: i, bytecodeMiB: mib(c.bytecode - base.bytecode), codeMiB: mib(c.code - base.code) }); }
}
console.log(JSON.stringify({ mode, sourceMiB: mib(moduleSource.length), rows }));
