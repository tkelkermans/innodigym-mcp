import { z } from 'zod/v4';
import type { Row } from './client.js';
import { createWorkoutSchema, exerciseStepSchema, positiveId, type WorkoutInput } from './models.js';
import type { InnodigymService } from './service.js';
import { ImportStore, mappingKey, trainingPeaksSourceSchema, type SnapshotSet, type RememberedMapping } from './import-store.js';

// Matches tp_get_strength_workout's formatted result. Zod drops unrelated
// compliance, executed and athlete fields before building a reusable routine.
const resolution = z.object({
  exercise_id: positiveId.optional(),
  load_basis: z.enum(['per_side', 'total']).optional().describe('For generic WeightKg/WeightLb: total is divided by two only on a two-cable combined exercise.'),
  load_kg: exerciseStepSchema.shape.load_kg.optional().describe('Explicit replacement per-side load for every set of this exercise.'),
  rest_seconds: z.number().int().min(0).max(3600).optional(),
}).strict();
const setResolution = resolution.pick({ load_kg: true, rest_seconds: true }).extend({
  count: z.number().int().min(1).max(3600).optional().describe('Explicit replacement repetitions or seconds for a range, per-side reps, or unsupported count.'),
}).strict();

export const importStrengthSchema = z.object({
  workout: trainingPeaksSourceSchema.describe('Full JSON detail from the connected TrainingPeaks tp_get_strength_workout tool. Use tp_get_strength_workouts to find the ID first.'),
  name: z.string().trim().min(1).max(120).optional(),
  exercise_choices: z.record(z.string().regex(/^\d+\.\d+$/), resolution).default({})
    .describe('Choices by 1-based block.exercise, e.g. "1.2". Use candidates from the preview.'),
  set_choices: z.record(z.string().regex(/^\d+\.\d+\.\d+$/), setResolution).default({})
    .describe('Per-set overrides by 1-based block.exercise.set, e.g. "1.2.3".'),
  duration_unit: z.enum(['seconds', 'minutes']).optional().describe('Meaning of a numeric TP Duration; clock strings m:ss / h:mm:ss are unambiguous.'),
  default_rest_seconds: z.number().int().min(0).max(3600).default(60).describe('Rest used only when the source has no structured rest or override.'),
  additional_metrics: z.enum(['review', 'store_in_notes']).default('review')
    .describe('Review unsupported prescribed metrics such as RPE; choose store_in_notes to preserve them as workout notes.'),
  remember_mappings: z.boolean().default(true).describe('Reuse explicitly resolved exercise IDs and generic weight bases on future imports after a verified save. Numeric load, count, and rest overrides apply only to this workout.'),
  dry_run: z.boolean().default(true),
}).strict();

type Input = z.infer<typeof importStrengthSchema>;
type Params = SnapshotSet['prescribed'];
type Step = z.infer<typeof exerciseStepSchema>;
type Section = 'warm_up' | 'exercises' | 'stretch';
type Issue = { at: string; message: string; candidates?: { id: unknown; name: unknown }[] };
type Planned = { key: string; step: Step; target: Omit<SnapshotSet, 'section' | 'step_number' | 'set_number'> };
type Choice = z.infer<typeof resolution>;

const catalogKey = (name: unknown) => String(name ?? '').normalize('NFKD').replace(/\p{M}/gu, '')
  .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const numeric = (v: unknown): number | undefined => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim())) return Number(v.trim());
  return undefined;
};
function seconds(value: unknown, unit?: Input['duration_unit']): number | undefined {
  if (typeof value === 'string' && /^(?:\d+:[0-5]\d:[0-5]\d|\d+:[0-5]\d)$/.test(value)) {
    return value.split(':').reduce((n, part) => n * 60 + Number(part), 0);
  }
  const n = numeric(value);
  return n === undefined || !unit ? undefined : n * (unit === 'minutes' ? 60 : 1);
}
function suggestions(name: string, catalog: Row[]) {
  const words = new Set(catalogKey(name).split(' '));
  return catalog.map(item => {
    const tokens = new Set(catalogKey(item.name).split(' '));
    const overlap = [...words].filter(word => tokens.has(word)).length;
    return { item, score: overlap / (words.size + tokens.size - overlap) };
  }).filter(x => x.score > 0).sort((a,b) => b.score-a.score)
    .slice(0, 5).map(({item}) => ({id: item.id, name: item.name}));
}
function selectExercise(name: string, choice: z.infer<typeof resolution>, library: Row[], at: string, issues: Issue[]) {
  const matches = choice.exercise_id === undefined
    ? library.filter(item => catalogKey(item.name) === catalogKey(name))
    : library.filter(item => Number(item.id) === choice.exercise_id);
  if (matches.length === 1) return matches[0];
  const candidates = matches.length ? matches.map(x => ({id:x.id, name:x.name})) : suggestions(name, library);
  issues.push({ at, message: 'Choose an Innodigym exercise_id for ' + name + '.', candidates });
}

const weightKeys = ['WeightKg', 'WeightLb', 'WeightPerSideKg', 'WeightPerSideLb'];
const mapped = new Set([...weightKeys, 'Reps', 'Duration', 'RepsPerSide', 'RestSeconds', 'WeightPercentage']);
function convertSet(p: Params, item: Row, input: Input, ex: Choice, setKey: string, issues: Issue[], description: string[]): Step | undefined {
  const add = (message: string) => issues.push({ at: setKey, message });
  const change = input.set_choices[setKey] ?? {};
  const unsupported = Object.keys(p).filter(k => p[k] != null && !mapped.has(k));
  if (unsupported.length) {
    if (input.additional_metrics === 'store_in_notes') {
      description.push(`Set ${setKey} (${item.name}): ${unsupported.map(k => k + ' ' + p[k]).join(', ')}`);
    } else add('These metrics need additional_metrics=store_in_notes: ' + unsupported.join(', ') + '.');
  }
  const countType = Number(item.countType);
  const side = Number(item.sideNum);
  if (![1,2].includes(countType) || ![0,1,2].includes(side) || item.sideNum == null) {
    add('Unknown Innodigym count or load mode for this exercise.');
    return;
  }
  const count = change.count ?? (countType === 1 ? numeric(p.Reps) : seconds(p.Duration, input.duration_unit));
  const conflictingCount = countType === 1 ? p.Duration != null : p.Reps != null;
  if (change.count === undefined && (p.RepsPerSide != null || conflictingCount || count === undefined)) {
    add('Provide a set count in Innodigym ' + (countType === 1 ? 'reps' : 'seconds') +
      (countType === 2 ? ', or specify duration_unit for numeric Duration.' : ' for this prescription.'));
  }
  const weights = weightKeys.filter(k => p[k] != null);
  let kg = change.load_kg ?? ex.load_kg;
  if (kg === undefined) {
    if (!weights.length && side === 0 && p.WeightPercentage == null) kg = 0;
    else if (p.WeightPercentage != null || weights.length !== 1) add('Provide load_kg for the intended per-side resistance.');
    else {
      const k = weights[0], weight = numeric(p[k]);
      const basis = k.includes('PerSide') ? 'per_side' : ex.load_basis;
      if (weight === undefined || weight < 0) add('Provide load_kg for this non-numeric or negative prescription.');
      else if (weight && side === 0) add('Source has load on an unweighted movement. Select a weighted movement or explicitly set load_kg to 0.');
      else if (weight && !basis) add('Specify load_basis per_side or total for the TrainingPeaks weight.');
      else {
        const perSide = weight * (k.endsWith('Lb') ? 0.45359237 : 1) / (basis === 'total' && side === 2 ? 2 : 1);
        if (perSide > 60) add('Converted load exceeds the X1 Pro limit of 60 kg per side.');
        else kg = Math.round(perSide * 10) / 10;
      }
    }
  }
  const rest = change.rest_seconds ?? ex.rest_seconds ??
    (p.RestSeconds != null ? numeric(p.RestSeconds) : input.default_rest_seconds);
  if (rest === undefined) add('Provide rest_seconds for this non-numeric rest prescription.');
  if (count === undefined || kg === undefined || rest === undefined) return;
  if (side === 0 && kg !== 0) { add('Unweighted movement requires load_kg 0.'); return; }
  const parsed = exerciseStepSchema.safeParse({exercise_id:Number(item.id), count, sets:1, load_kg:kg, rest_seconds:rest});
  if (!parsed.success) { add('Set falls outside supported count, load or rest bounds.'); return; }
  return parsed.data;
}

function pack(list: Planned[], section: Section, targets: SnapshotSet[]): Step[] {
  const out: Step[] = [];
  let prevKey = '';
  for (const { key, step, target } of list) {
    const last = out.at(-1);
    if (last && prevKey === key && last.sets < 100 && last.count === step.count && last.rest_seconds === step.rest_seconds && last.load_kg === step.load_kg) last.sets++;
    else out.push({...step});
    targets.push({ ...target, section, step_number: out.length, set_number: out.at(-1)!.sets });
    prevKey = key;
  }
  return out;
}

export async function importStrengthWorkout(service: InnodigymService, input: Input, store = new ImportStore(service)) {
  const source = { ...input.workout, workout_id: String(input.workout.workout_id) };
  const account = await store.open();
  const [catalog, memory] = await Promise.all([account.api.exercises(), account.listMappings()]);
  const remembered = new Map(memory.mappings.map(mapping => [mappingKey(mapping.source_name), mapping]));
  // A movement mapped two ways in one workout has no single reusable default.
  const accepted = new Map<string, RememberedMapping | null>();
  const explicit = new Set<string>();
  const targets: SnapshotSet[] = [];
  const issues: Issue[] = [];
  const matches: { source_key: string; source_name: string; exercise_id: number; name: string; remembered: boolean; load_basis: Choice['load_basis'] | null }[] = [];
  const seen = new Set<string>();
  const schedule: Record<Section, Planned[]> = {warm_up:[], exercises:[], stretch:[]};
  const description = [`TrainingPeaks ${source.workout_id}${source.date ? ' | ' + source.date : ''}`];
  if (source.instructions) description.push(source.instructions);
  const blocks = ['WarmUp', 'SingleExercise', 'Superset', 'Circuit', 'CoolDown'];
  let lastStage = 0;

  source.blocks.forEach((block, bi) => {
    const blockKey = String(bi + 1);
    if (!blocks.includes(block.type)) issues.push({at:blockKey, message:'Unsupported block type: ' + block.type});
    const stage = block.type === 'WarmUp' ? 0 : block.type === 'CoolDown' ? 2 : 1;
    if (stage < lastStage) issues.push({at:blockKey, message:'The source block order cannot be preserved across the three Innodigym sections.'});
    lastStage = stage;
    const section = (['warm_up', 'exercises', 'stretch'] as const)[stage];
    if (block.notes) description.push(`${block.title || block.type}: ${block.notes}`);
    const sequences = block.exercises.map((exercise, ei) => {
      const key = `${blockKey}.${ei+1}`;
      seen.add(key);
      if (exercise.notes) description.push(`${exercise.exercise}: ${exercise.notes}`);
      const nameKey = mappingKey(exercise.exercise);
      const prior = remembered.get(nameKey);
      const specified = input.exercise_choices[key] ?? {};
      const exercise_id = specified.exercise_id ?? prior?.exercise_id;
      const usePrior = Boolean(prior && exercise_id === prior.exercise_id);
      const choice = { ...specified, exercise_id, load_basis: specified.load_basis ?? (usePrior ? prior?.load_basis : undefined) };
      const action = selectExercise(exercise.exercise, choice, catalog, key, issues);
      if (action) {
        const id = Number(action.id);
        matches.push({ source_key:key, source_name:exercise.exercise, exercise_id:id, name:String(action.name),
          remembered:usePrior, load_basis:choice.load_basis ?? null });
        if (input.remember_mappings) {
          if (specified.exercise_id !== undefined || specified.load_basis) explicit.add(nameKey);
          const mapping = { source_name:exercise.exercise, exercise_id:id, load_basis:choice.load_basis };
          const other = accepted.get(nameKey);
          accepted.set(nameKey, other === undefined || (other?.exercise_id === id && other.load_basis === choice.load_basis) ? mapping : null);
        }
      }
      return exercise.sets.map((set, si) => {
        const setKey = `${key}.${si+1}`;
        seen.add(setKey);
        if (!action) return;
        const step = convertSet(set.prescribed, action, input, choice, setKey, issues, description);
        if (!step) return;
        const perSide = set.prescribed.WeightPerSideKg != null || set.prescribed.WeightPerSideLb != null;
        const target: Planned['target'] = {
          source_key:setKey, source_name:exercise.exercise, exercise_id:step.exercise_id, exercise_name:String(action.name),
          count:step.count, count_type:Number(action.countType) === 1 ? 'reps' : 'seconds',
          side_num:Number(action.sideNum) as SnapshotSet['side_num'], load_kg:step.load_kg,
          load_basis:perSide ? 'per_side' : choice.load_basis ?? null, rest_seconds:step.rest_seconds,
          prescribed:set.prescribed, duration_unit:input.duration_unit ?? null,
        };
        return { key, step, target };
      });
    });
    const add = (candidate?: Planned) => { if (candidate) schedule[section].push(candidate); };
    if (block.type === 'Superset' || block.type === 'Circuit') {
      const rounds = sequences[0].length;
      if (sequences.some(seq => seq.length !== rounds)) issues.push({at:blockKey, message:'Circuit or superset exercises have unequal rounds.'});
      for (let round = 0; round < rounds; round++) sequences.forEach(sequence => add(sequence[round]));
    } else sequences.forEach(sequence => sequence.forEach(add));
  });
  for (const key of [...Object.keys(input.exercise_choices), ...Object.keys(input.set_choices)]) {
    if (!seen.has(key)) issues.push({at:key, message:'Override does not identify a source exercise or set.'});
  }
  const draft: WorkoutInput = {
    name: input.name ?? source.title?.trim() ?? '',
    description: description.join('\n'), dry_run: input.dry_run,
    warm_up:pack(schedule.warm_up, 'warm_up', targets), exercises:pack(schedule.exercises, 'exercises', targets), stretch:pack(schedule.stretch, 'stretch', targets),
  };
  const valid = createWorkoutSchema.safeParse(draft);
  if (!valid.success) {
    for (const err of valid.error.issues) {
      if (err.path[0] === 'exercises' && issues.length && !draft.exercises.length) continue;
      issues.push({at:err.path.join('.'), message:err.message});
    }
  }
  const preview = {
    source: {workout_id:source.workout_id, date:source.date ?? null}, name:draft.name, description:draft.description, matches,
    default_rest_seconds:input.default_rest_seconds, load_unit:'kg per side, rounded to 0.1 kg',
    warm_up:draft.warm_up, exercises:draft.exercises, stretch:draft.stretch,
  };
  if (issues.length || !valid.success) return {ready:false, saved:false, issues, preview};
  if (input.dry_run) return {ready:true, dry_run:true, saved:false, preview};
  const result = await account.save(service, {
    trainingpeaks_workout_id:source.workout_id, name:draft.name, date:source.date ?? null, source, sets:targets,
    remembered_mappings:[...explicit].map(key => accepted.get(key)).filter((mapping): mapping is RememberedMapping => mapping != null),
  }, valid.data, catalog);
  return { ready:true, preview, ...result, storage_scope:account.storage_scope,
    trainingpeaks_workout_id:source.workout_id, innodigym_workout_id:result.workout_id ?? null,
    snapshot_status:result.verified ? 'verified' : 'pending_or_unverified' };
}
