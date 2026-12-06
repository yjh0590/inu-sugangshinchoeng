const SUPABASE_URL = 'https://mivuehknzywemxlchhjx.supabase.co';
const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1pdnVlaGtuenl3ZW14bGNoaGp4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzAyMzE3NzgsImV4cCI6MjA4NTgwNzc3OH0.Xg4GLRLrsWtS_fMU_ER0eYVsxewyur_xpTQmQKapO10';
// The anon key is public. Database functions enforce access and validation.
let supabaseClient = null;
try {
if (window.supabase) supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
} catch (error) { console.error('온라인 연결 초기화 실패:', error); }

const allowedDepartments = new Set(Array.from(document.querySelectorAll('#department-select option'))
.map(option => option.value).filter(Boolean));
let authPromise = null;
let submitting = false;
let pendingScore = null;
let countdownTimer = null, nextRoundTimer = null;
let roundActive = false;

function isValidSpeed(value) {
return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 3600;
}

function readPersonalRecords() {
try {
const records = JSON.parse(localStorage.getItem('personalBests') || '[]');
if (!Array.isArray(records)) return [];
return records.filter(record => record && isValidSpeed(record.speed)
&& ['pc', 'mobile'].includes(record.type) && Number.isFinite(Date.parse(record.date))).slice(-500);
} catch { return []; }
}

function savePersonalRecord(record) {
try {
localStorage.setItem('personalBests', JSON.stringify([...readPersonalRecords(), record].slice(-500)));
return true;
} catch { return false; }
}

function koreaDate(value = new Date()) {
return new Date(new Date(value).getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function element(tag, className, text) {
const node = document.createElement(tag);
node.className = className;
if (text !== undefined) node.textContent = String(text);
return node;
}

function showListMessage(target, text, failed = false) {
target.replaceChildren(element('p', `${failed ? 'text-red-500' : 'text-black opacity-40'} text-xs py-2 font-bold`, text));
}

async function rpc(name, params) {
if (!supabaseClient) throw new Error('ONLINE_UNAVAILABLE');
const { data, error } = await supabaseClient.rpc(name, params);
if (error) throw error;
return data;
}

async function ensureAnonymousSession() {
if (!supabaseClient) throw new Error('ONLINE_UNAVAILABLE');
if (!authPromise) {
authPromise = (async () => {
const { data: existing, error: sessionError } = await supabaseClient.auth.getSession();
if (sessionError) throw sessionError;
if (existing.session) return;
const { error } = await supabaseClient.auth.signInAnonymously();
if (error) throw error;
})().catch(error => { authPromise = null; throw error; });
}
return authPromise;
}

function validRows(rows) {
return Array.isArray(rows) ? rows.filter(row => row && allowedDepartments.has(row.department)
&& isValidSpeed(row.avg_speed) && ['pc', 'mobile'].includes(row.device_type)
&& typeof row.created_at === 'string' && Number.isFinite(Date.parse(row.created_at))) : [];
}

const startScreen = document.getElementById('start-screen');
const practiceScreen = document.getElementById('practice-screen');
const departmentScreen = document.getElementById('department-screen');
const leaderboardScreen = document.getElementById('leaderboard-screen');
const feedbackDisplay = document.getElementById('feedback-display');
const wrongAttemptsDisplay = document.getElementById('wrong-attempts-display');
const roundCounter = document.getElementById('round-counter');

const pcLayout = document.getElementById('pc-practice-layout');
const pcModal = document.getElementById('pc-modal');
const mobileLayout = document.getElementById('mobile-practice-layout');
const mobilePopup = document.getElementById('mobile-popup');
const mobileNumDisplay = document.getElementById('mobile-number-display');

const inputPC = document.getElementById('input-field-pc');
const inputMobile = document.getElementById('input-field-mobile');

let gameMode = null, deviceType = null, currentNumber = '', isFirstRound = true;
let roundLimit = 10, currentRound = 0, wrongAnswers = 0;
let timerStart = 0, timeRecords = [];

async function initStats() {
// Visitor registration failure must not prevent public statistics or practice.
try {
await ensureAnonymousSession();
await rpc('practice_record_visit');
} catch (error) { console.error('방문 집계 실패:', error); }
try {
const stats = await rpc('practice_stats');
document.getElementById('visitor-count').textContent = stats.total_visits;
document.getElementById('today-visitor-count').textContent = stats.today_visits;
document.getElementById('average-speed').textContent = Number(stats.average_speed || 0).toFixed(4);
} catch (error) {
['visitor-count', 'today-visitor-count', 'average-speed'].forEach(id => {
document.getElementById(id).textContent = '—';
});
console.error('통계 초기화 오류:', error);
}
}

function startGame(mode, type) {
if (!['10rounds', 'infinite'].includes(mode) || !['pc', 'mobile'].includes(type)) return;
clearInterval(countdownTimer); clearTimeout(nextRoundTimer);
roundActive = false; pendingScore = null;
gameMode = mode; deviceType = type;
currentRound = 0; timeRecords = []; wrongAnswers = 0; isFirstRound = true;
wrongAttemptsDisplay.textContent = '';
document.getElementById('pc-remain-count').textContent = '10';
document.getElementById('pc-remain-count-en').textContent = '10';
startScreen.classList.add('hidden');
practiceScreen.classList.remove('hidden');

if (type === 'pc') { pcLayout.classList.remove('hidden'); mobileLayout.classList.add('hidden'); }
else { mobileLayout.classList.remove('hidden'); pcLayout.classList.add('hidden'); }
startNewRound();
}

function startNewRound() {
roundActive = false;
setAnswerButtonsDisabled(true);
if (gameMode === '10rounds' && currentRound >= roundLimit) { showResults(); return; }
currentRound++;
roundCounter.textContent = gameMode === '10rounds' ? `${currentRound} / ${roundLimit}` : `라운드 ${currentRound}`;
feedbackDisplay.textContent = '';

const currentInput = (deviceType === 'pc') ? inputPC : inputMobile;
const currentCD = (deviceType === 'pc') ? document.getElementById('countdown-display-pc') : document.getElementById('countdown-display-mobile');

currentInput.value = ''; currentInput.disabled = true;
if (deviceType === 'pc') { pcModal.classList.add('hidden'); }
else { mobilePopup.classList.add('opacity-0', 'pointer-events-none'); }

currentCD.classList.remove('hidden');
let count = isFirstRound ? 3 : 1;
currentCD.textContent = count;

countdownTimer = setInterval(() => {
count--;
if (count <= 0) {
clearInterval(countdownTimer);
currentNumber = String(Math.floor(Math.random() * 9000) + 1000);
currentCD.classList.add('hidden');

if (deviceType === 'pc') { pcModal.classList.remove('hidden'); drawCaptcha(currentNumber); inputPC.disabled = false; inputPC.focus(); }
else { mobileNumDisplay.textContent = currentNumber; mobilePopup.classList.remove('opacity-0', 'pointer-events-none'); inputMobile.disabled = false; inputMobile.focus(); }
timerStart = performance.now(); isFirstRound = false;
roundActive = true; setAnswerButtonsDisabled(false);
} else { currentCD.textContent = count; }
}, 1000);
}

function setAnswerButtonsDisabled(disabled) {
document.getElementById('submit-button-pc').disabled = disabled;
document.getElementById('submit-button-mobile').disabled = disabled;
}

function checkAnswer() {
if (!roundActive) return;
const val = (deviceType === 'pc') ? inputPC.value : inputMobile.value;
const targetInput = (deviceType === 'pc') ? inputPC : inputMobile;

if (val === currentNumber) {
roundActive = false;
setAnswerButtonsDisabled(true);
const diff = Math.max(0.000001, (performance.now() - timerStart) / 1000);
if (!isValidSpeed(diff)) {
alert('연습 시간이 너무 길어 기록을 저장할 수 없습니다. 다시 시작해 주세요.');
location.reload(); return;
}
if (gameMode === '10rounds') timeRecords.push(diff);
feedbackDisplay.textContent = `정답! (${diff.toFixed(4)}초)`;
feedbackDisplay.style.color = '#10B981';
targetInput.disabled = true;
nextRoundTimer = setTimeout(startNewRound, 600);
} else {
wrongAnswers++;
wrongAttemptsDisplay.textContent = `오류: ${wrongAnswers}`;
if (deviceType === 'pc') {
const remain = Math.max(0, 10 - wrongAnswers);
document.getElementById('pc-remain-count').textContent = remain;
document.getElementById('pc-remain-count-en').textContent = remain;
}
feedbackDisplay.textContent = '다시 입력하세요!';
feedbackDisplay.style.color = '#EF4444';
if (wrongAnswers >= 10) {
roundActive = false; setAnswerButtonsDisabled(true);
targetInput.disabled = true;
alert('오류가 10회 누적되어 연습을 종료합니다.');
location.reload(); return;
}
targetInput.value = ''; targetInput.focus();
}
}

function drawCaptcha(text) {
const canvas = document.getElementById('captcha-canvas');
const ctx = canvas.getContext('2d');
const width = canvas.width; const height = canvas.height;
ctx.clearRect(0,0,width,height); ctx.fillStyle='#eee'; ctx.fillRect(0,0,width,height);
ctx.lineWidth = 1.5;
for (let i = 0; i < 40; i++) {
const r = Math.floor(Math.random() * 255); const g = Math.floor(Math.random() * 255); const b = Math.floor(Math.random() * 255);
ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${Math.random() * 0.4 + 0.3})`;
ctx.beginPath(); ctx.moveTo(Math.random() * width, Math.random() * height);
ctx.bezierCurveTo(Math.random() * width, Math.random() * height, Math.random() * width, Math.random() * height, Math.random() * width, Math.random() * height);
ctx.stroke();
}
for (let i = 0; i < 200; i++) {
const r = Math.floor(Math.random() * 200); const g = Math.floor(Math.random() * 200); const b = Math.floor(Math.random() * 200);
ctx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.3)`;
ctx.fillRect(Math.random() * width, Math.random() * height, 2, 2);
}
ctx.font='bold 60px "Noto Sans KR"'; ctx.textBaseline='middle';
const startX = (width - (text.length * 45)) / 2;
for(let i=0; i<text.length; i++) {
ctx.save();
const x = startX + i*45 + (Math.random()-0.5)*10;
const y = height/2 + (Math.random()-0.5)*15;
ctx.translate(x, y); ctx.rotate((Math.random()-0.5)*0.3);
ctx.fillStyle='black'; ctx.fillText(text[i], 0, 0); ctx.restore();
}
}

function showResults() {
roundActive = false;
if (timeRecords.length !== roundLimit || !timeRecords.every(isValidSpeed)) return;
practiceScreen.classList.add('hidden');
const avg = timeRecords.reduce((a,b) => a+b, 0) / timeRecords.length;
document.getElementById('result-speed-text').textContent = `평균 기록: ${avg.toFixed(4)}초`;
pendingScore = { speed: avg, device: deviceType, id: crypto.randomUUID(), department: null };
if (!savePersonalRecord({ speed: avg, date: new Date().toISOString(), type: deviceType })) {
document.getElementById('result-speed-text').append(document.createTextNode(' (이 브라우저에 개인 기록을 저장하지 못했습니다.)'));
}

departmentScreen.classList.remove('hidden');
document.getElementById('submit-score-button').disabled = !allowedDepartments.has(document.getElementById('department-select').value);
}

async function fetchAndShowLeaderboard() {
startScreen.classList.add('hidden');
departmentScreen.classList.add('hidden');
leaderboardScreen.classList.remove('hidden');
setActiveTab('today');

const pb = readPersonalRecords();
if (pb.length > 0) {
const best = Math.min(...pb.map(r => r.speed));
document.getElementById('my-best-value').textContent = `${best.toFixed(4)}s`;
}

const todayPCList = document.getElementById('today-pc-list');
const todayMobileList = document.getElementById('today-mobile-list');
const hofList = document.getElementById('hof-list');
const deptRecordsList = document.getElementById('dept-records-list');

[todayPCList, todayMobileList, hofList, deptRecordsList].forEach(el => showListMessage(el, '불러오는 중...'));

let data;
try { data = await rpc('practice_rankings'); }
catch (error) {
[todayPCList, todayMobileList, hofList, deptRecordsList].forEach(el => showListMessage(el, '기록을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.', true));
console.error('랭킹 조회 실패:', error);
return;
}

const pcTodayUnique = validRows(data.today_pc);
const mobileTodayUnique = validRows(data.today_mobile);
const hofTop10 = validRows(data.hall_of_fame);
const deptGroups = new Map();
validRows(data.department_records).forEach(r => {
if (!deptGroups.has(r.department)) deptGroups.set(r.department, []);
deptGroups.get(r.department).push(r);
});

const renderItems = (list, target) => {
target.replaceChildren();
if (!list.length) {
showListMessage(target, '기록이 없습니다.');
return;
}
list.forEach((r, i) => {
const div = document.createElement('div');
// 컴퓨터공학부 특수 하이라이트 테마 제거 (일반 테마와 동일하게 설정)
div.className = "flex justify-between items-center bg-white/95 py-2 px-3 rounded-lg text-black text-sm font-bold shadow-md transform transition-all";
const label = element('span', 'flex items-center');
label.append(element('span', 'w-6 font-black text-blue-700', i + 1),
element('span', 'truncate max-w-[140px] sm:max-w-none', r.department));
div.append(label, element('span', 'font-digital text-red-600 font-black', `${r.avg_speed.toFixed(4)}s`));
target.appendChild(div);
});
};

const renderDeptRecords = (groups, target) => {
target.replaceChildren();
const sortedDeptNames = Array.from(groups.keys()).sort();
if (!sortedDeptNames.length) {
showListMessage(target, '기록이 없습니다.');
return;
}

sortedDeptNames.forEach(deptName => {
const records = groups.get(deptName).sort((a,b) => a.avg_speed - b.avg_speed).slice(0, 3);
const groupDiv = document.createElement('div');
// 컴퓨터공학부 특수 스타일 제거 (기존 골드 테마로 통일)
groupDiv.className = "p-3 rounded-xl border bg-black/20 border-white/10";
const heading = element('h4', 'text-amber-400 font-black text-sm mb-2 px-1 flex items-center justify-between');
heading.append(element('span', '', `🏢 ${deptName}`));
const recordList = element('div', 'space-y-1');
records.forEach((r, idx) => {
const row = element('div', 'flex justify-between items-center bg-white/10 py-1.5 px-3 rounded-md text-white text-xs font-bold');
const label = element('span', 'flex items-center');
label.append(element('span', 'w-4 opacity-70', idx + 1),
element('span', 'opacity-60 text-[10px] mr-2', r.device_type === 'pc' ? '🖥' : '📱'),
element('span', '', koreaDate(r.created_at).replace(/-/g, '.')));
row.append(label, element('span', 'font-digital text-amber-300 font-bold', `${r.avg_speed.toFixed(4)}s`));
recordList.append(row);
});
groupDiv.append(heading, recordList);
target.appendChild(groupDiv);
});
};

renderItems(pcTodayUnique, todayPCList);
renderItems(mobileTodayUnique, todayMobileList);
renderItems(hofTop10, hofList);
renderDeptRecords(deptGroups, deptRecordsList);
}

function setActiveTab(tab) {
const tabs = {
today: { btn: 'today-ranking-tab', view: 'today-ranking-view' },
hof: { btn: 'hof-tab', view: 'hof-view' },
dept: { btn: 'dept-records-tab', view: 'dept-records-view' }
};
Object.keys(tabs).forEach(k => {
const isMatch = (k === tab);
const btn = document.getElementById(tabs[k].btn);
const view = document.getElementById(tabs[k].view);
if (isMatch) {
btn.className = "flex-1 px-3 pb-2 font-black text-amber-400 border-b-2 border-amber-400 text-sm sm:text-base transition-all";
view.classList.remove('hidden');
} else {
btn.className = "flex-1 px-3 pb-2 font-bold text-slate-400 border-b-2 border-transparent text-sm sm:text-base transition-all";
view.classList.add('hidden');
}
});
}

document.addEventListener('DOMContentLoaded', initStats);
document.querySelectorAll('[data-mode]').forEach(button => {
button.addEventListener('click', () => startGame(button.dataset.mode, button.dataset.device));
});
document.querySelectorAll('[data-home]').forEach(button => {
button.addEventListener('click', () => location.reload());
});
document.getElementById('practice-home-button').onclick = () => location.reload();

const handleEnter = (e) => { if(e.key === 'Enter' && !e.repeat && !e.isComposing) checkAnswer(); };
inputPC.onkeydown = handleEnter; inputMobile.onkeydown = handleEnter;
document.getElementById('submit-button-pc').onclick = checkAnswer;
document.getElementById('submit-button-mobile').onclick = checkAnswer;

document.getElementById('submit-score-button').onclick = async () => {
const dept = document.getElementById('department-select').value;
if (submitting || !pendingScore || !allowedDepartments.has(dept) || !isValidSpeed(pendingScore.speed)) return;
// Once a request has started, retries keep the same payload and idempotency key.
if (pendingScore.department && pendingScore.department !== dept) {
alert('재시도할 때는 처음 제출한 학과를 선택해 주세요.'); return;
}
pendingScore.department = dept;
submitting = true;
const btn = document.getElementById('submit-score-button');
const select = document.getElementById('department-select');
select.disabled = true;
btn.disabled = true; btn.textContent = "등록 중...";
try {
await ensureAnonymousSession();
await rpc('practice_submit_score', {
p_department: dept, p_avg_speed: pendingScore.speed,
p_device_type: pendingScore.device, p_submission_id: pendingScore.id,
});
pendingScore = null;
await fetchAndShowLeaderboard();
} catch (error) {
alert(String(error.message).includes('RATE_LIMITED')
? '제출 횟수가 너무 많습니다. 잠시 후 다시 시도해 주세요.'
: '기록 등록에 실패했습니다. 연결 상태를 확인하고 다시 시도해 주세요.');
console.error('기록 등록 실패:', error);
} finally {
submitting = false; select.disabled = false;
btn.disabled = !pendingScore || !allowedDepartments.has(select.value);
btn.textContent = '기록 제출 및 랭킹 보기';
}
};

document.getElementById('department-select').onchange = (e) => {
document.getElementById('submit-score-button').disabled = submitting || !pendingScore || !allowedDepartments.has(e.target.value);
};

document.getElementById('department-search').oninput = (e) => {
const term = e.target.value.toLowerCase();
const select = document.getElementById('department-select');
const groups = select.querySelectorAll('optgroup');
const options = select.querySelectorAll('option');

options.forEach(opt => {
if (opt.value === "") { opt.style.display = term === "" ? "" : "none"; return; }
const match = opt.textContent.toLowerCase().includes(term);
opt.style.display = match ? "" : "none";
});

groups.forEach(group => {
const childOptions = Array.from(group.querySelectorAll('option'));
const hasVisibleOption = childOptions.some(opt => opt.style.display !== "none");
group.style.display = hasVisibleOption ? "" : "none";
});
};

document.getElementById('view-ranking-button').onclick = fetchAndShowLeaderboard;
document.getElementById('today-ranking-tab').onclick = () => setActiveTab('today');
document.getElementById('hof-tab').onclick = () => setActiveTab('hof');
document.getElementById('dept-records-tab').onclick = () => setActiveTab('dept');

document.getElementById('view-personal-records-button').onclick = () => {
startScreen.classList.add('hidden');
document.getElementById('personal-records-screen').classList.remove('hidden');
const list = document.getElementById('personal-records-list');
const pb = readPersonalRecords();
list.replaceChildren();
if (!pb.length) { showListMessage(list, '기록이 없습니다.'); return; }
pb.sort((a,b) => a.speed - b.speed).forEach(r => {
const row = element('div', 'bg-black/30 py-2 px-3 rounded-lg text-white flex justify-between items-center text-sm mb-1');
const label = element('div', 'flex flex-col');
label.append(element('span', 'text-[10px] text-gray-400', koreaDate(r.date).replace(/-/g, '.')),
element('span', 'font-bold', r.type === 'pc' ? '🖥 PC' : '📱 모바일'));
row.append(label, element('span', 'font-digital text-amber-400 text-lg font-bold', `${r.speed.toFixed(4)}s`));
list.append(row);
});
};
