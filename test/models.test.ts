import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPlanSchema, createWorkoutSchema, dateSchema, exerciseStepSchema,
  localTime, planPayload, positiveId, workoutPayload,
} from '../src/models.js';
import type { Row } from '../src/client.js';

const library: Row[] = [
  { id: 501, name: 'Row', actionNo: 'LM001', actionType: 3, sideNum: 2, countType: 1, muscleParts: '3,4', reqParts: '1,6', consume: 2 },
  { id: 502, name: 'Warm up', actionType: 2, sideNum: 0, countType: 2, muscleParts: '8', reqParts: '1' },
  { id: 503, name: 'Stretch', actionType: 1, sideNum: 0, countType: 2, muscleParts: '3', reqParts: '' },
];
const step = { exercise_id: 501, count: 12, load_kg: 12.5 };

test('workout schema trims names, fills defaults and defaults to a harmless dry run', () => {
  const input = createWorkoutSchema.parse({ name: '  Row A  ', exercises: [step] });
  assert.equal(input.name, 'Row A');
  assert.equal(input.dry_run, true);
  assert.equal(input.description, '');
  assert.deepEqual(input.warm_up, []);
  assert.deepEqual(input.stretch, []);
  assert.deepEqual(input.exercises[0], { ...step, sets: 3, rest_seconds: 60 });
});

test('positive IDs reject zero, negatives, fractional, unsafe and string IDs', () => {
  for (const value of [0, -1, 1.1, Number.MAX_SAFE_INTEGER + 1, '501', NaN, Infinity]) {
    assert.equal(positiveId.safeParse(value).success, false, String(value));
  }
  assert.equal(positiveId.parse(501), 501);
});

test('workout schema refuses upsert identity fields and unknown nested fields', () => {
  assert.equal(createWorkoutSchema.safeParse({ name: 'A', exercises: [step], id: 99 }).success, false);
  assert.equal(createWorkoutSchema.safeParse({ name: 'A', exercises: [{ ...step, mode: 9 }] }).success, false);
  assert.equal(createWorkoutSchema.safeParse({ name: 'A', exercises: [{ ...step, exercise_id: -5 }] }).success, false);
  assert.equal(createWorkoutSchema.safeParse({ name: 'A', exercises: [], warm_up: [step] }).success, false);
});

test('workout load accepts tenths of kg and refuses finer, negative or invalid values', () => {
  assert.equal(exerciseStepSchema.parse({ ...step, load_kg: 0.1 }).load_kg, 0.1);
  assert.equal(exerciseStepSchema.parse({ ...step, load_kg: 60 }).load_kg, 60);
  for (const value of [-0.1, 12.55, 60.1, NaN, Infinity, '12.5']) {
    assert.equal(exerciseStepSchema.safeParse({ ...step, load_kg: value }).success, false);
  }
});

test('eccentric steps require two explicit phase loads within the native editor limits', () => {
  const eccentric = { exercise_id: 501, count: 3, mode: 'eccentric', eccentric_kg: 5.5, concentric_kg: 3 };
  const parse = (values: object) => createWorkoutSchema.safeParse({ name: 'Phase test', exercises: [values] });
  for (const invalid of [{ eccentric_kg: 3.4 }, { eccentric_kg: 2.5 }, { concentric_kg: 1.5 }, { eccentric_kg: 60.5 },
    { eccentric_kg: 60, concentric_kg: 59.5 }, { concentric_kg: 5 }, { concentric_kg: undefined }, { load_kg: 2 }, { mode: 'spring' }]) {
    assert.equal(parse({ ...eccentric, ...invalid }).success, false, JSON.stringify(invalid));
  }
  for (const [eccentric_kg, concentric_kg] of [[3, 2], [60, 59]]) assert.equal(parse({ ...eccentric, eccentric_kg, concentric_kg }).success, true);
  const input = createWorkoutSchema.parse({ name: 'Phase test', exercises: [eccentric] });
  const body = workoutPayload(input, [{ ...library[0], sideWeight: '9' }]);
  const first = (body.mainStepList as Row[])[0];
  assert.equal(first.mode, 1);
  assert.equal(first.sideWeight, 90);
  assert.deepEqual(JSON.parse(String(first.modeParam)), { kgLX1: 55, kgLX2: 30, lbLX1: 121, lbLX2: 66 });
  assert.throws(() => workoutPayload(input, [{ ...library[0], sideNum: 0 }]), { code: 'UNWEIGHTED_EXERCISE' });
});

test('payload maps warm-up/main/stretch stages and converts kg exactly once', () => {
  const input = createWorkoutSchema.parse({
    name: 'Full session',
    warm_up: [{ exercise_id: 502, count: 30, load_kg: 0, sets: 1 }],
    exercises: [step, { ...step, load_kg: 0.1, sets: 4, rest_seconds: 90 }],
    stretch: [{ exercise_id: 503, count: 40, load_kg: 0, sets: 1 }],
  });
  const body = workoutPayload(input, library);
  const warm = body.warmUpStepList as Row[];
  const main = body.mainStepList as Row[];
  const cool = body.relaxStepList as Row[];
  assert.deepEqual([warm[0].stage, main[0].stage, cool[0].stage], [1, 2, 3]);
  assert.deepEqual(main.map(item => item.sort), [1, 2]);
  assert.deepEqual(main.map(item => item.sideWeight), [125, 1]);
  assert.equal(main[0].sideNum, 2);
  assert.equal(main[0].sideWeight, 125, 'combined sideNum must not double per-cable stored weight');
  assert.equal(warm[0].countType, 2);
  assert.equal(warm[0].count, 30);
  assert.equal(main[1].groupNum, 4);
  assert.equal(main[1].restTime, 90);
  assert.equal(main[0].mode, 0);
  assert.equal(main[0].modeParam, '{}');
  assert.equal(main[0].actionLibraryId, 501);
  assert.equal(main[0].actionName, 'Row');
  assert.deepEqual(body.deviceTypeList, ['35']);
  assert.deepEqual(body.partsList, ['1', '6']);
  assert.equal(body.muscleParts, '8,3,4');
  assert.equal(Object.hasOwn(body, 'id'), false);
  assert.equal(Object.hasOwn(main[0], 'id'), false);
});

test('payload rejects unknown exercise IDs, weighted bodyweight exercises and unknown weight modes', () => {
  const make = (exercise_id: number, load_kg = 1) => createWorkoutSchema.parse({ name: 'A', exercises: [{ exercise_id, load_kg, count: 10 }] });
  assert.throws(() => workoutPayload(make(999), library), { code: 'UNKNOWN_EXERCISE' });
  assert.throws(() => workoutPayload(make(502), library), { code: 'UNWEIGHTED_EXERCISE' });
  assert.throws(() => workoutPayload(make(504), [...library, { id: 504, name: 'Unknown', sideNum: 9 }]), { code: 'UNKNOWN_WEIGHT_MODE' });
  assert.throws(() => workoutPayload(make(505), [...library, { id: 505, name: 'Unknown' }]), { code: 'UNKNOWN_WEIGHT_MODE' });
});

test('calendar dates reject rollover days and accept leap days', () => {
  for (const value of ['2026-02-29', '2026-02-30', '2026-04-31', '2026-13-01', '2026-00-01', '2026-1-01', '2026/12/01']) {
    assert.equal(dateSchema.safeParse(value).success, false, value);
  }
  assert.equal(dateSchema.parse('2028-02-29'), '2028-02-29');
});

test('plan schema rejects duplicate dates and dates beyond its stated week span', () => {
  const sessions = [{ date: '2026-12-07', workout_ids: [41] }];
  assert.equal(createPlanSchema.safeParse({ name: 'A', weeks: 1, sessions: [...sessions, ...sessions] }).success, false);
  assert.equal(createPlanSchema.safeParse({ name: 'A', weeks: 1, sessions: [...sessions, { date: '2026-12-14', workout_ids: [41] }] }).success, false);
  assert.equal(createPlanSchema.safeParse({ name: 'A', weeks: 1, sessions: [...sessions, { date: '2026-12-13', workout_ids: [41] }] }).success, true);
});

test('plan schema refuses identity fields, negative workout IDs and unknown session fields', () => {
  const base = { name: 'A', weeks: 2, sessions: [{ date: '2026-12-07', workout_ids: [41] }] };
  assert.equal(createPlanSchema.safeParse({ ...base, id: 999 }).success, false);
  assert.equal(createPlanSchema.safeParse({ ...base, sessions: [{ ...base.sessions[0], workout_ids: [-1] }] }).success, false);
  assert.equal(createPlanSchema.safeParse({ ...base, sessions: [{ ...base.sessions[0], planId: 999 }] }).success, false);
  assert.equal(createPlanSchema.safeParse({ ...base, weeks: 5 }).success, false);
});

test('plan payload sorts dates, preserves per-day routine order and derives weekday chips', () => {
  const body = planPayload(createPlanSchema.parse({ name: 'Rotation', weeks: 2, sessions: [
    { date: '2026-12-13', workout_ids: [700] },
    { date: '2026-12-07', workout_ids: [41, 700] },
    { date: '2026-12-09', workout_ids: [41] },
  ] }), '2026-12-02 16:30:00');
  assert.equal(body.startDate, '2026-12-07');
  assert.equal(body.trainDays, '2026-12-07,2026-12-09,2026-12-13');
  assert.equal(body.preferDays, '1,3,7');
  assert.equal(body.pic, '');
  assert.equal(body.curTime, '2026-12-02 16:30:00');
  assert.deepEqual(body.planItemMap, {
    '2026-12-07': [{ courseId: 41 }, { courseId: 700 }],
    '2026-12-09': [{ courseId: 41 }],
    '2026-12-13': [{ courseId: 700 }],
  });
  assert.equal(Object.hasOwn(body, 'id'), false);
});

test('localTime uses the configured timezone through summer, winter and date boundaries', () => {
  const winter = new Date('2026-12-02T14:30:00Z');
  assert.equal(localTime(winter), localTime(winter, Intl.DateTimeFormat().resolvedOptions().timeZone));
  assert.equal(localTime(winter, 'Europe/Zurich'), '2026-12-02 15:30:00');
  assert.equal(localTime(new Date('2026-06-02T23:30:00Z'), 'Europe/Zurich'), '2026-06-03 01:30:00');
  assert.equal(localTime(new Date('2026-12-02T14:30:00Z'), 'UTC'), '2026-12-02 14:30:00');
  assert.throws(() => localTime(new Date(), 'Bad/Timezone'), RangeError);
});
