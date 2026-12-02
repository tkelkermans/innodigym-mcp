import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod/v4';
import { InnodigymError, sessionFile } from './auth.js';
import { inspectTrainingPeaksResult, type StrengthActualsPlan } from './tp-sync.js';

const id = z.union([z.string().min(1), z.number().int().positive()]);
const value = z.union([z.string(), z.number()]).nullish();
const rawSchema = z.looseObject({
  id, calendarId: id, workoutType: z.literal('StructuredStrength'), title: z.string(),
  blocks: z.array(z.looseObject({
    id, blockType: z.string(), isComplete: z.boolean().nullish(),
    prescriptions: z.array(z.looseObject({
      id, exercise: z.looseObject({id, title: z.string()}),
      sets: z.array(z.looseObject({
        id, isComplete: z.boolean().nullish(), parameterValues: z.array(z.looseObject({
          id, parameter: z.string(), prescribedValue: value, executedValue: value,
        })),
      })),
    })),
  })),
  snapshot: z.looseObject({}).nullish(),
});
type Document = z.infer<typeof rawSchema>;
type Request = {id: string; document?: Document; if_match?: string};
type Response = {error?: string; document?: unknown; etag?: string | null; http_status?: number};
type Transport = (req: Request) => Promise<Response>;
type Options = {record_id: string; dry_run: boolean; expected_revision?: string};
const fixtureTitle = 'Innodigym sync validation';
const supportedMetrics = new Set(['Reps', 'Duration', 'WeightKg', 'WeightLb', 'WeightPerSideKg', 'WeightPerSideLb']);

function localClient(python: string): Transport {
  const script = fileURLToPath(new URL('../scripts/tp-strength-transport.py', import.meta.url));
  return (request) => new Promise((resolve, reject) => {
    const child = execFile(python, [script], {timeout: 45000, maxBuffer: 8 * 1024 * 1024}, (error, stdout) => {
      if (error) return reject(new InnodigymError('TP_CLIENT_UNAVAILABLE', 'Local TrainingPeaks client could not complete the request.'));
      try { resolve(JSON.parse(stdout)); } catch { reject(new InnodigymError('TP_CLIENT_UNAVAILABLE', 'Local TrainingPeaks client returned an invalid response.')); }
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify(request));
  });
}

function hash(data: unknown) {
  const stable = (v: unknown): unknown => Array.isArray(v) ? v.map(stable)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, stable(x)])) : v;
  return createHash('sha256').update(JSON.stringify(stable(data))).digest('hex');
}

function formatted(doc: Document) {
  return {workout_id: doc.id, date:doc.prescribedDate, blocks: doc.blocks.map(b => ({type: b.blockType, exercises: b.prescriptions.map(p => ({
    exercise: p.exercise.title, sets: p.sets.map(s => {
      const prescribed: Record<string, string | number> = {}, executed: Record<string, string | number> = {};
      const seen = new Set<string>();
      for (const item of s.parameterValues) {
        if (seen.has(item.parameter)) throw new InnodigymError('TP_INVALID_DETAIL', 'Duplicate parameter in a TrainingPeaks set.');
        seen.add(item.parameter);
        if (item.prescribedValue != null) prescribed[item.parameter] = item.prescribedValue;
        if (item.executedValue != null) executed[item.parameter] = item.executedValue;
      }
      return {prescribed, executed, complete: s.isComplete === true};
    }),
  }))}))};
}

function applyEntries(doc: Document, entries: ReturnType<typeof inspectTrainingPeaksResult>['entries']) {
  const next = structuredClone(doc);
  for (const entry of entries) {
    const [bi, ei, si] = entry.key.split('.').map(n => Number(n) - 1);
    const set = next.blocks[bi].prescriptions[ei].sets[si];
    for (const item of set.parameterValues) {
      if (Object.hasOwn(entry.enter, item.parameter)) {
        if (!supportedMetrics.has(item.parameter)) throw new InnodigymError('TP_METRIC_UNSUPPORTED', 'Unsupported measured parameter.');
        item.executedValue = String(entry.enter[item.parameter]);
      }
    }
    if (entry.mark_this_set_complete) set.isComplete = true;
  }
  let completedSets = 0, completedPrescriptions = 0, completedBlocks = 0;
  for (const block of next.blocks) {
    let complete = block.prescriptions.length > 0;
    for (const p of block.prescriptions) {
      const done = p.sets.filter(s => s.isComplete).length;
      completedSets += done;
      if (done && done === p.sets.length) completedPrescriptions++;
      else complete = false;
    }
    if (complete) { completedBlocks++; block.isComplete = true; }
  }
  next.snapshot = {...next.snapshot, completedSets, completedPrescriptions, completedBlocks};
  return next;
}

function fixturePlan(workout: string): StrengthActualsPlan {
  return {workout_id: workout, sets: [15, 12].map((reps, i) => ({
    key: `1.1.${i + 1}`, block_type:'SingleExercise', exercise:'Cable Crunch',
    prescribed:{Reps:'15', WeightKg:'5'}, actual:{Reps:reps, WeightKg:5},
  }))};
}

function checkFixture(doc: Document) {
  const p = doc.blocks[0]?.prescriptions[0];
  if (doc.title !== fixtureTitle || doc.blocks.length !== 1 || doc.blocks[0].prescriptions.length !== 1 ||
      !p || String(p.exercise.id) !== '464' || p.sets.length !== 2) return false;
  // A linked file or recorded training load makes this an unsuitable scratch workout.
  return !Object.entries(doc).some(([key, v]) => /(attach|file|tss|device)/i.test(key) &&
    v != null && v !== false && v !== '' && v !== 0 && !(Array.isArray(v) && !v.length));
}

// Compare the full stored document except for known server-maintained summaries and edit timestamps.
// New or unknown fields still participate. A readback mismatch never establishes write capability.
export function preservedTrainingPeaksState(doc: Document) {
  const copy = structuredClone(doc);
  delete copy.lastUpdatedAt;
  delete copy.structureCompliancePercent;
  const derived = ['complianceState', 'compliancePercent'];
  for (const row of [copy, ...copy.blocks, ...copy.blocks.flatMap(b => b.prescriptions)]) {
    for (const k of derived) delete row[k];
  }
  return hash(copy);
}

async function readState(file: string) {
  try { return await readFile(file, 'utf8'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; }
}
async function reserve(file: string, content: string) {
  // Publish only fully written ownership markers. Readers may safely race across processes.
  const temporary = file + '.' + randomUUID();
  const fd = await open(temporary, 'wx', 0o600);
  try {
    await fd.writeFile(content); await fd.sync(); await fd.close();
    try { await link(temporary, file); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || await readState(file) !== content) {
        throw new InnodigymError('TP_SYNC_CONFLICT', 'This source record or TrainingPeaks workout is reserved by another sync.');
      }
    }
  } finally { await fd.close(); await unlink(temporary).catch(() => {}); }
}

const strongTag = (tag?: string | null): tag is string => typeof tag === 'string' && /^"[^"\r\n]+"$/.test(tag);

function localComparison(report: ReturnType<typeof inspectTrainingPeaksResult>, status: string, wrote: boolean) {
  const {instructions: _manualInstructions, ...detail} = report;
  return {...detail, status, automatic_write_available:true, wrote_trainingpeaks:wrote};
}

type CompanionResult = {
  workout_id: string; revision: string; status: string; wrote_trainingpeaks: boolean;
  concurrency: string; if_match_sent?: boolean;
  comparison: ReturnType<typeof inspectTrainingPeaksResult> | ReturnType<typeof localComparison>;
};

export async function syncUsingLocalClient(plan: StrengthActualsPlan, options: Options, call: Transport, root: string, trial = false) {
  return compareAndSync(plan, options, call, root, trial, false);
}

// fcntl releases this lock when the parent exits, including during an interrupted
// save. Pending network attempts are retained separately so they cannot replay.
async function withAccountLock<T>(dir: string, operation: () => Promise<T>) {
  const script = fileURLToPath(new URL('../scripts/tp-strength-transport.py', import.meta.url));
  const child = spawn(process.env.INNODIGYM_TP_PYTHON || 'python3', [script, '--lock', join(dir,'write.lock')], {stdio:['pipe','pipe','ignore']});
  child.stdin.on('error', () => {});
  const fail = () => new InnodigymError('TP_SYNC_BUSY','Could not acquire the local TrainingPeaks sync lock.');
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {child.kill(); reject(fail());}, 60000);
      child.once('error', () => {clearTimeout(timer); reject(fail());});
      child.once('exit', () => {clearTimeout(timer); reject(fail());});
      child.stdout.once('data', data => {clearTimeout(timer); String(data).trim() === 'locked' ? resolve() : reject(fail());});
    });
    return await operation();
  } finally { child.stdin.end(); }
}

async function compareAndSync(plan: StrengthActualsPlan, options: Options, call: Transport, root: string, trial: boolean, locked: boolean): Promise<CompanionResult> {
  const wid = String(plan.workout_id);
  const read = async () => {
    const result = await call({id:wid});
    if (result.error === 'local_auth_required' || result.http_status === 401) throw new InnodigymError('TP_AUTH_REQUIRED', 'Authenticate the local TrainingPeaks client with tp-mcp auth.');
    if (result.error === 'trainingpeaks_client_missing') throw new InnodigymError('TP_CLIENT_UNAVAILABLE', 'Set INNODIGYM_TP_PYTHON to the Python executable in the local tp-mcp environment.');
    if (result.error) throw new InnodigymError('TP_READ_FAILED', 'TrainingPeaks could not read the strength workout on the signed-in athlete’s calendar.');
    const parsed = rawSchema.safeParse(result.document);
    if (!parsed.success) throw new InnodigymError('TP_INVALID_DETAIL', 'TrainingPeaks returned an unsupported strength-workout structure.');
    const doc = parsed.data;
    if (String(doc.id) !== wid) throw new InnodigymError('TP_WRONG_WORKOUT', 'TrainingPeaks returned another workout.');
    return {doc, etag: result.etag};
  };
  const {doc, etag} = await read();
  if (trial && (!checkFixture(doc) || hash(plan) !== hash(fixturePlan(wid)))) {
    throw new InnodigymError('TP_INVALID_FIXTURE', 'Validation requires the dedicated Innodigym sync validation workout with Cable Crunch, 2 × 15 at 5 kg.');
  }
  const report = inspectTrainingPeaksResult(plan, formatted(doc));
  const dir = join(root, hash(String(doc.calendarId)));
  if (!options.dry_run && !locked) {
    await mkdir(dir, {recursive:true, mode:0o700});
    return withAccountLock(dir, () => compareAndSync(plan, options, call, root, trial, true));
  }
  const targetFile = join(dir, 'target-' + hash(wid)), sourceFile = join(dir, 'source-' + hash(options.record_id));
  const intendedFile = join(dir, 'expected-' + hash(wid));
  const completedFile = join(dir, 'completed-' + hash(wid));
  const target = await readState(targetFile), source = await readState(sourceFile);
  if ((target && target !== options.record_id) || (source && source !== wid)) throw new InnodigymError('TP_SYNC_CONFLICT', 'Source record or target workout is already linked to a different sync.');
  if (trial && !target && doc.blocks.some(b => b.prescriptions.some(p => p.sets.some(s =>
      s.isComplete || s.parameterValues.some(v => v.executedValue != null))))) {
    throw new InnodigymError('TP_INVALID_FIXTURE', 'The validation workout already has results. Use an empty dedicated fixture.');
  }
  const revision = hash({wid, source:options.record_id, plan, doc, etag});
  const base = {
    workout_id:wid, revision, comparison:report,
    concurrency:'A local lock and immediate reread protect this client. Another TrainingPeaks client could edit the workout during the final save.',
  };
  if (report.status === 'already_synced') {
    if ((await readState(completedFile)) !== hash(plan)) {
      const expected = await readState(intendedFile);
      if (expected && expected !== preservedTrainingPeaksState(doc)) throw new InnodigymError('TP_READBACK_MISMATCH', 'TrainingPeaks actuals match but the full saved document differs from the intended update.');
      if (expected) {
        await reserve(completedFile, hash(plan));
      }
    }
  }
  if (report.status !== 'manual_entry_required') return {
    ...base, status:report.status, wrote_trainingpeaks:false,
    ...(report.status === 'already_synced' && {comparison:localComparison(report,'already_synced',false)}),
  };
  const changed = applyEntries(doc, report.entries);
  if (options.dry_run) return {...base, status:'preview_ready', comparison:localComparison(report,'preview_ready',false), wrote_trainingpeaks:false};
  if (options.expected_revision !== revision) throw new InnodigymError('TP_STALE_PREVIEW', 'TrainingPeaks or the source record changed. Preview again.');
  const fresh = await read();
  if (hash(fresh.doc) !== hash(doc) || fresh.etag !== etag) throw new InnodigymError('TP_STALE_PREVIEW', 'TrainingPeaks changed just before save. Preview again.');
  await mkdir(dir, {recursive:true, mode:0o700});
  await reserve(targetFile, options.record_id);
  try { await reserve(sourceFile, wid); }
  catch (error) {
    // A different target may have claimed this source after the initial read.
    // Releasing this side of the reservation allows a later correct mapping.
    const owner = await readState(sourceFile);
    if (owner && owner !== wid && await readState(targetFile) === options.record_id) {
      await unlink(targetFile).catch(() => {});
    }
    throw error;
  }
  await reserve(intendedFile, preservedTrainingPeaksState(changed));
  // Never replay a POST with an unknown outcome. A subsequent successful GET can still
  // confirm the desired state, including after a process exit or lost HTTP response.
  const attempt = join(dir, 'attempt-' + revision);
  try { await (await open(attempt, 'wx', 0o600)).close(); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    throw new InnodigymError('TP_OUTCOME_UNKNOWN', 'A save for this revision was already attempted. Check TrainingPeaks readback.');
  }
  let posted;
  try { posted = await call({id:wid, document:changed, ...(strongTag(etag) && {if_match:etag})}); }
  catch { throw new InnodigymError('TP_OUTCOME_UNKNOWN', 'TrainingPeaks did not acknowledge the save. Read back before retry.'); }
  if (posted.error) {
    if (posted.http_status && [400,401,403,404,409,412,422,429].includes(posted.http_status)) {
      await unlink(intendedFile);
      await unlink(attempt);
      if (!target) await unlink(targetFile);
      if (!source) await unlink(sourceFile);
      if (posted.http_status === 409 || posted.http_status === 412) throw new InnodigymError('TP_STALE_PREVIEW', 'The TrainingPeaks revision was rejected. Preview again.');
      if (posted.http_status === 401) throw new InnodigymError('TP_AUTH_REQUIRED', 'Authenticate the local TrainingPeaks client with tp-mcp auth.');
      throw new InnodigymError('TP_SAVE_REJECTED', `TrainingPeaks rejected the request (HTTP ${posted.http_status}). Preview again after resolving the rejection.`);
    }
    throw new InnodigymError('TP_OUTCOME_UNKNOWN', 'TrainingPeaks save did not confirm success. Read back before retry.');
  }
  if (String((posted.document as {id?:unknown})?.id) !== wid) throw new InnodigymError('TP_OUTCOME_UNKNOWN', 'TrainingPeaks returned another ID after save. Inspect the calendar.');
  const after = await read().catch(() => { throw new InnodigymError('TP_OUTCOME_UNKNOWN', 'TrainingPeaks accepted the save but its verification read failed. Read back before retry.'); });
  const verified = inspectTrainingPeaksResult(plan, formatted(after.doc));
  if (verified.status !== 'already_synced' || preservedTrainingPeaksState(after.doc) !== preservedTrainingPeaksState(changed)) {
    throw new InnodigymError('TP_READBACK_MISMATCH', 'Saved TrainingPeaks workout failed exact readback. Inspect it before further changes.');
  }
  await reserve(completedFile, hash(plan));
  return {...base, status:'synced', comparison:localComparison(verified,'synced',true), wrote_trainingpeaks:true, if_match_sent:strongTag(etag)};
}

export async function runTrainingPeaksCompanion(plan: StrengthActualsPlan, options: Options, trial = false) {
  const python = process.env.INNODIGYM_TP_PYTHON;
  if (!python || !isAbsolute(python)) return {status:'local_companion_unconfigured', wrote_trainingpeaks:false};
  return syncUsingLocalClient(plan, options, localClient(python), join(dirname(sessionFile()), 'tp-sync'), trial);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [, , command, wid, revision, ...rest] = process.argv;
  if (command !== 'validate' || !wid || !/^[A-Za-z0-9-]{1,160}$/.test(wid) || rest.length || (revision && !/^[a-f0-9]{64}$/.test(revision))) {
    console.error('Usage: node dist/tp-companion.js validate WORKOUT_ID [PREVIEW_REVISION]');
    process.exitCode = 1;
  } else {
    try {
      const result = await runTrainingPeaksCompanion(fixturePlan(wid), {record_id:'validation:' + wid, dry_run:!revision, expected_revision:revision}, true);
      console.log(JSON.stringify(result, null, 2));
    } catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; }
  }
}
