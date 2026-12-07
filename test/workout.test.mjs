/** Regression tests for the mobile workout and durable, device-local drafts. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { state, todayISO } from '../js/store.js';
import { loadWorkoutDraft, workoutDraftKey } from '../js/workout-draft.js';
import { setRepo } from '../js/config.js';

const dom = new JSDOM('<header id="header"><nav id="nav"></nav></header><main id="view"></main><div id="toasts"></div>', { url: 'https://workout.test/#/today' });
const { window } = dom;
for (const key of ['window', 'document', 'location', 'localStorage', 'sessionStorage']) {
  Object.defineProperty(globalThis, key, { value: key === 'window' ? window : window[key], configurable: true });
}
window.HTMLElement.prototype.scrollIntoView = () => {};
window.scrollTo = () => {};
const root = document.querySelector('#view');
const YEAR = new Date().getFullYear();
const TODAY = todayISO();
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
const click = (selector) => root.querySelector(selector).click();
const fill = (selector, value) => {
  const input = root.querySelector(selector);
  input.value = value;
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
};
let counter = 0;
let view;
let errors;
let writes;
let log;
let navigated;
const ctx = { navigate: (route) => { navigated = route; }, handleError: (e) => errors.push(e) };

async function reopen() {
  // A new module instance simulates the app process being killed. Only browser
  // storage and fetched data survive; none of Today's module state does.
  view = await import(`../js/views/today.js?reload=${counter++}`);
  await view.default(root, ctx);
}

async function setup() {
  localStorage.clear();
  localStorage.setItem('chad.pat', 'test-token');
  errors = [];
  writes = 0;
  navigated = null;
  log = { schema_version: 4, sessions: [] };
  state.loaded = true;
  state.exercises = new Map([
    ['squat', { id: 'squat', name: 'Back squat', equipment: 'barbell' }],
    ['pullup', { id: 'pullup', name: 'Pull-up', equipment: 'bodyweight' }],
    ['run', { id: 'run', name: 'Running', equipment: 'cardio' }],
  ]);
  state.sources = new Map([['manual', { id: 'manual' }], ['google-health', { id: 'google-health' }]]);
  state.types = new Map();
  state.targets = null;
  state.plan = { days: { A: { exercises: [{ ex: 'squat', sets: 3, reps: [8, 8] }, { ex: 'pullup', sets: 2, reps: [5, 8] }] }, B: { exercises: [{ ex: 'squat', sets: 2, reps: [5, 5] }] } } };
  state.logYears = new Map([[YEAR - 1, []], [YEAR, []]]);
  state.metricYears = new Map([[YEAR - 1, []], [YEAR, []]]);
  globalThis.fetch = async (url, opts = {}) => {
    if (opts.method === 'PUT') {
      writes++;
      log = JSON.parse(Buffer.from(JSON.parse(opts.body).content, 'base64').toString('utf8'));
      return Response.json({ content: { sha: 'saved' }, commit: { sha: 'saved' } });
    }
    return Response.json({ sha: 'test', content: Buffer.from(JSON.stringify(log)).toString('base64') });
  };
  await reopen();
}

await test('starts collapsed, opens only one exercise, and advances without losing values', async () => {
  await setup();
  assert.equal(root.querySelectorAll('.ex-card:not(.collapsed)').length, 0);
  click('[data-card="0"] .fold');
  fill('.kg', '47,5');
  fill('.reps', '7');
  click('[data-card="0"] [data-act="next-card"]');
  assert.equal(root.querySelectorAll('.ex-card:not(.collapsed)').length, 1);
  assert.equal(root.querySelector('.ex-card:not(.collapsed)').dataset.card, '1');
  click('[data-card="0"] .fold');
  assert.equal(root.querySelector('.kg').value, '47,5');
  assert.equal(root.querySelector('.reps').value, '7');
  assert.equal(writes, 0, 'opening exercises must not log a completed workout');
});

await test('every keystroke survives a fresh module, including an incomplete decimal and empty reps', async () => {
  await setup();
  click('[data-card="0"] .fold');
  fill('.kg', '42.');
  fill('.reps', '');
  fill('#notes', 'Last set felt strong');
  fill('#duration', '38');
  await reopen();
  assert.equal(root.querySelector('.kg').value, '42.');
  assert.equal(root.querySelector('.reps').value, '');
  assert.equal(root.querySelector('#notes').value, 'Last set felt strong');
  assert.equal(root.querySelector('#duration').value, '38');
  assert.equal(root.querySelector('.ex-card:not(.collapsed)').dataset.card, '0');
  assert.equal(root.querySelector('#draft-status').textContent, 'Draft saved on this phone');
  assert.equal(writes, 0);
});

await test('adding and removing sets survives reopening', async () => {
  await setup();
  click('[data-card="0"] .fold');
  click('[data-act="add-set"]');
  fill('[data-set="3"] .kg', '55');
  fill('[data-set="3"] .reps', '6');
  await reopen();
  assert.equal(root.querySelectorAll('[data-card="0"] .set').length, 4);
  assert.equal(root.querySelector('[data-set="3"] .reps').value, '6');
  click('[data-set="0"] [data-act="del-set"]');
  await reopen();
  assert.equal(root.querySelectorAll('[data-card="0"] .set').length, 3);
  assert.equal(root.querySelector('[data-set="2"] .kg').value, '55');
});

await test('RPE and failure checkboxes are durable', async () => {
  await setup();
  fill('.rpe', '8.5');
  const failure = root.querySelector('.fail');
  failure.checked = true;
  failure.dispatchEvent(new window.Event('change', { bubbles: true }));
  await reopen();
  assert.equal(root.querySelector('.rpe').value, '8.5');
  assert.equal(root.querySelector('.fail').checked, true);
});

await test('switching dates keeps each date’s draft and resumes the last one', async () => {
  await setup();
  fill('.kg', '50');
  const other = `${YEAR}-01-02` === TODAY ? `${YEAR}-01-03` : `${YEAR}-01-02`;
  root.querySelector('#date').value = other;
  root.querySelector('#date').dispatchEvent(new window.Event('change', { bubbles: true }));
  await tick();
  fill('.kg', '35');
  await reopen();
  assert.equal(root.querySelector('#date').value, other);
  assert.equal(root.querySelector('.kg').value, '35');
  root.querySelector('#date').value = TODAY;
  root.querySelector('#date').dispatchEvent(new window.Event('change', { bubbles: true }));
  await tick();
  assert.equal(root.querySelector('.kg').value, '50');
});

await test('explicit edits keep the original session identity across a reload', async () => {
  await setup();
  const original = { date: TODAY, day: 'X', exercises: [{ ex: 'run', sets: [{ km: 5, secs: 1800, hr_avg: 140, hr_max: 160 }] }], src: 'google-health', ext_id: 'sample-activity' };
  log.sessions = [original];
  state.logYears.set(YEAR, [original]);
  view.loadForEdit(original);
  await view.default(root, ctx);
  fill('.km', '5.2');
  await reopen();
  assert.match(root.textContent, /Edit session/);
  click('#save');
  await tick();
  assert.equal(writes, 1);
  assert.equal(log.sessions.length, 1);
  assert.equal(log.sessions[0].exercises[0].sets[0].km, 5.2);
  assert.equal(log.sessions[0].exercises[0].sets[0].hr_avg, 140);
  assert.equal(log.sessions[0].src, 'google-health');
  assert.equal(log.sessions[0].ext_id, 'sample-activity');
  assert.equal(loadWorkoutDraft(), null);
});

await test('editing an older workout does not erase the current workout draft', async () => {
  await setup();
  fill('.kg', '50');
  view.loadForEdit({ date: `${YEAR}-01-01`, day: 'A', exercises: [{ ex: 'squat', sets: [{ kg: 30, reps: 8 }] }] });
  await view.default(root, ctx);
  fill('.kg', '32.5');
  assert.equal(loadWorkoutDraft(`date:${TODAY}`).draft.cards[0].sets[0].kg, 50);
  await reopen();
  assert.match(root.textContent, /Edit session/);
  assert.equal(root.querySelector('.kg').value, '32.5');
});

await test('finishing a historical edit returns to the current unfinished workout', async () => {
  await setup();
  fill('.kg', '50');
  const original = { date: `${YEAR}-01-01`, day: 'A', exercises: [{ ex: 'squat', sets: [{ kg: 30, reps: 8 }] }] };
  log.sessions = [original];
  view.loadForEdit(original);
  await view.default(root, ctx);
  fill('.kg', '32.5');
  click('#save');
  await tick();
  assert.equal(writes, 1);
  await reopen();
  assert.equal(root.querySelector('#date').value, TODAY);
  assert.equal(root.querySelector('.kg').value, '50');
  assert.doesNotMatch(root.textContent, /Edit session/);
});

await test('a failed finish keeps the entire draft, and retry saves once then clears it', async () => {
  await setup();
  fill('.kg', '50');
  const onlineFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError('Network unavailable'); };
  click('#save');
  await tick();
  assert.equal(errors.length, 1);
  assert.ok(loadWorkoutDraft());
  assert.equal(root.querySelector('#save').disabled, false);
  await reopen();
  assert.equal(root.querySelector('.kg').value, '50');
  globalThis.fetch = onlineFetch;
  click('#save');
  click('#save');
  await tick();
  assert.equal(writes, 1);
  assert.equal(navigated, 'log');
  assert.equal(loadWorkoutDraft(), null);
  assert.equal('raw' in log.sessions[0].exercises[0].sets[0], false);
});

await test('discard removes the saved draft and it does not reappear', async () => {
  await setup();
  fill('.kg', '99');
  click('#reset');
  document.querySelector('.modal-back [data-act="ok"]').click();
  await tick();
  assert.equal(loadWorkoutDraft(), null);
  await reopen();
  assert.notEqual(root.querySelector('.kg').value, '99');
});

await test('drafts stay scoped to the configured data repository', async () => {
  await setup();
  fill('.kg', '50');
  setRepo({ owner: 'other', repo: 'other-data', branch: 'main' });
  await reopen();
  assert.notEqual(root.querySelector('.kg').value, '50');
  assert.equal(loadWorkoutDraft(), null);
  setRepo({ owner: 'jmooli', repo: 'chad-data', branch: 'main' });
  await reopen();
  assert.equal(root.querySelector('.kg').value, '50');
});

await test('a storage failure is visible and prevents losing a draft by changing dates', async () => {
  await setup();
  const originalSetItem = window.Storage.prototype.setItem;
  window.Storage.prototype.setItem = () => { throw new Error('Storage full'); };
  try {
    fill('.kg', '50');
    assert.equal(root.querySelector('#draft-status').dataset.state, 'error');
    assert.match(root.querySelector('#draft-status').textContent, /not saved/);
    root.querySelector('#date').value = `${YEAR}-01-02`;
    root.querySelector('#date').dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick();
    assert.equal(root.querySelector('#date').value, TODAY);
    assert.equal(root.querySelector('.kg').value, '50');
  } finally { window.Storage.prototype.setItem = originalSetItem; }
});

await test('invalid stored data does not crash the screen or falsely report success', async () => {
  await setup();
  localStorage.setItem(workoutDraftKey(), '{broken');
  await reopen();
  fill('.kg', '40');
  assert.equal(root.querySelector('#draft-status').dataset.state, 'error');
});

await test('a network failure during startup still opens the saved workout', async () => {
  await setup();
  click('[data-card="0"] .fold');
  fill('.kg', '62.5');
  state.loaded = false;
  state.exercises.clear();
  state.sources.clear();
  globalThis.fetch = async () => { throw new TypeError('Offline'); };
  const app = await import('../js/app.js');
  await app.render();
  assert.match(root.textContent, /Offline · keep logging/);
  assert.equal(root.querySelector('.kg').value, '62.5');
  assert.equal(root.querySelector('#save').disabled, true);
  assert.equal(root.querySelector('#date').disabled, true);
  fill('.reps', '6');
  assert.equal(loadWorkoutDraft().draft.cards[0].sets[0].reps, 6);
  assert.equal(state.loaded, false, 'offline context must not masquerade as loaded remote data');
});

dom.window.close();
