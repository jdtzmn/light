import { SessionMapPatch } from './per-session.mjs';

// pi-ai's registry of the API providers extensions register.
export default class ApiProviderRegistry extends SessionMapPatch {
  variable = 'apiProviderRegistry';
}
