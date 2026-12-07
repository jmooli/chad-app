/**
 * Today — the gym screen.
 *
 * Works out which rotation day is next, pre-fills every set from the last time
 * that exercise came up plus the plan's progression increment, and asks for
 * confirmation rather than data entry. Standing at a rack, the fast path
 * should be: open, glance, tap save.
 */

import { state, loadYears, saveSession, replaceSession, suggestSets, exerciseName, nextRotationDay, todayISO, lastSessionWith, allSessions, targetsStatus } from '../store.js';
import { validateSession } from '../schema.js';
import { esc, toast, setBusy, on, numOrUndef, intOrUndef, confirmAction, pickExercise } from '../ui.js';
import { fmtDate } from '../stats.js';
import { loadWorkoutDraft, saveWorkoutDraft, deleteWorkoutDraft, workoutDraftKey } from '../workout-draft.js';

let draft = null;
let editing = null; // the original record, when editing an existing session
let autoLoaded = false; // editing because Today picked up the day's session itself
let draftId = null;
let scope = null;
let localStatus = 'idle';
let saving = false;
let draftContext = null;
let removeKeyboardListener = null;

function checkScope() {
  const key = workoutDraftKey();
  if (scope === key) return;
  scope = key;
  draft = editing = draftId = null;
  autoLoaded = false;
  draftContext = null;
  localStatus = 'idle';
}

function restoreDraft(id) {
  try {
    const saved = loadWorkoutDraft(id);
    if (!saved) return false;
    ({ draft, editing, autoLoaded } = saved);
    draftId = saved.id;
    draftContext = saved.context;
    localStatus = 'saved';
    return true;
  } catch {
    localStatus = 'error';
    return false;
  }
}

function persistDraft() {
  if (!draft || saving) return;
  try {
    // Only the exercise names/equipment and day labels needed to resume this
    // form offline. Health readings and remote API responses are never cached.
    draftContext = {
      exercises: [...state.exercises.values()].map(({ id, name, equipment }) => ({ id, name, equipment })),
      sources: [...state.sources.keys()],
      days: Object.keys(state.plan?.days || {}),
    };
    saveWorkoutDraft(draftId, { draft, editing, autoLoaded, context: draftContext });
    localStatus = 'saved';
  } catch {
    localStatus = 'error';
  }
}

/** A network failure must not make an already saved draft inaccessible. */
export function renderSavedWorkout(root, ctx) {
  checkScope();
  if (!draft && !restoreDraft()) return false;
  if (!Array.isArray(draftContext?.exercises) || !Array.isArray(draftContext?.sources)
    || !Array.isArray(draftContext?.days)) return false;
  state.exercises = new Map(draftContext.exercises.map((ex) => [ex.id, ex]));
  state.sources = new Map(draftContext.sources.map((id) => [id, { id }]));
  // Keep the registries marked unloaded. Retry always fetches current data.
  state.loaded = false;
  state.plan = { days: Object.fromEntries(draftContext.days.map((day) => [day, { exercises: [] }])) };
  paint(root, { ...ctx, offline: true });
  return true;
}

function updateDraftStatus(root) {
  const el = root.querySelector('#draft-status');
  if (!el) return;
  const status = saving ? 'saving' : localStatus;
  el.dataset.state = status;
  const message = status === 'saving' ? 'Saving to your log…'
    : status === 'error' ? 'Draft not saved on this phone. Keep this app open.'
      : status === 'saved' ? 'Draft saved on this phone' : 'Changes save on this phone';
  if (el.textContent !== message) el.textContent = message;
}

/** Called from the Log view: open an existing session for correction. */
export function loadForEdit(session) {
  checkScope();
  const id = `edit:${JSON.stringify(session)}`;
  if (restoreDraft(id)) return;
  editing = session;
  autoLoaded = false;
  draft = draftFromSession(session);
  draftId = id;
  localStatus = 'idle';
}

export default async function renderToday(root, { navigate, handleError }) {
  checkScope();
  if (!draft) restoreDraft() || restoreDraft(`date:${todayISO()}`);
  const year = new Date().getFullYear();
  await loadYears(year - 1, year);
  if (draft) {
    const draftYear = Number(draft.date.slice(0, 4));
    await loadYears(draftYear, draftYear);
  }

  if (!draft) initDraftForDate(todayISO());
  paint(root, { navigate, handleError });
}

/* --- one manual session per day ----------------------------------------- */

// Absent src means manual. Imported sessions (src: "google-health", …) are
// never folded into the day's manual session — they live as their own records.
const manualSessionsFor = (date) => allSessions().filter((s) => s.date === date && s.src === undefined);
const importedSessionsFor = (date) => allSessions().filter((s) => s.date === date && s.src !== undefined);

/**
 * The day is one running submission: if a manual session is already logged for
 * the date, continue it (saving updates in place); otherwise start a fresh
 * draft from the plan.
 */
function initDraftForDate(date) {
  draftId = `date:${date}`;
  localStatus = 'idle';
  const logged = manualSessionsFor(date);
  if (logged.length) {
    editing = logged[logged.length - 1];
    autoLoaded = true;
    draft = draftFromSession(editing);
  } else {
    editing = null;
    autoLoaded = false;
    // A valid reviewed target decides the day; otherwise the plan rotation does.
    const ts = targetsStatus(date);
    draft = buildDraft(ts.status === 'active' ? ts.next.day : nextRotationDay(), date);
  }
}

/* --- draft construction ------------------------------------------------- */

function planEntriesFor(day) {
  return state.plan?.days?.[day]?.exercises || [];
}

/**
 * How a set is entered: distance and time for cardio, seconds for timed holds,
 * otherwise weight and reps. Cardio comes from the registry; timed holds are
 * inferred from history rather than hardcoded, so a new one needs no code.
 */
function modeFor(exId) {
  if (state.exercises.get(exId)?.equipment === 'cardio') return 'cardio';
  const prev = lastSessionWith(exId);
  const sets = prev?.exercises.find((e) => e.ex === exId)?.sets || [];
  return sets.length > 0 && sets.every((s) => s.secs !== undefined && s.km === undefined) ? 'secs' : 'reps';
}

export const repRange = ([min, max]) => (min === max ? `${min}` : `${min}–${max}`);

function cardFromPlan(entry, day) {
  const s = suggestSets(entry, day);
  const mode = modeFor(entry.ex);
  return {
    ex: entry.ex,
    collapsed: true,
    target: `${entry.sets} × ${repRange(entry.reps)}`,
    increment: entry.increment_kg,
    warmup: entry.warmup,
    note: entry.note,
    basis: s.basis,
    prevDate: s.prevDate,
    prevSets: s.prevSets,
    mode,
    sets: s.sets.map((x) => (mode === 'reps' ? { kg: x.kg, reps: x.reps } : {})),
  };
}

function cardAdHoc(exId) {
  const prev = lastSessionWith(exId);
  const prevSets = prev?.exercises.find((e) => e.ex === exId)?.sets || [];
  const mode = modeFor(exId);

  // Cardio repeats the last bout as a starting point — one line, not three.
  if (mode === 'cardio') {
    const last = prevSets[prevSets.length - 1] || {};
    return {
      ex: exId, target: null, mode,
      basis: prev ? 'repeat last outing' : 'no previous outing',
      prevDate: prev?.date || null, prevSets,
      sets: [{ km: last.km, secs: last.secs }],
    };
  }

  const kg = prevSets.map((s) => s.kg).filter((k) => typeof k === 'number');
  return {
    ex: exId,
    target: null,
    basis: prev ? 'repeat last load' : 'no previous session',
    prevDate: prev?.date || null,
    prevSets,
    mode,
    sets: Array.from({ length: Math.max(1, prevSets.length || 3) }, () =>
      mode === 'secs' ? {} : { kg: kg.length ? Math.max(...kg) : undefined, reps: prevSets[0]?.reps }),
  };
}

/**
 * A reviewed, unexpired target spec for this day beats the plan-derived
 * suggestion — it is the decision made in the last review conversation.
 * Expired or absent targets fall back to the plan and its increment rules;
 * stale target numbers are never rendered as current.
 */
function targetSpecFor(day, date) {
  const ts = targetsStatus(date);
  if (ts.status !== 'active') return null;
  return ts.queue.find((q) => !q.done && q.spec.day === day)?.spec || null;
}

function buildDraft(day, date = todayISO()) {
  const spec = targetSpecFor(day, date);
  return {
    date,
    day: day || 'X',
    duration_min: '',
    notes: '',
    fromTarget: !!spec,
    targetNote: spec?.note,
    cards: spec
      ? spec.exercises.map(cardFromTarget)
      : planEntriesFor(day).map((entry) => cardFromPlan(entry, day)),
  };
}

function cardFromTarget(te) {
  const prev = lastSessionWith(te.ex);
  const prevSets = prev?.exercises.find((e) => e.ex === te.ex)?.sets || [];
  const mode = modeFor(te.ex);
  return {
    ex: te.ex,
    collapsed: true,
    fromTarget: true,
    target: `${te.sets} × ${te.reps}${te.kg !== undefined ? ` @ ${te.kg} kg` : ''}`,
    note: te.note,
    basis: 'reviewed target',
    prevDate: prev?.date || null,
    prevSets,
    mode,
    sets: Array.from({ length: te.sets }, () =>
      mode === 'reps' ? { ...(te.kg !== undefined ? { kg: te.kg } : {}), reps: te.reps } : {}),
  };
}

function draftFromSession(s) {
  return {
    date: s.date,
    day: s.day,
    duration_min: s.duration_min ?? '',
    notes: s.notes ?? '',
    cards: s.exercises.map((e) => ({
      ex: e.ex,
      collapsed: true,
      target: null,
      basis: 'as logged',
      prevDate: null,
      prevSets: [],
      mode: e.sets.some((x) => x.km !== undefined) ? 'cardio'
        : e.sets.every((x) => x.secs !== undefined) ? 'secs' : 'reps',
      sets: e.sets.map((x) => ({ ...x })),
    })),
  };
}

/* --- rendering ---------------------------------------------------------- */

/**
 * The targets banner: never silent about which regime the numbers on screen
 * come from. A reviewed target announces itself; an expired or exhausted
 * targets block announces the fallback to the plan.
 */
function targetsBannerHTML() {
  if (editing) return '';
  const ts = targetsStatus(draft.date);
  const t = ts.targets;
  if (draft.fromTarget && ts.status === 'active') {
    const left = ts.queue.filter((q) => !q.done).length;
    return `<p class="notice notice-target"><strong>Reviewed target</strong> — written ${esc(fmtDate(t.written))}, valid until ${esc(fmtDate(t.valid_until))}.
      ${draft.targetNote ? `${esc(draft.targetNote)} ` : ''}${left > 1 ? `${left - 1} more queued after this one — see <a href="#/plan">the plan</a>.` : 'Last queued session.'}</p>`;
  }
  if (ts.status === 'expired') {
    const d = ts.expiredDays;
    return `<p class="notice"><strong>Targets expired ${d} day${d === 1 ? '' : 's'} ago</strong> (were valid until ${esc(fmtDate(t.valid_until))}) — showing the plan fallback. Review with Claude to set new targets.</p>`;
  }
  if (ts.status === 'completed') {
    return `<p class="notice notice-muted">All reviewed target sessions are done — plan fallback until the next review.</p>`;
  }
  if (ts.status === 'active' && !draft.fromTarget) {
    return `<p class="notice notice-muted">No reviewed target for day ${esc(draft.day)} — this is the plan fallback. Queued targets: ${ts.queue.filter((q) => !q.done).map((q) => esc(q.spec.day)).join(', ')}.</p>`;
  }
  return '';
}

function paint(root, ctx) {
  const letters = state.plan ? Object.keys(state.plan.days) : [];
  if (!letters.includes(draft.day) && draft.day !== 'X') letters.push(draft.day);
  const planned = planEntriesFor(draft.day);
  const imported = importedSessionsFor(draft.date);
  const guidance = ctx.offline ? '' : targetsBannerHTML();
  const active = draft.cards.findIndex((c) => !c.collapsed);

  root.innerHTML = `
    <section class="today">
      <div class="workout-heading">
        <div>
          <p class="workout-eyebrow">${draft.day === 'X' ? 'Off-plan training' : `Training / Day ${esc(draft.day)}`}</p>
          <h1>${editing && !autoLoaded ? 'Edit session' : draft.date === todayISO() ? 'Today' : 'Your workout'}</h1>
          <p class="workout-date">${esc(fmtDate(draft.date))}${draft.date !== todayISO() && localStatus === 'saved' ? ' · Saved draft' : ''}</p>
        </div>
        <div class="workout-count">
          <strong>${draft.cards.length}</strong><span>${draft.cards.length === 1 ? 'exercise' : 'exercises'}</span>
        </div>
      </div>

      ${ctx.offline ? '<div class="workout-offline"><span>Offline · keep logging. Reconnect to finish.</span><button class="btn btn-small" id="retry-connection">Retry</button></div>' : ''}
      ${guidance ? `<details class="workout-context"><summary>${/Targets expired/.test(guidance) ? 'Targets expired' : draft.fromTarget ? 'Reviewed targets' : 'Plan guidance'}</summary>${guidance}</details>` : ''}
      ${editing && !autoLoaded ? `<p class="workout-hint">Correcting the session logged on ${esc(fmtDate(editing.date))}.</p>` : ''}
      ${autoLoaded ? `<p class="workout-hint">Continuing the session logged for ${esc(fmtDate(draft.date))}.</p>` : ''}
      ${imported.length ? `<p class="workout-hint">${imported.length} imported ${imported.length === 1 ? 'activity' : 'activities'} (${esc(imported[0].src)}) — <a href="#/log">view in log</a>.</p>` : ''}

      <div class="workout-list-head"><h2>Exercises</h2><span>${active < 0 ? 'Tap to log' : `Exercise ${active + 1} of ${draft.cards.length}`}</span></div>

      <div id="cards">${draft.cards.map(cardHTML).join('')}</div>
      ${!draft.cards.length ? `<div class="workout-empty"><strong>Make it your session.</strong><p>${!planned.length && draft.day !== 'X' ? `The plan has no exercises for day ${esc(draft.day)} yet.` : 'Add an exercise to start logging.'}</p></div>` : ''}

      <div class="add-ex">
        <button type="button" class="btn" id="add-ex" ${ctx.offline ? 'disabled' : ''}>＋ Add exercise</button>
      </div>

      <details class="session-details" ${draft.detailsOpen ? 'open' : ''}>
        <summary>Session details <span>Date, notes &amp; more</span></summary>
        <div class="grid-2 session-meta">
          <div>
            <label for="date">Date</label>
            <input type="date" id="date" value="${esc(draft.date)}" ${ctx.offline ? 'disabled' : ''}>
          </div>
          <div>
            <label for="day">Workout</label>
            <select id="day" aria-label="Rotation day" ${ctx.offline ? 'disabled' : ''}>
              ${letters.map((l) => `<option value="${esc(l)}" ${l === draft.day ? 'selected' : ''}>Day ${esc(l)}</option>`).join('')}
              <option value="X" ${draft.day === 'X' ? 'selected' : ''}>Off-plan</option>
            </select>
          </div>
          <div>
            <label for="duration">Duration (min)</label>
            <input id="duration" inputmode="numeric" value="${esc(draft.duration_min)}" placeholder="Optional">
          </div>
          <div>
            <label for="notes">Notes</label>
            <input id="notes" value="${esc(draft.notes)}" placeholder="How it felt">
          </div>
        </div>
        <button class="link danger" id="reset">${autoLoaded ? 'Discard changes' : editing ? 'Cancel edit' : 'Discard draft'}</button>
      </details>

      <div class="workout-dock no-print">
        <p id="draft-status" class="draft-status" role="status" aria-live="polite"></p>
        <button class="btn btn-primary" id="save" ${draft.cards.length && !ctx.offline ? '' : 'disabled'}>${editing ? 'Save changes' : 'Finish workout'} <span aria-hidden="true">↗</span></button>
      </div>
    </section>`;

  updateDraftStatus(root);
  wire(root, ctx);
}

// A folded card keeps its sets in the DOM (hidden by CSS), so readForm still
// sees every input and nothing typed is lost while the card is a bar.
function cardHTML(card, i) {
  const ex = state.exercises.get(card.ex);
  const bodyweight = ex?.equipment === 'bodyweight';
  const prev = card.prevSets?.length
    ? `Last ${fmtDate(card.prevDate)}: ${card.prevSets.map(setSummary).join(', ')}`
    : 'No previous session logged';

  return `
    <article class="ex-card${card.fromTarget ? ' from-target' : ''}${card.collapsed ? ' collapsed' : ''}" data-card="${i}" aria-label="${esc(exerciseName(card.ex))}">
      <header>
        <h2><button type="button" class="fold" data-act="toggle-card" aria-expanded="${!card.collapsed}">
          <span class="ex-index" aria-hidden="true">${String(i + 1).padStart(2, '0')}</span>
          <span class="ex-title"><span class="fold-name">${esc(exerciseName(card.ex))}</span><span class="fold-summary">${esc(card.collapsed ? foldSummary(card) : `${card.sets.length} ${card.mode === 'cardio' ? 'legs' : 'sets'} · ${card.mode === 'cardio' ? 'Distance & time' : card.mode === 'secs' ? 'Timed sets' : 'Weight & reps'}`)}</span></span>
          <span class="chev" aria-hidden="true">${card.collapsed ? '+' : '−'}</span>
        </button></h2>
      </header>
      <div class="ex-body">
        <div class="set-labels" aria-hidden="true"><span>${card.mode === 'cardio' ? 'Leg' : 'Set'}</span><span>${card.mode === 'cardio' ? 'km' : bodyweight ? '+ kg' : 'kg'}</span><span>${card.mode === 'cardio' ? 'min' : card.mode === 'secs' ? 'sec' : 'reps'}</span><span></span></div>
        <div class="sets">
          ${card.sets.map((s, j) => setHTML(s, j, card.mode, bodyweight)).join('')}
        </div>
        <div class="card-actions">
          <button class="btn btn-small" data-act="add-set">＋ ${card.mode === 'cardio' ? 'Add leg' : 'Add set'}</button>
          <button class="btn btn-small next-exercise" data-act="next-card">${i < draft.cards.length - 1 ? 'Next exercise →' : 'Back to overview ↑'}</button>
        </div>
        <details class="exercise-details" ${card.detailsOpen ? 'open' : ''}>
          <summary>Last time &amp; guidance</summary>
          <p class="meta">
            ${card.target ? `<span class="target">${esc(card.target)}</span>` : ''}
            <span class="basis">${esc(card.basis)}</span>
            ${card.increment ? `<span class="inc">+${esc(card.increment)} kg steps</span>` : ''}
          </p>
          <p class="prev">${esc(prev)}</p>
          ${card.note ? `<p class="warmup">${esc(card.note)}</p>` : ''}
          ${card.warmup ? `<p class="warmup">Warm-up: ${esc(card.warmup)}</p>` : ''}
          <div class="exercise-tools">
            ${card.mode === 'cardio' ? '' : `<button class="btn btn-small" data-act="toggle-units">${card.mode === 'secs' ? 'Use reps' : 'Use seconds'}</button>`}
            <button class="link danger" data-act="del-card" aria-label="Remove ${esc(exerciseName(card.ex))}">Remove exercise</button>
          </div>
        </details>
      </div>
    </article>`;
}

const inputValue = (s, key, fallback = s[key]) => esc(s.raw?.[key] ?? fallback ?? '');

function setHTML(s, j, mode, bodyweight) {
  // Cardio is entered in minutes because that is how it is remembered; it is
  // stored in seconds, like every other duration in the format.
  if (mode === 'cardio') {
    return `
      <div class="set" data-set="${j}">
        <span class="set-n">${j + 1}</span>
        <input class="km" inputmode="decimal" placeholder="km" value="${inputValue(s, 'km')}" aria-label="Distance in kilometres, leg ${j + 1}">
        <input class="min" inputmode="decimal" placeholder="min" value="${inputValue(s, 'min', s.secs === undefined ? '' : Math.round((s.secs / 60) * 10) / 10)}" aria-label="Minutes, leg ${j + 1}">
        <button class="icon-btn" data-act="more" aria-expanded="false" aria-label="More options, leg ${j + 1}">⋯</button>
        <div class="set-more" hidden>
          <label>RPE <input class="rpe" inputmode="decimal" value="${inputValue(s, 'rpe')}" placeholder="1–10"></label>
          <button class="btn btn-small btn-danger" data-act="del-set">Remove</button>
        </div>
      </div>`;
  }
  return `
    <div class="set" data-set="${j}">
      <span class="set-n">${j + 1}</span>
      <input class="kg" inputmode="decimal" placeholder="${bodyweight ? '+kg' : 'kg'}" value="${inputValue(s, 'kg')}" aria-label="Weight, set ${j + 1}">
      ${mode === 'secs'
        ? `<input class="secs" inputmode="numeric" placeholder="sec" value="${inputValue(s, 'secs')}" aria-label="Seconds, set ${j + 1}">`
        : `<input class="reps" inputmode="numeric" placeholder="reps" value="${inputValue(s, 'reps')}" aria-label="Reps, set ${j + 1}">`}
      <button class="icon-btn" data-act="more" aria-expanded="false" aria-label="More options, set ${j + 1}">⋯</button>
      <div class="set-more" hidden>
        <label>RPE <input class="rpe" inputmode="decimal" value="${inputValue(s, 'rpe')}" placeholder="1–10"></label>
        <label class="check"><input type="checkbox" class="fail" ${s.to_failure ? 'checked' : ''}> to failure</label>
        <button class="btn btn-small btn-danger" data-act="del-set">Remove set</button>
      </div>
    </div>`;
}

/** What the bar shows while folded: the sets as they stand, or the plan target. */
const foldSummary = (card) => {
  const filled = card.sets.filter((s) => s.reps !== undefined || s.secs !== undefined || s.km !== undefined);
  if (filled.length) {
    const summaries = filled.map(setSummary);
    const count = `${filled.length} ${card.mode === 'cardio' ? (filled.length === 1 ? 'leg' : 'legs') : (filled.length === 1 ? 'set' : 'sets')}`;
    if (new Set(summaries).size === 1) return `${count} · ${summaries[0]}`;
    if (card.mode !== 'cardio') {
      const weights = filled.map((s) => s.kg).filter((kg) => typeof kg === 'number');
      const low = Math.min(...weights), high = Math.max(...weights);
      const load = weights.length ? `${low === high ? low : `${low}–${high}`} kg · ` : '';
      return `${count} · ${load}${filled.map((s) => s.reps ?? s.secs).join('/')} ${card.mode === 'secs' ? 'sec' : 'reps'}`;
    }
    return `${count} · ${summaries.join(' / ')}`;
  }
  if (card.mode === 'secs') return `${card.sets.length} timed ${card.sets.length === 1 ? 'set' : 'sets'}`;
  return card.target || `${card.sets.length} ${card.sets.length === 1 ? 'set' : 'sets'}`;
};

const setSummary = (s) => {
  if (s.km !== undefined) return `${s.km} km${s.secs ? ` in ${Math.round(s.secs / 60)} min` : ''}`;
  const load = typeof s.kg === 'number' ? `${s.kg}kg × ` : '';
  const amount = s.secs !== undefined ? `${s.secs}s` : `${s.reps}`;
  return `${load}${amount}${s.to_failure ? '!' : ''}`;
};

/* --- interaction -------------------------------------------------------- */

function readForm(root) {
  draft.date = root.querySelector('#date').value || draft.date;
  draft.day = root.querySelector('#day').value;
  draft.duration_min = root.querySelector('#duration').value;
  draft.notes = root.querySelector('#notes').value;
  draft.detailsOpen = root.querySelector('.session-details').open;

  root.querySelectorAll('.ex-card').forEach((cardEl) => {
    const card = draft.cards[Number(cardEl.dataset.card)];
    card.detailsOpen = cardEl.querySelector('.exercise-details').open;
    card.sets = [...cardEl.querySelectorAll('.set')].map((setEl, j) => {
      // The wearable's HR summary has no input field — an edit must carry it
      // through untouched rather than silently stripping it from the record.
      const prev = card.sets[j] || {};
      const minutes = numOrUndef(setEl.querySelector('.min')?.value);
      return {
        kg: numOrUndef(setEl.querySelector('.kg')?.value),
        km: numOrUndef(setEl.querySelector('.km')?.value),
        reps: intOrUndef(setEl.querySelector('.reps')?.value),
        secs: minutes !== undefined ? Math.round(minutes * 60) : numOrUndef(setEl.querySelector('.secs')?.value),
        hr_avg: prev.hr_avg,
        hr_max: prev.hr_max,
        rpe: numOrUndef(setEl.querySelector('.rpe')?.value),
        to_failure: setEl.querySelector('.fail')?.checked || undefined,
        raw: Object.fromEntries([...setEl.querySelectorAll('input:not([type="checkbox"])')].map((input) => [input.className, input.value])),
      };
    });
  });
}

function wire(root, ctx) {
  // The keyboard and fixed finish bar both reduce the useful phone viewport.
  // Keep the focused field above them without repainting or stealing focus.
  const keepInputVisible = () => {
    const input = document.activeElement;
    if (!root.contains(input) || !input.matches('.today input, .today select')) return;
    const viewport = window.visualViewport;
    const rect = input.getBoundingClientRect();
    const top = Math.max(document.getElementById('header')?.getBoundingClientRect().bottom || 0, viewport?.offsetTop || 0) + 12;
    const bottom = Math.min(root.querySelector('.workout-dock')?.getBoundingClientRect().top ?? window.innerHeight,
      viewport ? viewport.offsetTop + viewport.height : window.innerHeight) - 12;
    if (rect.top < top || rect.bottom > bottom) input.scrollIntoView({ block: 'center', behavior: 'instant' });
  };
  const afterLayout = () => window.requestAnimationFrame ? window.requestAnimationFrame(keepInputVisible) : keepInputVisible();
  root.querySelector('.today').addEventListener('focusin', afterLayout);
  removeKeyboardListener?.();
  window.visualViewport?.addEventListener('resize', afterLayout);
  removeKeyboardListener = () => window.visualViewport?.removeEventListener('resize', afterLayout);
  root.querySelector('#retry-connection')?.addEventListener('click', () => ctx.retry?.());
  const repaint = (changed = false) => {
    if (changed) draft.dirty = true;
    persistDraft();
    paint(root, ctx);
  };
  const openCard = (index) => {
    draft.cards.forEach((card, i) => { card.collapsed = i !== index; });
    repaint();
    const target = root.querySelector(`[data-card="${Math.max(0, index)}"] .fold`);
    target?.focus({ preventScroll: true });
    target?.closest('.ex-card').scrollIntoView({ block: 'start', behavior: 'instant' });
  };

  // Capture the value now, not only when another button is tapped. Do not
  // repaint on input: that would dismiss the phone keyboard and move its caret.
  root.querySelector('.today').addEventListener('input', (e) => {
    if (saving || e.target.matches('#date, #day')) return;
    readForm(root);
    draft.dirty = true;
    persistDraft();
    updateDraftStatus(root);
  });
  root.querySelector('.today').addEventListener('change', (e) => {
    if (saving || !e.target.matches('input[type="checkbox"]')) return;
    readForm(root);
    draft.dirty = true;
    persistDraft();
    updateDraftStatus(root);
  });

  root.querySelector('#day').addEventListener('change', async (e) => {
    const previous = draft.day;
    const day = e.target.value;
    readForm(root);
    // While continuing or correcting a logged session, relabelling the day
    // must not touch the exercises — only a fresh draft reloads from the plan.
    if (editing) {
      draft.day = day;
      repaint(true);
      return;
    }
    if (draft.dirty && !(await confirmAction(`Switch to day ${day}? The sets you have entered will be replaced.`, { okLabel: 'Switch' }))) {
      draft.day = previous;
      e.target.value = previous;
      return;
    }
    draft = buildDraft(day, draft.date);
    draft.detailsOpen = true;
    repaint();
  });

  root.querySelector('#date').addEventListener('change', async (e) => {
    // In an explicit edit the date field re-dates the session being corrected.
    // Otherwise it selects which day to work on: load that day's session, or
    // start a fresh draft for it.
    if (editing && !autoLoaded) {
      readForm(root);
      repaint(true);
      return;
    }
    const previous = draft.date;
    const date = e.target.value;
    if (!date || date === previous) return;
    // Keep this date's draft in its own slot before opening a different day.
    e.target.value = previous;
    readForm(root);
    persistDraft();
    if (localStatus === 'error') {
      updateDraftStatus(root);
      toast('This draft could not be saved on your phone. Finish or discard it before changing dates.', 'error', 6000);
      return;
    }
    try {
      const y = Number(date.slice(0, 4));
      await loadYears(y, y);
    } catch (err) {
      ctx.handleError(err);
      return;
    }
    if (!restoreDraft(`date:${date}`)) initDraftForDate(date);
    draft.detailsOpen = true;
    repaint();
  });

  root.querySelector('#add-ex').addEventListener('click', async () => {
    const id = await pickExercise(state.exercises.values());
    if (!id) return;
    readForm(root);
    draft.cards.push(cardAdHoc(id));
    draft.dirty = true;
    openCard(draft.cards.length - 1);
  });

  on(root, 'click', '[data-act]', async (e, btn) => {
    if (!root.querySelector('.today') || saving) return;
    const act = btn.dataset.act;
    const cardEl = btn.closest('.ex-card');
    const card = cardEl ? draft.cards[Number(cardEl.dataset.card)] : null;

    if (act === 'more') {
      const more = btn.closest('.set').querySelector('.set-more');
      const open = more.hidden;
      more.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
      return;
    }
    readForm(root);
    if (act === 'add-set') {
      const last = card.sets[card.sets.length - 1] || {};
      card.sets.push(
        card.mode === 'cardio' ? { km: last.km, secs: last.secs }
          : card.mode === 'secs' ? { secs: last.secs }
            : { kg: last.kg, reps: last.reps },
      );
      repaint(true);
    } else if (act === 'del-set') {
      const j = Number(btn.closest('.set').dataset.set);
      card.sets.splice(j, 1);
      if (!card.sets.length) card.sets.push({});
      repaint(true);
    } else if (act === 'toggle-card') {
      openCard(card.collapsed ? Number(cardEl.dataset.card) : -1);
    } else if (act === 'next-card') {
      const next = Number(cardEl.dataset.card) + 1;
      openCard(next < draft.cards.length ? next : -1);
    } else if (act === 'del-card') {
      draft.cards.splice(Number(cardEl.dataset.card), 1);
      repaint(true);
    } else if (act === 'toggle-units') {
      card.mode = card.mode === 'secs' ? 'reps' : 'secs';
      card.sets = card.sets.map(() => ({}));
      repaint(true);
    }
  });

  root.querySelector('#reset').addEventListener('click', async () => {
    const msg = editing ? 'Discard these changes?' : 'Discard this session draft?';
    if (!(await confirmAction(msg, { danger: true, okLabel: 'Discard' }))) return;
    try {
      deleteWorkoutDraft(draftId);
    } catch {
      toast('The saved draft could not be removed. Please try again.', 'error');
      return;
    }
    editing = null;
    autoLoaded = false;
    if (!restoreDraft(`date:${todayISO()}`)) initDraftForDate(todayISO());
    paint(root, ctx);
  });

  root.querySelector('#save').addEventListener('click', async () => {
    if (saving || ctx.offline) return;
    readForm(root);
    persistDraft();
    updateDraftStatus(root);
    const invalid = [...root.querySelectorAll('.set input:not([type="checkbox"]), #duration')]
      .find((input) => input.value.trim() && numOrUndef(input.value) === undefined);
    if (invalid) {
      toast('Please enter a number in each filled field.', 'error');
      return;
    }
    const session = toSession(draft);
    const errors = validateSession(session, { exerciseIds: new Set(state.exercises.keys()), sourceIds: new Set(state.sources.keys()) });
    if (errors.length) {
      toast(errors[0], 'error', 5000);
      return;
    }
    const submittedDraft = draft;
    const submittedId = draftId;
    saving = true;
    root.querySelectorAll('.today input, .today select, .today button').forEach((el) => { el.disabled = true; });
    updateDraftStatus(root);
    setBusy(true);
    try {
      if (editing) {
        await replaceSession(editing, session);
        toast(`Updated — ${fmtDate(session.date)} day ${session.day}.`);
        editing = null;
        autoLoaded = false;
      } else {
        await saveSession(session);
        toast(`Saved — ${fmtDate(session.date)} day ${session.day}.`);
      }
      try {
        deleteWorkoutDraft(submittedId);
      } catch {
        toast('Workout saved to your log, but its local draft could not be removed.', 'warn', 6000);
      }
      if (draft === submittedDraft) draft = null;
      ctx.navigate('log');
    } catch (err) {
      ctx.handleError(err);
    } finally {
      saving = false;
      setBusy(false);
      root.querySelectorAll('.today input, .today select, .today button').forEach((el) => { el.disabled = false; });
      updateDraftStatus(root);
    }
  });
}

/** Empty sets are dropped: a set with neither reps nor seconds never happened. */
function toSession(d) {
  const exercises = d.cards
    .map((card) => ({
      ex: card.ex,
      sets: card.sets
        .filter((s) => s.reps !== undefined || s.secs !== undefined || s.km !== undefined)
        .map((s) => {
          const out = {};
          if (s.kg !== undefined) out.kg = s.kg;
          if (s.km !== undefined) out.km = s.km;
          if (s.reps !== undefined) out.reps = s.reps;
          if (s.secs !== undefined) out.secs = s.secs;
          if (s.hr_avg !== undefined) out.hr_avg = s.hr_avg;
          if (s.hr_max !== undefined) out.hr_max = s.hr_max;
          if (s.rpe !== undefined) out.rpe = s.rpe;
          if (s.to_failure) out.to_failure = true;
          return out;
        }),
    }))
    .filter((e) => e.sets.length);

  const session = { date: d.date, day: d.day, exercises };
  const dur = intOrUndef(d.duration_min);
  if (dur !== undefined) session.duration_min = dur;
  if (d.notes.trim()) session.notes = d.notes.trim();
  // Correcting an imported session keeps its provenance — a hand edit does not
  // turn machine data into manual data. Manual sessions never gain a src.
  if (editing?.src !== undefined) {
    session.src = editing.src;
    if (editing.ext_id !== undefined) session.ext_id = editing.ext_id;
  }
  return session;
}
