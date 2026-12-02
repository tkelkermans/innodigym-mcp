// Read-only live verification through the actual MCP stdio transport.
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localTime } from '../dist/models.js';

const report = { checkedAt: new Date().toISOString(), writes: 0, checks: [] };
const client = new Client({ name: 'innodigym-live-verification', version: '1.0.0' });
const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined &&
  ['PATH', 'HOME', 'INNODIGYM_TOKEN', 'INNODIGYM_SESSION_FILE', 'INNODIGYM_TIMEZONE', 'INNODIGYM_LANGUAGE'].includes(key)));
const draftDir = await mkdtemp(join(tmpdir(), 'innodigym-verification-'));
env.INNODIGYM_DRAFT_DIR = draftDir;
env.INNODIGYM_IMPORT_DIR = join(draftDir, 'imports');
const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))], env, stderr: 'pipe' });

async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) {
    const code = result.structuredContent?.error || 'TOOL_ERROR';
    report.checks.push({ tool: name, status: 'failed', code });
    throw new Error(`${name}: ${code}`);
  }
  report.checks.push({ tool: name, status: 'passed' });
  console.log(`${name}: passed`);
  return result.structuredContent;
}

try {
  await client.connect(transport);
  const tools = await client.listTools();
  report.toolCount = tools.tools.length;
  report.serverVersion = client.getServerVersion()?.version;
  const status = await call('get_connection_status');
  if (!status.configured) throw new Error('Sign in with npm run login first.');
  await call('get_profile');
  await call('get_statistics');
  await call('list_trainingpeaks_imports');
  await call('list_trainingpeaks_mappings');
  const exercises = await call('search_exercises', { limit: 100 });
  report.exerciseCount = exercises.total;
  if (exercises.exercises.length) await call('get_exercise', { exercise_id: Number(exercises.exercises[0].id) });
  const workouts = await call('list_workouts', { limit: 100 });
  report.workoutCount = workouts.total;
  for (const source of ['official', 'custom']) {
    const row = workouts.workouts.find(item => item.source === source);
    if (row) await call('get_workout', { workout_id: Number(row.id), source });
    else report.checks.push({ tool: `get_workout:${source}`, status: 'skipped', reason: 'No matching workout in the returned page.' });
  }
  const ongoing = await call('list_plans', { status: 'ongoing' });
  const stopped = await call('list_plans', { status: 'stopped' });
  report.ongoingPlanCount = ongoing.plans.length;
  report.stoppedPlanCount = stopped.plans.length;
  const plan = ongoing.plans[0] || stopped.plans[0];
  if (plan) await call('get_plan', { plan_id: Number(plan.id) });
  else report.checks.push({ tool: 'get_plan', status: 'skipped', reason: 'No existing plan.' });
  const timezone = status.timezone;
  const now = new Date();
  const today = localTime(now, timezone).slice(0, 10);
  const history = await call('list_history', { start_date: localTime(new Date(now.valueOf() - 90 * 86400000), timezone).slice(0, 10), end_date: today, limit: 50 });
  report.historyCount = history.records.length;
  if (history.records.length) await call('get_history_record', { record_id: Number(history.records[0].sportRecordId) });
  else report.checks.push({ tool: 'get_history_record', status: 'skipped', reason: 'No recent history.' });
  const exercise = exercises.exercises.find(row => [0, 1, 2].includes(Number(row.sideNum)));
  if (exercise) await call('create_workout', {
    name: 'MCP verification preview (not saved)', dry_run: true,
    exercises: [{ exercise_id: Number(exercise.id), sets: 1, count: 10, load_kg: 0, rest_seconds: 30 }],
  });
  if (workouts.workouts.length) {
    const workout = workouts.workouts[0];
    await call('clone_workout', { workout_id: Number(workout.id), source: workout.source, name: 'MCP clone preview', dry_run: true });
    await call('create_plan', { name: 'MCP preview', weeks: 1, dry_run: true,
      sessions: [{ date: today, workout_ids: [Number(workout.id)] }] });
    const weekday = new Date(today + 'T00:00:00Z').getUTCDay() || 7;
    const draft = await call('create_plan_draft', { name: 'MCP local verification', start_date: today,
      weeks: 2, weekly: [{ weekday, workout_ids: [Number(workout.id)] }] });
    const { drafts } = await call('list_plan_drafts');
    if (!drafts.some(row => row.draft_id === draft.draft_id)) throw Error('Saved draft missing from list.');
    const loaded = await call('get_plan_draft', { draft_id: draft.draft_id });
    if (loaded.sessions.length !== 2) throw Error('Draft did not expand across both weeks.');
    const preview = await call('publish_plan_draft', { draft_id: draft.draft_id, dry_run: true });
    if (!preview.dry_run || Boolean(preview.publish_blocked_by_ongoing_plan) !== Boolean(ongoing.plans.length)) throw Error('Unexpected draft publication status.');
  }
  const movement = exercises.exercises.find(row => [1, 2].includes(Number(row.sideNum)) && Number(row.countType) === 1);
  if (movement) {
    const eccentric = await call('create_workout', {name:'MCP eccentric preview',exercises:[{
      exercise_id:Number(movement.id),sets:1,count:3,mode:'eccentric',eccentric_kg:5,concentric_kg:3,
    }]});
    const step = eccentric.payload.mainStepList[0];
    const params = JSON.parse(step.modeParam);
    if (step.mode !== 1 || params.kgLX1 !== 50 || params.kgLX2 !== 30) throw Error('Unexpected eccentric phase loads.');
    const fixture = { workout_id: 'verification-fixture', date: today, title: 'MCP import preview',
      blocks: [{ type: 'SingleExercise', exercises: [{ exercise: movement.name, sets: [{ prescribed: { Reps: '10', WeightPerSideKg: '5' } }] }] }] };
    const imported = await call('import_trainingpeaks_workout', { workout: fixture, dry_run: true,
      exercise_choices: { '1.1': { exercise_id: Number(movement.id) } } });
    if (!imported.ready || imported.saved || imported.preview.exercises[0].load_kg !== 5) throw Error('Unexpected fixture import result.');
    report.trainingPeaksSource = 'Connector-shaped fixture, matched against live catalog';
    await call('compare_exercise_history', { exercise_id: Number(movement.id),
      start_date: localTime(new Date(now.valueOf() - 90 * 86400000), timezone).slice(0, 10), end_date: today });
  }
} catch (error) {
  report.error = error.message;
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await client.close();
  await rm(draftDir, { recursive: true, force: true });
  const output = new URL('../.local/', import.meta.url);
  await mkdir(output, { recursive: true, mode: 0o700 });
  await writeFile(new URL('live-verification.json', output), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
}
