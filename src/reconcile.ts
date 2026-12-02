import { z } from 'zod/v4';
import { basename } from 'node:path';
import { InnodigymError } from './auth.js';
import { isRow, type Row } from './client.js';
import { ImportStore, trainingPeaksId, type ImportSnapshot, type SnapshotSet } from './import-store.js';
import { positiveId } from './models.js';
import { InnodigymService } from './service.js';
import { inspectTrainingPeaksResult, trainingPeaksReadbackSchema } from './tp-sync.js';
import { runTrainingPeaksCompanion } from './tp-companion.js';

const setKey = z.string().regex(/^[1-9]\d*\.[1-9]\d*\.[1-9]\d*$/);
export const syncSchema = z.object({
  trainingpeaks_workout_id: trainingPeaksId,
  record_id: positiveId.describe('Innodigym sportRecordId from list_history.'),
  plan_id: positiveId.optional().describe('Optional Innodigym plan containing the link from this record to the custom course.'),
  confirm_record_link: z.boolean().default(false).describe('Confirm the selected record belongs to this dated import when the course link or date cannot be established.'),
  set_links: z.record(z.string().regex(/^[1-9]\d*$/), setKey.nullable()).default({}).describe('For ambiguous rows, map record_row to a source_key from the preview. Null explicitly marks an extra set.'),
  trainingpeaks_detail: trainingPeaksReadbackSchema.optional(),
  dry_run: z.boolean().default(true).describe('Preview the exact changes. Set false with a matching revision to apply them using the configured local TrainingPeaks client.'),
  expected_revision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();

type Links = z.infer<typeof syncSchema>['set_links'];
type Value = number | string;
type Recorded = { row: Row; position: number; order: number | null };
type Match = { planned: SnapshotSet; recorded?: Recorded; ambiguous?: boolean };

function numeric(value: unknown) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim()))) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function integer(value: unknown) {
  const n = numeric(value);
  return Number.isSafeInteger(n) ? n : null;
}

function recordedSet(item: Recorded) {
  const r = item.row;
  return { record_row: item.position, exercise_id: integer(r.actionId), exercise: typeof r.actionName === 'string' ? r.actionName : null,
    sort: item.order, count: integer(r.count), duration_seconds: integer(r.duration), weight_tenths_kg: numeric(r.weight), mode: integer(r.powerMode) };
}

function durationValue(seconds: number, set: SnapshotSet): Value | undefined {
  const template = set.prescribed.Duration;
  if (typeof template === 'string' && /^(?:\d+:[0-5]\d:[0-5]\d|\d+:[0-5]\d)$/.test(template)) {
    const pad = (n: number) => String(n).padStart(2, '0');
    return template.split(':').length === 3
      ? [Math.floor(seconds / 3600), pad(Math.floor(seconds / 60) % 60), pad(seconds % 60)].join(':')
      : [Math.floor(seconds / 60), pad(seconds % 60)].join(':');
  }
  if (set.duration_unit === 'seconds') return seconds;
  if (set.duration_unit === 'minutes') return Number((seconds / 60).toFixed(6));
}

// Translate only measured metrics with a known interpretation into the source's units.
function measuredMetrics(set: SnapshotSet, item: Recorded) {
  const recorded = recordedSet(item);
  const actual: Record<string, Value> = {};
  for (const [field, target] of Object.entries(set.prescribed)) {
    if (target == null) continue;
    if (field === 'Reps' && set.count_type === 'reps' && recorded.count !== null) actual[field] = recorded.count;
    if (field === 'Duration' && set.count_type === 'seconds' && recorded.duration_seconds !== null) {
      const duration = durationValue(recorded.duration_seconds, set);
      if (duration !== undefined) actual[field] = duration;
    }
    if (!['WeightKg', 'WeightLb', 'WeightPerSideKg', 'WeightPerSideLb'].includes(field) ||
        set.side_num === 0 || recorded.mode !== 0 || recorded.weight_tenths_kg === null) continue;
    const basis = field.includes('PerSide') ? 'per_side' : set.load_basis;
    if (!basis) continue;
    const kg = recorded.weight_tenths_kg / 10 * (set.side_num === 2 && basis === 'total' ? 2 : 1);
    actual[field] = Number((field.endsWith('Lb') ? kg / 0.45359237 : kg).toFixed(4));
  }
  return actual;
}

export function reconcileSets(snapshot: Pick<ImportSnapshot, 'sets'>, raw: unknown, links: Links = {}) {
  if (!Array.isArray(raw) || !raw.length || !raw.every(isRow)) {
    throw new InnodigymError('MISSING_SET_DATA', 'The record has no usable per-set details. No skipped sets or results can be inferred.');
  }
  const records: Recorded[] = raw.map((row, i) => ({ row, position: i + 1, order: integer(row.sort) }));
  const matches: Match[] = snapshot.sets.map(planned => ({ planned }));
  const byKey = new Map(matches.map(match => [match.planned.source_key, match]));
  const allocated = new Set<number>();
  const extras: Recorded[] = [], ambiguous: Recorded[] = [];
  for (const [position, key] of Object.entries(links)) {
    const record = records[Number(position) - 1];
    if (!record) throw new InnodigymError('INVALID_SET_LINK', 'The record row in set_links does not exist.');
    if (key === null) extras.push(record);
    else {
      const match = byKey.get(key);
      if (!match || match.recorded || match.planned.exercise_id !== integer(record.row.actionId)) {
        throw new InnodigymError('INVALID_SET_LINK', 'Each link must identify a distinct target set of the same exercise.');
      }
      match.recorded = record;
    }
    allocated.add(record.position);
  }

  const exerciseIds = new Set(records.map(item => integer(item.row.actionId)));
  for (const id of exerciseIds) {
    const found = records.filter(item => !allocated.has(item.position) && integer(item.row.actionId) === id);
    const planned = matches.filter(m => !m.recorded && m.planned.exercise_id === id);
    if (!planned.length) { extras.push(...found); continue; }
    if (!found.length) continue;
    const sortable = found.length === 1 || (found.every(r => r.order !== null) && new Set(found.map(r => r.order)).size === found.length);
    const sourceSlots = new Set(planned.map(m => m.planned.source_key.split('.').slice(0, 2).join('.')));
    if (found.length !== planned.length || !sortable || sourceSlots.size > 1) {
      for (const match of planned) match.ambiguous = true;
      ambiguous.push(...found);
      continue;
    }
    found.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    planned.forEach((match, i) => { match.recorded = found[i]; });
  }
  const sets = matches.map(({ planned: p, recorded, ambiguous }) => {
    const actual = recorded ? measuredMetrics(p, recorded) : null;
    const measurement = recorded ? recordedSet(recorded) : null;
    const performed = (p.count_type === 'reps' ? measurement?.count : measurement?.duration_seconds) ?? 0;
    return { key: p.source_key, exercise: p.source_name, exercise_id: p.exercise_id, prescribed: p.prescribed,
      imported: { count: p.count, count_type: p.count_type, load_kg_per_side: p.load_kg },
      status: recorded ? 'matched' : ambiguous ? 'ambiguous' : 'skipped',
      recorded: measurement, actual, evidence_of_performance: performed > 0,
      unmeasured_fields: recorded ? Object.keys(p.prescribed).filter(k => p.prescribed[k] != null && !Object.hasOwn(actual!, k)) : [] };
  });
  return { sets, extra_sets: extras.map(recordedSet), ambiguous_rows: ambiguous.map(recordedSet),
    counts: { matched: sets.filter(s => s.status === 'matched').length, skipped: sets.filter(s => s.status === 'skipped').length,
      extra: extras.length, ambiguous_targets: sets.filter(s => s.status === 'ambiguous').length } };
}

export function recordAssociation(snapshot: Pick<ImportSnapshot, 'innodigym_workout_id' | 'date'>, record: Row, recordId: number, confirmed: boolean, plan?: Row) {
  if (record.sportRecordId != null && integer(record.sportRecordId) !== recordId) throw new InnodigymError('RECORD_MISMATCH', 'The returned history record has a different ID.');
  const refs = [record];
  if (plan && isRow(plan.planItemMap)) {
    for (const daily of Object.values(plan.planItemMap)) {
      if (Array.isArray(daily)) for (const item of daily) if (isRow(item) && integer(item.sportRecordId) === recordId) refs.push(item);
    }
  }
  const courses = refs.filter(item => (integer(item.courseId) ?? 0) > 0);
  if (courses.some(item => integer(item.courseId) !== snapshot.innodigym_workout_id || item.custom === false || integer(item.custom) === 0)) {
    throw new InnodigymError('COURSE_MISMATCH', 'The completed record is linked to a different course than this import.');
  }
  const sourceDate = snapshot.date?.slice(0, 10);
  const recordDate = typeof record.startTime === 'string' ? record.startTime.slice(0, 10) : null;
  const sameDay = !!sourceDate && /^\d{4}-\d{2}-\d{2}$/.test(sourceDate) && sourceDate === recordDate;
  if (courses.length && sameDay) return { status: 'linked', ready: true, record_date: recordDate };
  return { status: confirmed ? 'user_confirmed' : 'confirmation_required', ready: confirmed, record_date: recordDate,
    reason: !courses.length ? 'The record has no explicit course link. Confirm the record and the dated TrainingPeaks workout belong together.' :
      'The course matches, but the session dates differ or are missing. Confirm the record belongs to this dated import.' };
}

export async function syncTrainingPeaksWorkout(store: ImportStore, service: InnodigymService, input: z.infer<typeof syncSchema>) {
  const account = await store.open();
  const snapshot = await account.get(input.trainingpeaks_workout_id);
  const [record, plan] = await Promise.all([
    account.api.request('sport/record/detail', { query: { recordId: input.record_id } }),
    input.plan_id ? account.api.request('plan/get', { query: { planId: input.plan_id, curTime: service.now() } }) : undefined,
  ]);
  if (!isRow(record)) throw new InnodigymError('NOT_FOUND', 'The selected history record was not found.');
  if (input.plan_id && !isRow(plan)) throw new InnodigymError('NOT_FOUND', 'The selected plan was not found.');
  const association = recordAssociation(snapshot, record, input.record_id, input.confirm_record_link, isRow(plan) ? plan : undefined);
  const comparison = reconcileSets(snapshot, record.extData, input.set_links);
  const preview = { trainingpeaks_workout_id: snapshot.trainingpeaks_workout_id, innodigym_workout_id: snapshot.innodigym_workout_id,
    record_id: input.record_id, association, comparison, wrote_trainingpeaks: false };
  if (!association.ready) return { ...preview, status: association.status };
  if (comparison.ambiguous_rows.length) return { ...preview, status: 'set_links_required' };
  const actuals = { workout_id: snapshot.trainingpeaks_workout_id, date: snapshot.date, sets: comparison.sets.map(s => ({
    key: s.key, exercise: s.exercise, block_type: snapshot.source.blocks[Number(s.key.split('.')[0]) - 1].type,
    prescribed: s.prescribed, actual: s.evidence_of_performance ? s.actual : null,
  })) };
  const check = input.trainingpeaks_detail ? inspectTrainingPeaksResult(actuals, input.trainingpeaks_detail) : null;
  if (check?.status === 'conflict') return { ...preview, status: check.status, trainingpeaks: check };
  let localError: string | undefined;
  if (process.env.INNODIGYM_TP_PYTHON) {
    try {
      const companion = await runTrainingPeaksCompanion(actuals, { record_id: basename(account.dir) + '/' + input.record_id,
        dry_run: input.dry_run, expected_revision: input.expected_revision });
      return { ...preview, status: companion.status, trainingpeaks: companion, wrote_trainingpeaks: companion.wrote_trainingpeaks,
        ...('revision' in companion ? { revision: companion.revision } : {}) };
    } catch (error) {
      if (!input.dry_run || !check || !(error instanceof InnodigymError) || !['TP_AUTH_REQUIRED', 'TP_CLIENT_UNAVAILABLE'].includes(error.code)) throw error;
      localError = error.code;
    }
  }
  return { ...preview, status: input.dry_run ? check?.status ?? 'trainingpeaks_readback_required' : 'local_client_required',
    trainingpeaks: check, actuals_plan: check ? actuals : null, ...(localError && {local_client_error: localError}) };
}
