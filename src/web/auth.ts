import { createHash, timingSafeEqual } from 'node:crypto';
import { credential } from '../config.ts';
import { PolicyError } from '../errors.ts';

export interface Keys {
  read?: string;
  control?: string;
  viewer?: string;
}

export function loadKeys(): Keys {
  const keys = { read: credential('read'), control: credential('control'), viewer: credential('viewer') };
  const present = Object.values(keys).filter((key): key is string => !!key);
  if (!present.length || present.some(key => !/^[\w.-]{32,256}$/.test(key)) || new Set(present).size !== present.length ||
      present.includes(credential('model') ?? '')) {
    throw new PolicyError('HTTP requires distinct, randomly generated keys of 32–256 URL-safe characters');
  }
  return keys;
}

export function matches(candidate: string | null, key: string | undefined): boolean {
  if (!candidate || !key || candidate.length > 256) return false;
  const hash = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(hash(candidate), hash(key));
}

export function authenticate(token: string | null, keys: Keys) {
  if (matches(token, keys.control)) return { clientId: 'operator', scopes: ['read', 'control'] };
  if (matches(token, keys.read)) return { clientId: 'observer', scopes: ['read'] };
  return undefined;
}

// The service has one operator. Bound distinct request classes so a noisy
// viewer cannot spend the control client's request allowance.
export class RateLimits {
  private counters = new Map<string, { until: number; remaining: number }>();

  admit(group: string, max: number, now = Date.now()) {
    let current = this.counters.get(group);
    if (!current || now >= current.until) {
      current = { until: now + 60_000, remaining: max };
      this.counters.set(group, current);
    }
    if (current.remaining <= 0) return false;
    current.remaining--;
    return true;
  }
}
