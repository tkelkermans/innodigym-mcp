import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { InnodigymClient, type Row } from '../src/client.js';
import { createServer } from '../src/server.js';
import { InnodigymService } from '../src/service.js';
import type { SnapshotSet } from '../src/import-store.js';
import { reconcileSets, recordAssociation } from '../src/reconcile.js';

const planned = (source_key: string, changes: Partial<SnapshotSet> = {}): SnapshotSet => ({
  source_key, exercise_id: 601, source_name: 'Rope Crunch', exercise_name: 'Rope Crunch', section: 'exercises',
  step_number: 1, set_number: 1, count_type: 'reps', side_num: 2, count: 15,
  load_kg: 5, load_basis: 'per_side', rest_seconds: 15, duration_unit: null, prescribed: { Reps: '15', WeightKg: '5' }, ...changes,
});
const row = (sort: number, count = 15, fields: Row = {}) => ({actionId: 601, sort, count, powerMode: 0, weight: 50, ...fields});

test('partial and unordered repeated sets require an explicit link before attributing a result', () => {
  const snapshot = {sets:[planned('1.1.1'), planned('1.1.2'), planned('1.2.1',{exercise_id:222})]};
  const partial = [row(1,12), row(2,8,{actionId:888})];
  const preview = reconcileSets(snapshot, partial);
  assert.equal(preview.ambiguous_rows.length, 1);
  assert.deepEqual(preview.counts, {matched:0, skipped:1, extra:1, ambiguous_targets:2});
  const resolved = reconcileSets(snapshot, partial, {'1':'1.1.2'});
  assert.deepEqual(resolved.sets.map(r => r.status), ['skipped','matched','skipped']);
  assert.equal(resolved.sets[1].actual?.Reps,12);
  assert.deepEqual(resolved.extra_sets.map(r => r.exercise_id),[888]);
  assert.throws(() => reconcileSets(snapshot,partial,{'2':'1.1.1'}), /same exercise/);
  assert.equal(reconcileSets(snapshot,[row(1), row(1)]).ambiguous_rows.length,2);
  assert.throws(() => reconcileSets(snapshot,[]),/no usable per-set/);
});

test('extra repeated sets can be designated explicitly, independently of array order', () => {
  const snapshot = {sets:[planned('1.1.1'),planned('1.1.2')]};
  const rows = [row(2,12),row(3,8),row(1,15)];
  assert.equal(reconcileSets(snapshot,rows).ambiguous_rows.length,3);
  const linked = reconcileSets(snapshot,rows,{'2':null});
  assert.deepEqual(linked.sets.map(s => s.actual?.Reps), [15,12]);
  assert.deepEqual(linked.extra_sets.map(r => r.count),[8]);
});

test('measured metrics preserve units, missing values and nonstandard modes', () => {
  function measure(target: Partial<SnapshotSet>, data: Row) {
    return reconcileSets({sets:[planned('1.1.1',target)]},[row(1,12,data)]).sets[0];
  }
  assert.deepEqual(measure({load_basis:'total',prescribed:{Reps:'10',WeightKg:'10'}},{}).actual,{Reps:12,WeightKg:10});
  assert.deepEqual(measure({load_basis:'total',prescribed:{WeightPerSideLb:'11'}},{}).actual,{WeightPerSideLb:11.0231});
  assert.deepEqual(measure({prescribed:{Reps:'15',WeightKg:'5',RPE:'7'}},{powerMode:1}).unmeasured_fields,['WeightKg','RPE']);
  assert.deepEqual(measure({},{count:null,weight:null}).actual,{});
  assert.deepEqual(measure({},{count:0,weight:0}).actual,{Reps:0,WeightKg:0});
  assert.equal(measure({},{count:null,weight:50}).evidence_of_performance,false);
  assert.equal(measure({},{count:0,weight:50}).evidence_of_performance,false);
  assert.deepEqual(measure({count_type:'seconds',prescribed:{Duration:'0:30'}},{duration:27}).actual,{Duration:'0:27'});
  assert.deepEqual(measure({count_type:'seconds',prescribed:{Duration:'0.5'},duration_unit:'minutes'},{duration:24}).actual,{Duration:0.4});
  assert.deepEqual(measure({side_num:0},{weight:50}).actual,{Reps:12});
  assert.deepEqual(measure({load_basis:null},{weight:50}).actual,{Reps:12});
});

test('distinct source movements mapped to one machine ID need explicit attribution', () => {
  const targets = {sets:[planned('1.1.1'), planned('2.1.1',{source_name:'Kneeling Cable Crunch'})]};
  const rows = [row(1,10),row(2,12)];
  assert.equal(reconcileSets(targets,rows).counts.ambiguous_targets,2);
  const result = reconcileSets(targets,rows,{'1':'2.1.1'});
  assert.deepEqual(result.sets.map(s => s.actual?.Reps),[12,10]);
});

test('record course and day must match or be explicitly resolved', () => {
  const snapshot = {innodigym_workout_id:121,date:'2026-12-01'};
  const record = {sportRecordId:55,startTime:'2026-12-01 22:15:00'};
  assert.equal(recordAssociation(snapshot,record,55,false).ready,false);
  assert.equal(recordAssociation(snapshot,record,55,true).status,'user_confirmed');
  assert.equal(recordAssociation(snapshot,record,55,false,{planItemMap:{today:[{courseId:121,custom:1,sportRecordId:55}]}}).status,'linked');
  assert.throws(()=>recordAssociation(snapshot,{...record,courseId:9999},55,true),/different course/);
  assert.throws(()=>recordAssociation(snapshot,{...record,courseId:121,custom:0},55,true),/different course/);
  assert.throws(()=>recordAssociation(snapshot,record,99,true),/different ID/);
  assert.equal(recordAssociation({...snapshot,date:'2026-12-04'},{...record,courseId:121},55,false).ready,false);
});

test('MCP imports two sets of 15 at 5 kg, retains targets after routine edit, and verifies 15/12 idempotently', async t => {
  const root = await mkdtemp(join(tmpdir(),'innodigym-v3-'));
  const previous = Object.fromEntries(['INNODIGYM_IMPORT_DIR', 'INNODIGYM_SESSION_FILE', 'INNODIGYM_TP_PYTHON'].map(key => [key, process.env[key]]));
  process.env.INNODIGYM_IMPORT_DIR = root;
  process.env.INNODIGYM_SESSION_FILE = join(root, 'test-session.json');
  delete process.env.INNODIGYM_TP_PYTHON;
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive:true, force:true });
  });
  let course: Row | null = null;
  let saves = 0;
  const api = new InnodigymClient(async ()=>'mock-session',async (url,init) => {
    const u = new URL(String(url));
    const ok = (data: unknown) => Response.json({data,code:200});
    switch (u.pathname) {
      case '/api/app/getInfo': return ok({name:'test'});
      case '/api/action/list': return ok(u.searchParams.has('custom') ? [] : [{id:601,name:'Rope Crunch',countType:1,sideNum:2}]);
      case '/api/course/custom/list': return ok(course ? [course] : []);
      case '/api/course/custom/save': course = {id:121,...JSON.parse(String(init?.body))}; saves++; return ok(null);
      case '/api/course/custom/detail': return ok(course);
      case '/api/sport/record/detail': return ok({sportRecordId:55,courseId:121,startTime:'2026-12-01 18:30:00',extData:[row(2,12),row(1,15)]});
      default: throw Error('Unexpected request');
    }
  });
  const client = new Client({name:'round-trip',version:'1'});
  const server = createServer(new InnodigymService(api));
  const [a,b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a); t.after(async()=>{await client.close();await server.close()});
  const call = async (name: string, args: Row = {}) => {
    const result = await client.callTool({name,arguments:args});
    assert.ok(!result.isError, JSON.stringify(result.structuredContent));
    return result.structuredContent as Record<string, any>;
  };
  const sets = [15,15].map(() => ({prescribed:{Reps:'15',WeightKg:'5'}, executed:{} as Row, complete:false}));
  const detail = {workout_id:'fixture',title:'Core',date:'2026-12-01',blocks:[{type:'SingleExercise',exercises:[{exercise:'Cable Crunch',sets}]}]};
  const imported = await call('import_trainingpeaks_workout',{workout:detail,exercise_choices:{'1.1':{exercise_id:601,load_basis:'per_side'}},dry_run:false});
  assert.equal(imported.verified,true);
  ((course as unknown as Row).mainStepList as Row[])[0].count = 99;
  const get = await call('get_trainingpeaks_import',{trainingpeaks_workout_id:'fixture'});
  assert.deepEqual(get.sets.map((s: SnapshotSet) => s.count),[15,15]);
  assert.equal((await call('list_trainingpeaks_mappings')).mappings[0].exercise_id,601);
  assert.equal((await call('list_trainingpeaks_imports')).imports.length,1);
  const args = {trainingpeaks_workout_id:'fixture',record_id:55,trainingpeaks_detail:detail};
  const pre = await call('sync_trainingpeaks_workout',args);
  assert.equal(pre.status,'manual_entry_required');
  assert.deepEqual(pre.trainingpeaks.entries.map((e: any)=>e.enter),[{Reps:15,WeightKg:5},{Reps:12,WeightKg:5}]);
  for (const [i, n] of [15,12].entries()) {sets[i].executed={Reps:String(n),WeightKg:'5'}; sets[i].complete=true;}
  const post = await call('sync_trainingpeaks_workout',args);
  assert.equal(post.status,'already_synced');
  assert.deepEqual(post,await call('sync_trainingpeaks_workout',args));
  assert.deepEqual(post.actuals_plan.sets.map((s:any)=>s.prescribed.Reps),['15','15']);
  assert.equal(saves,1);
});
