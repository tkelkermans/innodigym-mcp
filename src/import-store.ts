import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod/v4';
import { privateAccount } from './account.js';
import { InnodigymError, sessionFile } from './auth.js';
import type { InnodigymClient, Row } from './client.js';
import { positiveId, workoutPayload, type WorkoutInput } from './models.js';
import { InnodigymService, workoutMatches } from './service.js';

const notes = z.string().max(8000).nullish();
const metrics = z.record(z.string(), z.union([z.string().max(200), z.number(), z.null()]));
const basis = z.enum(['per_side', 'total']);
export const trainingPeaksId = z.union([z.string().min(1).max(160), positiveId]);
export const trainingPeaksSourceSchema = z.object({
  workout_id: trainingPeaksId,
  date: z.string().max(64).nullish(), title: z.string().max(256).nullish(), instructions: notes,
  prescribed_duration_min: z.number().nonnegative().nullish(),
  blocks: z.array(z.object({
    type: z.string().max(60), title: notes, notes,
    exercises: z.array(z.object({
      exercise: z.string().min(1).max(200), notes,
      sets: z.array(z.object({ prescribed: metrics })).min(1).max(100),
    })).min(1).max(100),
  })).min(1).max(100),
});
const setSchema = z.object({
  source_key: z.string().regex(/^\d+\.\d+\.\d+$/), source_name: z.string(),
  exercise_id: positiveId, exercise_name: z.string(), section: z.enum(['warm_up','exercises','stretch']),
  step_number: positiveId, set_number: positiveId, count_type: z.enum(['reps','seconds']),
  side_num: z.union([z.literal(0),z.literal(1),z.literal(2)]),
  count: positiveId, load_kg: z.number().nonnegative(), load_basis: basis.nullable(),
  duration_unit: z.enum(['seconds','minutes']).nullable(), rest_seconds: z.number().int().nonnegative(),
  prescribed: metrics,
});
export type SnapshotSet = z.infer<typeof setSchema>;
const mappingSchema = z.object({ source_name: z.string(), exercise_id: positiveId, load_basis: basis.optional() });
export type RememberedMapping = z.infer<typeof mappingSchema>;
const importFields = z.object({
  trainingpeaks_workout_id: z.string(), name: z.string(), date: z.string().nullable(),
  source: trainingPeaksSourceSchema, sets: z.array(setSchema),
  remembered_mappings: z.array(mappingSchema),
});
type ImportFields = z.infer<typeof importFields>;
const attemptSchema = importFields.extend({
  created_at: z.iso.datetime(), innodigym_workout_id: positiveId.nullable(),
  status: z.enum(['pending_or_unverified', 'verified']),
});
type Attempt = z.infer<typeof attemptSchema>;
export type ImportSnapshot = Omit<Attempt, 'status' | 'innodigym_workout_id'> & { status: 'verified'; innodigym_workout_id: number };
export const mappingKey = (name: string) => name.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');

function verified(attempt: Attempt): attempt is ImportSnapshot {
  return attempt.status === 'verified' && attempt.innodigym_workout_id !== null;
}
const errno = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
const digest = (id: string) => createHash('sha256').update(id).digest('hex');
const maxBytes = 16_000_000;

export class ImportStore {
  constructor(private readonly service: InnodigymService,
    private readonly root = process.env.INNODIGYM_IMPORT_DIR || join(dirname(sessionFile()), 'strength-imports'),
    private readonly credentialFile = sessionFile()) {}
  async open() {
    const { api, dir, storage_scope } = await privateAccount(this.service.api, this.root, this.credentialFile);
    return new AccountImports(api, dir, storage_scope);
  }
}

class AccountImports {
  constructor(readonly api: InnodigymClient, readonly dir: string, readonly storage_scope: 'account' | 'login_session') {}
  private path(id: string) { return join(this.dir, digest(id) + '.import.json'); }

  private async read(path: string): Promise<Attempt | undefined> {
    let handle;
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxBytes) throw Error();
      const value = attemptSchema.parse(JSON.parse(await handle.readFile('utf8')));
      if (this.path(value.trainingpeaks_workout_id) !== path || (value.status === 'verified' && !verified(value))) throw Error();
      return value;
    } catch (error) {
      if (errno(error) === 'ENOENT') return undefined;
      throw new InnodigymError('IMPORT_FILE_ERROR', 'Could not read a private TrainingPeaks import record.');
    } finally { await handle?.close(); }
  }

  private async write(attempt: Attempt, exclusive: boolean) {
    const path = this.path(attempt.trainingpeaks_workout_id);
    const data = JSON.stringify(attempt);
    if (Buffer.byteLength(data) > maxBytes) throw new InnodigymError('IMPORT_TOO_LARGE', 'The import exceeds the local snapshot size limit.');
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, data, { mode: 0o600, flag: 'wx', flush: true });
      if (exclusive) await link(temp, path);
      else await rename(temp, path);
    } finally { await unlink(temp).catch(() => {}); }
  }

  async get(id: string | number): Promise<ImportSnapshot> {
    const value = await this.read(this.path(String(trainingPeaksId.parse(id))));
    if (!value) throw new InnodigymError('IMPORT_NOT_FOUND', 'This TrainingPeaks workout has no local import for this account.');
    if (!verified(value)) throw new InnodigymError('IMPORT_UNVERIFIED', 'This import has no verified Innodigym workout link. Repeat the original import to check the account.');
    return value;
  }

  private async all() {
    let names: string[];
    try { names = await readdir(this.dir); } catch (error) { if (errno(error) === 'ENOENT') return []; throw error; }
    const records: Attempt[] = [];
    for (const name of names.filter(name => /^[a-f0-9]{64}\.import\.json$/.test(name))) {
      const value = await this.read(join(this.dir, name));
      if (value) records.push(value);
    }
    return records.sort((a,b) => b.created_at.localeCompare(a.created_at) || a.trainingpeaks_workout_id.localeCompare(b.trainingpeaks_workout_id));
  }

  async list() {
    return { storage_scope: this.storage_scope, imports: (await this.all()).map(({trainingpeaks_workout_id, innodigym_workout_id, date, name, status}) =>
      ({trainingpeaks_workout_id, innodigym_workout_id, date, name, status})) };
  }

  async listMappings() {
    const latest = new Map<string, RememberedMapping>();
    for (const attempt of await this.all()) {
      if (!verified(attempt)) continue;
      for (const mapping of attempt.remembered_mappings) {
        const key = mappingKey(mapping.source_name);
        if (!latest.has(key)) latest.set(key, mapping);
      }
    }
    return { storage_scope: this.storage_scope, mappings: [...latest.values()] };
  }

  private async finish(attempt: Attempt, id: number) {
    try { await this.write({ ...attempt, status:'verified', innodigym_workout_id:id }, false); }
    catch { throw new InnodigymError('IMPORT_RECEIPT_ERROR', 'Workout saved. Repeat this import to recover its verified link without posting it again.'); }
  }

  async save(service: InnodigymService, fields: ImportFields, draft: WorkoutInput, library: Row[]) {
    const path = this.path(fields.trainingpeaks_workout_id);
    const previous = await this.read(path);
    if (previous) {
      if (previous.name !== fields.name || !isDeepStrictEqual(previous.source, fields.source) || !isDeepStrictEqual(previous.sets, fields.sets)) {
        throw new InnodigymError('IMPORT_CONFLICT', 'This TrainingPeaks workout already has a different import snapshot. Inspect its original prescription before reconciling.');
      }
      if (verified(previous)) return {saved:true, verified:true, workout_id:previous.innodigym_workout_id, already_imported:true};
      // A POST may have committed before the MCP received a reply. Recover by
      // reading back an exact named prescription including its source ID in the description.
      const matches = (await this.api.workouts('custom')).filter(row => row.name === previous.name);
      if (matches.length === 1) {
        const id = positiveId.safeParse(Number(matches[0].id));
        if (id.success) {
          const { workout } = await service.getWorkout(id.data, 'custom', this.api);
          const expected = workoutPayload(draft, library);
          if (workout.description === draft.description && workoutMatches(expected, workout)) {
            await this.finish(previous, id.data);
            return {saved:true, verified:true, workout_id:id.data, recovered:true};
          }
        }
      }
      throw new InnodigymError('IMPORT_UNVERIFIED', 'A save is pending or unverified. An exact matching workout could not be found. Check the app before retrying.');
    }
    const attempt: Attempt = { ...fields, created_at:new Date().toISOString(), status:'pending_or_unverified', innodigym_workout_id:null };
    let reserved = false;
    const beforeSave = async () => {
      try { await this.write(attempt, true); reserved = true; }
      catch (error) {
        if (errno(error) === 'EEXIST') throw new InnodigymError('IMPORT_IN_PROGRESS', 'Another request reserved this import. Repeat it to read the receipt.');
        throw error;
      }
    };
    let result;
    try { result = await service.createWorkout(draft, {api:this.api, library, beforeSave}); }
    catch (error) {
      if (reserved && error instanceof InnodigymError && ['AUTH_EXPIRED','UPSTREAM_REJECTED'].includes(error.code)) await unlink(path);
      throw error;
    }
    const id = positiveId.safeParse(Number(result.workout_id));
    if (result.saved && result.verified && id.success) await this.finish(attempt, id.data);
    return result;
  }
}
