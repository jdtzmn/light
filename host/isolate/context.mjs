// Which session the running code belongs to. The host decides (normally its own AsyncLocalStorage); the
// default is this module's `als`, for hosts that run sessions inside als.run({ session: sid }, ...).
import { AsyncLocalStorage } from 'node:async_hooks';

export const als = new AsyncLocalStorage();

let current = () => als.getStore()?.session;
export const sessionOf = () => current();
export function setSessionOf(fn) {
  current = fn;
}
// An object standing for the running session for as long as it lasts (its store here), or undefined.
export function sessionKeyOf() {
  const store = als.getStore();
  return store?.session === undefined ? undefined : store;
}
