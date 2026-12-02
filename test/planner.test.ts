import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveToken } from '../src/auth.js';
import { InnodigymClient, type Row } from '../src/client.js';
import { InnodigymService } from '../src/service.js';
import { PlanDrafts, recurrenceSchema, expandSchedule } from '../src/planner.js';

const recurring = recurrenceSchema.parse({
  name: 'Twice a week', weeks: 4, start_date: '2026-12-07',
  weekly: [{ weekday: 2, workout_ids: [10] }, { weekday: 5, workout_ids: [11] }],
  exceptions: [{ date: '2026-12-18', move_to: '2026-12-19' }],
});

test('expands dates across year boundary, moves sessions, and skips exceptions', () => {
  const { sessions } = expandSchedule(recurring);
  assert.deepEqual(sessions.map(x => x.date), ['2026-12-08','2026-12-11','2026-12-15','2026-12-19','2026-12-22','2026-12-25','2026-12-29','2027-01-01']);
  assert.deepEqual(sessions[3].workout_ids, [11]);
  const skipped = expandSchedule({ ...recurring, exceptions: [{ date: '2026-12-18' }] });
  assert.equal(skipped.sessions.length, 7);
  assert.ok(skipped.sessions.every(x => x.date !== '2026-12-18'));
});

test('rejects invalid dates, date collisions, unmatched or repeated exceptions, and empty schedules', () => {
  assert.equal(recurrenceSchema.safeParse({ ...recurring, start_date: '2026-02-31' }).success, false);
  for (const exceptions of [
    [{ date: '2026-12-08', move_to: '2026-12-11' }], [{ date: '2026-12-08', move_to: '2027-02-01' }],
    [{ date: '2026-12-07' }], [{ date: '2026-12-08' }, { date: '2026-12-08' }],
  ]) assert.throws(() => expandSchedule({ ...recurring, exceptions }), { code: 'INVALID_SCHEDULE' });
  assert.throws(() => expandSchedule({ ...recurring, weeks: 1, weekly: [recurring.weekly[0]], exceptions: [{ date: '2026-12-08' }] }), { code: 'INVALID_SCHEDULE' });
  assert.throws(() => expandSchedule({ ...recurring, weekly: [...recurring.weekly, recurring.weekly[0]] }), { code: 'INVALID_SCHEDULE' });
});

async function harness(t: TestContext) {
  const tmp = await mkdtemp(join(tmpdir(), 'innodigym-drafts-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const root = join(tmp, 'drafts');
  const session = join(tmp, 'session.json');
  const state = { token: 'mock-A', ongoing: [] as Row[], posts: [] as Row[], dropWriteResponse: false, rejectSave: false, missingWorkout: false };
  const fetcher: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/app/getInfo') return Response.json({ code: 200, data: { nickName: 'Anonymous' } });
    if (path === '/api/course/list') return Response.json({ code: 200, data: state.missingWorkout ? [] : [{ id: 10 }] });
    if (path === '/api/course/custom/list') return Response.json({ code: 200, data: [{ id: 11 }] });
    if (path === '/api/plan/list/ongoing') return Response.json({ code: 200, data: state.ongoing });
    if (init?.method === 'POST' && path === '/api/plan/save') {
      const body = JSON.parse(String(init.body));
      state.posts.push(body);
      if (state.rejectSave) return Response.json({ code: 500, success: false, msg: 'plan_already_exist_ongoing', data: null });
      state.ongoing.push({ id: 82, ...body });
      if (state.dropWriteResponse) throw Error('Lost response');
      return Response.json({ code: 200, data: null });
    }
    if (path === '/api/plan/get') return Response.json({ code: 200, data: state.ongoing[0] });
    throw Error('Unexpected endpoint ' + path);
  };
  const fresh = () => new PlanDrafts(new InnodigymService(new InnodigymClient(async () => state.token, fetcher), 'Europe/Zurich',
    () => new Date('2026-12-02T16:00:00Z')), root, session);
  return { state, fresh, root, session };
}

test('drafts persist across processes and stable email sign-ins, and isolate accounts', async t => {
  const h = await harness(t);
  h.state.ongoing = [{ id: 79, name: 'Keep this plan' }];
  await saveToken(h.session, h.state.token, 'one@example.invalid');
  const initial = await h.fresh().create(recurring);
  assert.equal(initial.storage_scope, 'account');
  assert.equal(initial.preview.publish_blocked_by_ongoing_plan, true);
  assert.equal(initial.preview.payload?.startDate, recurring.start_date);
  assert.equal(initial.sessions.length, 8);
  const [dir] = await readdir(h.root);
  const file = join(h.root, dir, initial.draft_id + '.json');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(file, 'utf8'), /one@example|mock-A/);
  h.state.token = 'replacement';
  await saveToken(h.session, h.state.token, 'ONE@EXAMPLE.INVALID');
  assert.equal((await h.fresh().list()).drafts.length, 1);
  const draft = await h.fresh().get(initial.draft_id);
  assert.equal(draft.status, 'draft');
  assert.deepEqual(draft.sessions, initial.sessions);
  const preview = await h.fresh().publish({ draft_id: initial.draft_id, dry_run: true });
  assert.equal(preview.publish_blocked_by_ongoing_plan, true);
  await assert.rejects(h.fresh().publish({ draft_id: initial.draft_id, dry_run: false }), { code: 'ONGOING_PLAN_EXISTS' });
  h.state.token = 'other';
  await saveToken(h.session, h.state.token, 'other@example.invalid');
  assert.equal((await h.fresh().list()).drafts.length, 0);
  await assert.rejects(h.fresh().get(initial.draft_id), { code: 'DRAFT_NOT_FOUND' });
  assert.deepEqual(h.state.posts, []);
});

test('existing and imported sessions without an account identity use separate namespaces', async t => {
  const h = await harness(t);
  const initial = await h.fresh().create(recurring);
  assert.equal(initial.storage_scope, 'login_session');
  assert.equal((await h.fresh().get(initial.draft_id)).draft_id, initial.draft_id);
  h.state.token = 'other';
  assert.equal((await h.fresh().list()).drafts.length, 0);
  await assert.rejects(h.fresh().get(initial.draft_id), { code: 'DRAFT_NOT_FOUND' });
  await assert.rejects(h.fresh().get('../../session.json'));
});

test('publication revalidates catalog, submits once, and returns durable receipt on repeat', async t => {
  const h = await harness(t);
  const { draft_id } = await h.fresh().create(recurring);
  h.state.missingWorkout = true;
  await assert.rejects(h.fresh().publish({ draft_id, dry_run: false }), { code: 'UNKNOWN_WORKOUT' });
  assert.equal(h.state.posts.length, 0);
  h.state.missingWorkout = false;
  const result = await h.fresh().publish({ draft_id, dry_run: false });
  assert.equal(result.saved, true);
  assert.equal(result.verified, true);
  assert.equal(result.plan_id, 82);
  assert.equal(h.state.posts[0].startDate, '2026-12-07');
  assert.deepEqual(h.state.posts[0].planItemMap['2026-12-19'], [{ courseId: 11 }]);
  const repeat = await h.fresh().publish({ draft_id, dry_run: false });
  assert.equal(repeat.already_published, true);
  assert.equal(repeat.plan_id, 82);
  assert.equal((await h.fresh().get(draft_id)).status, 'published');
  assert.equal(h.state.posts.length, 1);
});

test('concurrent publication from separate MCP instances cannot send duplicate writes', async t => {
  const h = await harness(t);
  const { draft_id } = await h.fresh().create(recurring);
  const request = { draft_id, dry_run: false };
  await Promise.allSettled([h.fresh().publish(request), h.fresh().publish(request)]);
  assert.equal(h.state.posts.length, 1);
  assert.equal((await h.fresh().get(draft_id)).status, 'published');
});

test('an indeterminate save is never resubmitted; an explicit vendor rejection leaves the draft editable', async t => {
  const h = await harness(t);
  const { draft_id } = await h.fresh().create(recurring);
  h.state.rejectSave = true;
  await assert.rejects(h.fresh().publish({ draft_id, dry_run: false }), { code: 'UPSTREAM_REJECTED' });
  assert.equal((await h.fresh().get(draft_id)).status, 'draft');
  h.state.rejectSave = false;
  h.state.dropWriteResponse = true;
  await assert.rejects(h.fresh().publish({ draft_id, dry_run: false }), { code: 'NETWORK_ERROR' });
  assert.equal((await h.fresh().get(draft_id)).status, 'publish_pending_or_unknown');
  await assert.rejects(h.fresh().publish({ draft_id, dry_run: false }), { code: 'PUBLISH_OUTCOME_UNKNOWN' });
  assert.equal(h.state.posts.length, 2);
});
