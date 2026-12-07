/** Local, unfinished workouts. No token, health readings or API cache. */
import { getRepo } from './config.js';

export const workoutDraftKey = () => {
  const { owner, repo, branch } = getRepo();
  return `chad.workouts.v1:${JSON.stringify([owner, repo, branch])}`;
};

function readDocument() {
  const raw = localStorage.getItem(workoutDraftKey());
  if (!raw) return { version: 1, active: null, drafts: {} };
  const data = JSON.parse(raw);
  if (data.version !== 1 || !data.drafts || typeof data.drafts !== 'object' || Array.isArray(data.drafts)) {
    throw new Error('The saved workout draft could not be read.');
  }
  return data;
}

function validDraft(record) {
  const d = record?.draft;
  const context = record?.context;
  const validContext = !context || (Array.isArray(context.exercises)
    && context.exercises.every((ex) => ex && typeof ex.id === 'string' && typeof ex.name === 'string')
    && Array.isArray(context.sources) && context.sources.every((id) => typeof id === 'string')
    && Array.isArray(context.days) && context.days.every((day) => typeof day === 'string'));
  return d && /^\d{4}-\d{2}-\d{2}$/.test(d.date) && typeof d.day === 'string'
    && typeof d.notes === 'string' && Array.isArray(d.cards)
    && d.cards.every((c) => c && typeof c.ex === 'string'
      && ['reps', 'secs', 'cardio'].includes(c.mode) && Array.isArray(c.sets)
      && c.sets.every((s) => s && typeof s === 'object' && !Array.isArray(s))
      && (!c.prevSets || (Array.isArray(c.prevSets) && c.prevSets.every((s) => s && typeof s === 'object'))))
    && validContext
    && (!record.editing || (typeof record.editing.date === 'string' && Array.isArray(record.editing.exercises)));
}

/** Without an id, resume the workout most recently used on this device. */
export function loadWorkoutDraft(id) {
  const data = readDocument();
  const key = id ?? data.active;
  if (!key || !Object.hasOwn(data.drafts, key)) return null;
  const record = data.drafts[key];
  if (!validDraft(record)) throw new Error('The saved workout draft could not be read.');
  return { ...record, id: key };
}

export function saveWorkoutDraft(id, record) {
  const data = readDocument();
  data.drafts[id] = { ...record, savedAt: new Date().toISOString() };
  data.active = id;
  // Synchronous on purpose: mobile browsers can be killed without an unload
  // event. Never leave the last typed rep waiting in a debounce timer.
  localStorage.setItem(workoutDraftKey(), JSON.stringify(data));
}

export function deleteWorkoutDraft(id) {
  const data = readDocument();
  delete data.drafts[id];
  if (data.active === id) data.active = null;
  if (Object.keys(data.drafts).length) localStorage.setItem(workoutDraftKey(), JSON.stringify(data));
  else localStorage.removeItem(workoutDraftKey());
}
