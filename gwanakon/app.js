if ('serviceWorker' in navigator) {
  let swRegistration;

  // 1. 서비스 워커 등록 및 객체 저장
  navigator.serviceWorker.register('./sw.js').then(reg => {
    swRegistration = reg;
  });

  // 2. 백그라운드 -> 포그라운드 복귀 시 즉시 서버의 sw.js 업데이트 체크
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && swRegistration) {
      swRegistration.update();
    }
  });

  // 3. 새 서비스 워커가 제어권을 잡으면(controllerchange) 화면 즉시 새로고침
  let refreshing = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!refreshing) {
      refreshing = true;
      window.location.reload();
    }
  });
}

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import { getDatabase, ref, onValue, set, update, get, remove } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-database.js";
import { getMessaging, getToken, onMessage } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-messaging.js";

const firebaseConfig = {
  apiKey: "AIzaSyDvEGZcUtz8PIyOLg9M_v71dL7aQG1ntwk",
  authDomain: "gwanak-on.firebaseapp.com",
  databaseURL: "https://gwanak-on-default-rtdb.firebaseio.com",
  projectId: "gwanak-on",
  storageBucket: "gwanak-on.firebasestorage.app",
  messagingSenderId: "101226390647",
  appId: "1:101226390647:web:67c72a62b3079c16e4d272"
};

const app = initializeApp(firebaseConfig);
const db = getDatabase(app);
const messaging = getMessaging(app);

// iOS Safari는 Notification API 자체가 없으므로 존재 여부를 먼저 확인
const notifSupported = typeof Notification !== 'undefined';

// Firebase RTDB 키 특수문자 변환 (. # $ [ ] /)
function sanitizeKey(key) {
  return (key || "").replace(/[.#$\[\]\/]/g, "_");
}

// 기기 고유 ID 생성 및 관리
function getOrCreateDeviceId() {
  let deviceId = localStorage.getItem('duty_device_id');
  if (!deviceId) {
    deviceId = 'dev_' + Date.now().toString(36) + '_' + Math.random().toString(36).substr(2, 9);
    localStorage.setItem('duty_device_id', deviceId);
  }
  return deviceId;
}

let dutyData = [];
let currentUsername = localStorage.getItem('duty_app_username') || "";

const now = new Date();
const todayYear = now.getFullYear();
const todayMonth = now.getMonth() + 1;
const todayDay = now.getDate();
const weekDays = ['일', '월', '화', '수', '목', '금', '토'];

// 월별 조회 및 데이터 관리 상태
let currentDbUnsubscribe = null;
let currentRenderId = "";
let lastRawDataJson = "";

let targetYear = todayYear;
let targetMonth = todayMonth;
let selectedDay = todayDay;

// 현재 월 포함 3개월 후보(연도 경계 자동 처리) 생성
function getCandidateMonths() {
  const candidates = [];
  for (let offset = 0; offset < 3; offset++) {
    const d = new Date(todayYear, todayMonth - 1 + offset, 1);
    const year = d.getFullYear();
    const month = d.getMonth() + 1;
    const key = `${year}-${String(month).padStart(2, '0')}`;
    candidates.push({ year, month, key });
  }
  return candidates;
}

let availableMonths = getCandidateMonths().slice(0, 1);
let availableMonthsPromise = null;

async function resolveAvailableMonths(forceRefresh = false) {
  if (forceRefresh) availableMonthsPromise = null;
  if (availableMonthsPromise) return availableMonthsPromise;

  availableMonthsPromise = (async () => {
    const candidates = getCandidateMonths();
    const checks = await Promise.all(
      candidates.map(async (m, idx) => {
        if (idx === 0) return { ...m, exists: true };

        try {
          const primarySnap = await get(ref(db, `gwanak-on/${m.key}`));
          if (primarySnap.exists() && primarySnap.val()) {
            return { ...m, exists: true };
          }
          const defaultSnap = await get(ref(db, `gwanak-on/defaultData/${m.key}`));
          if (defaultSnap.exists() && defaultSnap.val()) {
            return { ...m, exists: true };
          }
        } catch (err) {
          console.error(`월 존재 확인 실패 (${m.key}):`, err);
        }
        return { ...m, exists: false };
      })
    );

    const existing = checks.filter(c => c.exists);
    availableMonths = existing.length > 0 ? existing : [candidates[0]];
    return availableMonths;
  })();

  try {
    return await availableMonthsPromise;
  } finally {
    availableMonthsPromise = null;
  }
}

function getMonthIndex(year, month) {
  return availableMonths.findIndex(m => m.year === year && m.month === month);
}

const track = document.getElementById('track');
const viewport = document.getElementById('viewport');
const navItems = document.querySelectorAll('.nav-item');
const usernameInput = document.getElementById('username-input');
const btnSaveUsername = document.getElementById('btn-save-username');
const notificationToggle = document.getElementById('notification-toggle');
const weekToggle = document.getElementById('notification-week-toggle');

const KEY_DAY = 'duty_notification_enabled';        // 하루 전 (기존 키 유지)
const KEY_WEEK = 'duty_notification_week_enabled';  // 일주일 전
const isOn = (k) => localStorage.getItem(k) === 'true';

const VAPID_KEY = 'BBO1aJYgUU6PyJe6ieQButDDavlvq0Yp1w7adMFaOQl13kKLKVNWNKyUJ1MqcWKGPdSmZyJfT806HTWxFvzSe6A';

function buildTokenRecord(token) {
  return {
    token,
    enabled: true, // 구버전 호환
    dayBefore: isOn(KEY_DAY),
    weekBefore: isOn(KEY_WEEK),
    updatedAt: new Date().toISOString()
  };
}

const calendarBorderToggle = document.getElementById('calendar-border-toggle');
const KEY_CAL_BORDER = 'duty_calendar_border_enabled';
const isBorderOn = () => localStorage.getItem(KEY_CAL_BORDER) !== 'false';   // 기본 켜짐

let rotationColors = null;   // 서버에서 받은 정상 색상 3개, 없으면 null

if (calendarBorderToggle) {
  calendarBorderToggle.checked = isBorderOn();
  calendarBorderToggle.addEventListener('change', () => {
    localStorage.setItem(KEY_CAL_BORDER, String(calendarBorderToggle.checked));
    renderCalendar();
  });
}

if (usernameInput) usernameInput.value = currentUsername;

// 네비게이션 버튼 클릭 이벤트 연결 (0 ~ 3번 탭 일괄 바인딩)
navItems.forEach((item, idx) => {
  item.addEventListener('click', () => goToPage(idx));
});

btnSaveUsername?.addEventListener('click', saveUsername);

// 앱 오픈(Foreground) 중 알림 수신
if (messaging) {
  onMessage(messaging, (payload) => {
    console.log('[Foreground Push Received]:', payload);
    const title = payload.notification?.title || '[당직 안내]';
    const body = payload.notification?.body || '새로운 알림이 도착했습니다.';
    alert(`${title}\n\n${body}`);
  });
}

// 알림 토글 스위치 이벤트
[ [notificationToggle, KEY_DAY], [weekToggle, KEY_WEEK] ].forEach(([toggle, key]) => {
  if (!toggle) return;
  if (!notifSupported) {
    toggle.disabled = true;
    toggle.checked = false;
    return;
  }

  toggle.checked = Notification.permission === 'granted' && isOn(key);

  toggle.addEventListener('change', async () => {
    localStorage.setItem(key, String(toggle.checked));
    const ok = await syncNotification();
    if (!ok && toggle.checked) {   // 실패 시 되돌리기
      toggle.checked = false;
      localStorage.setItem(key, 'false');
    }
  });
});

async function syncNotification() {
  if (!isOn(KEY_DAY) && !isOn(KEY_WEEK)) {
    await disableNotificationPermission();
    return true;
  }
  return await requestNotificationPermission();
}

let currentIndex = 1;
const totalPages = 4; // 총 4개 페이지 (0: 달력, 1: 당직안내, 2: 설정, 3: 기타)

function goToPage(index) {
  if (index < 0 || index >= totalPages) return;
  currentIndex = index;
  const translateVal = -currentIndex * viewport.offsetWidth;
  track.classList.remove('dragging');
  track.style.transform = `translateX(${translateVal}px)`;
  navItems.forEach((item, idx) => item.classList.toggle('active', idx === currentIndex));
}

window.goToPage = goToPage;

window.addEventListener('resize', () => {
  goToPage(currentIndex);
});

// 메인 화면 전체 좌우 스와이프 (페이지 전환)
let startX = 0, startY = 0, currentTranslate = 0, prevTranslate = 0, isDragging = false, isHorizontalSwipe = null;

function getPositionX(e) { return e.type.includes('mouse') ? e.clientX : e.touches[0].clientX; }
function getPositionY(e) { return e.type.includes('mouse') ? e.clientY : e.touches[0].clientY; }

function touchStart(e) {
  isDragging = true;
  isHorizontalSwipe = null;
  startX = getPositionX(e);
  startY = getPositionY(e);
  prevTranslate = -currentIndex * viewport.offsetWidth;
  track.classList.add('dragging');
}

function touchMove(e) {
  if (!isDragging) return;
  const currentX = getPositionX(e);
  const currentY = getPositionY(e);
  const diffX = currentX - startX;
  const diffY = currentY - startY;

  if (isHorizontalSwipe === null) {
    if (Math.abs(diffX) > 8 || Math.abs(diffY) > 8) {
      isHorizontalSwipe = Math.abs(diffX) > Math.abs(diffY);
    }
  }

  if (isHorizontalSwipe === true) {
    if (e.cancelable && e.type.startsWith('touch')) e.preventDefault();
    let moveAmount = diffX;
    if ((currentIndex === 0 && diffX > 0) || (currentIndex === totalPages - 1 && diffX < 0)) {
      moveAmount = diffX * 0.3;
    }
    currentTranslate = prevTranslate + moveAmount;
    track.style.transform = `translateX(${currentTranslate}px)`;
  }
}

function touchEnd() {
  if (!isDragging) return;
  isDragging = false;
  if (isHorizontalSwipe === true) {
    const movedBy = currentTranslate - prevTranslate;
    const threshold = viewport.offsetWidth * 0.2;
    if (movedBy < -threshold && currentIndex < totalPages - 1) currentIndex += 1;
    else if (movedBy > threshold && currentIndex > 0) currentIndex -= 1;
  }
  goToPage(currentIndex);
}

if (viewport) {
  viewport.addEventListener('touchstart', touchStart, { passive: false });
  viewport.addEventListener('touchmove', touchMove, { passive: false });
  viewport.addEventListener('touchend', touchEnd);
  viewport.addEventListener('mousedown', touchStart);
}
window.addEventListener('mousemove', touchMove);
window.addEventListener('mouseup', touchEnd);

// 동일 토큰 복수 노드 정리
async function cleanDuplicateTokens(targetToken, keepSafeKey, keepDeviceId) {
  if (!targetToken) return;
  try {
    const snapshot = await get(ref(db, 'push_tokens'));
    if (!snapshot.exists()) return;

    const updates = {};
    snapshot.forEach((userSnap) => {
      const userKey = userSnap.key;
      const userData = userSnap.val();
      if (!userData || typeof userData !== 'object') return;

      if (userData.token) {
        if (userData.token === targetToken) {
          updates[`push_tokens/${userKey}`] = null;
        }
        return;
      }

      userSnap.forEach((deviceSnap) => {
        const deviceId = deviceSnap.key;
        const deviceData = deviceSnap.val();
        if (deviceData?.token === targetToken) {
          if (userKey === keepSafeKey && deviceId === keepDeviceId) return;
          updates[`push_tokens/${userKey}/${deviceId}`] = null;
        }
      });
    });

    if (Object.keys(updates).length > 0) {
      await update(ref(db), updates);
      console.log("동일 토큰을 가진 이전 노드 삭제 완료:", Object.keys(updates));
    }
  } catch (err) {
    console.error("중복 토큰 정리 중 오류 발생:", err);
  }
}

async function requestNotificationPermission() {
  if (!notifSupported) {
    alert('이 환경에서는 알림을 지원하지 않습니다.\n설치(홈 화면에 추가) 후 이용해 주세요.');
    return false;
  }

  if (!currentUsername) {
    alert('이름을 먼저 설정해주세요.');
    document.getElementById('username-input')?.focus();
    return false;
  }

  try {
    const permission = await Notification.requestPermission();

    if (permission !== 'granted') {
      alert("알림 권한이 거부되었습니다. 브라우저 설정에서 권한을 허용해 주세요.");
      return false;
    }

    if (messaging) {
      const swReg = await navigator.serviceWorker.ready;
      const currentToken = await getToken(messaging, {
        vapidKey: VAPID_KEY,
        serviceWorkerRegistration: swReg
      });

      if (currentToken) {
        const safeKey = sanitizeKey(currentUsername);
        const deviceId = getOrCreateDeviceId();

        await set(ref(db, `push_tokens/${safeKey}/${deviceId}`), buildTokenRecord(currentToken));
        await cleanDuplicateTokens(currentToken, safeKey, deviceId);
        console.log(`[성공] FCM 토큰 등록 및 DB 저장 완료: ${safeKey}`);
      }
    }
    return true;
  } catch (err) {
    console.error("FCM 토큰 획득/저장 실패:", err);
    return false;
  }
}

async function disableNotificationPermission() {
  const deviceId = getOrCreateDeviceId();
  let currentToken = null;

  try {
    if (notifSupported && messaging) {
      const swReg = await navigator.serviceWorker.ready;
      currentToken = await getToken(messaging, {
        vapidKey: VAPID_KEY,
        serviceWorkerRegistration: swReg
      });
    }
  } catch (e) {}

  try {
    const updates = {};

    if (currentUsername) {
      const safeKey = sanitizeKey(currentUsername);
      updates[`push_tokens/${safeKey}/${deviceId}`] = null;
    }

    if (currentToken) {
      const snapshot = await get(ref(db, 'push_tokens'));
      if (snapshot.exists()) {
        snapshot.forEach((userSnap) => {
          const userKey = userSnap.key;
          const userData = userSnap.val();
          if (!userData) return;

          if (userData.token === currentToken) {
            updates[`push_tokens/${userKey}`] = null;
            return;
          }

          if (typeof userData === 'object' && !userData.token) {
            userSnap.forEach((deviceSnap) => {
              if (deviceSnap.val()?.token === currentToken) {
                updates[`push_tokens/${userKey}/${deviceSnap.key}`] = null;
              }
            });
          }
        });
      }
    }

    if (Object.keys(updates).length > 0) {
      await update(ref(db), updates);
      console.log("알림 비활성화: 현재 기기 토큰 데이터 삭제 완료");
    }
  } catch (err) {
    console.error("알림 비활성화 데이터 삭제 실패:", err);
  }
}

function processRawData(rawData) {
  if (!rawData) return { list: [], rawHeader: '' };

  const rawHeader = rawData.rawHeader || '';
  const rawList   = rawData.list;

  if (!rawList) return { list: [], rawHeader };

  const arr = Array.isArray(rawList) ? rawList : Object.values(rawList);

  const list = arr
    .filter(item => item && String(item.dateStr || '').trim() !== '')
    .map(item => ({
      dateStr:     String(item.dateStr     || '').trim(),
      day:         Number(item.day)        || 0,
      dayOfWeek:   String(item.dayOfWeek   || '').trim(),
      isHoliday:   item.isHoliday === true,
      leaderRank:  String(item.leaderRank  || '').trim(),
      leaderName:  String(item.leaderName  || '').replace(/\s/g, ''),
      worker1Rank: String(item.worker1Rank || '').trim(),
      worker1Name: String(item.worker1Name || '').replace(/\s/g, ''),
      worker2Rank: String(item.worker2Rank || '').trim(),
      worker2Name: String(item.worker2Name || '').replace(/\s/g, ''),
      shiftType:   String(item.shiftType   || '').trim(),
      note:        String(item.note        || '').trim(),
    }));

  return { list, rawHeader };
}

function renderCalendarTitle() {
  const titleElem = document.getElementById('calendar-title');
  if (!titleElem) return;

  const curIdx = getMonthIndex(targetYear, targetMonth);
  const hasPrev = curIdx > 0;
  const hasNext = curIdx !== -1 && curIdx < availableMonths.length - 1;

  titleElem.innerHTML = `
    <div style="display: flex; align-items: center; justify-content: center; gap: 16px; user-select: none;">
      <button id="btn-calendar-prev" style="background:none; border:none; font-size:20px; cursor:pointer; color:var(--text-main, #333); padding: 4px 12px; border-radius: 8px; visibility: ${hasPrev ? 'visible' : 'hidden'};">‹</button>
      <span style="font-weight: 600; font-size: 18px;">${targetYear}년 ${targetMonth}월</span>
      <button id="btn-calendar-next" style="background:none; border:none; font-size:20px; cursor:pointer; color:var(--text-main, #333); padding: 4px 12px; border-radius: 8px; visibility: ${hasNext ? 'visible' : 'hidden'};">›</button>
    </div>
  `;

  document.getElementById('btn-calendar-prev')?.addEventListener('click', () => changeMonth(-1));
  document.getElementById('btn-calendar-next')?.addEventListener('click', () => changeMonth(1));
}

function applyDataToUI(list, rawHeader) {
  dutyData = list;

  if (targetYear === todayYear && targetMonth === todayMonth) {
    selectedDay = todayDay;
  } else {
    selectedDay = 1;
  }

  const headerElem = document.getElementById('app-header');
  if (headerElem) headerElem.innerText = rawHeader || `당직상황근무지정 ${targetMonth}월`;

  renderCalendarTitle();
  renderCalendar();
  renderDutyInfo();
}

// 좌우 버튼을 통한 월 변경 처리 (연도 제한 없음, 존재하는 3개월 범위 내 이동)
window.changeMonth = function(delta) {
  const curIdx = getMonthIndex(targetYear, targetMonth);
  if (curIdx === -1) return;

  const nextIdx = curIdx + delta;
  if (nextIdx < 0 || nextIdx >= availableMonths.length) return;

  const next = availableMonths[nextIdx];
  loadMonthData(next.year, next.month);
};

// 월별 데이터 로드 (Firebase RTDB + 대체 경로 백업)
async function loadMonthData(year, month) {
  await resolveAvailableMonths();

  targetYear = year;
  targetMonth = month;

  const currentYearStr = String(targetYear);
  const currentMonthStr = String(targetMonth).padStart(2, '0');
  const reqId = `${currentYearStr}-${currentMonthStr}`;
  currentRenderId = reqId;

  if (currentDbUnsubscribe) {
    currentDbUnsubscribe();
    currentDbUnsubscribe = null;
  }

  const cacheKey = `duty_cached_data_${currentYearStr}_${currentMonthStr}`;
  const cachedJson = localStorage.getItem(cacheKey) || "";
  lastRawDataJson = cachedJson;

  if (cachedJson) {
    try {
      const cachedVal = JSON.parse(cachedJson);
      const { list, rawHeader } = processRawData(cachedVal);
      applyDataToUI(list, rawHeader);
    } catch (e) {
      console.error(e);
    }
  } else {
    applyDataToUI([], "");
    const headerElem = document.getElementById('app-header');
    if (headerElem) headerElem.innerText = `${targetYear}년 ${targetMonth}월 (불러오는 중...)`;
  }

  const dbPath = `gwanak-on/${currentYearStr}-${currentMonthStr}`;
  const dbRef = ref(db, dbPath);

  currentDbUnsubscribe = onValue(dbRef, async (snapshot) => {
    if (currentRenderId !== reqId) return;

    let val = snapshot.val();

    // 1. gwanak-on/YYYY-MM 에 없을 경우 gwanak-on/defaultData/YYYY-MM 조회
    if (!val) {
      try {
        const defaultDbPath = `gwanak-on/defaultData/${currentYearStr}-${currentMonthStr}`;
        const defaultSnap = await get(ref(db, defaultDbPath));
        val = defaultSnap.val();
      } catch (err) {
        console.error("defaultData 조회 중 오류 발생:", err);
      }
    }

    // 2. 대체 경로에도 없으면 '업데이트 예정'
    if (!val) {
      lastRawDataJson = "";
      localStorage.removeItem(cacheKey);
      applyDataToUI([], "");
      const headerElem = document.getElementById('app-header');
      if (headerElem) headerElem.innerText = `${targetYear}년 ${targetMonth}월 (업데이트 예정)`;
      await resolveAvailableMonths(true);
      renderCalendarTitle();
      return;
    }

    // 3. 정상 데이터 적용
    const currentRawDataJson = JSON.stringify(val);
    if (currentRawDataJson === lastRawDataJson && dutyData.length > 0) return;

    lastRawDataJson = currentRawDataJson;
    localStorage.setItem(cacheKey, currentRawDataJson);

    const { list, rawHeader } = processRawData(val);
    applyDataToUI(list, rawHeader);
    await resolveAvailableMonths(true);
    renderCalendarTitle();
  });
}

// 최초 데이터 로드 (현재 연월)
loadMonthData(todayYear, todayMonth);

// ───────── 기타 탭 (admin에서 수정: gwanak-on/etcConfig) ─────────
const VALID_TEAMS = [1, 2, 3, 4];
const VALID_GROUPS = ['A', 'B'];

// 비상근무 / 긴급지원단 강조 조 검증
function parseEtcConfig(val) {
  if (!val || typeof val !== 'object') return null;

  const emergencyTeam = Number(val.emergencyTeam);
  const supportGroup = val.supportGroup;

  if (!VALID_TEAMS.includes(emergencyTeam)) return null;
  if (!VALID_GROUPS.includes(supportGroup)) return null;

  return { emergencyTeam, supportGroup };
}

function applyEtcConfig(cfg) {
  document.querySelectorAll('.team-box[data-team]').forEach(el => {
    el.classList.toggle('target-team', !!cfg && Number(el.dataset.team) === cfg.emergencyTeam);
  });

  document.querySelectorAll('.support-group[data-support]').forEach(el => {
    el.classList.toggle('target-team', !!cfg && el.dataset.support === cfg.supportGroup);
  });
}

function parseRotationColors(val) {
  const arr = Array.isArray(val) ? val : (val && typeof val === 'object' ? Object.values(val) : null);
  if (!arr || arr.length !== 3) return null;
  if (!arr.every(c => typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c))) return null;
  return arr;
}

// 상황관리요원 순서 검증
function parseSituationOrder(val) {
  if (!val || typeof val !== 'object') return null;

  const rawList = Array.isArray(val.list) ? val.list : Object.values(val.list || {});
  if (rawList.length === 0) return null;

  const list = [];
  for (const item of rawList) {
    const name = String(item?.name ?? '').trim();
    if (!name) return null;
    list.push({ name, date: String(item?.date ?? '').trim() || '-' });
  }

  const nextTurn = Number(val.nextTurn);
  if (!Number.isInteger(nextTurn) || nextTurn < 1 || nextTurn > list.length) return null;

  return { list, nextTurn };
}

function renderSituationOrder(cfg) {
  const nextBox  = document.getElementById('situation-next-box');
  const nextLbl  = document.getElementById('situation-next-label');
  const nextVal  = document.getElementById('situation-next-value');
  const listBox  = document.getElementById('situation-list-box');
  const listEl   = document.getElementById('situation-list');
  const emptyEl  = document.getElementById('situation-empty');
  if (!nextBox || !nextLbl || !nextVal || !listBox || !listEl || !emptyEl) return;

  listEl.replaceChildren();

  if (!cfg) {
    nextBox.style.display = 'none';
    listBox.style.display = 'none';
    emptyEl.style.display = '';
    return;
  }

  nextLbl.textContent = `다음 차례 (${cfg.nextTurn}번)`;
  nextVal.textContent = cfg.list[cfg.nextTurn - 1].name;

  cfg.list.forEach((item, i) => {
    const num = i + 1;
    const li = document.createElement('li');
    if (num === cfg.nextTurn) li.className = 'highlight';

    const numEl = document.createElement('span');
    numEl.className = 'list-num';
    numEl.textContent = num;

    const nameEl = document.createElement('span');
    nameEl.className = 'list-name';
    nameEl.textContent = item.name;

    const dateEl = document.createElement('span');
    dateEl.className = 'list-date';
    dateEl.textContent = num === cfg.nextTurn ? '다음차례' : item.date;

    li.append(numEl, nameEl, dateEl);
    listEl.appendChild(li);
  });

  emptyEl.style.display = 'none';
  nextBox.style.display = '';
  listBox.style.display = '';
}

// etcConfig 하나를 구독해서 두 영역을 각각 검증 후 반영
onValue(ref(db, 'gwanak-on/etcConfig'), (snapshot) => {
  const val = snapshot.val();
  applyEtcConfig(parseEtcConfig(val));
  renderSituationOrder(parseSituationOrder(val?.situationOrder));
  rotationColors = parseRotationColors(val?.calendarColors);
  renderCalendar();
}, (err) => {
  console.error('기타 설정 로드 실패:', err);
  applyEtcConfig(null);
  renderSituationOrder(null);
  rotationColors = null;
  renderCalendar();
});

function renderCalendar() {
  const grid = document.getElementById('calendar-grid');
  if (!grid) return;

  let gridHTML = `
    <div class="day-header sun">일</div><div class="day-header">월</div><div class="day-header">화</div>
    <div class="day-header">수</div><div class="day-header">목</div><div class="day-header">금</div>
    <div class="day-header sat">토</div>
  `;

  const firstDayObj = new Date(targetYear, targetMonth - 1, 1);
  const lastDayObj = new Date(targetYear, targetMonth, 0);

  const firstDayIndex = firstDayObj.getDay();
  const totalDays = lastDayObj.getDate();
  const prevMonthLastDay = new Date(targetYear, targetMonth - 1, 0).getDate();

  for (let i = 0; i < firstDayIndex; i++) {
    const emptyDayNum = prevMonthLastDay - firstDayIndex + 1 + i;
    gridHTML += `<div class="day-cell other-month"><span class="day-num">${emptyDayNum}</span></div>`;
  }

  const useRotation = !!rotationColors && isBorderOn();

  for (let day = 1; day <= totalDays; day++) {
    const dayDuties = dutyData.filter(d => d.day === day);
    const isToday = (targetYear === todayYear && targetMonth === todayMonth && day === todayDay);
    const dayOfWeekIdx = (firstDayIndex + day - 1) % 7;
    const isHoliday = dayDuties.some(d => d.isHoliday);

    let dayClass = "";
    if (dayOfWeekIdx === 0 || isHoliday) dayClass = "sun";
    else if (dayOfWeekIdx === 6) dayClass = "sat";

    let dutyBadgesHTML = "";
    dayDuties.forEach(d => {
      if (d.shiftType) {
        let shiftClass = "";
        if (d.shiftType.includes("일직")) shiftClass = "shift-day";
        else if (d.shiftType.includes("숙직")) shiftClass = "shift-night";

        dutyBadgesHTML += `<span class="duty-badge ${shiftClass}">[${d.shiftType}]</span>`;
      }
      [d.leaderName, d.worker1Name, d.worker2Name].forEach(name => {
        if (!name) return;
        const isMe = name === currentUsername;
        dutyBadgesHTML += `<span class="duty-badge ${isMe ? 'my-duty' : ''}">${name}</span>`;
      });
    });

    let rotClass = "";
    let rotStyle = "";
    if (useRotation) {
      const epochDay = Math.floor(Date.UTC(targetYear, targetMonth - 1, day) / 86400000);
      rotClass = " rot-border";
      rotStyle = ` style="--rot-color:${rotationColors[epochDay % 3]}"`;
    }

    gridHTML += `
      <div class="day-cell ${dayClass} ${isToday ? 'today' : ''}${rotClass}" data-day="${day}"${rotStyle}>
        <span class="day-num">${day}</span>
        <div class="duty-list">${dutyBadgesHTML}</div>
      </div>
    `;
  }

  const totalCells = firstDayIndex + totalDays;
  const remainingCells = (7 - (totalCells % 7)) % 7;
  for (let i = 1; i <= remainingCells; i++) {
    gridHTML += `<div class="day-cell other-month"><span class="day-num">${i}</span></div>`;
  }

  grid.innerHTML = gridHTML;

  grid.querySelectorAll('.day-cell[data-day]').forEach(cell => {
    cell.addEventListener('click', () => {
      selectedDay = parseInt(cell.getAttribute('data-day'), 10);
      renderDutyInfo();
      goToPage(1);
    });
  });
}

window.changeDay = function(delta) {
  const maxDays = new Date(targetYear, targetMonth, 0).getDate();
  const nextDay = selectedDay + delta;
  if (nextDay >= 1 && nextDay <= maxDays) {
    selectedDay = nextDay;
    renderDutyInfo();
  }
};

window.selectDayFromNextDuty = function(day) {
  selectedDay = day;
  renderDutyInfo();
  goToPage(1);
};

function renderDutyInfo() {
  const currentDataList = dutyData.filter(d => d.day === selectedDay);
  const todayCard = document.getElementById('today-card');

  const targetDateObj = new Date(targetYear, targetMonth - 1, selectedDay);
  const currentDayOfWeekStr = weekDays[targetDateObj.getDay()];

  const isToday = (targetYear === todayYear && targetMonth === todayMonth && selectedDay === todayDay);
  const isHoliday = currentDataList.some(d => d.isHoliday);

  let shiftsHTML = "";

  if (currentDataList.length > 0) {
    currentDataList.forEach(d => {
      const shiftTitle = d.shiftType || "당직";
      let badgeClass = "";
      if (shiftTitle.includes("일직")) badgeClass = "day";
      else if (shiftTitle.includes("숙직")) badgeClass = "night";

      let workersHTML = "";
      if (d.worker1Name && d.worker2Name) {
        workersHTML = `${d.worker1Name} <span class="rank">(${d.worker1Rank})</span>&nbsp;&nbsp;${d.worker2Name} <span class="rank">(${d.worker2Rank})</span>`;
      } else if (d.worker1Name) {
        workersHTML = `${d.worker1Name} <span class="rank">(${d.worker1Rank})</span>`;
      } else if (d.worker2Name) {
        workersHTML = `${d.worker2Name} <span class="rank">(${d.worker2Rank})</span>`;
      } else {
        workersHTML = "-";
      }

      shiftsHTML += `
        <div class="shift-section">
          <div class="shift-header"><span class="shift-badge ${badgeClass}">${shiftTitle}</span></div>
          <div class="duty-row"><div class="duty-role">상황책임관</div><div class="duty-name">${d.leaderName ? `${d.leaderName} <span class="rank">(${d.leaderRank})</span>` : '-'}</div></div>
          <div class="duty-row"><div class="duty-role">상황근무자</div><div class="duty-name">${workersHTML}</div></div>
        </div>
      `;
    });
  } else {
    shiftsHTML = `<p style="color:var(--text-sub); font-size:14px; padding: 12px 0; text-align: center;">지정된 근무 데이터가 없습니다.</p>`;
  }

  if (todayCard) {
    todayCard.innerHTML = `
      <div class="date-nav-header">
        <button class="date-btn" onclick="changeDay(-1)">‹</button>
        <div class="greeting">
          ${targetMonth}월 ${selectedDay}일 (${currentDataList[0]?.dayOfWeek || currentDayOfWeekStr})
          ${isToday ? '<span class="today-tag">오늘</span>' : ''}
          ${isHoliday ? '<span class="holiday">(공휴일)</span>' : ''}
        </div>
        <button class="date-btn" onclick="changeDay(1)">›</button>
      </div>
      ${shiftsHTML}
    `;
  }

  const nextDutyCard = document.getElementById('next-duty-card');

  if (nextDutyCard) {
    if (!currentUsername) {
      nextDutyCard.innerHTML = `
        <div class="card-title">내 당직 안내</div>
        <div class="duty-info" style="flex-direction: column; align-items: center; justify-content: center; padding: 10px 0;">
          <p style="color:var(--text-sub); font-size:14px; text-align:center; margin: 0 0 15px 0; line-height: 1.4;">
            설정에서 본인의 이름을 등록하시면<br>이번 달 남은 당직일을 모두 알려드립니다.
          </p>
          <button class="btn-save" style="width: auto; padding: 8px 20px; font-size: 14px; border-radius: 20px; cursor: pointer;" onclick="goToPage(2)">
            ⚙️ 이름 설정하러 가기
          </button>
        </div>
      `;
    } else {
      const todayTime = new Date(todayYear, todayMonth - 1, todayDay).getTime();
      const upcomingDuties = dutyData.filter(d => {
        const dutyTime = new Date(targetYear, targetMonth - 1, d.day).getTime();
        return dutyTime >= todayTime &&
               (d.leaderName === currentUsername || d.worker1Name === currentUsername || d.worker2Name === currentUsername);
      });

      upcomingDuties.sort((a, b) => a.day - b.day);

      let nextDutyHTML = `
        <div class="card-title"><span>${currentUsername}</span> 님의 남은 당직</div>
        <div class="duty-list-container" style="display: flex; flex-direction: column; gap: 8px; margin-top: 15px;">
      `;

      if (upcomingDuties.length > 0) {
        upcomingDuties.forEach(myDuty => {
          const shiftLabel = myDuty.shiftType ? ` (${myDuty.shiftType})` : '';
          const nextDutyDateObj = new Date(targetYear, targetMonth - 1, myDuty.day);
          const dDayMs = nextDutyDateObj.getTime() - todayTime;
          const dDayVal = Math.round(dDayMs / (1000 * 60 * 60 * 24));

          nextDutyHTML += `
            <div class="duty-info" style="cursor: pointer;" onclick="selectDayFromNextDuty(${myDuty.day})">
              <div class="duty-date">${targetMonth}월 ${myDuty.day}일 (${myDuty.dayOfWeek || weekDays[nextDutyDateObj.getDay()]})${shiftLabel}</div>
              <div class="d-day">${dDayVal === 0 ? "D-Day" : `D-${dDayVal}`}</div>
            </div>
          `;
        });
      } else {
        nextDutyHTML += `
          <div class="duty-info">
            <div class="duty-date">남은 일정 없음</div>
            <div class="d-day">D--</div>
          </div>
        `;
      }

      nextDutyHTML += `</div>`;
      nextDutyCard.innerHTML = nextDutyHTML;
    }
  }
}

function isNameInDutyData(name) {
  return dutyData.some(d =>
    d.leaderName === name ||
    d.worker1Name === name ||
    d.worker2Name === name
  );
}

async function saveUsername() {
  const input = document.getElementById('username-input');
  if (!input) return;

  const newName = input.value.trim();
  if (!newName) {
    alert('이름을 입력해 주세요.');
    input.focus();
    return;
  }

  if (dutyData.length === 0) {
    alert('당직 데이터를 불러오는 중입니다. 잠시 후 다시 시도해 주세요.');
    return;
  }

  if (!isNameInDutyData(newName)) {
    alert(`'${newName}'은(는) 이번 달 당직 명단에 없는 이름입니다.\n정확한 이름을 입력해 주세요.`);
    input.focus();
    return;
  }

  const oldName = currentUsername;
  currentUsername = newName;
  localStorage.setItem('duty_app_username', newName);

  const isNotificationEnabled = isOn(KEY_DAY) || isOn(KEY_WEEK);
  const deviceId = getOrCreateDeviceId();

  try {
    if (oldName && oldName !== newName) {
      const oldSafeKey = sanitizeKey(oldName);
      await remove(ref(db, `push_tokens/${oldSafeKey}/${deviceId}`));
    }

    if (isNotificationEnabled && notifSupported && Notification.permission === 'granted' && messaging) {
      const swReg = await navigator.serviceWorker.ready;
      const currentToken = await getToken(messaging, {
        vapidKey: VAPID_KEY,
        serviceWorkerRegistration: swReg
      });

      if (currentToken) {
        const newSafeKey = sanitizeKey(newName);

        await set(ref(db, `push_tokens/${newSafeKey}/${deviceId}`), buildTokenRecord(currentToken));

        await cleanDuplicateTokens(currentToken, newSafeKey, deviceId);
        console.log(`[성공] 새 이름(${newName})으로 토큰 DB 등록 완료`);
      }
    }
  } catch (err) {
    console.error("이름 저장 후 알림 처리 중 오류 발생:", err);
  }

  renderCalendar();
  renderDutyInfo();

  const feedback = document.getElementById('save-feedback');
  if (feedback) {
    feedback.classList.add('show');
    setTimeout(() => feedback.classList.remove('show'), 2000);
  }
}

window.addEventListener('load', () => {
  if (track) {
    track.style.transition = 'none';
    goToPage(1);

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        track.style.transition = '';
      });
    });
  }
});

let deferredPrompt;
const installBtn = document.getElementById('install-btn');

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  if (deferredPrompt && installBtn) installBtn.style.display = 'block';
});

if (installBtn) {
  installBtn.addEventListener('click', async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      deferredPrompt = null;
      installBtn.style.display = 'none';
    }
  });
}