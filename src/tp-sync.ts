import { z } from 'zod/v4';

const metricMap = z.record(z.string().min(1).max(100), z.union([z.number(), z.string().max(200), z.null()]));
export const trainingPeaksReadbackSchema = z.object({
  workout_id: z.union([z.string().min(1).max(160), z.number().int().positive()]),
  date: z.string().max(64).nullish(),
  blocks: z.array(z.object({
    type: z.string().max(60),
    exercises: z.array(z.object({
      exercise: z.string().min(1).max(200),
      sets: z.array(z.object({prescribed: metricMap, executed: metricMap, complete: z.boolean()})).max(100),
    })).max(100),
  })).max(100),
}).describe('Fresh, full output of TrainingPeaks tp_get_strength_workout, including prescribed, executed and complete for every set.');

type Metrics = z.infer<typeof metricMap>;
export type StrengthActualsPlan = {
  workout_id: string | number;
  date?: string | null;
  sets: {
    key: string;
    exercise: string;
    block_type?: string;
    prescribed: Metrics;
    actual: Metrics | null;
  }[];
};
type RemoteDetail = z.infer<typeof trainingPeaksReadbackSchema>;
type RemoteSet = RemoteDetail['blocks'][number]['exercises'][number]['sets'][number];
type Conflict = { key: string; reason: string; metric?: string; expected?: unknown; found?: unknown };
type Entry = { key: string; exercise: string; enter: Metrics; mark_this_set_complete: boolean };
type Coverage = { key: string; unmeasured: string[]; without_target_column: string[]; existing_unmeasured: string[] };

// TP often renders numbers as decimal strings. Keep textual targets (ranges and clocks)
// distinct from scalars and do not round measurements to conceal differences.
function canonical(value: Metrics[string]) {
  if (value === null) return null;
  const s = String(value);
  const decimal = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!decimal) return s;
  const whole = decimal[2].replace(/^0+(?=\d)/, '');
  const fraction = (decimal[3] ?? '').replace(/0+$/, '');
  const sign = whole === '0' && !fraction ? '' : decimal[1];
  return sign + whole + (fraction ? '.' + fraction : '');
}

function samePrescription(a: Metrics, b: Metrics) {
  const keys = Object.keys(a).filter(k => a[k] !== null);
  return keys.length === Object.keys(b).filter(k => b[k] !== null).length
    && keys.every(k => Object.hasOwn(b, k) && canonical(a[k]) === canonical(b[k]));
}

export function inspectTrainingPeaksResult(plan: StrengthActualsPlan, currentDetail: unknown) {
  const detail = trainingPeaksReadbackSchema.parse(currentDetail);
  const conflicts: Conflict[] = [];
  const entries: Entry[] = [];
  const coverage: Coverage[] = [];
  const skipped: string[] = [];
  const verified: string[] = [];
  const live = new Map<string, { type: string; exercise: string; set: RemoteSet }>();
  for (const [bi, block] of detail.blocks.entries()) {
    for (const [ei, exercise] of block.exercises.entries()) {
      for (const [si, set] of exercise.sets.entries()) {
        live.set(`${bi + 1}.${ei + 1}.${si + 1}`, {type: block.type, exercise: exercise.exercise, set});
      }
    }
  }
  const expectedKeys = new Set(plan.sets.map(set => set.key));
  if (expectedKeys.size !== plan.sets.length) throw new Error('Duplicate set key in the import snapshot.');
  if (String(plan.workout_id) !== String(detail.workout_id)) {
    conflicts.push({key: 'workout_id', reason: 'different_workout', expected: plan.workout_id, found: detail.workout_id});
  } else if (plan.date && (detail.date ?? '').split('T')[0] !== plan.date.split('T')[0]) {
    conflicts.push({key:'date', reason:'schedule_date_changed', expected:plan.date, found:detail.date ?? null});
  } else {
    for (const key of live.keys()) {
      if (!expectedKeys.has(key)) conflicts.push({key, reason: 'set_added_since_import'});
    }
    for (const {key, exercise, block_type, prescribed, actual} of plan.sets) {
      const slot = live.get(key);
      if (!slot) {
        conflicts.push({key, reason: 'set_removed_since_import'});
        continue;
      }
      if (exercise !== slot.exercise || (block_type !== undefined && block_type !== slot.type)) {
        conflicts.push({key, reason: 'exercise_or_block_changed', expected: exercise, found: slot.exercise});
        continue;
      }
      if (!samePrescription(prescribed, slot.set.prescribed)) {
        conflicts.push({key, reason: 'prescription_changed', expected: prescribed, found: slot.set.prescribed});
        continue;
      }
      const existing = slot.set.executed;
      const existingFields = Object.keys(existing).filter(k => existing[k] != null);
      const measuredFields = Object.keys(actual ?? {}).filter(k => actual![k] != null);
      const supported = measuredFields.filter(k => Object.hasOwn(prescribed, k) && prescribed[k] != null);
      coverage.push({
        key,
        unmeasured: Object.keys(prescribed).filter(k => prescribed[k] != null && !measuredFields.includes(k)),
        without_target_column: measuredFields.filter(k => !supported.includes(k)),
        existing_unmeasured: existingFields.filter(k => !supported.includes(k)),
      });
      if (!actual || !supported.length) {
        skipped.push(key);
        if (!actual && (slot.set.complete || existingFields.length)) {
          conflicts.push({key, reason: 'trainingpeaks_has_results_for_unmatched_set'});
        }
        continue;
      }
      const enter: Metrics = {};
      let different = false;
      for (const metric of supported) {
        const measured = actual[metric];
        if (!Object.hasOwn(existing, metric) || existing[metric] == null) enter[metric] = measured;
        else if (canonical(measured) !== canonical(existing[metric])) {
          conflicts.push({key, metric, reason: 'existing_actual_differs', expected: measured, found: existing[metric]});
          different = true;
        }
      }
      if (different) continue;
      if (Object.keys(enter).length || !slot.set.complete) {
        entries.push({key, exercise, enter, mark_this_set_complete: !slot.set.complete});
      } else {
        verified.push(key);
      }
    }
  }
  const status = conflicts.length ? 'conflict' : entries.length ? 'manual_entry_required'
    : verified.length ? 'already_synced' : 'no_measured_sets';
  return {
    workout_id: String(plan.workout_id), status, automatic_write_available: false, wrote_trainingpeaks: false,
    entries: conflicts.length ? [] : entries, verified_sets: verified, skipped_sets: skipped, coverage, conflicts,
    ...(status === 'manual_entry_required' && {
      instructions: 'Enter the listed actual values in the matching sets of the TrainingPeaks mobile workout. Keep existing values and leave skipped sets alone. After saving, get fresh tp_get_strength_workout detail and rerun the comparison.',
    }),
  };
}
