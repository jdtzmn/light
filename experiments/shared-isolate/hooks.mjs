// Per-session extension module copies through module.registerHooks, plus shadowed globals.
//   ESM (native import, incl. jiti's native path for .mjs/type:module .js): resolve tags the URL with
//     ?light-session=<sid> (parent's tag, else the AsyncLocalStorage session), so Node's module map holds one
//     instance per session; load prepends one import line of per-session bindings (session-globals.mjs).
//   jiti-transpiled code (.ts, ESM-syntax .js without type:module): jiti reads the file and evaluates it with
//     vm.runInThisContext, never through these hooks. Every jiti instance re-evaluates it anyway (Pi uses
//     moduleCache:false), so copies come from clearing Pi's loader cache; shadowing wraps jiti's function.
//   CommonJS: not copied. Node keys its CJS cache by filename (the query is dropped), so it stays shared.
// mode 'own': only files of an extension package itself (no node_modules below its root) are copied.
// mode 'graph': everything under the extension install dirs reached by a session, incl. node_modules.
import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { als } from './instrument.mjs';
import { packageName } from './sandbox.mjs';
import { NAMES } from './session-globals.mjs';

const TAG = 'light-session';
const tagOf = url => (url ? new RegExp(`[?&]${TAG}=([^&#]+)`).exec(url)?.[1] : undefined);
export const stats = { esm: {}, cjsShared: {}, jiti: {}, conflicts: {}, untagged: {} };
const bump = (table, sid, pkg, bytes) => {
  const row = ((table[sid] ??= {})[pkg] ??= { count: 0, bytes: 0 });
  row.count++;
  row.bytes += bytes;
};

// file -> { pkg, nested (below a node_modules inside the package), extension (an installed extension package) }
export function makeInfo({ bases, probes, agentDir }) {
  const roots = [...new Set(bases.flatMap(b => [b, fs.realpathSync(b)]))].map(b => `${b}/`);
  const settings = JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8'));
  const extensionPackages = new Set(settings.packages.map(packageName));
  return file => {
    if (probes.includes(file)) return { pkg: 'probe', nested: false, extension: true };
    const root = roots.find(r => file.startsWith(r));
    if (!root) return undefined;
    const rest = file.slice(root.length).split('/');
    let pkg, depth;
    if (rest[0] === 'npm' && rest[1] === 'node_modules') [pkg, depth] = rest[2].startsWith('@') ? [`${rest[2]}/${rest[3]}`, 4] : [rest[2], 3];
    else if (rest[0] === 'git') [pkg, depth] = [`git:${rest[2]}/${rest[3]}`, 4];
    else if (rest[0] === 'extensions') [pkg, depth] = [`local:${rest[1]}`, 2];
    else return undefined;
    return { pkg, nested: rest.slice(depth).includes('node_modules'), extension: pkg.startsWith('local:') || extensionPackages.has(pkg) };
  };
}

export function install({ mode, ...where }) {
  const info = makeInfo(where);
  const eligible = i => i && (mode === 'graph' || (i.extension && !i.nested));

  // Bindings a module declares itself cannot be imported over; drop those names for that module.
  const nameCache = new Map();
  const header = (names, sid, pkg) => `import { ${names.join(', ')} } from 'light:session-globals?s=${sid}&p=${encodeURIComponent(pkg)}';`;
  function namesFor(file, source) {
    let names = nameCache.get(file);
    if (names) return names;
    names = [...NAMES];
    for (let tries = 0; tries <= NAMES.length; tries++) {
      try { new vm.SourceTextModule(`${header(names, 'x', 'x')}${source}`, { identifier: file }); break; }
      catch (error) {
        const clash = /Identifier '(\w+)' has already been declared/.exec(error.message)?.[1];
        if (!clash || !names.includes(clash)) break;
        names = names.filter(n => n !== clash);
      }
    }
    if (names.length !== NAMES.length) stats.conflicts[file] = NAMES.filter(n => !names.includes(n));
    nameCache.set(file, names);
    return names;
  }

  module.registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith('light:session-globals')) return { url: specifier, shortCircuit: true };
      const resolved = next(specifier, context);
      if (!resolved.url.startsWith('file:') || tagOf(resolved.url)) return resolved;
      const parent = tagOf(context.parentURL);
      const sid = parent ?? als.getStore()?.session;
      const i = info(fileURLToPath(resolved.url));
      if (!sid || !eligible(i)) {
        if (i?.extension && !i.nested) bump(stats.untagged, sid ?? 'none', i.pkg, 0);
        return resolved;
      }
      return { ...resolved, url: `${resolved.url}${resolved.url.includes('?') ? '&' : '?'}${TAG}=${sid}` };
    },
    load(url, context, next) {
      if (url.startsWith('light:session-globals')) {
        const params = new URL(url).searchParams;
        const exports = NAMES.map((name, i) => `export const ${name}_ = b.list[${i}];`).join('\n');
        return {
          format: 'module', shortCircuit: true,
          source: `const b = globalThis.__lightSG(${JSON.stringify(params.get('s'))}, ${JSON.stringify(params.get('p'))});\n${exports}\nexport { ${NAMES.map(n => `${n}_ as ${n}`).join(', ')} };`,
        };
      }
      const loaded = next(url, context);
      const sid = tagOf(url);
      if (!sid) return loaded;
      const file = fileURLToPath(url);
      const { pkg } = info(file);
      if (loaded.format !== 'module') { bump(stats.cjsShared, sid, pkg, 0); return loaded; }
      let source = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');
      bump(stats.esm, sid, pkg, source.length);
      // Same line as the first statement (after a shebang), so line numbers stay exact.
      const shebang = source.startsWith('#!') ? source.slice(0, source.indexOf('\n') + 1) : '';
      const body = source.slice(shebang.length);
      source = `${shebang}${header(namesFor(file, body), sid, pkg)}${body}`;
      return { ...loaded, source };
    },
  });

  // jiti evaluates `(async function (exports, require, module, __filename, __dirname, jitiImport, jitiESMResolve) { <code>\n});`
  // (dist/jiti.cjs, eval_evalModule) through require('node:vm').runInThisContext: wrap it in a function whose
  // parameters are the session's bindings. The wrapper sits on line 1, so line numbers stay exact.
  const runInThisContext = vm.runInThisContext;
  vm.runInThisContext = function (code, options, ...rest) {
    const sid = als.getStore()?.session;
    const filename = typeof options === 'object' ? options?.filename : options;
    const jiti = typeof code === 'string' && /^\((?:async )?function \(exports, require, module, __filename, __dirname, jitiImport/.test(code.slice(0, 120));
    const i = sid && jiti && typeof filename === 'string' ? info(filename) : undefined;
    if (!eligible(i)) return runInThisContext.call(this, code, options, ...rest);
    bump(stats.jiti, sid, i.pkg, code.length);
    const wrapped = `(function (${NAMES.join(', ')}) { return ${code}\n})(...globalThis.__lightSG(${JSON.stringify(sid)}, ${JSON.stringify(i.pkg)}).list)`;
    return runInThisContext.call(this, wrapped, options, ...rest);
  };
}
