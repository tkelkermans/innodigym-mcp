import test from 'node:test';
import assert from 'node:assert/strict';
import { InnodigymClient, type Row } from '../src/client.js';
import { createPlanSchema, createWorkoutSchema } from '../src/models.js';
import { InnodigymService, planMatches, workoutMatches } from '../src/service.js';

type Call = { path: string; method: string; query: URLSearchParams; body: Row | undefined };
const action: Row = { id: 501, name: 'Row', actionNo: 'LM001', sideNum: 2, countType: 1, actionType: 3, muscleParts: '3', reqParts: '1' };

function harness(options: { ongoing?: Row[]; existingWorkouts?: Row[]; readbackFailure?: boolean; alterSavedWorkout?: boolean; alterSavedPlan?: boolean } = {}) {
  const calls: Call[] = [];
  const custom: Row[] = structuredClone(options.existingWorkouts ?? [{ id: 700, name: 'Existing' }]);
  const ongoing: Row[] = structuredClone(options.ongoing ?? []);
  const details = new Map<number, Row>();
  let workoutSaved = false;
  let planSaved = false;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\//, '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Row : undefined;
    calls.push({ path, method, query: url.searchParams, body });
    let data: unknown;
    if (path === 'action/list') data = url.searchParams.get('custom') === 'true' ? [{ id: 502, name: 'Custom', sideNum: 1, countType: 1, custom: true }] : [action];
    else if (path === 'course/list') data = [{ id: 41, name: 'Official' }];
    else if (path === 'course/custom/list') {
      if (options.readbackFailure && workoutSaved) throw new Error('offline read-back failure');
      data = custom;
    } else if (path === 'course/custom/save' && method === 'POST') {
      workoutSaved = true;
      const detail = { ...body, id: 701 } as Row;
      if (options.alterSavedWorkout) (detail.mainStepList as Row[])[0].sideWeight = 999;
      custom.push({ id: 701, name: body?.name });
      details.set(701, detail);
      data = null;
    } else if (path === 'course/custom/detail') data = details.get(Number(url.searchParams.get('id'))) ?? null;
    else if (path === 'plan/list/ongoing') {
      if (options.readbackFailure && planSaved) throw new Error('offline read-back failure');
      data = ongoing;
    } else if (path === 'plan/save' && method === 'POST') {
      planSaved = true;
      const detail = { ...body, id: 801 } as Row;
      if (options.alterSavedPlan) detail.planItemMap = {};
      ongoing.push({ id: 801, name: body?.name });
      details.set(801, detail);
      data = null;
    } else if (path === 'plan/get') data = details.get(Number(url.searchParams.get('planId'))) ?? null;
    else throw new Error(`Unexpected mock endpoint ${method} ${path}`);
    return Response.json({ code: 200, success: true, data });
  };
  const api = new InnodigymClient(async () => 'offline-test-token', fetcher);
  const service = new InnodigymService(api, 'Europe/Zurich', () => new Date('2026-12-02T14:30:00Z'));
  return { service, calls, posts: () => calls.filter(call => call.method === 'POST') };
}

const workout = (dry_run = true, name = 'New workout') => createWorkoutSchema.parse({ name, exercises: [{ exercise_id: 501, count: 10, load_kg: 12.5 }], dry_run });
const plan = (dry_run = true) => createPlanSchema.parse({ name: 'Future plan', weeks: 2, sessions: [
  { date: '2026-12-07', workout_ids: [41, 700] },
  { date: '2026-12-09', workout_ids: [700] },
], dry_run });

test('workout dry run resolves live catalog metadata and produces zero POST requests', async () => {
  const h = harness();
  const result = await h.service.createWorkout(workout());
  assert.equal(result.dry_run, true);
  assert.equal((result.payload?.mainStepList as Row[])[0].sideWeight, 125);
  assert.equal((result.payload?.mainStepList as Row[])[0].actionName, 'Row');
  assert.deepEqual(h.posts(), []);
});

test('unknown exercises and duplicate names fail before saving', async () => {
  const h = harness();
  await assert.rejects(h.service.createWorkout({ ...workout(false), exercises: [{ ...workout().exercises[0], exercise_id: 999 }] }), { code: 'UNKNOWN_EXERCISE' });
  await assert.rejects(h.service.createWorkout(workout(false, ' eXisting ')), { code: 'NAME_EXISTS' });
  assert.deepEqual(h.posts(), []);
});

test('workout save returning null infers its ID from list and verifies read-back', async () => {
  const h = harness();
  const result = await h.service.createWorkout(workout(false));
  assert.equal(result.saved, true);
  assert.equal(result.verified, true);
  assert.equal(result.workout_id, 701);
  assert.deepEqual(h.posts().map(call => call.path), ['course/custom/save']);
  assert.equal(Object.hasOwn(h.posts()[0].body!, 'id'), false);
  const detailCall = h.calls.find(call => call.path === 'course/custom/detail');
  assert.equal(detailCall?.query.get('id'), '701');
});

test('successful workout save followed by failed read-back reports saved and prevents false failure', async () => {
  const h = harness({ readbackFailure: true });
  const result = await h.service.createWorkout(workout(false));
  assert.equal(result.saved, true);
  assert.equal(result.verified, false);
  assert.equal(result.workout_id, null);
  assert.match(result.warning ?? '', /save succeeded/i);
  assert.equal(h.posts().length, 1);
});

test('workout read-back mismatch reports saved but unverified', async () => {
  const h = harness({ alterSavedWorkout: true });
  const result = await h.service.createWorkout(workout(false));
  assert.equal(result.saved, true);
  assert.equal(result.verified, false);
  assert.equal(result.workout_id, 701);
  assert.match(result.warning ?? '', /differs/i);
  assert.equal(h.posts().length, 1);
});

test('eccentric readback verifies both phase loads and imperial keys even if the inactive standard value matches', async () => {
  const { service } = harness();
  const result = await service.createWorkout(createWorkoutSchema.parse({ name: 'Eccentric check', dry_run: false,
    exercises: [{ exercise_id: 501, count: 3, mode: 'eccentric', eccentric_kg: 5, concentric_kg: 3 }] }));
  assert.equal(result.verified, true);
  const expected = result.workout!;
  const actual = structuredClone(expected);
  const step = (actual.mainStepList as Row[])[0];
  step.modeParam = { kgLX2: 30, lbLX1: 110, lbLX2: 66, kgLX1: 50 };
  assert.equal(workoutMatches(expected, actual), true);
  for (const invalid of [{ kgLX1: 50 }, { kgLX1: 30, kgLX2: 50, lbLX1: 66, lbLX2: 110 },
    { kgLX1: 50, kgLX2: 30, lbLX1: 110, lbLX2: 90 }, 'invalid json', null]) {
    step.modeParam = invalid;
    assert.equal(workoutMatches(expected, actual), false);
  }
});

test('concurrent same-name workout requests serialize and refuse duplicate creation', async () => {
  const h = harness();
  const results = await Promise.allSettled([h.service.createWorkout(workout(false)), h.service.createWorkout(workout(false))]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  if (results[1].status === 'rejected') assert.equal(results[1].reason.code, 'NAME_EXISTS');
  assert.equal(h.posts().length, 1);
});

test('future plan dry run accepts official and custom IDs and produces zero POST', async () => {
  const h = harness();
  const result = await h.service.createPlan(plan());
  assert.equal(result.dry_run, true);
  assert.equal(result.payload?.curTime, '2026-12-02 15:30:00');
  assert.deepEqual(result.payload?.planItemMap, {
    '2026-12-07': [{ courseId: 41 }, { courseId: 700 }],
    '2026-12-09': [{ courseId: 700 }],
  });
  assert.deepEqual(h.posts(), []);
});

test('an ongoing plan is never stopped, overwritten or accompanied by a POST', async () => {
  const h = harness({ ongoing: [{ id: 800, name: 'Keep me' }] });
  const preview = await h.service.createPlan(plan(true));
  assert.equal(preview.publish_blocked_by_ongoing_plan, true);
  await assert.rejects(h.service.createPlan(plan(false)), { code: 'ONGOING_PLAN_EXISTS' });
  assert.deepEqual(h.posts(), []);
  assert.equal(h.calls.some(call => /stop|delete/.test(call.path)), false);
});

test('plan creation rejects unknown course IDs and past dates before any POST', async () => {
  const h = harness();
  const unknown = plan(false);
  unknown.sessions[0].workout_ids = [9999];
  await assert.rejects(h.service.createPlan(unknown), { code: 'UNKNOWN_WORKOUT' });
  const past = createPlanSchema.parse({ name: 'Past', weeks: 1, sessions: [{ date: '2026-12-01', workout_ids: [41] }], dry_run: false });
  await assert.rejects(h.service.createPlan(past), { code: 'PAST_DATE' });
  assert.deepEqual(h.posts(), []);
});

test('plan save returning null infers its ID, reads by planId and verifies schedule', async () => {
  const h = harness();
  const result = await h.service.createPlan(plan(false));
  assert.equal(result.saved, true);
  assert.equal(result.verified, true);
  assert.equal(result.plan_id, 801);
  assert.deepEqual(h.posts().map(call => call.path), ['plan/save']);
  assert.equal(Object.hasOwn(h.posts()[0].body!, 'id'), false);
  const detail = h.calls.find(call => call.path === 'plan/get');
  assert.equal(detail?.query.get('planId'), '801');
  assert.equal(detail?.query.get('id'), null);
  assert.equal(detail?.query.get('curTime'), '2026-12-02 15:30:00');
});

test('successful plan save with failed read-back reports saved without retrying POST', async () => {
  const h = harness({ readbackFailure: true });
  const result = await h.service.createPlan(plan(false));
  assert.equal(result.saved, true);
  assert.equal(result.verified, false);
  assert.equal(result.plan_id, null);
  assert.match(result.warning ?? '', /save succeeded/i);
  assert.equal(h.posts().length, 1);
});

test('plan read-back mismatch is not claimed as verified', async () => {
  const h = harness({ alterSavedPlan: true });
  const result = await h.service.createPlan(plan(false));
  assert.equal(result.saved, true);
  assert.equal(result.verified, false);
  assert.equal(result.plan_id, 801);
  assert.match(result.warning ?? '', /differ/i);
});

test('concurrent plan creates see the newly ongoing plan and never stop it', async () => {
  const h = harness();
  const results = await Promise.allSettled([h.service.createPlan(plan(false)), h.service.createPlan(plan(false))]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].status, 'rejected');
  if (results[1].status === 'rejected') assert.equal(results[1].reason.code, 'ONGOING_PLAN_EXISTS');
  assert.deepEqual(h.posts().map(call => call.path), ['plan/save']);
});

test('read-back matchers tolerate server metadata and numeric strings but detect changed steps/order', () => {
  const expectedWorkout: Row = { name: 'A', warmUpStepList: [], mainStepList: [{ actionLibraryId: 501, count: 10, sideWeight: 125, groupNum: 3, restTime: 60, mode: 0, stage: 2 }], relaxStepList: [] };
  const actualWorkout = structuredClone(expectedWorkout);
  (actualWorkout.mainStepList as Row[])[0].sideWeight = '125';
  actualWorkout.id = 700;
  assert.equal(workoutMatches(expectedWorkout, actualWorkout), true);
  (actualWorkout.mainStepList as Row[])[0].count = 11;
  assert.equal(workoutMatches(expectedWorkout, actualWorkout), false);
  const expectedPlan: Row = { name: 'P', planItemMap: { '2026-12-07': [{ courseId: 41 }, { courseId: 700 }], '2026-12-09': [{ courseId: 700 }] } };
  const actualPlan: Row = { name: 'P', id: 800, planItemMap: { '2026-12-09': [{ courseId: '700', finished: false }], '2026-12-07': [{ courseId: '41' }, { courseId: 700 }] } };
  assert.equal(planMatches(expectedPlan, actualPlan), true);
  (actualPlan.planItemMap as Row)['2026-12-07'] = [{ courseId: 700 }, { courseId: 41 }];
  assert.equal(planMatches(expectedPlan, actualPlan), false);
});

test('exercise search keeps catalog units, custom filters and pagination', async () => {
  const h = harness();
  const results = await h.service.searchExercises({ custom: true, query: 'CUSTOM', offset: 0, limit: 1 });
  assert.equal(results.total, 1);
  assert.equal(results.exercises[0].id, 502);
  await assert.rejects(h.service.getExercise(9999), { code: 'NOT_FOUND' });
});
