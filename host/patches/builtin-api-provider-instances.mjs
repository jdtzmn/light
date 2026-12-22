import { SessionMapPatch } from './per-session.mjs';

// pi-ai's builtin API providers, which its /reload registers again.
export default class BuiltinApiProviderInstances extends SessionMapPatch {
  variable = 'builtinApiProviderInstances';
}
