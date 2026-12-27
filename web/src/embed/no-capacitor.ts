/** Stands in for @capacitor/core: other apps' pages never run inside Voxa's own Android app. */
export const Capacitor = { isNativePlatform: () => false };

export function registerPlugin<T>(): T {
  const missing = () => Promise.reject(new Error('Not in the Voxa app'));
  return { start: missing, stop: missing } as T;
}
