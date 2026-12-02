import { z } from 'zod/v4';
import { InnodigymError } from './auth.js';
import { isRow, type Row } from './client.js';

export const positiveId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.valueOf()) && d.toISOString().slice(0, 10) === value;
}, 'Use a real calendar date, YYYY-MM-DD.');

const stepFields = {
  exercise_id: positiveId.describe('ID returned by search_exercises.'),
  sets: z.number().int().min(1).max(100).default(3),
  count: z.number().int().min(1).max(3600).describe('Repetitions, or seconds if the catalog countType is timed.'),
  rest_seconds: z.number().int().min(0).max(3600).default(60),
};

export const standardResistance = z.strictObject({
  mode: z.literal('standard').optional(),
  load_kg: z.number().min(0).max(60).multipleOf(0.1)
    .describe('Value for the app sideWeight field, in kg, maximum 60 for X1 Pro. No cable-count multiplication. Use 0 for unweighted movements.'),
});
export const eccentricResistance = z.strictObject({
  mode: z.literal('eccentric'),
  eccentric_kg: z.number().min(3).max(60).multipleOf(0.5).describe('Return-phase kg per cable. Choose at least 1 kg above concentric_kg.'),
  concentric_kg: z.number().min(2).max(59).multipleOf(0.5).describe('Pull-phase kg per cable.'),
}).refine(input => input.eccentric_kg >= input.concentric_kg + 1, 'Return resistance must exceed pull resistance by at least 1 kg.');
export const exerciseStepSchema = standardResistance.extend(stepFields);
export const workoutStepSchema = z.union([exerciseStepSchema, eccentricResistance.safeExtend(stepFields)]);

export const createWorkoutSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).default(''),
  warm_up: z.array(workoutStepSchema).max(50).default([]),
  exercises: z.array(workoutStepSchema).min(1).max(100),
  stretch: z.array(workoutStepSchema).max(50).default([]),
  dry_run: z.boolean().default(true).describe('True previews the complete payload without saving. False creates the workout in your Innodigym account.'),
}).strict();
export type WorkoutInput = z.infer<typeof createWorkoutSchema>;

export const createPlanSchema = z.object({
  name: z.string().trim().min(1).max(120),
  weeks: z.number().int().min(1).max(4).describe('Duration supported by the observed official app.'),
  sessions: z.array(z.object({
    date: dateSchema,
    workout_ids: z.array(positiveId).min(1).max(10),
  }).strict()).min(1).max(28),
  dry_run: z.boolean().default(true).describe('True previews without saving. False creates a plan; an existing ongoing plan is never stopped automatically.'),
}).strict().superRefine((input, ctx) => {
  const dates = input.sessions.map(item => item.date);
  if (new Set(dates).size !== dates.length) ctx.addIssue({ code: 'custom', message: 'Use one session entry per date; put multiple workout IDs in its workout_ids.' });
  const sorted = [...dates].sort();
  const span = (Date.parse(`${sorted.at(-1)}T00:00:00Z`) - Date.parse(`${sorted[0]}T00:00:00Z`)) / 86400000;
  if (span >= input.weeks * 7) ctx.addIssue({ code: 'custom', message: 'All session dates must fit within the specified number of weeks.' });
});
export type PlanInput = z.infer<typeof createPlanSchema>;

export function localTime(date = new Date(), timezone = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map(item => [item.type, item.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

function numeric(value: unknown, fallback: number): number {
  const n = value === null || value === undefined ? NaN : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function eccentricSettings(input: z.infer<typeof eccentricResistance>, sideNum: number) {
  if (![1, 2].includes(sideNum)) throw new InnodigymError('UNWEIGHTED_EXERCISE', 'Eccentric resistance requires a weighted cable exercise.');
  const kgLX1 = Math.round(input.eccentric_kg * 10);
  const kgLX2 = Math.round(input.concentric_kg * 10);
  // Imperial app views use their own tenths-of-a-pound keys.
  return { mode: 1, modeParam: JSON.stringify({ kgLX1, kgLX2, lbLX1: Math.round(kgLX1 / 0.45359237), lbLX2: Math.round(kgLX2 / 0.45359237) }) };
}

export function modeParameters(value: unknown): Row {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return isRow(value) ? value : {};
}

export function eccentricLoads(value: unknown) {
  const params = modeParameters(value);
  const kg = (key: string) => {
    const tenths = params['kg' + key];
    if (typeof tenths === 'number' && Number.isFinite(tenths) && tenths >= 0) return tenths / 10;
    const lb = params['lb' + key];
    return typeof lb === 'number' && Number.isFinite(lb) && lb >= 0 ? Math.round(lb * 0.45359237) / 10 : null;
  };
  return { eccentric_kg: kg('LX1'), concentric_kg: kg('LX2') };
}

export function buildStep(input: z.infer<typeof workoutStepSchema>, library: Row[], stage: number, index: number): Row {
  const action = library.find(item => Number(item.id) === input.exercise_id);
  if (!action) throw new InnodigymError('UNKNOWN_EXERCISE', `Exercise ${input.exercise_id} is not in your Innodigym catalog.`);
  const sideNum = numeric(action.sideNum, -1);
  if (![0, 1, 2].includes(sideNum)) throw new InnodigymError('UNKNOWN_WEIGHT_MODE', `Exercise ${input.exercise_id} has an unrecognized sideNum; inspect the catalog before creating it.`);
  if (input.mode !== 'eccentric' && input.load_kg > 0 && sideNum === 0) throw new InnodigymError('UNWEIGHTED_EXERCISE', `Exercise ${input.exercise_id} does not use a weight. Set load_kg to 0.`);
  // The app retains the inactive Standard field when changing to Eccentric.
  const standardKg = input.mode === 'eccentric' ? numeric(action.sideWeight, 5) : input.load_kg;
  const resistance = input.mode === 'eccentric' ? eccentricSettings(input, sideNum) : { mode: 0, modeParam: '{}' };
  return {
    sort: index + 1, actionLibraryId: input.exercise_id,
    actionName: action.name, actionNo: action.actionNo,
    actionType: action.actionType, picUrl: action.picUrl ?? '', videoUrl: action.videoUrl ?? '',
    stage, count: input.count, consume: action.consume ?? null,
    sideNum, countType: numeric(action.countType, 1), sideWeight: Math.round(standardKg * 10),
    muscleGroups: action.muscleGroups ?? '', muscleParts: action.muscleParts ?? '',
    trainingPoint: action.trainingPoint ?? '', reqParts: action.reqParts ?? '',
    restTime: input.rest_seconds, groupNum: input.sets,
    ...resistance, breathTip: action.breathTip ?? '', custom: Boolean(action.custom),
    // Observed default in the public editor. Upstream duration units are unresolved.
    duration: 12,
  };
}

export function workoutPayload(input: WorkoutInput, library: Row[]): Row {
  const warmUpStepList = input.warm_up.map((item, i) => buildStep(item, library, 1, i));
  const mainStepList = input.exercises.map((item, i) => buildStep(item, library, 2, i));
  const relaxStepList = input.stretch.map((item, i) => buildStep(item, library, 3, i));
  const steps = [...warmUpStepList, ...mainStepList, ...relaxStepList];
  const values = (key: string) => [...new Set(steps.flatMap(step => String(step[key] || '').split(',')).filter(Boolean))];
  const cover = 'https://power.renhesports.com/filestore/power/course/COVER_RACK_1_4.jpg';
  return {
    name: input.name, description: input.description, level: 1, courseType: 1,
    smallImg: cover, detailsImg: cover, deviceCategory: 7, sportType: 2,
    muscleParts: values('muscleParts').join(',') || '1', tags: null, custom: null,
    duration: mainStepList.length * 12, capacity: mainStepList.reduce((sum, step) => sum + numeric(step.consume, 0) * 10, 0),
    heartRateMin: 0, heartRateMax: 0, actionNum: null, collected: false,
    deviceTypeList: ['35'], partsList: values('reqParts'), warmUpStepList, mainStepList, relaxStepList,
  };
}

export function planPayload(input: PlanInput, now: string): Row {
  const sessions = [...input.sessions].sort((a, b) => a.date.localeCompare(b.date));
  const dates = sessions.map(item => item.date);
  const weekdays = [...new Set(dates.map(date => new Date(`${date}T00:00:00Z`).getUTCDay() || 7))].sort((a, b) => a - b);
  return {
    name: input.name, weeks: input.weeks, startDate: dates[0], pic: '', curTime: now,
    preferDays: weekdays.join(','), trainDays: dates.join(','),
    planItemMap: Object.fromEntries(sessions.map(item => [item.date, item.workout_ids.map(courseId => ({ courseId }))])),
  };
}
