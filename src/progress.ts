import { z } from 'zod/v4';
import { InnodigymError } from './auth.js';
import { isRow, type Row } from './client.js';
import { dateSchema, eccentricLoads, positiveId } from './models.js';
import { type InnodigymService } from './service.js';

const referenceSchema = z.object({ workout_id: positiveId, source: z.enum(['official', 'custom']) }).strict();
export const compareSchema = z.object({
  exercise_id: positiveId.describe('Catalog exercise ID, including the correct side for unilateral movements.'),
  start_date: dateSchema, end_date: dateSchema,
  sessions: z.number().int().min(1).max(10).default(3),
  reference_workout: referenceSchema.optional().describe('Compare against this workout as currently saved. Otherwise resolve the course linked to each completed record, when available.'),
  plan_id: positiveId.optional().describe('When history omits the course ID, use this plan’s record-to-course links.'),
}).strict().refine(args => args.start_date <= args.end_date, 'start_date must be on or before end_date.');
type Reference = z.infer<typeof referenceSchema>;
type CompareInput = z.infer<typeof compareSchema>;

function numeric(raw: unknown): number | null {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}
function kg(raw: unknown, sides: unknown) {
  const weight = numeric(raw);
  return weight !== null && [1, 2].includes(Number(sides)) ? weight / 10 : null;
}
function delta(actual: number | null, planned: number | null | undefined) {
  return actual != null && planned != null ? Math.round((actual - planned) * 10) / 10 : null;
}

type SetRow = { reps: number | null; seconds: number | null; load_kg: number | null; mode: number | null;
  eccentric_kg?: number | null; concentric_kg?: number | null };
function prescribedSets(course: Row, exerciseId: number) {
  const sets: SetRow[] = [];
  for (const key of ['warmUpStepList', 'mainStepList', 'relaxStepList']) {
    const steps = course[key];
    if (!Array.isArray(steps)) continue;
    for (const step of steps) {
      if (!isRow(step) || Number(step.actionLibraryId) !== exerciseId) continue;
      const times = numeric(step.groupNum);
      if (!Number.isSafeInteger(times) || times! > 200 || sets.length + times! > 500) {
        throw new InnodigymError('UPSTREAM_FORMAT', 'Cannot interpret the workout’s prescribed set count.');
      }
      const mode = numeric(step.mode);
      const phases = mode === 1 ? eccentricLoads(step.modeParam) : {};
      for (let i = 0; i < times!; i++) sets.push({
        reps: Number(step.countType) === 1 ? numeric(step.count) : null,
        seconds: Number(step.countType) === 2 ? numeric(step.count) : null,
        load_kg: mode === 0 ? kg(step.sideWeight, step.sideNum) : null, mode, ...phases,
      });
    }
  }
  return sets;
}

function compareSets(rows: Row[], catalog: Row, targets?: SetRow[]) {
  const ordered = rows.slice().sort((a, b) => (numeric(a.sort) ?? Infinity) - (numeric(b.sort) ?? Infinity));
  return Array.from({ length: Math.max(ordered.length, targets?.length ?? 0) }, (_, index) => {
    const row = ordered[index];
    const target = targets?.[index] ?? null;
    const mode = numeric(row?.powerMode);
    const actual: SetRow | null = row ? {
      reps: Number(catalog.countType) === 1 ? numeric(row.count) : null,
      seconds: Number(catalog.countType) === 2 ? numeric(row.duration) ?? numeric(row.count) : null,
      load_kg: mode === 0 ? kg(row.weight, catalog.sideNum) : null, mode,
    } : null;
    return { set: index + 1, prescribed: target, recorded: actual,
      difference: actual && target ? {
        reps: delta(actual.reps, target.reps), seconds: delta(actual.seconds, target.seconds),
        // Only standard resistance has comparable load units across these records.
        load_kg: actual.mode === 0 && target.mode === 0 ? delta(actual.load_kg, target.load_kg) : null,
      } : null };
  });
}

export async function compareExercise(app: InnodigymService, args: CompareInput) {
  const scanLimit = 40;
  const { exercise } = await app.getExercise(args.exercise_id);
  const records = await app.api.rows('sport/record/list', { startTime: `${args.start_date} 00:00:00`, endTime: `${args.end_date} 23:59:59`, size: scanLimit });
  const links = new Map<number, Row>();
  if (args.plan_id) {
    const { plan } = await app.getPlan(args.plan_id);
    if (isRow(plan.planItemMap)) for (const day of Object.values(plan.planItemMap)) {
      if (Array.isArray(day)) for (const item of day) {
        if (isRow(item) && Number(item.sportRecordId) > 0) links.set(Number(item.sportRecordId), item);
      }
    }
  }
  const courses = new Map<string, Row>();
  async function getCourse(ref: Reference) {
    const key = `${ref.source}/${ref.workout_id}`;
    if (!courses.has(key)) courses.set(key, (await app.getWorkout(ref.workout_id, ref.source)).workout);
    return courses.get(key)!;
  }
  if (args.reference_workout) await getCourse(args.reference_workout);
  let catalog: Set<number> | undefined;
  const sessions = [], missing_details: number[] = [];
  const list = records.slice().sort((a, b) => String(b.startTime ?? '').localeCompare(String(a.startTime ?? '')));
  const visited = new Set<number>();
  let inspected = 0;
  for (const summary of list.slice(0, scanLimit)) {
    if (sessions.length >= args.sessions) break;
    const id = Number(summary.sportRecordId);
    if (!Number.isSafeInteger(id) || id < 1 || visited.has(id)) continue;
    visited.add(id);
    const detail = await app.api.request('sport/record/detail', { query: { recordId: id } });
    inspected++;
    if (!isRow(detail) || !Array.isArray(detail.extData) || !detail.extData.length) { missing_details.push(id); continue; }
    const rows = detail.extData.filter((r): r is Row => isRow(r) && Number(r.actionId) === args.exercise_id);
    if (!rows.length) continue;
    let ref = args.reference_workout;
    const link = links.get(id);
    if (!ref) {
      const courseId = Number(link?.courseId ?? detail.courseId ?? summary.courseId);
      if (Number.isSafeInteger(courseId) && courseId > 0) {
        const custom = numeric(link?.custom ?? detail.custom ?? summary.custom);
        if (custom === null && !catalog) catalog = new Set((await app.api.workouts('custom')).map(course => Number(course.id)));
        ref = { workout_id: courseId, source: (custom === 1 || (custom === null && catalog?.has(courseId))) ? 'custom' : 'official' };
      }
    }
    let targets: SetRow[] | undefined;
    if (ref) {
      try { targets = prescribedSets(await getCourse(ref), args.exercise_id); }
      catch (error) { if (!(error instanceof InnodigymError) || error.code !== 'NOT_FOUND') throw error; }
    }
    sessions.push({ record_id: id, start_time: summary.startTime ?? detail.startTime, name: summary.name,
      reference_workout: ref ?? null,
      reference_status: targets?.length ? 'current_workout' : targets ? 'exercise_absent' : 'unavailable',
      sets: compareSets(rows, exercise, targets),
    });
  }
  return { exercise_id: args.exercise_id, name: exercise.name, sessions, inspected_records: inspected,
    missing_detail_record_ids: missing_details, history_may_be_truncated: records.length >= scanLimit,
    comparison_basis: 'Targets use the current saved routine. Sets are aligned by exercise ID and set order. Standard loads and prescribed Eccentric phases are kg per cable. Recorded phase loads have unverified device semantics and are omitted.' };
}
