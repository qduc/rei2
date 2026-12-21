import { constants, open, type FileHandle } from 'node:fs/promises';
import { readBytes } from '../bytes.ts';

// Resolve one component at a time against pinned directory descriptors. A realpath
// check followed by a path-based read would reopen the symlink race.
export async function readText(root: string, path: string, limit: number, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const parts = path.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || p.includes('\0')) || parts.length > 32) {
    throw new Error('Invalid relative path');
  }
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handles: FileHandle[] = [];
  try {
    let dir = await open(root, flags | constants.O_DIRECTORY);
    handles.push(dir);
    for (const [index, part] of parts.entries()) {
      const directory = index < parts.length - 1;
      const next = await open(`/proc/self/fd/${dir.fd}/${part}`, flags | (directory ? constants.O_DIRECTORY : 0));
      handles.push(next);
      dir = next;
    }
    const stat = await dir.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error('File outside policy');
    const data = await readBytes(dir.createReadStream({ autoClose: false, signal }), limit);
    if (data.includes(0)) throw new Error('Binary data');
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    signal.throwIfAborted();
    // Avoid exposing absolute paths and system error details to the provider.
    throw new Error('File unavailable, unsupported or beyond read limit');
  } finally {
    await Promise.all(handles.map(handle => handle.close()));
  }
}
