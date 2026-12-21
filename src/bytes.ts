function assertLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid byte limit');
}

// Hash and replay the exact captured bytes. TextDecoder otherwise removes
// a leading UTF-8 byte order mark, which is common in spreadsheet exports.
export function decodeEvidence(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

export function utf8Prefix(text: string, limit: number): string {
  assertLimit(limit);
  let bytes = 0;
  let end = 0;
  for (const point of text) {
    const pointBytes = Buffer.byteLength(point, 'utf8');
    if (bytes + pointBytes > limit) break;
    bytes += pointBytes;
    end += point.length;
  }
  return text.slice(0, end);
}

export async function readBytes(input: AsyncIterable<Uint8Array>, limit: number): Promise<Buffer> {
  assertLimit(limit);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of input) {
    size += chunk.byteLength;
    if (size > limit) throw new RangeError('Byte limit exceeded');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
