import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod/v4';
import { InnodigymError, sessionFile } from './auth.js';
import { privateAccount } from './account.js';
import { createPlanSchema, dateSchema, positiveId, type PlanInput } from './models.js';
import { InnodigymService } from './service.js';

export const recurrenceSchema = z.object({
  name: z.string().trim().min(1).max(120),
  start_date: dateSchema.describe('First day of the calendar window, YYYY-MM-DD.'),
  weeks: z.number().int().min(1).max(4),
  weekly: z.array(z.object({
    weekday: z.number().int().min(1).max(7).describe('ISO weekday, Monday=1 and Sunday=7.'),
    workout_ids: z.array(positiveId).min(1).max(10),
  }).strict()).min(1).max(7),
  exceptions: z.array(z.object({
    date: dateSchema.describe('Original scheduled date.'),
    move_to: dateSchema.optional().describe('New date within the same window. Omit to skip the session.'),
  }).strict()).max(28).default([]),
}).strict();

type Schedule = z.infer<typeof recurrenceSchema>;
export const draftIdSchema = z.object({ draft_id: z.uuid() }).strict();
export const publishDraftSchema = draftIdSchema.extend({
  dry_run: z.boolean().default(true).describe('Validate the draft against current account state. False publishes it.'),
});
type PublishRequest = z.infer<typeof publishDraftSchema>;
const dayMs = 86400000;
const isoDate = (timestamp: number) => new Date(timestamp).toISOString().slice(0, 10);
const unexpectedDate = (message: string) => new InnodigymError('INVALID_SCHEDULE', message);

export function expandSchedule(input: Schedule): PlanInput {
  const rules = new Map(input.weekly.map(rule => [rule.weekday, rule.workout_ids]));
  if (rules.size !== input.weekly.length) throw unexpectedDate('Use one rule per weekday, with all workouts in that rule.');
  const overrides = new Map(input.exceptions.map(item => [item.date, item.move_to]));
  if (overrides.size !== input.exceptions.length) throw unexpectedDate('Each scheduled date may have only one exception.');

  const start = Date.parse(input.start_date + 'T00:00:00Z');
  const end = isoDate(start + (input.weeks * 7 - 1) * dayMs);
  const schedule = new Map<string, number[]>();
  for (let i = 0; i < input.weeks * 7; i++) {
    const stamp = start + i * dayMs;
    const ids = rules.get(new Date(stamp).getUTCDay() || 7);
    if (!ids) continue;
    const original = isoDate(stamp);
    const date = overrides.has(original) ? overrides.get(original) : original;
    overrides.delete(original);
    if (!date) continue;
    if (date < input.start_date || date > end) throw unexpectedDate('A moved session must remain inside the plan window.');
    if (schedule.has(date)) throw unexpectedDate('Two sessions fall on ' + date + '. Move one or combine their workouts explicitly.');
    schedule.set(date, ids);
  }
  if (overrides.size) throw unexpectedDate('No scheduled session exists on ' + overrides.keys().next().value + '.');
  if (!schedule.size) throw unexpectedDate('The schedule needs at least one training session.');
  const sessions = [...schedule].sort(([left], [right]) => left.localeCompare(right)).map(([date, workout_ids]) => ({ date, workout_ids }));
  return createPlanSchema.parse({ name: input.name, weeks: input.weeks, sessions });
}

const storedDraft = z.object({ created_at: z.iso.datetime(), schedule: recurrenceSchema });
type StoredDraft = z.infer<typeof storedDraft>;
const receiptSchema = z.object({ saved: z.literal(true), verified: z.boolean(), plan_id: positiveId.nullable() });
type Receipt = z.infer<typeof receiptSchema>;
const errno = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

async function readDraft(dir: string, id: string): Promise<StoredDraft> {
  const file = join(dir, id + '.json');
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || info.size > 100_000) throw new Error('Invalid draft file');
    return storedDraft.parse(JSON.parse(await handle.readFile('utf8')));
  } catch (error) {
    if (errno(error) === 'ENOENT') throw new InnodigymError('DRAFT_NOT_FOUND', 'No draft with this ID exists for the current account.');
    throw new InnodigymError('DRAFT_FILE_ERROR', 'Could not read this local draft.');
  } finally { await handle?.close(); }
}

// The empty marker is reserved atomically immediately before POST, including across MCP processes.
// If a process crashes after submission, leave it indeterminate and avoid a second POST.
async function readReceipt(path: string): Promise<Receipt | 'indeterminate' | undefined> {
  try {
    const data = await readFile(path, 'utf8');
    return data ? receiptSchema.parse(JSON.parse(data)) : 'indeterminate';
  } catch (error) {
    if (errno(error) === 'ENOENT') return undefined;
    return 'indeterminate';
  }
}

async function atomicJson(path: string, value: unknown) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(() => {}); }
}

export class PlanDrafts {
  constructor(private readonly service: InnodigymService,
    private readonly root = process.env.INNODIGYM_DRAFT_DIR || join(dirname(sessionFile()), 'plan-drafts'),
    private readonly credentialFile = sessionFile()) {}

  private async account() {
    return privateAccount(this.service.api, this.root, this.credentialFile);
  }

  async create(input: Schedule) {
    const plan = expandSchedule(input);
    const { dir, api, storage_scope } = await this.account();
    const preview = await this.service.createPlan(plan, { api, startDate: input.start_date });
    const draft_id = randomUUID();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const created_at = new Date().toISOString();
    await atomicJson(join(dir, draft_id + '.json'), { schedule: input, created_at });
    return { draft_id, status: 'draft', storage_scope, created_at, schedule: input, sessions: plan.sessions, preview };
  }

  async get(id: string) {
    const { draft_id } = draftIdSchema.parse({ draft_id: id });
    const { dir, storage_scope } = await this.account();
    const draft = await readDraft(dir, draft_id);
    const receipt = await readReceipt(join(dir, draft_id + '.publish'));
    return { draft_id, storage_scope, status: receipt === 'indeterminate' ? 'publish_pending_or_unknown' : receipt ? 'published' : 'draft',
      receipt, ...draft, sessions: expandSchedule(draft.schedule).sessions };
  }

  async list() {
    const { dir, storage_scope } = await this.account();
    let files: string[];
    try { files = await readdir(dir); }
    catch (error) { if (errno(error) === 'ENOENT') return { storage_scope, drafts: [] }; throw error; }
    const drafts = [];
    for (const file of files) {
      const id = file.replace(/\.json$/, '');
      if (file === id || !z.uuid().safeParse(id).success) continue;
      const draft = await readDraft(dir, id);
      const receipt = await readReceipt(join(dir, id + '.publish'));
      drafts.push({ draft_id: id, created_at: draft.created_at, name: draft.schedule.name, start_date: draft.schedule.start_date,
        weeks: draft.schedule.weeks, status: receipt === 'indeterminate' ? 'publish_pending_or_unknown' : receipt ? 'published' : 'draft' });
    }
    drafts.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return { storage_scope, drafts };
  }

  async publish(input: PublishRequest) {
    const { draft_id, dry_run } = publishDraftSchema.parse(input);
    const { dir, api } = await this.account();
    const { schedule } = await readDraft(dir, draft_id);
    const plan = expandSchedule(schedule);
    const marker = join(dir, draft_id + '.publish');
    const previous = await readReceipt(marker);
    if (previous === 'indeterminate') throw new InnodigymError('PUBLISH_OUTCOME_UNKNOWN', 'Publication is pending or its outcome is unknown. Check list_plans before attempting a new publication.');
    if (previous) return { draft_id, already_published: true, ...previous };

    let reserved = false;
    const beforeSave = async () => {
      try { await writeFile(marker, '', { mode: 0o600, flag: 'wx' }); }
      catch (error) {
        if (errno(error) === 'EEXIST') throw new InnodigymError('PUBLISH_IN_PROGRESS', 'Another request has already submitted this draft. Check its status.');
        throw error;
      }
      reserved = true;
    };
    let result;
    try {
      result = await this.service.createPlan({ ...plan, dry_run }, { api, startDate: schedule.start_date, beforeSave });
    } catch (error) {
      // Explicit rejection did not commit. Preserve an unknown write outcome across restarts.
      if (reserved && error instanceof InnodigymError && ['AUTH_EXPIRED', 'UPSTREAM_REJECTED'].includes(error.code)) {
        await unlink(marker);
      }
      throw error;
    }
    if (result.saved) {
      const id = positiveId.safeParse(Number(result.plan_id));
      const receipt: Receipt = { saved: true, verified: result.verified === true, plan_id: id.success ? id.data : null };
      try { await atomicJson(marker, receipt); }
      catch { return { ...result, draft_id, warning: 'Plan saved. Local publication receipt could not be updated. Check list_plans.' }; }
    }
    return { ...result, draft_id, sessions: plan.sessions };
  }
}
