import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectTrainingPeaksResult, type StrengthActualsPlan } from '../src/tp-sync.js';

const original = { Reps: '15', WeightKg: '5' };
const plan: StrengthActualsPlan = {
  workout_id: 'workout-fixture',
  sets: [15, 12].map((Reps, index) => ({
    key: `1.1.${index + 1}`, exercise: 'Rope Crunch', block_type: 'SingleExercise',
    prescribed: original, actual: { Reps, WeightKg: 5 },
  })),
};
type Metrics = Record<string, string | number | null>;
const remoteSet = (executed: Metrics = {}, complete = false, prescribed: Metrics = original) =>
  ({prescribed: {...prescribed}, executed: {...executed}, complete});
const remote = (...sets: ReturnType<typeof remoteSet>[]) => ({
  workout_id: 'workout-fixture', blocks: [{type: 'SingleExercise', exercises: [{exercise: 'Rope Crunch', sets}]}],
});

test('15/12 measured against 15/15 produces exact per-set mobile entries then idempotent readback', () => {
  const before = remote(remoteSet(), remoteSet());
  const ready = inspectTrainingPeaksResult(plan, before);
  assert.equal(ready.status, 'manual_entry_required');
  assert.deepEqual(ready.entries.map(e => e.enter), [{Reps: 15, WeightKg: 5}, {Reps: 12, WeightKg: 5}]);
  assert.equal(ready.automatic_write_available, false);
  assert.equal(ready.wrote_trainingpeaks, false);
  assert.deepEqual(before, remote(remoteSet(), remoteSet()));

  const after = remote(remoteSet({ Reps: '15', WeightKg: '5.00' }, true), remoteSet({Reps: '12', WeightKg: 5}, true));
  const verified = inspectTrainingPeaksResult(plan, after);
  assert.equal(verified.status, 'already_synced');
  assert.deepEqual(verified.entries, []);
  assert.deepEqual(verified.verified_sets, ['1.1.1', '1.1.2']);
  assert.deepEqual(verified, inspectTrainingPeaksResult(plan, after));
  assert.deepEqual(after.blocks[0].exercises[0].sets.map(set => set.prescribed), [original, original]);
});

test('partial previous entry needs only the missing fields and completion flag', () => {
  const partial = remote(remoteSet({Reps: '15', RPE: '6'}), remoteSet({Reps: '12', WeightKg: '5'}));
  const result = inspectTrainingPeaksResult(plan, partial);
  assert.equal(result.status, 'manual_entry_required');
  assert.deepEqual(result.entries.map(e => e.enter), [{WeightKg: 5}, {}]);
  assert.deepEqual(result.coverage[0].existing_unmeasured, ['RPE']);
  assert.equal(result.entries[1].mark_this_set_complete, true);
  assert.equal(partial.blocks[0].exercises[0].sets[0].executed.RPE, '6');
});

test('copied prescriptions and diverging user-entered values prevent the whole export', () => {
  const result = inspectTrainingPeaksResult(plan, remote(remoteSet(), remoteSet(original, true)));
  assert.equal(result.status, 'conflict');
  assert.deepEqual(result.entries, []);
  assert.deepEqual(result.conflicts, [{key: '1.1.2', metric:'Reps', reason:'existing_actual_differs', expected:12, found:'15'}]);
});

test('remote identity, structure and untouched prescriptions all participate in the drift check', () => {
  const skipped = structuredClone(plan);
  skipped.sets[1].actual = null;
  const checks = [
    {reason:'different_workout', current:{...remote(remoteSet(), remoteSet()), workout_id:'other'}},
    {reason:'set_removed_since_import', current:remote(remoteSet())},
    {reason:'set_added_since_import', current:remote(remoteSet(), remoteSet(), remoteSet())},
    {reason:'prescription_changed', current:remote(remoteSet(), remoteSet({}, false, {Reps: '10', WeightKg: '5'}))},
    {reason:'trainingpeaks_has_results_for_unmatched_set', current:remote(remoteSet(), remoteSet({}, true))},
  ];
  const moved = remote(remoteSet(), remoteSet());
  moved.blocks[0].exercises[0].exercise = 'Cable Twist';
  checks.push({reason:'exercise_or_block_changed', current:moved});
  const regrouped = remote(remoteSet(), remoteSet());
  regrouped.blocks[0].type = 'Superset';
  checks.push({reason:'exercise_or_block_changed', current:regrouped});
  for (const {reason, current} of checks) {
    const result = inspectTrainingPeaksResult(skipped, current);
    assert.equal(result.status, 'conflict');
    assert.ok(result.conflicts.some(c => c.reason === reason));
    assert.deepEqual(result.entries, []);
  }
});

test('metrics with no target column and missing measurements stay explicit', () => {
  const source = structuredClone(plan);
  source.sets[0].actual = { Reps: 15, Watts: 250 };
  source.sets[1].actual = null;
  const result = inspectTrainingPeaksResult(source, remote(remoteSet(), remoteSet()));
  assert.deepEqual(result.entries.map(e => e.enter), [{Reps:15}]);
  assert.deepEqual(result.coverage[0], {key:'1.1.1', unmeasured:['WeightKg'], without_target_column:['Watts'], existing_unmeasured:[]});
  assert.deepEqual(result.skipped_sets, ['1.1.2']);
  source.sets[0].actual = {Watts:250};
  assert.equal(inspectTrainingPeaksResult(source, remote(remoteSet(), remoteSet())).status, 'no_measured_sets');
});

test('a prescription-only or malformed readback never appears to have blank results', () => {
  const bad = {workout_id: 'workout-fixture', blocks:[{type:'SingleExercise', exercises:[{exercise:'Rope Crunch', sets:[{prescribed: original}]}]}]};
  assert.throws(() => inspectTrainingPeaksResult(plan, bad));
  assert.throws(() => inspectTrainingPeaksResult({...plan, sets:[plan.sets[0], plan.sets[0]]}, remote(remoteSet())), /Duplicate/);
});

test('moving a workout after import prevents a match even when its sets still agree', () => {
  const frozen = {...plan,date:'2026-12-02'};
  const detail = remote(remoteSet(),remoteSet());
  assert.equal(inspectTrainingPeaksResult(frozen,{...detail,date:'2026-12-02T00:00:00'}).status,'manual_entry_required');
  assert.equal(inspectTrainingPeaksResult(frozen,{...detail,date:'2026-12-03'}).conflicts[0].reason,'schedule_date_changed');
  assert.equal(inspectTrainingPeaksResult(frozen,detail).status,'conflict');
});
