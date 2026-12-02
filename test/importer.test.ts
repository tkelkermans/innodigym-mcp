import { test, type TestContext } from 'node:test';
import { mkdtemp, readdir, rm, stat, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { importStrengthSchema, importStrengthWorkout } from '../src/importer.js';
import { InnodigymService } from '../src/service.js';
import { InnodigymClient, type Row } from '../src/client.js';
import { saveToken } from '../src/auth.js';
import { ImportStore } from '../src/import-store.js';

const library = [
  { id: 5, name: 'Seated Chest Press', sideNum: 2, countType: 1 },
  { id: 9, name: 'Plank', sideNum: 0, countType: 2 },
  { id: 3, name: 'Lat Pulldown', sideNum: 1, countType: 1 },
  { id: 7, name: 'Wide-Grip Lat Pulldown', sideNum: 2, countType: 1 },
];
async function harness(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'innodigym-import-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const credentials = join(root, 'session.json');
  const state = { token:'mock-a', lostResponse:false, rejectSave:false, wrongReadback:false, noReadback:false };
  const serverRows = new Map<string, Row[]>();
  const saves: Row[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    const u = new URL(String(url));
    const account = (init?.headers as Record<string,string>).Authorization;
    const rows = serverRows.get(account) ?? [];
    if (!serverRows.has(account)) serverRows.set(account, rows);
    const ok = (data:unknown) => Response.json({code:200,data});
    if (u.pathname === '/api/app/getInfo') return ok({ nickName:'Anonymous' });
    if (u.pathname === '/api/action/list') return ok(u.searchParams.get('custom') ? [] : library);
    if (u.pathname === '/api/course/custom/list') return ok(rows);
    if (u.pathname === '/api/course/custom/detail') {
      const row = rows.find(x => String(x.id) === u.searchParams.get('id'));
      return ok(state.noReadback ? null : state.wrongReadback ? { ...row, mainStepList:[] } : row);
    }
    if (u.pathname === '/api/course/custom/save') {
      if (state.rejectSave) return Response.json({code:500,success:false,msg:'course_rejected'});
      const row = { id: rows.length + 123, ...JSON.parse(String(init!.body)) };
      rows.push(row); saves.push(row);
      if (state.lostResponse) throw Error('lost response');
      return ok(null);
    }
    throw Error('Unexpected URL');
  };
  const fresh = () => {
    const service = new InnodigymService(new InnodigymClient(async () => state.token, fetcher));
    const store = new ImportStore(service, join(root, 'imports'), credentials);
    return { store, run:(workout:object, options:object = {}) => importStrengthWorkout(service, importStrengthSchema.parse({workout, ...options}), store) };
  };
  return { saves, state, fresh, credentials, ...fresh() };
}
const set = (prescribed: Record<string, unknown>) => ({prescribed, executed:{ WeightKg:'999999', Reps:'500' }, complete:true});
const exercise = (exercise: string, ...sets: ReturnType<typeof set>[]) => ({exercise, notes:null, sets});
const block = (type: string, ...exercises: ReturnType<typeof exercise>[]) => ({type, exercises});
const workout = (...blocks: ReturnType<typeof block>[]) => ({workout_id:'fixture-1', date:'2026-12-04', title:'Strength A', instructions:'Keep elbows tucked', blocks});
const press = (...prescriptions: Record<string,unknown>[]) => exercise('Seated Chest Press', ...prescriptions.map(set));

test('real connector detail shape uses prescribed values; successive identical sets are grouped and changed sets kept', async t => {
  const h = await harness(t);
  const source = workout(block('SingleExercise', press({Reps:'10', WeightPerSideKg:'10'}, {Reps:'10', WeightPerSideKg:'10'}, {Reps:'8', WeightPerSideKg:'12.5'})));
  const preview = await h.run(source);
  assert.equal(preview.ready, true);
  assert.deepEqual(preview.preview.exercises.map(s => [s.sets,s.count,s.load_kg]), [[2,10,10],[1,8,12.5]]);
  assert.equal(h.saves.length, 0);
  const saved = await h.run(source, {dry_run:false});
  assert.equal(saved.saved, true);
  assert.equal(h.saves.length, 1);
  assert.match(String(h.saves[0].description), /TrainingPeaks fixture-1/);
  assert.match(String(h.saves[0].description), /Keep elbows tucked/);
});

test('generic loads require an explicit basis and cannot result in a partial save', async t => {
  const source = workout(block('SingleExercise', press({Reps:'10', WeightLb:'44'})));
  const h = await harness(t);
  const result = await h.run(source, {dry_run:false});
  assert.equal(result.ready,false);
  assert.equal(h.saves.length,0);
  assert.match(JSON.stringify(result.issues),/load_basis/);
  const resolved = await h.run(source, {exercise_choices:{'1.1':{load_basis:'total'}}});
  assert.equal(resolved.preview.exercises[0].load_kg, 10);
});

test('ambiguous and fuzzy names require explicit IDs; typos in choices are reported', async t => {
  const h = await harness(t);
  const source = workout(block('SingleExercise', exercise('Pulldown', set({Reps:'8',WeightPerSideKg:'7'}))));
  const pending = await h.run(source);
  assert.deepEqual(pending.issues?.[0].candidates?.map(x=>x.id),[3,7]);
  assert.equal((await h.run(source,{exercise_choices:{'1.1':{exercise_id:3}}})).ready,true);
  assert.equal((await h.run(source,{exercise_choices:{'2.2':{exercise_id:3}}})).ready,false);
});

test('supersets alternate exercises each round and clock durations correspond to seconds', async t => {
  const source = workout(block('Superset', press({Reps:'8',WeightPerSideKg:'5'},{Reps:'6',WeightPerSideKg:'6'}),
    exercise('Plank',set({Duration:'0:30'}),set({Duration:'1:00'}))));
  const h = await harness(t);
  const actual = await h.run(source,{default_rest_seconds:30, set_choices:{'1.2.2':{rest_seconds:90}}});
  assert.equal(actual.ready,true);
  assert.deepEqual(actual.preview.exercises.map(s=>[s.exercise_id,s.count,s.rest_seconds]), [[5,8,30],[9,30,30],[5,6,30],[9,60,90]]);
});

test('numeric duration units, optional metrics and per-set overrides require deliberate choices', async t => {
  const source = workout(block('SingleExercise',exercise('Plank',set({Duration:'0.5',RPE:'4'}))));
  const h = await harness(t);
  const pending = await h.run(source,{dry_run:false});
  assert.match(JSON.stringify(pending.issues),/RPE/);
  assert.match(JSON.stringify(pending.issues),/duration_unit/);
  assert.equal(h.saves.length,0);
  const explicit = await h.run(source,{duration_unit:'minutes',additional_metrics:'store_in_notes'});
  assert.equal(explicit.ready,true);
  assert.equal(explicit.preview.exercises[0].count,30);
  assert.match(explicit.preview.description,/RPE 4/);
});

test('stage boundaries, source rest and per-side reps are preserved or explicitly resolved', async t => {
  const source = workout(block('WarmUp',exercise('Plank',set({Duration:'0:15'}))),block('SingleExercise',
    exercise('Lat Pulldown',set({RepsPerSide:'10',WeightPercentage:'65',RestSeconds:45}))),block('CoolDown',exercise('Plank',set({Duration:'0:30'}))));
  const h = await harness(t);
  assert.equal((await h.run(source)).ready,false);
  const resolved = await h.run(source,{set_choices:{'2.1.1':{count:10,load_kg:12}}});
  assert.equal(resolved.ready,true);
  assert.equal(resolved.preview.warm_up[0].count,15);
  assert.equal(resolved.preview.exercises[0].rest_seconds,45);
  assert.equal(resolved.preview.stretch[0].count,30);
});

test('workout detail shape is necessary; impossible loads and block order are rejected', async t => {
  assert.equal(importStrengthSchema.safeParse({workout:{workout_id:'123',title:'Summary only'}}).success,false);
  const h=await harness(t);
  const source=workout(block('SingleExercise',press({Reps:'8',WeightPerSideKg:'60.01'})),block('WarmUp',exercise('Plank',set({Duration:'0:30'}))));
  const failed=await h.run(source,{dry_run:false});
  assert.equal(failed.ready,false);
  assert.match(JSON.stringify(failed.issues),/60 kg/);
  assert.match(JSON.stringify(failed.issues),/block order/);
  assert.equal(h.saves.length,0);
});

test('verified snapshot preserves source values and machine set positions, independent of live edits', async t => {
  const h = await harness(t);
  const source = workout(block('SingleExercise',press({Reps:'15',WeightPerSideKg:'5'},{Reps:'15',WeightPerSideKg:'5'})),
    block('Superset',exercise('Plank',set({Duration:'0.5'}),set({Duration:'0.25'})),
      exercise('Lat Pulldown',set({Reps:'8',WeightPerSideKg:'4'}),set({Reps:'6',WeightPerSideKg:'4'}))));
  const options = {dry_run:false, duration_unit:'minutes'};
  await h.run(source,options);
  const account = await h.fresh().store.open();
  const snap = await account.get(source.workout_id);
  assert.equal(snap.innodigym_workout_id,123);
  assert.deepEqual(snap.sets.map(s => [s.source_key,s.exercise_id,s.step_number,s.set_number,s.count]), [
    ['1.1.1',5,1,1,15],['1.1.2',5,1,2,15],['2.1.1',9,2,1,30],['2.2.1',3,3,1,8],['2.1.2',9,4,1,15],['2.2.2',3,5,1,6],
  ]);
  assert.equal(snap.sets[2].duration_unit,'minutes');
  assert.deepEqual(snap.sets[1].prescribed, { Reps:'15', WeightPerSideKg:'5' });
  assert.ok(!JSON.stringify(snap).includes('999999'));
  h.saves[0].mainStepList = [];
  const replay = await h.fresh().run(source, options);
  assert.equal(replay.already_imported,true);
  assert.equal((await account.get(source.workout_id)).sets[1].count,15);
  source.blocks[0].exercises[0].sets[1].prescribed.Reps = '12';
  await assert.rejects(h.run(source, options),{code:'IMPORT_CONFLICT'});
  assert.equal(h.saves.length,1);
});

test('only verified saves remember mapping and basis, never reps, load or rest overrides', async t => {
  const h = await harness(t);
  const source = workout(block('SingleExercise', exercise('Coach press',set({Reps:'8', WeightKg:'20'}))));
  const options = {exercise_choices:{'1.1':{exercise_id:5, load_basis:'total', rest_seconds:12, load_kg:7}}};
  await h.run(source,options);
  let account = await h.store.open();
  assert.deepEqual((await account.list()).imports,[]);
  assert.deepEqual((await account.listMappings()).mappings,[]);
  await h.run(source,{...options,dry_run:false});
  account = await h.fresh().store.open();
  assert.deepEqual((await account.listMappings()).mappings,[{source_name:'Coach press',exercise_id:5,load_basis:'total'}]);
  const next = {...source,workout_id:'second',title:'Day 2'};
  const reuse = await h.fresh().run(next);
  assert.equal(reuse.ready,true);
  assert.equal(reuse.preview.exercises[0].load_kg,10);
  assert.equal(reuse.preview.exercises[0].rest_seconds,60);
  assert.equal(reuse.preview.matches[0].remembered,true);
  const newExercise = await h.run(next,{exercise_choices:{'1.1':{exercise_id:3}}});
  assert.match(JSON.stringify(newExercise.issues),/load_basis/);
  const withBasis = await h.run(next,{exercise_choices:{'1.1':{exercise_id:3,load_basis:'per_side'}},remember_mappings:false,dry_run:false});
  assert.equal(withBasis.saved,true);
  assert.equal((await account.listMappings()).mappings[0].exercise_id,5);
});

test('sessions isolate snapshots, survive login renewal, and keep private file contents and permissions', async t => {
  const h = await harness(t);
  await saveToken(h.credentials,h.state.token,'one@example.invalid');
  const source = workout(block('SingleExercise',press({Reps:'15',WeightPerSideKg:'5'})));
  source.workout_id = '../../arbitrary/workout';
  await h.run(source,{dry_run:false,exercise_choices:{'1.1':{exercise_id:5}}});
  const account = await h.store.open();
  assert.equal(account.storage_scope,'account');
  const [filename] = await readdir(account.dir);
  assert.match(filename,/^[a-f0-9]{64}\.import\.json$/);
  assert.equal((await stat(join(account.dir,filename))).mode & 0o777,0o600);
  assert.doesNotMatch(await readFile(join(account.dir,filename),'utf8'),/mock-a|one@example/);
  h.state.token = 'other-mock';
  await saveToken(h.credentials,h.state.token,'two@example.invalid');
  const other = await h.fresh().store.open();
  assert.deepEqual((await other.list()).imports,[]);
  assert.deepEqual((await other.listMappings()).mappings,[]);
  await assert.rejects(other.get(source.workout_id),{code:'IMPORT_NOT_FOUND'});
  h.state.token = 'new-mock-a';
  await saveToken(h.credentials,h.state.token,'One@Example.Invalid');
  assert.equal((await (await h.fresh().store.open()).get(source.workout_id)).innodigym_workout_id,123);
});

test('indeterminate import recovers by exact account readback, while mismatches remain unavailable for sync and memory', async t => {
  const h = await harness(t);
  const source = workout(block('SingleExercise',press({Reps:'15',WeightPerSideKg:'5'})));
  const options = {dry_run:false,exercise_choices:{'1.1':{exercise_id:5}}};
  h.state.rejectSave = true;
  await assert.rejects(h.run(source,options),{code:'UPSTREAM_REJECTED'});
  assert.deepEqual((await (await h.store.open()).list()).imports,[]);
  h.state.rejectSave = false;
  h.state.lostResponse = true;
  await assert.rejects(h.run(source,options),{code:'NETWORK_ERROR'});
  const account = await h.store.open();
  assert.equal((await account.list()).imports[0].status,'pending_or_unverified');
  assert.deepEqual((await account.listMappings()).mappings,[]);
  await assert.rejects(account.get(source.workout_id),{code:'IMPORT_UNVERIFIED'});
  h.state.wrongReadback = true;
  await assert.rejects(h.run(source,options),{code:'IMPORT_UNVERIFIED'});
  h.state.wrongReadback = false;
  assert.equal((await h.fresh().run(source,options)).recovered,true);
  assert.equal((await account.get(source.workout_id)).innodigym_workout_id,123);
  assert.equal((await account.listMappings()).mappings.length,1);
  assert.equal(h.saves.length,1);
});

test('concurrent import submits the source workout at most once across MCP instances', async t => {
  const h = await harness(t);
  const source = workout(block('SingleExercise',press({Reps:'8',WeightPerSideKg:'5'})));
  const result = await Promise.allSettled([h.run(source,{dry_run:false}),h.fresh().run(source,{dry_run:false})]);
  assert.ok(result.some(x => x.status === 'fulfilled' && x.value.saved === true));
  assert.equal(h.saves.length,1);
  assert.equal((await (await h.store.open()).get(source.workout_id)).status,'verified');
});

test('two distinct mappings for the same movement in one import do not create a shared default', async t => {
  const h = await harness(t);
  const source = workout(block('SingleExercise', press({Reps:'8',WeightPerSideKg:'5'})),
    block('SingleExercise', press({Reps:'8',WeightPerSideKg:'7'})));
  const result = await h.run(source,{dry_run:false,exercise_choices:{'2.1':{exercise_id:3}}});
  assert.equal(result.saved,true);
  const account = await h.store.open();
  assert.deepEqual((await account.listMappings()).mappings,[]);
  assert.deepEqual((await account.get(source.workout_id)).sets.map(s => s.exercise_id),[5,3]);
});
