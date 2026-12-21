import { InputError } from '../errors.ts';
import { digest, type Store } from './db.ts';

export interface Artifact {
  kind: string;
  title: string;
  content: string;
  source: Record<string, unknown>;
}

export interface EvidenceRow {
  id: number;
  work: number;
  kind: string;
  title: string;
  created: number;
  digest: string;
  source: string;
  content: string;
}

export function saveEvidence(store: Store, work: number, artifact: Artifact) {
  return Number(store.run(`INSERT INTO evidence(work,kind,title,content,source,digest,created)
    VALUES(?,?,?,?,?,?,?)`, work, artifact.kind, artifact.title, artifact.content,
    JSON.stringify(artifact.source), digest(artifact.content), Date.now()).lastInsertRowid);
}

export function evidence(store: Store, id: number) {
  const row = store.get<EvidenceRow>('SELECT * FROM evidence WHERE id=?', id);
  if (!row) throw new InputError('Unknown evidence ID ' + id + '. Use an ID from an evidence list or a finding’s sources.');
  if (digest(row.content) !== row.digest) throw new InputError('Evidence digest mismatch for ID ' + id);
  return { ...row, source: JSON.parse(row.source) as Record<string, unknown> };
}

export function listEvidence(store: Store, query = '', before = Number.MAX_SAFE_INTEGER, limit = 20) {
  return store.all<Omit<EvidenceRow, 'content' | 'source'>>(`
    SELECT id,work,kind,title,digest,created FROM evidence
    WHERE id < ? AND (?='' OR instr(lower(title),lower(?)) OR instr(lower(content),lower(?)))
    ORDER BY id DESC LIMIT ?`, before, query, query, query, limit);
}

export function workFindings(store: Store, work: number) {
  return store.all<{ id: number; sources: string }>('SELECT id,sources FROM findings WHERE work=? ORDER BY id', work)
    .map(row => ({ id: row.id, sources: JSON.parse(row.sources) as number[] }));
}

export function findings(store: Store, before = Number.MAX_SAFE_INTEGER, limit = 10) {
  return store.all<{id: number; work: number; claim: string; caveats: string; sources: string; created: number}>(
    'SELECT * FROM findings WHERE id<? ORDER BY id DESC LIMIT ?', before, limit)
    .map(row => ({ ...row, sources: JSON.parse(row.sources) as number[] }));
}
