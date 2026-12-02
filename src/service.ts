import { InnodigymError } from './auth.js';
import { InnodigymClient, isRow, type Row } from './client.js';
import { localTime, modeParameters, planPayload, workoutPayload, type PlanInput, type WorkoutInput } from './models.js';

const sameName = (a: unknown, b: string) => String(a ?? '').trim().toLowerCase() === b.toLowerCase();

export class InnodigymService {
  private writes: Promise<unknown> = Promise.resolve();
  constructor(readonly api: InnodigymClient, readonly timezone = Intl.DateTimeFormat().resolvedOptions().timeZone, private readonly clock = () => new Date()) {
    localTime(this.clock(), timezone); // Validate timezone at startup.
  }

  now(): string { return localTime(this.clock(), this.timezone); }

  serialize<T>(fn: () => Promise<T>): Promise<T> {
    const pending = this.writes.then(fn, fn);
    this.writes = pending.catch(() => {});
    return pending;
  }

  async searchExercises(input: { query?: string; custom?: boolean; offset: number; limit: number }) {
    let rows = await this.api.exercises();
    if (input.query) rows = rows.filter(row => String(row.name ?? '').toLowerCase().includes(input.query!.toLowerCase()));
    if (input.custom !== undefined) rows = rows.filter(row => Boolean(row.custom) === input.custom);
    return {
      total: rows.length, offset: input.offset,
      exercises: rows.slice(input.offset, input.offset + input.limit).map(row => ({
        id: row.id, name: row.name, actionNo: row.actionNo, actionType: row.actionType,
        muscleParts: row.muscleParts, reqParts: row.reqParts, custom: row.custom,
        sideNum: row.sideNum, countType: row.countType, libraryLoadKg: row.sideWeight,
      })),
      load_note: 'Catalog sideWeight is kg. Workout step sideWeight is tenths of kg. create_workout accepts kg and converts once. Cable-total behavior has not been checked on the machine.',
    };
  }

  async getExercise(id: number) {
    const row = (await this.api.exercises()).find(item => Number(item.id) === id);
    if (!row) throw new InnodigymError('NOT_FOUND', `Exercise ${id} was not found.`);
    return { exercise: row };
  }

  async listWorkouts(input: { source: 'all' | 'official' | 'custom'; query?: string; offset: number; limit: number }) {
    const sources = input.source === 'all' ? ['official', 'custom'] as const : [input.source];
    const groups = await Promise.all(sources.map(async source => (await this.api.workouts(source)).map(row => ({ ...row, source }))));
    let rows = groups.flat();
    if (input.query) rows = rows.filter(row => String((row as Row).name ?? '').toLowerCase().includes(input.query!.toLowerCase()));
    return { total: rows.length, offset: input.offset, workouts: rows.slice(input.offset, input.offset + input.limit) };
  }

  async getWorkout(id: number, source: 'official' | 'custom', api = this.api) {
    const workout = await api.request(source === 'custom' ? 'course/custom/detail' : 'course/detail', { query: { id } });
    if (!isRow(workout)) throw new InnodigymError('NOT_FOUND', `Workout ${id} was not found.`);
    return { workout, source, units: { sideWeight: 'Standard resistance in tenths of kg', eccentricMode: 'Mode 1 uses modeParam kgLX1 for return and kgLX2 for pull, in tenths of kg per cable. lbLX1 and lbLX2 are tenths of a pound.', restTime: 'seconds', duration: 'upstream unit not confirmed' } };
  }

  async createWorkout(input: WorkoutInput, options: { api?: InnodigymClient; library?: Row[]; beforeSave?: () => Promise<void> } = {}) {
    return this.serialize(async () => {
      const api = options.api ?? this.api;
      const [library, before] = await Promise.all([options.library ?? api.exercises(), api.workouts('custom')]);
      const payload = workoutPayload(input, library);
      if (before.some(row => sameName(row.name, input.name))) {
        throw new InnodigymError('NAME_EXISTS', 'A custom workout already has this name. Inspect it or choose a different name to avoid duplicates.');
      }
      const notes = [
        'This is a reusable custom workout, not a completed history record.',
        'The X1 Pro workout uses Standard resistance unless a step specifies Eccentric. Eccentric steps store separate return and pull loads per cable.',
        'Duration uses the observed editor default; its upstream unit and displayed total are not verified.',
        'Physical cable loads have not been checked on the machine. Review the saved workout in the app before training.',
      ];
      if (input.dry_run) return { dry_run: true, payload, notes };
      await options.beforeSave?.();
      await api.request('course/custom/save', { method: 'POST', body: payload });
      // Saving returns null. A failed follow-up must never encourage re-creating it.
      try {
        const ids = new Set(before.map(row => String(row.id)));
        const matches = (await api.workouts('custom')).filter(row => !ids.has(String(row.id)) && sameName(row.name, input.name));
        if (matches.length === 1) {
          const detail = await this.getWorkout(Number(matches[0].id), 'custom', api);
          const verified = workoutMatches(payload, detail.workout);
          return { saved: true, verified, workout_id: matches[0].id, workout: detail.workout, notes,
            ...(!verified ? { warning: 'The save succeeded, but read-back differs from the submitted steps. Inspect the app before training; do not retry creation.' } : {}) };
        }
      } catch { /* The write already succeeded. Report its status accurately below. */ }
      return { saved: true, verified: false, workout_id: null, name: input.name, notes,
        warning: 'The save succeeded, but the new workout could not be identified or read back. Use list_workouts before retrying.' };
    });
  }

  async listPlans(status: 'ongoing' | 'stopped') {
    return { status, plans: await this.api.rows(`plan/list/${status}`, { curTime: this.now() }), timezone: this.timezone };
  }

  async getPlan(id: number) {
    const plan = await this.api.request('plan/get', { query: { planId: id, curTime: this.now() } });
    if (!isRow(plan)) throw new InnodigymError('NOT_FOUND', `Plan ${id} was not found.`);
    return { plan, timezone: this.timezone };
  }

  async createPlan(input: PlanInput, options: {
    api?: InnodigymClient;
    startDate?: string;
    beforeSave?: () => Promise<void>;
  } = {}) {
    return this.serialize(async () => {
      const api = options.api ?? this.api;
      const [official, custom, before] = await Promise.all([
        api.workouts('official'), api.workouts('custom'), api.rows('plan/list/ongoing', { curTime: this.now() }),
      ]);
      if (!input.dry_run && before.length) throw new InnodigymError('ONGOING_PLAN_EXISTS', 'An ongoing plan already exists. Manage it in the Innodigym app before publishing another.');
      const known = new Set([...official, ...custom].map(row => Number(row.id)));
      for (const item of input.sessions) for (const id of item.workout_ids) {
        if (!known.has(id)) throw new InnodigymError('UNKNOWN_WORKOUT', `Workout ${id} is not in the current catalog.`);
      }
      const payload = planPayload(input, this.now());
      if (options.startDate) payload.startDate = options.startDate;
      const past = input.sessions.some(item => item.date < this.now().slice(0, 10));
      if (past) throw new InnodigymError('PAST_DATE', 'Use today or future dates when creating a training plan.');
      if (input.dry_run) return { dry_run: true, payload, timezone: this.timezone,
        publish_blocked_by_ongoing_plan: before.length > 0,
        notes: ['preferDays uses Monday=1 through Sunday=7, inferred from app output. Only explicit session dates are scheduled.'] };
      await options.beforeSave?.();
      await api.request('plan/save', { method: 'POST', body: payload });
      try {
        const after = await api.rows('plan/list/ongoing', { curTime: this.now() });
        const ids = new Set(before.map(row => String(row.id)));
        const matches = after.filter(row => !ids.has(String(row.id)) && sameName(row.name, input.name));
        if (matches.length === 1) {
          const detail = await api.request('plan/get', { query: { planId: Number(matches[0].id), curTime: this.now() } });
          const verified = isRow(detail) && planMatches(payload, detail);
          return { saved: true, verified, plan_id: matches[0].id, plan: detail,
            ...(!verified ? { warning: 'Save succeeded, but scheduled workouts differ on read-back. Inspect the app; do not retry creation.' } : {}) };
        }
      } catch { /* Preserve successful write status even if the follow-up fails. */ }
      return { saved: true, verified: false, plan_id: null, name: input.name,
        warning: 'Save succeeded, but the new plan could not be identified or read back. Use list_plans before retrying.' };
    });
  }
}

export function workoutMatches(expected: Row, actual: Row): boolean {
  if (expected.name !== actual.name) return false;
  return ['warmUpStepList', 'mainStepList', 'relaxStepList'].every(key => {
    const a = expected[key]; const b = actual[key];
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((row, i) => {
      const saved = b[i];
      if (!isRow(row) || !isRow(saved)) return false;
      const sameFields = ['actionLibraryId', 'count', 'sideNum', 'countType', 'sideWeight', 'groupNum', 'restTime', 'mode', 'stage']
        .every(field => row[field] == null || saved[field] == null ? row[field] === saved[field] : Number(row[field]) === Number(saved[field]));
      if (!sameFields || Number(row.mode) !== 1) return sameFields;
      const prescribed = modeParameters(row.modeParam);
      const observed = modeParameters(saved.modeParam);
      return ['kgLX1', 'kgLX2', 'lbLX1', 'lbLX2'].every(key =>
        typeof prescribed[key] === 'number' && observed[key] === prescribed[key]);
    });
  });
}

export function planMatches(expected: Row, actual: Row): boolean {
  if (expected.name !== actual.name || !isRow(actual.planItemMap) || !isRow(expected.planItemMap)) return false;
  if (expected.startDate !== undefined && expected.startDate !== actual.startDate) return false;
  if (expected.weeks !== undefined && Number(expected.weeks) !== Number(actual.weeks)) return false;
  const signature = (map: Row) => JSON.stringify(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)).map(([date, rows]) =>
    [date, Array.isArray(rows) ? rows.map(row => isRow(row) ? Number(row.courseId) : null) : null]));
  return signature(expected.planItemMap) === signature(actual.planItemMap);
}
