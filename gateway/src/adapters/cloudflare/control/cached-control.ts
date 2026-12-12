import { controlCacheMs, defaultControl, type ControlSnapshot } from '../../../core/control';
import { controlObjectName, type Control } from './control-object';

const readers = new WeakMap<DurableObjectNamespace<Control>, () => Promise<ControlSnapshot>>();

export function cachedControl(namespace?: DurableObjectNamespace<Control>) {
  if (!namespace) return async () => defaultControl;
  const existing = readers.get(namespace);
  if (existing) return existing;
  const read = cacheControl(async () => namespace.getByName(controlObjectName).read());
  readers.set(namespace, read);
  return read;
}

export function cacheControl(load: () => Promise<ControlSnapshot>, now: () => number = Date.now) {
  let cached: { snapshot: ControlSnapshot; expiresAt: number; sequence: number } | undefined;
  let sequence = 0;
  return async () => {
    const time = now();
    if (cached && time < cached.expiresAt) return cached.snapshot;
    // Keep request-scoped RPC promises out of the isolate cache.
    const readSequence = ++sequence;
    const snapshot = await load();
    if (!cached || readSequence > cached.sequence) {
      cached = { snapshot, expiresAt: time + controlCacheMs, sequence: readSequence };
    }
    return cached.snapshot;
  };
}
