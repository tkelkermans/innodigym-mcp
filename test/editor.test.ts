import test from 'node:test';
import assert from 'node:assert/strict';
import { InnodigymClient, type Row } from '../src/client.js';
import { InnodigymService } from '../src/service.js';
import { cloneWorkout, cloneWorkoutSchema, editWorkout, editWorkoutSchema } from '../src/editor.js';

const original = {
  id: 21, courseNo: 'C21', custom: true, name: 'Routine A', description: 'Details', userId: 51,
  muscleParts: '1', partsList: ['3'], courseSpecificSetting: 'preserve', warmUpStepList: [], relaxStepList: [],
  mainStepList: [0, 1].map(i => ({
    id: 51 + i, courseId: 21, sort: i + 1, stage: 2, actionLibraryId: 31 + i, actionName: 'Press ' + i,
    groupNum: 3, count: 10, countType: 1, restTime: 60, sideWeight: 50, sideNum: 2,
    mode: i, modeParam: i ? '{"kgLX1":100}' : '{}', reqParts: '3', muscleParts: '1', duration: 12,
    unknownStepSetting: 'keep this',
  })),
};
function setup(options: { failDetailAfterSave?: boolean; changeSecondStep?: boolean } = {}) {
  const stored = new Map<number, Row>([[21, structuredClone(original)]]);
  const official = { ...structuredClone(original), id: 2, custom: false, courseNo: 'LM002', name: 'Vendor', mainStepList: original.mainStepList.map(step => ({ ...step, courseId: 2 })) };
  const posts: Row[] = [];
  const api = new InnodigymClient(async () => 'fixture-token', async (ref, init) => {
    const url = new URL(String(ref)); const id = Number(url.searchParams.get('id'));
    let data: unknown;
    switch (url.pathname) {
      case '/api/action/list': data = [{ id: 41, name: 'Row', countType: 1, sideNum: 2, muscleParts: '2', reqParts: '4' },
        { id: 42, name: 'Hold', countType: 2, sideNum: 0, reqParts: '5' }]; break;
      case '/api/course/custom/list': data = Array.from(stored, ([id, row]) => ({ id, name: row.name })); break;
      case '/api/course/detail': data = id === official.id ? official : null; break;
      case '/api/course/custom/detail':
        if (posts.length && options.failDetailAfterSave) throw new Error('read failure');
        data = stored.get(id); break;
      case '/api/course/custom/save': {
        assert.equal(init?.method, 'POST');
        const payload = JSON.parse(String(init.body)); posts.push(structuredClone(payload));
        const savedId = payload.id ?? 22;
        if (options.changeSecondStep) payload.mainStepList[1].modeParam = '{"kgLX1":20}';
        stored.set(savedId, { ...payload, id: savedId }); data = null; break;
      }
      default: throw new Error(url.pathname);
    }
    return Response.json({ code: 200, data });
  });
  return { app: new InnodigymService(api), stored, posts, official };
}

test('edit preview, apply and verify preserve details and untouched steps through a full-object upsert', async () => {
  const { app, posts } = setup();
  const input = editWorkoutSchema.parse({ workout_id: 21, changes: [{ step: 1, sets: 4, count: 8, load_kg: 7.5, rest_seconds: 45 }] });
  const preview = await editWorkout(app, input);
  assert.equal(posts.length, 0);
  assert.equal(preview.changed_steps[0].before.load_kg, 5);
  assert.equal(preview.changed_steps[0].after.load_kg, 7.5);
  const result = await editWorkout(app, { ...input, dry_run: false, expected_revision: preview.revision });
  assert.equal(result.saved, true); assert.equal(result.verified, true);
  assert.equal(posts.length, 1);
  const body = posts[0]; const steps = body.mainStepList as Row[];
  assert.equal(body.id, 21); assert.equal(body.courseSpecificSetting, 'preserve');
  assert.deepEqual(steps[1], original.mainStepList[1]);
  assert.deepEqual(steps[0], { ...original.mainStepList[0], groupNum: 4, count: 8, sideWeight: 75, restTime: 45 });
});

test('edit rejects unknown custom IDs, missing revision, stale details and altered change requests before POST', async () => {
  const { app, stored, posts } = setup();
  const input = editWorkoutSchema.parse({ workout_id: 21, name: 'Routine B' });
  const preview = await editWorkout(app, input);
  await assert.rejects(editWorkout(app, { ...input, workout_id: 2 }), { code: 'NOT_FOUND' });
  await assert.rejects(editWorkout(app, { ...input, dry_run: false }), { code: 'PREVIEW_REQUIRED' });
  const save = { ...input, dry_run: false, expected_revision: preview.revision };
  await assert.rejects(editWorkout(app, { ...save, name: 'Different' }), { code: 'STALE_PREVIEW' });
  stored.get(21)!.description = 'Edited by app';
  await assert.rejects(editWorkout(app, save), { code: 'STALE_PREVIEW' });
  assert.equal(posts.length, 0);
});

test('two concurrent edits from the same revision cannot apply twice', async () => {
  const { app, posts } = setup();
  const input = editWorkoutSchema.parse({ workout_id: 21, changes: [{ step: 1, count: 8 }] });
  const preview = await editWorkout(app, input);
  const save = { ...input, dry_run: false, expected_revision: preview.revision };
  const results = await Promise.allSettled([editWorkout(app, save), editWorkout(app, save)]);
  assert.deepEqual(results.map(result => result.status), ['fulfilled', 'rejected']);
  assert.equal(posts.length, 1);
});

test('rotating media URLs do not stale a prescription preview; the upsert preserves fresh media', async () => {
  const { app, stored, posts } = setup();
  const currentStep = (stored.get(21)!.mainStepList as Row[])[0];
  currentStep.picUrl = 'https://example.invalid/media/first';
  const input = editWorkoutSchema.parse({ workout_id: 21, changes: [{ step: 1, count: 9 }] });
  const preview = await editWorkout(app, input);
  currentStep.picUrl = 'https://example.invalid/media/second';
  currentStep.videoUrl = 'https://example.invalid/media/video-second';
  const saved = await editWorkout(app, { ...input, dry_run: false, expected_revision: preview.revision });
  assert.equal(saved.verified, true);
  assert.equal((posts[0].mainStepList as Row[])[0].picUrl, currentStep.picUrl);
  assert.equal((posts[0].mainStepList as Row[])[0].videoUrl, currentStep.videoUrl);
});

for (const source of ['custom', 'official'] as const) {
  test(source + ' clone strips identities, preserves a mode-specific second step and verifies the new template', async () => {
    const { app, posts, stored, official } = setup();
    const sourceId = source === 'custom' ? 21 : official.id;
    const input = cloneWorkoutSchema.parse({ workout_id: sourceId, source, name: 'Copy', changes: [{ step: 1, exercise_id: 41 }] });
    const preview = await cloneWorkout(app, input);
    assert.equal(posts.length, 0);
    assert.equal(preview.changed_steps[0].after.name, 'Row');
    const result = await cloneWorkout(app, { ...input, expected_revision: preview.revision, dry_run: false });
    assert.equal(result.saved, true); assert.equal(result.verified, true); assert.equal(result.workout_id, 22);
    const body = posts[0]; const steps = body.mainStepList as Row[];
    for (const key of ['id', 'courseNo', 'userId']) assert.ok(!(key in body));
    for (const step of steps) for (const key of ['id', 'courseId']) assert.ok(!(key in step));
    assert.equal(steps[0].actionLibraryId, 41);
    assert.equal(steps[0].sideWeight, original.mainStepList[0].sideWeight);
    assert.deepEqual(body.partsList, ['4', '3']);
    assert.equal(steps[1].modeParam, original.mainStepList[1].modeParam);
    assert.equal(steps[1].unknownStepSetting, 'keep this');
    assert.deepEqual(stored.get(21), original);
    await assert.rejects(cloneWorkout(app, input), { code: 'NAME_EXISTS' });
  });
}

test('reject ambiguous unit changes, duplicate or missing positions and nonstandard load edits', async () => {
  const { app, posts } = setup();
  const check = (changes: unknown[], code: string) => assert.rejects(
    editWorkout(app, editWorkoutSchema.parse({ workout_id: 21, changes })), { code });
  await check([{ step: 1, exercise_id: 42 }], 'COUNT_NEEDED');
  await check([{ step: 1, exercise_id: 42, count: 15 }], 'LOAD_NEEDED');
  await check([{ step: 1, exercise_id: 42, count: 15, load_kg: 1 }], 'UNWEIGHTED_EXERCISE');
  await check([{ step: 2, load_kg: 20 }], 'MODE_LOAD');
  await check([{ step: 1, sets: 2 }, { step: 1, count: 8 }], 'DUPLICATE_STEP');
  await check([{ section: 'warm_up', step: 1, count: 8 }], 'STEP_NOT_FOUND');
  assert.equal(posts.length, 0);
});

test('edits phase loads independently of Standard resistance, supports explicit return to Standard', async () => {
  const { app, stored } = setup();
  const input = editWorkoutSchema.parse({ workout_id: 21,
    changes: [{ step: 1, mode: 'eccentric', eccentric_kg: 6, concentric_kg: 3 }] });
  const preview = await editWorkout(app, input);
  assert.equal(preview.changed_steps[0].before.load_kg, 5);
  const next = preview.changed_steps[0].after;
  assert.deepEqual([next.mode, next.load_kg, next.eccentric_kg, next.concentric_kg], [1, null, 6, 3]);
  const saved = await editWorkout(app, { ...input, expected_revision: preview.revision, dry_run: false });
  assert.equal(saved.verified, true);
  const eccentric = (stored.get(21)!.mainStepList as Row[])[0];
  assert.equal(eccentric.sideWeight, 50);
  assert.deepEqual(JSON.parse(String(eccentric.modeParam)), { kgLX1: 60, kgLX2: 30, lbLX1: 132, lbLX2: 66 });

  const standard = editWorkoutSchema.parse({ workout_id: 21,
    changes: [{ step: 1, mode: 'standard', load_kg: 2.5 }] });
  const again = await editWorkout(app, standard);
  const result = await editWorkout(app, { ...standard, expected_revision: again.revision, dry_run: false });
  assert.equal(result.verified, true);
  const changed = (stored.get(21)!.mainStepList as Row[])[0];
  assert.deepEqual([changed.mode, changed.sideWeight, changed.modeParam], [0, 25, '{}']);
  for (const bad of [{ mode: 'eccentric', eccentric_kg: 5 }, { mode: 'standard' }, { eccentric_kg: 7, concentric_kg: 4 },
    { mode: 'eccentric', eccentric_kg: 5, concentric_kg: 3, load_kg: 5 }]) {
    assert.equal(editWorkoutSchema.safeParse({ workout_id: 21, changes: [{ step: 1, ...bad }] }).success, false);
  }
});

test('clone can replace a movement using both phase loads and preserve an untouched legacy eccentric step', async () => {
  const { app, stored } = setup();
  const input = cloneWorkoutSchema.parse({ workout_id: 21, source: 'custom', name: 'New phase workout',
    changes: [{ step: 1, exercise_id: 41, mode: 'eccentric', eccentric_kg: 6, concentric_kg: 3 }] });
  const result = await cloneWorkout(app, { ...input, dry_run: false });
  assert.equal(result.verified, true);
  const [replaced, untouched] = stored.get(22)!.mainStepList as Row[];
  assert.equal(replaced.actionLibraryId, 41);
  assert.equal(JSON.parse(String(replaced.modeParam)).kgLX2, 30);
  assert.equal(untouched.modeParam, original.mainStepList[1].modeParam);
  await assert.rejects(editWorkout(app, editWorkoutSchema.parse({ workout_id: 21,
    changes: [{ ...input.changes[0], exercise_id: 42, count: 20 }] })), { code: 'UNWEIGHTED_EXERCISE' });
});

test('a save with failed read-back or changed resistance on an untouched step is reported as saved but unverified', async () => {
  for (const options of [{ failDetailAfterSave: true }, { changeSecondStep: true }]) {
    const { app, posts } = setup(options);
    const input = editWorkoutSchema.parse({ workout_id: 21, name: 'Renamed' });
    const { revision } = await editWorkout(app, input);
    const result = await editWorkout(app, { ...input, dry_run: false, expected_revision: revision });
    assert.equal(result.saved, true); assert.equal(result.verified, false);
    assert.equal(result.workout_id, 21); assert.equal(posts.length, 1);
  }
});
