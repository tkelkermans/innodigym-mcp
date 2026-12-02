import test from 'node:test';
import assert from 'node:assert/strict';
import { InnodigymService } from '../src/service.js';
import { InnodigymClient, type Row } from '../src/client.js';
import { compareExercise, compareSchema } from '../src/progress.js';

function fixture(action:Row, records: Row[], details: Record<string, unknown>, course: Row) {
  const paths: string[] = [];
  const service = new InnodigymService(new InnodigymClient(async () => 'fixture', async url => {
    const req = new URL(String(url)); paths.push(req.pathname);
    let data: unknown;
    switch(req.pathname) {
      case '/api/action/list': data=req.searchParams.has('custom') ? null : [action]; break;
      case '/api/sport/record/list': data=records; break;
      case '/api/sport/record/detail': data=details[req.searchParams.get('recordId')!]; break;
      case '/api/course/detail':
      case '/api/course/custom/detail': data=course; break;
      case '/api/course/custom/list': data=[{id:100}]; break;
      case '/api/plan/get': data={planItemMap:{'2026-12-01':[{courseId:100,custom:1,sportRecordId:3}]}}; break;
      default: throw new Error(req.pathname);
    }
    return Response.json({code:200,data});
  }));
  return {service, paths};
}

const input={exercise_id:601,start_date:'2026-11-01',end_date:'2026-12-02'};
const weighted={id:601,name:'Rope Crunch',countType:1,sideNum:1};

test('exercise comparison aligns ordered sets, preserves missing values and resolves the plan course',async()=>{
  const h=fixture(weighted,[{startTime:'2026-11-28',sportRecordId:2},{startTime:'2026-12-01',sportRecordId:3},{startTime:'2026-12-02',sportRecordId:4}],{
    2:{extData:[{actionId:999,count:100}]}, 4:{extData:null},
    3:{extData:[{actionId:601,sort:2,powerMode:1,count:9,weight:60},{actionId:601,sort:1,powerMode:0,count:0,weight:55}]},
  },{mainStepList:[{actionLibraryId:601,groupNum:3,countType:1,sideNum:1,sideWeight:50,count:10,mode:0}]});
  const result=await compareExercise(h.service,compareSchema.parse({...input,plan_id:8}));
  assert.equal(result.sessions.length,1);
  assert.deepEqual(result.missing_detail_record_ids,[4]);
  const [session]=result.sessions;
  assert.equal(session.reference_status,'current_workout');
  assert.deepEqual(session.reference_workout,{source:'custom',workout_id:100});
  assert.deepEqual(session.sets.map(set=>set.difference),[{reps:-10,seconds:null,load_kg:0.5},{reps:-1,seconds:null,load_kg:null},null]);
  assert.equal(session.sets[2].recorded,null);
  assert.ok(h.paths.includes('/api/course/custom/detail'));
});

test('bodyweight timed sets ignore spurious device weight and identify unavailable prescriptions',async()=>{
  const h=fixture({...weighted,countType:2,sideNum:0},[{sportRecordId:1,startTime:'2026-12-01'}],{1:{extData:[{actionId:601,weight:50,count:35,duration:30}]}},{});
  const result=await compareExercise(h.service,compareSchema.parse(input));
  assert.equal(result.sessions[0].reference_status,'unavailable');
  assert.deepEqual(result.sessions[0].sets[0].recorded,{reps:null,seconds:30,load_kg:null,mode:null});
  assert.equal(result.sessions[0].sets[0].prescribed,null);
});

test('reference comparison finds recent matches, even when other workouts contain different exercises',async()=>{
  const h=fixture(weighted,[{sportRecordId:8,startTime:'2026-12-02'},{sportRecordId:3,startTime:'2026-12-01'}],{
    8:{extData:[{actionId:500}]},3:{extData:[{actionId:601,count:12,weight:null,powerMode:0}]},
  },{mainStepList:[{actionLibraryId:601,groupNum:1,countType:1,sideNum:1,sideWeight:50,count:10,mode:0}]});
  const r=await compareExercise(h.service,compareSchema.parse({...input,sessions:1,reference_workout:{source:'official',workout_id:41}}));
  assert.deepEqual(r.sessions.map(s=>s.record_id),[3]); assert.equal(r.sessions[0].sets[0].difference?.load_kg,null);
  assert.equal(r.sessions[0].sets[0].difference?.reps,2);
});

test('eccentric comparisons show prescribed phase loads and withhold ambiguous machine-recorded resistance', async () => {
  const h = fixture(weighted, [{ sportRecordId: 4, startTime: '2026-12-02' }], {
    4: { extData: [{ actionId: 601, powerMode: 1, count: 3, weight: 999, modeParam: '{"kgLX1":990}' }] },
  }, { mainStepList: [{
    actionLibraryId: 601, groupNum: 1, countType: 1, sideNum: 1, sideWeight: 200, count: 3, mode: 1,
    modeParam: '{"lbLX1":110,"lbLX2":66}',
  }] });
  const result = await compareExercise(h.service, compareSchema.parse({ ...input, reference_workout: { source: 'custom', workout_id: 100 } }));
  const set = result.sessions[0].sets[0];
  assert.deepEqual(set.prescribed, { reps: 3, seconds: null, load_kg: null, mode: 1, eccentric_kg: 5, concentric_kg: 3 });
  assert.deepEqual(set.recorded, { reps: 3, seconds: null, load_kg: null, mode: 1 });
  assert.deepEqual(set.difference, { reps: 0, seconds: null, load_kg: null });
});
