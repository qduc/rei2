import { z } from 'zod';
import { InputError, PolicyError } from '../errors.ts';
import { hasEventHook } from '../tools/hooks.ts';
import type { Store } from './db.ts';
import { evidence } from './evidence.ts';
import { enqueue, operator, type Work } from './work.ts';

const id = z.int().positive();
const name = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/);
export const bundle = z.strictObject({
  title: z.string().trim().min(1).max(120),
  html: z.string().trim().min(1).max(64_000),
  events: z.array(name).max(32),
  draft: z.boolean().optional(),
});

const diagnostic = z.enum(['_TypeError', '_SyntaxError', '_ReferenceError', '_ScriptError', '_InvalidEvent', '_CollapsedHeight', '_HorizontalOverflow']);
const event = z.strictObject({
  id: z.uuid(), version: id, name: z.union([name, diagnostic]),
  value: z.union([z.boolean(), z.number().min(-1e12).max(1e12)]),
});
export interface Page {
  id: number;
  surface: number;
  work: number;
  title: string;
  html: string;
  events: string;
  created: number;
}

export function page(store: Store, surface: number, version?: number) {
  return store.get<Page>(`SELECT v.* FROM versions v INNER JOIN surfaces s ON v.surface=s.id
    WHERE s.id=? AND s.enabled=1 AND v.id=coalesce(?,s.active)`, surface, version ?? null);
}

export function pages(store: Store) {
  return store.all<Pick<Page, 'id' | 'surface' | 'title' | 'created'>>(
    `SELECT v.id,v.surface,v.title,v.created FROM surfaces s JOIN versions v ON s.active=v.id
    WHERE s.enabled=1 ORDER BY v.id DESC LIMIT 100`);
}

export function versions(store: Store, surface: number, limit = 100) {
  return store.all<Pick<Page, 'id' | 'title' | 'created' | 'work'>>(
    'SELECT id,title,created,work FROM versions WHERE surface=? ORDER BY id DESC LIMIT ?', surface, limit);
}

export function disableSurface(store: Store, surface: number) {
  const update = store.run('UPDATE surfaces SET enabled=0,active=NULL WHERE id=?', surface);
  if (!update.changes) throw new InputError('Unknown surface');
  cancelEdits(store, surface, 'Surface disabled');
}

// Use only for a local operator selection, in the same transaction as
// changing the active version. A prior edit must not undo the selection.
export function selectVersion(store: Store, surface: number, version: number | null) {
  if (version !== null) store.run('UPDATE surfaces SET enabled=1 WHERE id=?', surface);
  setActive(store, surface, version);
  cancelEdits(store, surface, 'Operator changed the active version');
}

function cancelEdits(store: Store, surface: number, reason: string) {
  store.run(`UPDATE work SET status='cancelled',finished=?,reason=?
    WHERE status='queued' AND kind IN ('surface','feedback') AND prompt=?`, Date.now(), reason, String(surface));
  store.run(`UPDATE work SET interruption='stop'
    WHERE status='running' AND kind IN ('surface','feedback') AND prompt=?`, String(surface));
}

export function requireSurface(store: Store, surface: number) {
  const row = store.get<{enabled: number}>('SELECT enabled FROM surfaces WHERE id=?', surface);
  if (!row?.enabled || !store.config.http?.frameOrigin) throw new InputError('Surface unavailable');
}

// Recheck the original clearance when the design starts. The process may
// have restarted with narrower grants since the request was queued.
export function canvasInput(store: Store, source: number, automatic: boolean) {
  const data = evidence(store, source);
  const config = store.config.http;
  if (!config?.frameOrigin) throw new InputError('No canvas host');
  if (automatic && (data.kind !== 'file' || data.source.canvasCleared !== true ||
      !store.config.readRoot || !config.canvasFiles.includes(String(data.source.path)))) {
    throw new InputError('Evidence is not cleared for an executable surface. Use read_file on a currently cleared path ' +
      'and pass the resulting file evidence ID to request_surface.');
  }
  if (Buffer.byteLength(data.content) > 32_000) throw new InputError('Select a smaller input for the canvas');
  return data.content;
}

// An operator may explicitly clear one snapshot.
export function requestSurface(store: Store, source: number, parent?: Work) {
  canvasInput(store, source, !!parent);
  store.run('INSERT OR IGNORE INTO surfaces(id) VALUES(?)', source);
  requireSurface(store, source);
  const queued = store.get<{id: number}>(`SELECT id FROM work WHERE kind='surface' AND prompt=?
    AND status IN ('queued','running')`, String(source));
  return queued?.id ?? enqueue(store, 'surface', String(source), Date.now(), parent);
}

// A local report is tied to one work item, never to the visitor event stream.
// Keep the numeric prompt so rollback and disable also cancel these edits.
export function reviewNote(store: Store, work: number) {
  return store.get<{ version: number; observation: string }>(
    `SELECT json_extract(body,'$.version') AS version,json_extract(body,'$.observation') AS observation
      FROM events WHERE work=? AND attempt=0 AND type='operator_review'`, work);
}

export function requestReview(store: Store, surface: number, version: number, observation: string) {
  const note = z.string().trim().min(1).max(512).parse(observation);
  return store.transaction(() => {
    requireSurface(store, surface);
    if (page(store, surface)?.id !== version) throw new InputError('Review requires the active version');
    const edits = store.all<Pick<Work, 'id' | 'kind' | 'status' | 'attempts'>>(
      `SELECT id,kind,status,attempts FROM work WHERE prompt=? AND kind IN ('surface','feedback')
      AND status IN ('queued','running')`, String(surface));
    if (edits.length > 1 || edits.some(w => w.kind !== 'feedback' || w.status !== 'queued' || w.attempts !== 0)) {
      throw new InputError('Wait for the pending page edit to finish');
    }
    const work = edits[0]?.id ?? enqueue(store, 'feedback', String(surface), Date.now());
    const prior = reviewNote(store, work);
    if (prior) {
      if (prior.version === version && prior.observation === note) return work;
      throw new InputError('A different observation is already queued');
    }
    store.ensureCapacity();
    store.run(`INSERT INTO events(work,attempt,type,body,created) VALUES(?,0,'operator_review',?,?)`,
      work, JSON.stringify({ version, observation: note }), Date.now());
    return work;
  });
}

export function setActive(store: Store, surface: number, version: number | null) {
  requireSurface(store, surface);
  if (version !== null && !page(store, surface, version)) throw new InputError('Unknown surface version');
  store.run('UPDATE surfaces SET active=? WHERE id=?', version, surface);
}

export function publish(store: Store, work: Work, data: z.infer<typeof bundle>) {
  const surface = Number(work.prompt);
  requireSurface(store, surface);
  if (!['surface', 'feedback'].includes(work.kind)) throw new PolicyError('Expected a canvas turn');
  const current = page(store, surface);
  if (current && current.html === data.html && current.title === data.title &&
      current.events === JSON.stringify(Array.from(new Set(data.events)))) {
    throw new InputError('Page unchanged. Use revise_surface to fix the document, or end without publishing.');
  }
  if (!/<[a-z][^>]*>/i.test(data.html)) throw new InputError('Convert the dataset into HTML markup');
  if (Buffer.byteLength(data.html) > 64_000) throw new InputError('HTML exceeds 64,000 bytes');
  if (data.events.length && !hasEventHook(data.html)) {
    throw new InputError('Wire declared events to a control with window.rei2.emit(name, value) in valid inline JavaScript. ' +
      'Check syntax and comments. A // comment hides everything to the end of a line.');
  }
  const version = Number(store.run(`INSERT INTO versions(surface,work,title,html,events,created) VALUES(?,?,?,?,?,?)`,
    surface, work.id, data.title, data.html, JSON.stringify(Array.from(new Set(data.events))), Date.now()).lastInsertRowid);
  if (!data.draft) setActive(store, surface, version);
  return version;
}

export function recentFeedback(store: Store, surface: number) {
  return store.all<{version: number; name: string; value: string; created: number}>(
    'SELECT version,name,value,created FROM feedback WHERE surface=? ORDER BY created DESC,rowid DESC LIMIT 20', surface)
    .map(row => ({ ...row, value: JSON.parse(row.value) as number | boolean })).reverse();
}

// A page can receive many interactions before its feedback turn is due.
// Keep one observation per diagnostic class outside the recent event window.
export function browserIssues(store: Store, version: number) {
  return store.all<{ name: string; value: string }>(
    "SELECT name,value FROM feedback WHERE version=? AND substr(name,1,1)='_' ORDER BY rowid LIMIT ?",
    version, diagnostic.options.length)
    .map(row => ({ name: row.name, value: JSON.parse(row.value) as number }));
}

export function interact(store: Store, surface: number, raw: unknown) {
  const input = event.parse(raw);
  return store.transaction(() => {
    const now = Date.now();
    const current = page(store, surface);
    const error = input.name.startsWith('_');
    if (current?.id !== input.version || (!error && !(JSON.parse(current.events) as string[]).includes(input.name))) {
      throw new InputError('Unknown event or inactive version');
    }
    let additionalDiagnostic = false;
    if (error) {
      if (!Number.isInteger(input.value) || Number(input.value) < 0 || Number(input.value) > 100000) {
        throw new InputError('Invalid diagnostic');
      }
      const issues = browserIssues(store, input.version);
      if (issues.some(issue => issue.name === input.name)) return { accepted: false };
      additionalDiagnostic = issues.length > 0;
    }
    if (store.get('SELECT event FROM feedback WHERE event=?', input.id)) return { accepted: false };
    store.ensureCapacity();
    store.run('INSERT INTO feedback(event,surface,version,name,value,created) VALUES(?,?,?,?,?,?)',
      input.id, surface, current.id, input.name, JSON.stringify(input.value), now);
    // Only the first diagnostic on a version can initiate a repair.
    // Later observations enrich it without starting another automatic turn.
    if (additionalDiagnostic) return { accepted: true };
    const existing = store.get("SELECT id FROM work WHERE kind='feedback' AND status='queued' AND prompt=?", String(surface));
    const due = now + Math.max(10, store.config.limits.minWakeSeconds) * 1000;
    const end = store.config.trialEndsAt;
    if (!existing && operator(store).mode === 'ready' && end && due < Date.parse(end)) {
      const source = store.one<Work>('SELECT * FROM work WHERE id=?', current.work);
      if (!error || source.depth < store.config.limits.maxConsecutiveWakes) {
        enqueue(store, 'feedback', String(surface), due, error ? source : undefined);
      }
    }
    return { accepted: true };
  });
}
