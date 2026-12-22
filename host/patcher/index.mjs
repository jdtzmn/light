// The one interface through which Light changes Pi: installs the patches a host needs and verifies them against a
// Pi install. The patches themselves, one per file, are under host/patches/; host/patcher/patch.mjs defines what a
// patch is. scripts/check-pi-upgrade.sh runs verifyPatches() over PATCHES against a Pi install, so a patch listed in
// host/patches/index.mjs is checked on every Pi upgrade.
import { registerHooks } from 'node:module';
import { PATCHES } from '../patches/index.mjs';
import { checkDependencies } from './fingerprint.mjs';
import { patchFileUrl, piDistUrl, SourcePatch } from './patch.mjs';

export { PATCHES };
export { Patch, patchFileUrl, piDistUrl, SourcePatch } from './patch.mjs';

// The source with every patch applied. A 'fail' patch that does not match throws; a 'degrade' one is left out and
// returned in drifted. Every patch is checked against the source as given, before any is applied.
export function patchSource(source, patches, file) {
  const drifted = [];
  const applying = [];
  for (const patch of patches) {
    const why = patch.mismatch(source);
    if (!why) applying.push(patch);
    else if (patch.policy === 'degrade') drifted.push(patch);
    else
      throw new Error(
        `${file}: ${patch.name} does not match the text Light patches; Pi changed and ${patch.owner} needs updating (${why})`,
      );
  }
  for (const patch of applying) {
    // Patches in one file must not overlap: one whose preimage an earlier replacement consumed would apply silently
    // as nothing.
    if (!source.includes(patch.preimage))
      throw new Error(`${file}: ${patch.name} overlaps an earlier patch to this file; fix ${patch.owner}`);
    source = source.replace(patch.preimage, () => patch.replacement);
  }
  return { source, drifted };
}

// Applies patches to their files as Node loads them; call before anything imports those files. Returns the live set
// of applied patch names: a 'degrade' patch missing from it after its file loaded did not match.
export function installPatches(patches, dist = piDistUrl()) {
  for (const patch of patches) {
    if (!(patch instanceof SourcePatch)) throw new TypeError(`${patch?.name ?? patch} is not a SourcePatch`);
    patch.assertDeclared();
  }
  const applied = new Set();
  const byUrl = Map.groupBy(patches, patch => patchFileUrl(patch, dist));
  registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (result.source == null) return result;
      for (const [target, group] of byUrl) {
        // A directory target is patched in the one file that holds it; a file target every time Node loads it, so a
        // reloaded copy is never left unpatched.
        const pending = target.endsWith('/') ? group.filter(patch => !applied.has(patch.name)) : group;
        if (!pending.length || (target.endsWith('/') ? !url.startsWith(target) : url !== target)) continue;
        const degrade = pending.every(patch => patch.policy === 'degrade');
        // A degraded patch is never worth a load: on any surprise, Pi gets its file as it was.
        try {
          // An earlier hook may hand back a string, a view or a plain ArrayBuffer.
          const { source } = result;
          const bytes =
            typeof source === 'string'
              ? source
              : ArrayBuffer.isView(source)
                ? Buffer.from(source.buffer, source.byteOffset, source.byteLength)
                : Buffer.from(source);
          // A directory holds many files: search the bytes first rather than decode each one.
          if (target.endsWith('/') && !pending.some(patch => bytes.includes(patch.head ?? patch.preimage))) continue;
          const patched = patchSource(String(bytes), pending, url);
          result.source = patched.source;
          for (const patch of pending) if (!patched.drifted.includes(patch)) applied.add(patch.name);
        } catch (error) {
          if (!degrade) throw error;
        }
      }
      return result;
    },
  });
  return applied;
}

// Each patch checked against the Pi install at dist, whatever its policy: [{ patch, file, error, dependencies }],
// error undefined when the patch matches, and dependencies its dependsOn checked ([{ ref, declared, found }], see
// host/patcher/fingerprint.mjs). A patch whose declaration is incomplete throws.
export function verifyPatches(patches = Object.values(PATCHES), dist = piDistUrl()) {
  return patches.map(patch => ({
    patch,
    ...patch.assertDeclared().verify(dist),
    dependencies: checkDependencies(patch.dependsOn, dist),
  }));
}
