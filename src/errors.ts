// Only deliberate, non-sensitive diagnostics should cross the host boundary.
export class PolicyError extends Error {}
export class StorageError extends Error {}
export class InputError extends Error {}

export function safeMessage(error: unknown): string {
  if (error instanceof PolicyError || error instanceof InputError || error instanceof StorageError) return error.message;
  if (error instanceof DOMException && error.name === 'AbortError') return 'Cancelled';
  return 'Internal failure';
}
