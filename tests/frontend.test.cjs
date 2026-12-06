const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const html = fs.readFileSync('index.html', 'utf8');
const code = fs.readFileSync('app.js', 'utf8');

function setup({ unavailable = false, rpc } = {}) {
  const dom = new JSDOM(html, { url: 'https://practice.example', runScripts: 'outside-only', virtualConsole: new VirtualConsole() });
  const { window } = dom;
  const intervals = new Map(), timeouts = new Map(), alerts = [];
  let clock = 1000, nextId = 1;
  window.setInterval = fn => { const id = nextId++; intervals.set(id, fn); return id; };
  window.clearInterval = id => intervals.delete(id);
  window.setTimeout = fn => { const id = nextId++; timeouts.set(id, fn); return id; };
  window.clearTimeout = id => timeouts.delete(id);
  window.alert = message => alerts.push(message);
  window.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, {
    get: () => () => {}, set: () => true,
  });
  Object.defineProperty(window.performance, 'now', { value: () => clock });
  if (!unavailable) window.supabase = { createClient: () => ({
    auth: { getSession: async () => ({ data: { session: {} } }) },
    rpc: rpc || (async name => ({ data: name === 'practice_stats'
      ? { total_visits: 0, today_visits: 0, average_speed: 0 } : {} })),
  }) };
  vm.runInContext(code, dom.getInternalVMContext());
  const run = text => vm.runInContext(text, dom.getInternalVMContext());
  return {
    window, run, intervals, timeouts, alerts,
    tickCountdown() { for (let i = 0; i < 3; i++) for (const fn of [...intervals.values()]) fn(); },
    advance() { clock += 1000; },
    close() { dom.window.close(); },
  };
}

test('one answer schedules exactly one next round despite repeated clicks and Enter', () => {
  const ctx = setup();
  ctx.run("startGame('10rounds', 'mobile')");
  ctx.run('checkAnswer()');
  assert.equal(ctx.run('wrongAnswers'), 0, 'countdown submissions ignored');
  ctx.tickCountdown(); ctx.advance();
  ctx.window.document.getElementById('input-field-mobile').value = ctx.run('currentNumber');
  ctx.run('checkAnswer(); checkAnswer(); checkAnswer()');
  assert.equal(ctx.run('timeRecords.length'), 1);
  assert.equal(ctx.timeouts.size, 1);
  assert.equal(ctx.window.document.getElementById('submit-button-mobile').disabled, true);
  ctx.close();
});

test('10th wrong answer ends the round and further submissions are ignored', () => {
  const ctx = setup();
  ctx.run("startGame('10rounds', 'mobile')"); ctx.tickCountdown();
  ctx.run('for (let i = 0; i < 11; i++) checkAnswer()');
  assert.equal(ctx.run('wrongAnswers'), 10);
  assert.equal(ctx.run('roundActive'), false);
  assert.equal(ctx.alerts.length, 1);
  ctx.close();
});

test('corrupt or unavailable local storage does not prevent showing results', () => {
  const ctx = setup();
  ctx.window.localStorage.setItem('personalBests', '{broken');
  assert.equal(ctx.run('readPersonalRecords().length'), 0);
  ctx.window.localStorage.setItem('personalBests', '[null,{"speed":"oops"},{"speed":-1}]');
  assert.equal(ctx.run('readPersonalRecords().length'), 0);
  ctx.run('savePersonalRecord({speed:1,date:new Date().toISOString(),type:"pc"})');
  assert.equal(ctx.run('readPersonalRecords().length'), 1);
  Object.defineProperty(ctx.window, 'localStorage', { get() { throw new Error('storage denied'); } });
  ctx.run('timeRecords = Array(10).fill(1); deviceType = "pc"; showResults()');
  assert.equal(ctx.window.document.getElementById('department-screen').classList.contains('hidden'), false);
  assert.ok(ctx.window.document.getElementById('result-speed-text').textContent.includes('저장하지 못했습니다'));
  ctx.close();
});

test('Korea date boundaries and invalid rows are handled safely', () => {
  const ctx = setup();
  assert.equal(ctx.run("koreaDate('2026-11-06T15:00:00Z')"), '2026-11-07');
  assert.equal(ctx.run("koreaDate('2026-11-06T14:59:59Z')"), '2026-11-06');
  assert.equal(ctx.run("validRows([{department:'constructor',avg_speed:1,device_type:'pc',created_at:new Date().toISOString()}]).length"), 0);
  const label = ctx.run("element('span', '', '<img src=x onerror=alert(1)>')");
  assert.equal(label.querySelector('img'), null);
  assert.equal(label.textContent, '<img src=x onerror=alert(1)>');
  assert.equal(code.includes('innerHTML'), false);
  ctx.close();
});

test('online dependency failure leaves local practice usable and shows unavailable stats', async () => {
  const ctx = setup({ unavailable: true });
  ctx.run("startGame('10rounds', 'mobile')"); ctx.tickCountdown();
  assert.equal(ctx.run('roundActive'), true);
  await ctx.run('initStats()');
  assert.equal(ctx.window.document.getElementById('visitor-count').textContent, '—');
  ctx.close();
});

test('request retries keep the submission ID and simultaneous submits are ignored', async () => {
  const requests = [];
  let rejectRequest;
  const ctx = setup({ rpc: async (name, params) => {
    if (name !== 'practice_submit_score') return { data: {} };
    requests.push(params);
    return new Promise(resolve => { rejectRequest = () => resolve({ error: { message: 'network failed' } }); });
  } });
  ctx.run('timeRecords = Array(10).fill(1); deviceType = "pc"; showResults()');
  const select = ctx.window.document.getElementById('department-select');
  select.value = select.options[1].value;
  const button = ctx.window.document.getElementById('submit-score-button');
  const first = button.onclick();
  await new Promise(setImmediate);
  await button.onclick();
  assert.equal(requests.length, 1);
  rejectRequest(); await first;
  const second = button.onclick();
  await new Promise(setImmediate);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].p_submission_id, requests[1].p_submission_id);
  rejectRequest(); await second;
  assert.equal(button.disabled, false);
  ctx.close();
});

test('HTML only loads local scripts and includes a strict script CSP', () => {
  const document = new JSDOM(html).window.document;
  for (const script of document.querySelectorAll('script')) {
    assert.ok(script.getAttribute('src').startsWith('./'));
    assert.equal(script.textContent.trim(), '');
  }
  assert.equal(document.querySelectorAll('[onclick]').length, 0);
  assert.ok(document.querySelector('meta[http-equiv="Content-Security-Policy"]').content.includes("script-src 'self'"));
});

for (const device of ['pc', 'mobile']) {
  test(`${device} completes ten rounds, stores a record, submits once, and renders rankings`, async () => {
    let submitted;
    const department = new JSDOM(html).window.document.querySelector('#department-select option[value]:not([value=""])').value;
    const row = { department, avg_speed: 1, device_type: device, created_at: '2026-11-06T15:30:00Z' };
    const ctx = setup({ rpc: async (name, params) => {
      if (name === 'practice_submit_score') { submitted = params; return { data: null }; }
      if (name === 'practice_rankings') return { data: {
        today_pc: device === 'pc' ? [row] : [], today_mobile: device === 'mobile' ? [row] : [],
        hall_of_fame: [row, { ...row, department: '<img src=x onerror=alert(1)>' }], department_records: [row],
      } };
      return { data: {} };
    } });
    ctx.window.document.querySelector(`[data-mode="10rounds"][data-device="${device}"]`).click();
    for (let round = 0; round < 10; round++) {
      ctx.tickCountdown(); ctx.advance();
      ctx.window.document.getElementById(`input-field-${device}`).value = ctx.run('currentNumber');
      ctx.window.document.getElementById(`submit-button-${device}`).click();
      const [id, advance] = [...ctx.timeouts.entries()][0];
      ctx.timeouts.delete(id); advance();
    }
    assert.equal(ctx.run('timeRecords.length'), 10);
    assert.equal(ctx.run('readPersonalRecords().length'), 1);
    const select = ctx.window.document.getElementById('department-select');
    select.value = department; select.dispatchEvent(new ctx.window.Event('change'));
    await ctx.window.document.getElementById('submit-score-button').onclick();
    assert.equal(submitted.p_department, department);
    assert.equal(submitted.p_device_type, device);
    assert.equal(submitted.p_avg_speed, 1);
    assert.equal(ctx.window.document.getElementById('leaderboard-screen').classList.contains('hidden'), false);
    assert.ok(ctx.window.document.getElementById('hof-list').textContent.includes(department));
    assert.equal(ctx.window.document.getElementById('hof-list').querySelector('img'), null);
    assert.ok(ctx.window.document.getElementById('dept-records-list').textContent.includes('2026.11.07'));
    assert.equal(ctx.run('pendingScore'), null);
    ctx.close();
  });
}
