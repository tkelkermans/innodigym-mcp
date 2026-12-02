import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { syncUsingLocalClient } from '../src/tp-companion.js';
import type { StrengthActualsPlan } from '../src/tp-sync.js';

const preset = (wid: string): StrengthActualsPlan => ({workout_id:wid, sets:[15,12].map((Reps,i) => ({
  key:`1.1.${i+1}`, block_type:'SingleExercise', exercise:'Cable Crunch',
  prescribed:{Reps:'15',WeightKg:'5'}, actual:{Reps,WeightKg:5},
}))});
type Transport = Parameters<typeof syncUsingLocalClient>[2];
type Doc = NonNullable<Parameters<Transport>[0]['document']>;

function fixture(id = '200', title = 'Innodigym sync validation'): Doc {
  return {
    calendarId:55, id, title, workoutType:'StructuredStrength', coachNotes:'keep this',
    blocks:[{id:'b1',blockType:'SingleExercise',prescriptions:[{
      id:'p1',exercise:{id:'464',title:'Cable Crunch'},sets:[1,2].map(i => ({
        id:'s'+i, parameterValues:[['Reps','15'],['WeightKg','5']].map(([parameter,prescribedValue]) => ({
          id:'v'+i+parameter,parameter,prescribedValue,executedValue:null,
        })),
      })),
    }]}], snapshot:{totalSets:2, completedSets:0,totalBlocks:1,customCounter:42},
  };
}

function service(doc: Doc, enforce = true, hasEtags = true) {
  const state = {doc, generation:1, posts:0, writes:0, conflictOnSave:false, loseAcknowledgment:false, alterReadback:false};
  const call: Transport = async req => {
    const current = hasEtags ? '"' + state.generation + '"' : undefined;
    if (!req.document) return {document:structuredClone(state.doc),etag:current};
    state.posts++;
    if ((req.if_match && req.if_match !== current && enforce) || state.conflictOnSave) return {http_status:412,error:'trainingpeaks_request_failed'};
    state.writes++;
    state.doc = structuredClone(req.document);
    state.doc.lastUpdatedAt = '2026-12-02T12:01:00';
    state.doc.structureCompliancePercent = 100;
    if (state.alterReadback) state.doc.coachNotes = 'unexpected replacement';
    state.generation++;
    if (state.loseAcknowledgment) return {error:'trainingpeaks_request_failed'};
    return {http_status:200,document:{id:doc.id}};
  };
  return {state, call};
}

test('new calendars can preview existing workouts; confirmed saves, source reuse and replay are guarded', async t => {
  const dir = await mkdtemp(join(tmpdir(),'innodigym-tp-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const regular = service(fixture('500','Real workout')), trial = service(fixture());
  const options = {record_id:'rec1',dry_run:true};
  assert.equal((await syncUsingLocalClient(preset('500'),options,regular.call,dir)).status,'preview_ready');
  await assert.rejects(syncUsingLocalClient(preset('500'),{...options,dry_run:false},regular.call,dir),/Preview again/);
  assert.equal(regular.state.posts,0);
  const preview = await syncUsingLocalClient(preset('200'),options,trial.call,dir,true);
  assert.equal(preview.status,'preview_ready');
  assert.equal(preview.comparison.automatic_write_available,true);
  assert.equal('instructions' in preview.comparison,false);
  assert.equal(trial.state.posts,0);
  const apply = {...options, dry_run:false, expected_revision:preview.revision};
  const verified = await syncUsingLocalClient(preset('200'),apply,trial.call,dir,true);
  assert.equal(verified.status,'synced');
  assert.equal(trial.state.posts,1);
  trial.state.doc.coachNotes='user note after verification';
  assert.equal((await syncUsingLocalClient(preset('200'),apply,trial.call,dir,true)).status,'already_synced');
  assert.equal(trial.state.writes,1);
  const sets = trial.state.doc.blocks[0].prescriptions[0].sets;
  assert.deepEqual(sets.map(s=>s.parameterValues.map(v=>v.executedValue)),[['15','5'],['12','5']]);
  assert.deepEqual(sets.map(s=>[s.id,s.parameterValues[0].prescribedValue]),[['s1','15'],['s2','15']]);
  assert.equal(trial.state.doc.snapshot?.customCounter,42);
  assert.equal((await syncUsingLocalClient(preset('200'),apply,trial.call,dir,true)).status,'already_synced');
  assert.equal(trial.state.posts,1);
  await assert.rejects(syncUsingLocalClient(preset('200'),{...options,record_id:'another'},trial.call,dir,true),/already linked/);
  const run = {...options,record_id:'rec2'};
  const next = await syncUsingLocalClient(preset('500'),run,regular.call,dir);
  assert.equal(next.status,'preview_ready');
  assert.equal((await syncUsingLocalClient(preset('500'),{...run,dry_run:false,expected_revision:next.revision},regular.call,dir)).status,'synced');
  assert.equal(regular.state.posts,1);
});

test('companion serialization binds each source to one target and definitive rejections release ownership', async t => {
  const dir = await mkdtemp(join(tmpdir(),'innodigym-tp-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const a = service(fixture('100')), b = service(fixture('200')), options = {record_id:'one-source',dry_run:true};
  const [pa,pb] = await Promise.all([
    syncUsingLocalClient(preset('100'),options,a.call,dir,true),
    syncUsingLocalClient(preset('200'),options,b.call,dir,true),
  ]);
  const results = await Promise.allSettled([
    syncUsingLocalClient(preset('100'),{...options,dry_run:false,expected_revision:pa.revision},a.call,dir,true),
    syncUsingLocalClient(preset('200'),{...options,dry_run:false,expected_revision:pb.revision},b.call,dir,true),
  ]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(a.state.posts + b.state.posts,1);
  const losing = a.state.posts ? b : a, wid = String(losing.state.doc.id);
  const free = {...options,record_id:'second-source'};
  const preview = await syncUsingLocalClient(preset(wid),free,losing.call,dir,true);
  assert.equal(preview.status,'preview_ready');
  losing.state.conflictOnSave=true;
  await assert.rejects(syncUsingLocalClient(preset(wid),{...free,dry_run:false,expected_revision:preview.revision},losing.call,dir,true),/revision was rejected/);
  losing.state.conflictOnSave=false;
  const another = {...options,record_id:'third-source'};
  const retry = await syncUsingLocalClient(preset(wid),another,losing.call,dir,true);
  assert.equal((await syncUsingLocalClient(preset(wid),{...another,dry_run:false,expected_revision:retry.revision},losing.call,dir,true)).status,'synced');
});

test('every write uses fresh readback and discloses other-client timing even without an ETag', async t => {
  for (const etags of [false,true]) {
    const dir = await mkdtemp(join(tmpdir(),'innodigym-tp-'));
    t.after(() => rm(dir,{recursive:true,force:true}));
    const trial = service(fixture(),false,etags), options = {record_id:'r',dry_run:true};
    const preview = await syncUsingLocalClient(preset('200'),options,trial.call,dir,true);
    const result = await syncUsingLocalClient(preset('200'),{...options,dry_run:false,expected_revision:preview.revision},trial.call,dir,true);
    assert.equal(result.status,'synced');
    assert.equal('if_match_sent' in result && result.if_match_sent,etags);
    assert.match(result.concurrency,/Another TrainingPeaks client/);
    assert.equal(trial.state.posts,1);
    const real = service(fixture('300', 'Real workout'));
    assert.equal((await syncUsingLocalClient(preset('300'),{...options,record_id:'other'},real.call,dir)).status,'preview_ready');
  }
});

test('stale dry runs, ordinary workouts or workouts with attachments cannot run as validation', async t => {
  const dir = await mkdtemp(join(tmpdir(),'innodigym-tp-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const trial = service(fixture()), options = {record_id:'r',dry_run:true};
  const preview = await syncUsingLocalClient(preset('200'),options,trial.call,dir,true);
  trial.state.doc.coachNotes='new edits';
  await assert.rejects(syncUsingLocalClient(preset('200'),{...options,dry_run:false,expected_revision:preview.revision},trial.call,dir,true),/Preview again/);
  trial.state.doc.fileId='valuable-file';
  await assert.rejects(syncUsingLocalClient(preset('200'),options,trial.call,dir,true),/dedicated/);
  const real = service(fixture('201','Actual workout'));
  await assert.rejects(syncUsingLocalClient(preset('201'),options,real.call,dir,true),/dedicated/);
  assert.equal(trial.state.posts+real.state.posts,0);
});

test('uncertain posts cannot replay or hide unrelated data loss on readback', async t => {
  for (const alter of [false,true]) {
    const dir = await mkdtemp(join(tmpdir(),'innodigym-tp-'));
    t.after(() => rm(dir,{recursive:true,force:true}));
    const trial = service(fixture()), options = {record_id:'r',dry_run:true};
    const preview = await syncUsingLocalClient(preset('200'),options,trial.call,dir,true);
    trial.state.loseAcknowledgment=true;
    trial.state.alterReadback=alter;
    const apply = {...options,dry_run:false,expected_revision:preview.revision};
    await assert.rejects(syncUsingLocalClient(preset('200'),apply,trial.call,dir,true),/before retry/);
    if (alter) await assert.rejects(syncUsingLocalClient(preset('200'),apply,trial.call,dir,true),/full saved document/);
    else assert.equal((await syncUsingLocalClient(preset('200'),apply,trial.call,dir,true)).status,'already_synced');
    assert.equal(trial.state.writes,1);
  }
});

test('a change in the final GET leaves the workout and source free for the correct mapping', async t => {
  const dir = await mkdtemp(join(tmpdir(),'innodigym-tp-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const api = service(fixture('123','Gym day'));
  const plan = preset('123'), options = {record_id:'first',dry_run:true};
  const preview = await syncUsingLocalClient(plan,options,api.call,dir);
  let reads = 0;
  const racing: Transport = async req => {
    if (!req.document && ++reads === 3) api.state.doc.coachNotes = 'changed by another client';
    return api.call(req);
  };
  await assert.rejects(syncUsingLocalClient(plan,{...options,dry_run:false,expected_revision:preview.revision},racing,dir),/just before save/);
  assert.equal(api.state.posts,0);
  assert.equal((await syncUsingLocalClient(plan,{record_id:'correct',dry_run:true},api.call,dir)).status,'preview_ready');
});

test('an indeterminate unacknowledged save with unchanged readback never submits twice', async t => {
  const dir = await mkdtemp(join(tmpdir(),'innodigym-tp-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const api = service(fixture('123','Gym day'));
  const plan = preset('123'), options = {record_id:'r',dry_run:true};
  let submissions = 0;
  const lost: Transport = async req => {
    if (!req.document) return api.call(req);
    submissions++;
    throw new Error('connection lost');
  };
  const preview = await syncUsingLocalClient(plan,options,lost,dir);
  const apply = {...options,dry_run:false,expected_revision:preview.revision};
  await assert.rejects(syncUsingLocalClient(plan,apply,lost,dir),/did not acknowledge/);
  await assert.rejects(syncUsingLocalClient(plan,apply,lost,dir),/already attempted/);
  await assert.rejects(syncUsingLocalClient(plan,{record_id:'different',dry_run:true},lost,dir),/already linked/);
  assert.equal(submissions,1);
});
