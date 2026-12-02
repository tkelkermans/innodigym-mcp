import { createHash } from 'node:crypto';
import { z } from 'zod/v4';
import { InnodigymError } from './auth.js';
import { isRow, type Row } from './client.js';
import { buildStep, eccentricLoads, eccentricResistance, eccentricSettings, exerciseStepSchema, positiveId, standardResistance, workoutStepSchema } from './models.js';
import { InnodigymService } from './service.js';

const sections = {
  warm_up: { key: 'warmUpStepList', stage: 1 },
  exercises: { key: 'mainStepList', stage: 2 },
  stretch: { key: 'relaxStepList', stage: 3 },
} as const;
const changeFields = {
  section: z.enum(['warm_up', 'exercises', 'stretch']).default('exercises'),
  step: z.number().int().positive().describe('One-based position within the section, in get_workout order.'),
  exercise_id: positiveId.optional().describe('Replacement catalog exercise, if switching movements.'),
  sets: exerciseStepSchema.shape.sets.removeDefault().optional(),
  count: exerciseStepSchema.shape.count.optional(),
  rest_seconds: exerciseStepSchema.shape.rest_seconds.removeDefault().optional(),
};
const changeSchema = z.union([
  standardResistance.extend({ ...changeFields, load_kg: standardResistance.shape.load_kg.optional() })
    .refine(change => change.mode !== 'standard' || change.load_kg !== undefined, 'Provide load_kg when switching to Standard mode.'),
  eccentricResistance.safeExtend(changeFields),
]).refine(change => Object.values(change).filter(value => value !== undefined).length > 2, 'Specify at least one change to the step.');
const name = z.string().trim().min(1).max(120);
const sharedFields = {
  workout_id: positiveId,
  changes: z.array(changeSchema).max(200).default([]),
  dry_run: z.boolean().default(true),
  expected_revision: z.string().regex(/^[0-9a-f]{64}$/).optional()
    .describe('Revision returned by a preview of the same change. Required to save an edit.'),
};
export const editWorkoutSchema = z.strictObject({ ...sharedFields, name: name.optional() })
  .refine(input => input.name !== undefined || input.changes.length > 0, 'Specify a workout name or at least one step change.');
export const cloneWorkoutSchema = z.strictObject({ ...sharedFields, name, source: z.enum(['official', 'custom']) });
type Change = z.infer<typeof changeSchema>;
type Edit = z.infer<typeof editWorkoutSchema>;
type Clone = z.infer<typeof cloneWorkoutSchema>;

function fail(code: string, message: string): never {
  throw new InnodigymError(code, message);
}

const mediaFields = new Set(['picUrl', 'videoUrl', 'smallImg', 'detailsImg']);

function canonical(value: unknown, excludeMedia = false): string {
  return JSON.stringify(value, (key, item) => {
    if (excludeMedia && mediaFields.has(key)) return undefined;
    return isRow(item) ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]])) : item;
  });
}

function sectionSteps(workout: Row, key: string): Row[] {
  const steps = workout[key];
  if (steps === null) return [];
  if (!Array.isArray(steps) || !steps.every(isRow)) fail('UPSTREAM_FORMAT', 'Innodigym returned incomplete workout sections.');
  return steps;
}

function summary(step: Row) {
  const mode = Number(step.mode ?? 0);
  return {
    exercise_id: step.actionLibraryId, name: step.actionName,
    sets: step.groupNum, count: step.count, count_type: step.countType,
    load_kg: mode === 0 && step.sideWeight != null ? Number(step.sideWeight) / 10 : null,
    ...(mode === 1 ? eccentricLoads(step.modeParam) : {}),
    rest_seconds: step.restTime, mode: step.mode, side_num: step.sideNum,
  };
}

function applyChange(original: Row, change: Change, library: Row[]): Row {
  const updated = { ...original };
  if (change.exercise_id !== undefined && change.exercise_id !== Number(original.actionLibraryId)) {
    const replacement = library.find(action => Number(action.id) === change.exercise_id);
    if (!replacement) fail('UNKNOWN_EXERCISE', `Exercise ${change.exercise_id} is missing from the catalog.`);
    if (Number(original.countType) !== Number(replacement.countType) && change.count === undefined) {
      fail('COUNT_NEEDED', 'The replacement exercise uses a different counting method. Provide count in the new exercise unit.');
    }
    if (((Number(original.sideNum) !== Number(replacement.sideNum) && Number(original.sideWeight) > 0) ||
        (original.mode != null && Number(original.mode) !== 0)) && change.mode !== 'eccentric' && change.load_kg === undefined) {
      fail('LOAD_NEEDED', 'Provide a Standard load or Eccentric phase loads for the replacement movement.');
    }
    const resistance = change.mode === 'eccentric'
      ? { mode: change.mode, eccentric_kg: change.eccentric_kg, concentric_kg: change.concentric_kg }
      : { load_kg: change.load_kg ?? Number(original.sideWeight) / 10 };
    const newPrescription = workoutStepSchema.safeParse({
      exercise_id: change.exercise_id, sets: change.sets ?? original.groupNum, count: change.count ?? original.count,
      rest_seconds: change.rest_seconds ?? original.restTime, ...resistance,
    });
    if (!newPrescription.success) fail('INVALID_PRESCRIPTION', 'Specify a valid sets, count, rest_seconds and load_kg for the replacement.');
    const replacementStep = buildStep(newPrescription.data, library, sections[change.section].stage, change.step - 1);
    // Preserve the step identity, ordering, and existing duration estimate on an in-place replacement.
    Object.assign(updated, replacementStep, { sort: original.sort, duration: original.duration });
  } else {
    if (change.sets !== undefined) updated.groupNum = change.sets;
    if (change.count !== undefined) updated.count = change.count;
    if (change.rest_seconds !== undefined) updated.restTime = change.rest_seconds;
    if (change.mode === 'eccentric') {
      Object.assign(updated, eccentricSettings(change, Number(original.sideNum)));
    } else if (change.load_kg !== undefined) {
      if (change.mode !== 'standard' && original.mode != null && Number(original.mode) !== 0) {
        fail('MODE_LOAD', 'Specify mode standard with load_kg, or mode eccentric with both phase loads.');
      }
      if (change.load_kg > 0 && ![1, 2].includes(Number(original.sideNum))) {
        fail('UNWEIGHTED_EXERCISE', 'The selected movement does not have a supported weighted cable setting.');
      }
      updated.sideWeight = Math.round(change.load_kg * 10);
      if (change.mode === 'standard') Object.assign(updated, { mode: 0, modeParam: '{}' });
    }
  }
  return updated;
}

function stripCloneIdentity(body: Row) {
  for (const field of ['id', 'courseNo', 'createTime', 'updateTime', 'createBy', 'updateBy', 'userId', 'collected']) delete body[field];
  body.custom = null;
  for (const { key } of Object.values(sections)) {
    const rows = sectionSteps(body, key);
    body[key] = rows;
    for (const step of rows) for (const field of ['id', 'courseId', 'createTime', 'updateTime']) delete step[field];
  }
}

// The vendor can regenerate identifiers and metadata on an upsert. Compare the complete
// sequence of prescribed exercises and resistance settings independently of those IDs.
function prescription(workout: Row) {
  const values = Object.values(sections).map(({ key }) => sectionSteps(workout, key).map(step => {
    const fields = ['actionLibraryId', 'sideNum', 'countType', 'sideWeight', 'groupNum', 'count', 'restTime', 'mode', 'stage'];
    const numbers = fields.map(field => step[field] == null ? null : Number(step[field]));
    let modeParam = step.modeParam;
    if (typeof modeParam === 'string') {
      try { modeParam = JSON.parse(modeParam); } catch { /* Preserve proprietary formats. */ }
    }
    return [...numbers, modeParam ?? null];
  }));
  return canonical([workout.name, workout.description ?? '', values]);
}

function updateCourseParts(body: Row) {
  const allSteps = Object.values(sections).flatMap(({ key }) => sectionSteps(body, key));
  const distinct = (field: string) => [...new Set(allSteps.flatMap(step => String(step[field] ?? '').split(',').map(id => id.trim()).filter(Boolean)))];
  body.muscleParts = distinct('muscleParts').join(',');
  body.partsList = distinct('reqParts');
}

async function changeWorkout(app: InnodigymService, input: Edit | Clone) {
  const clone = 'source' in input;
  const source = clone ? input.source : 'custom';
  const [courseList, library] = await Promise.all([
    app.api.workouts('custom'), input.changes.some(change => change.exercise_id !== undefined) ? app.api.exercises() : Promise.resolve([]),
  ]);
  const customIds = new Set(courseList.map(course => Number(course.id)));
  if (source === 'custom' && !customIds.has(input.workout_id)) fail('NOT_FOUND', 'Choose a workout from your custom workout list.');
  if (input.name && courseList.some(course => (clone || Number(course.id) !== input.workout_id) &&
      String(course.name).trim().toLowerCase() === input.name!.toLowerCase())) {
    fail('NAME_EXISTS', 'A custom workout already uses that name.');
  }
  const { workout: original } = await app.getWorkout(input.workout_id, source);
  if (Number(original.id) !== input.workout_id) fail('UPSTREAM_FORMAT', 'Innodigym returned an unexpected workout identity.');
  const body = structuredClone(original);
  const affected = [];
  const touched = new Set<string>();
  let replaced = false;
  for (const change of input.changes) {
    const key = sections[change.section].key;
    const target = `${key}/${change.step}`;
    if (touched.has(target)) fail('DUPLICATE_STEP', 'Combine changes to the same step in one entry.');
    touched.add(target);
    const steps = sectionSteps(body, key);
    const current = steps[change.step - 1];
    if (!current) fail('STEP_NOT_FOUND', `No step ${change.step} in ${change.section}.`);
    const updated = applyChange(current, change, library);
    replaced ||= updated.actionLibraryId !== current.actionLibraryId;
    steps[change.step - 1] = updated;
    affected.push({ section: change.section, step: change.step, before: summary(current), after: summary(updated) });
  }
  if (replaced) updateCourseParts(body);
  if (input.name !== undefined) body.name = input.name;
  if (clone) stripCloneIdentity(body);
  // Bind both the starting snapshot and requested edits. A preview cannot authorize different changes.
  // Detail responses regenerate media URLs even when nothing was edited. Preserve
  // the latest media values in the upsert, but exclude them from version comparison.
  const revision = createHash('sha256').update(canonical([source, original, body], true)).digest('hex');
  const preview = {
    source_workout_id: input.workout_id, name_before: original.name, name_after: body.name,
    changed_steps: affected, step_counts: Object.fromEntries(Object.entries(sections).map(([section, { key }]) => [section, sectionSteps(body, key).length])),
    revision,
  };
  if (input.dry_run) return { dry_run: true, ...preview };
  if (!clone && !input.expected_revision) fail('PREVIEW_REQUIRED', 'Preview this edit and pass its revision as expected_revision.');
  if (input.expected_revision && input.expected_revision !== revision) fail('STALE_PREVIEW', 'The workout or requested changes differ from the preview. Preview the edit again.');
  if (!clone && canonical(body) === canonical(original)) return { saved: false, verified: true, workout_id: input.workout_id, ...preview };

  await app.api.request('course/custom/save', { method: 'POST', body });
  let workoutId: number | null = clone ? null : input.workout_id;
  try {
    if (clone) {
      const matches = (await app.api.workouts('custom')).filter(course => !customIds.has(Number(course.id)) && course.name === input.name);
      if (matches.length === 1 && positiveId.safeParse(Number(matches[0].id)).success) workoutId = Number(matches[0].id);
    }
    if (workoutId !== null) {
      const { workout } = await app.getWorkout(workoutId, 'custom');
      if (Number(workout.id) === workoutId && prescription(workout) === prescription(body)) {
        return { saved: true, verified: true, workout_id: workoutId, workout, ...preview };
      }
    }
  } catch { /* A read error after a successful save must never trigger another POST. */ }
  return { saved: true, verified: false, workout_id: workoutId, ...preview,
    warning: 'Innodigym accepted the save, but the complete prescription could not be verified. Inspect the saved workout before retrying.' };
}

export function editWorkout(app: InnodigymService, input: Edit) {
  return app.serialize(() => changeWorkout(app, input));
}

export function cloneWorkout(app: InnodigymService, input: Clone) {
  return app.serialize(() => changeWorkout(app, input));
}
