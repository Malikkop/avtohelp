const CONFIG = window.APP_CONFIG || {};
const HAS_SUPABASE = Boolean(CONFIG.supabaseUrl && CONFIG.supabaseAnonKey);
const DEMO_REQUESTS_KEY = 'avtohelp-demo-requests-v1';
const DEMO_PROFILE_KEY = 'avtohelp-demo-profile-v1';
const DEFAULT_CENTER = { lat: 48.0196, lng: 66.9237 };
// Street-level view used whenever the driver selects or re-centres a location.
const LOCATION_ZOOM = 18;

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const escapeHtml = (value = '') => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const specialtyName = (value) => value === 'mechanic' ? 'Автомеханик' : 'Автоэлектрик';
const roleName = (value) => value === 'mechanic' ? 'Автомеханик' : value === 'electrician' ? 'Автоэлектрик' : 'Водитель';
const statusName = (value) => ({ open: 'Ищет мастера', accepted: 'Мастер принял', on_the_way: 'Мастер в пути', completed: 'Выполнено', cancelled: 'Отменено' }[value] || value);
const shortTime = (value) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'только что';
  return new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }).format(date);
};

let supabase = null;
let session = null;
let currentUser = null;
let requests = [];
let roleView = 'driver';
let activeFilter = 'all';
let selectedLocation = null;
let map = null;
let mapType = null;
let selectedMarker = null;
let requestMarkers = [];
let toastTimer = null;
let signupMode = false;
let currentContactRequest = null;
const REQUEST_REFRESH_MS = 15000;
let requestLoadTask = null;
let requestIdentityVersion = 0;
let requestSnapshotVersion = 0;
let requestRefreshTimer = null;
let requestActionBusy = 0;
const requestCardMarkup = new WeakMap();

function accountId(value = session) { return value?.user?.id ?? null; }

function setSession(value) {
  const changed = accountId(session) !== accountId(value);
  session = value;
  if (changed) {
    requestIdentityVersion++;
    currentUser = null;
    requests = [];
    renderAccount();
    renderRequests();
    renderRequestMarkers();
  }
  return changed;
}

function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 3200);
}

function setNotice(message, show = true) {
  const notice = $('#map-notice');
  notice.textContent = message;
  notice.hidden = !show;
}

function syncSheetControls(collapsed) {
  const driverToggle = $('#sheet-toggle');
  if (driverToggle) {
    driverToggle.setAttribute('aria-expanded', String(!collapsed));
    driverToggle.setAttribute('aria-label', collapsed ? 'Развернуть панель' : 'Свернуть панель');
    driverToggle.textContent = collapsed ? '⌃' : '⌄';
  }
  const providerToggle = $('#provider-sheet-toggle');
  if (providerToggle) {
    providerToggle.setAttribute('aria-expanded', String(!collapsed));
    providerToggle.setAttribute('aria-label', collapsed ? 'Показать заказы мастера' : 'Свернуть панель мастера');
    $('#provider-sheet-action').textContent = collapsed ? 'Показать заказы' : 'Свернуть';
    $('#provider-sheet-arrow').textContent = collapsed ? '⌃' : '⌄';
  }
}
function setSheetCollapsed(collapsed) {
  const column = $('.side-column');
  if (!column) return;
  const changed = column.classList.contains('sheet-collapsed') !== collapsed;
  column.classList.toggle('sheet-collapsed', collapsed);
  if (changed) column.scrollTop = 0;
  syncSheetControls(collapsed);
  if (map && changed) setTimeout(() => map?.invalidateSize({pan:false}), 260);
}
function collapseSheet() { setSheetCollapsed(true); }
function expandSheet() { setSheetCollapsed(false); }
function toggleSheet() { setSheetCollapsed(!$('.side-column').classList.contains('sheet-collapsed')); }

function syncLocationStep() {
  const hasLocation = Boolean(selectedLocation);
  $('#location-step').hidden = hasLocation;
  $('#request-form').hidden = !hasLocation;
  $('#sheet-eyebrow').textContent = hasLocation ? 'ШАГ 2 ИЗ 2 · ДЕТАЛИ ПОЛОМКИ' : 'ШАГ 1 ИЗ 2 · МЕСТОПОЛОЖЕНИЕ';
  $('#sheet-title').textContent = hasLocation ? 'Оформить заявку' : 'Где находится автомобиль?';
  $('#sheet-subtitle').textContent = hasLocation ? 'Укажите специалиста и опишите, что произошло.' : 'Определяем ваше местоположение или выберите точку на карте.';
  if (hasLocation && roleView === 'driver') expandSheet();
}

function updateSelectedLocation(lat, lng, pan = true) {
  selectedLocation = { lat: Number(lat), lng: Number(lng) };
  const readable = `${selectedLocation.lat.toFixed(5)}, ${selectedLocation.lng.toFixed(5)}`;
  $('#coordinates-label').textContent = `Выбрано: ${readable}`;
  $('#form-location').textContent = readable;

  if (mapType === 'leaflet' && map) {
    if (!selectedMarker) {
      selectedMarker = L.marker([selectedLocation.lat, selectedLocation.lng], { draggable: true }).addTo(map);
      selectedMarker.bindPopup('Место поломки');
      selectedMarker.on('dragend', (event) => {
        const point = event.target.getLatLng();
        updateSelectedLocation(point.lat, point.lng, false);
      });
    }
    selectedMarker.setLatLng([selectedLocation.lat, selectedLocation.lng]);
    if (pan) {
      // Move and zoom in one operation. Separate panTo() + setZoom() calls can
      // leave the map at the country-level zoom on some mobile browsers.
      map.stop();
      map.flyTo([selectedLocation.lat, selectedLocation.lng], LOCATION_ZOOM, {
        animate: true,
        duration: 1.15,
        easeLinearity: 0.25
      });
      // The bottom sheet can change the map's visible dimensions on mobile.
      window.setTimeout(() => map && map.invalidateSize({ pan: false }), 320);
    }
  }
  $('#map-subtitle').textContent = 'Место поломки отмечено';
  syncLocationStep();
}

function addMapClickHandler() {
  map.on('click', (event) => {
    // Browsing the map as a specialist must not place a breakdown pin or reopen the sheet.
    if (roleView === 'driver') updateSelectedLocation(event.latlng.lat, event.latlng.lng);
  });
}

async function initializeMap() {
  const element = $('#map');
  if (!window.L) {
    setNotice('Не удалось загрузить карту. Проверьте подключение к интернету.');
    return;
  }
  map = L.map(element, { zoomControl: false }).setView([DEFAULT_CENTER.lat, DEFAULT_CENTER.lng], 5);
  mapType = 'leaflet';
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap'
  }).addTo(map);
  L.control.zoom({ position: 'topright' }).addTo(map);
  addMapClickHandler();
  renderRequestMarkers();
  setTimeout(() => map.invalidateSize(), 120);
}

function clearRequestMarkers() {
  requestMarkers.forEach((marker) => map.removeLayer(marker));
  requestMarkers = [];
}

// The server filters requests, and the UI independently suppresses stale
// open jobs for blocked/declined masters. Accepted jobs stay in their own card.
const SPECIALTIES = ['mechanic','electrician'];
function normalizedRights(list) {
  return SPECIALTIES.filter(s => Array.isArray(list) && list.includes(s));
}
function providerRights() {
  if (!currentUser) return [];
  if (!HAS_SUPABASE) return currentUser.is_approved && SPECIALTIES.includes(currentUser.role) ? [currentUser.role] : [];
  return session ? normalizedRights(currentUser.provider_rights) : [];
}
function providerLabel() { return providerRights().map(specialtyName).join(' + '); }
function canUseProviderMode() { return providerRights().length > 0; }
function syncRoleNavigation() {
  const rights = providerRights(), allowed = rights.length > 0;
  const providerTab = $('[data-role-view="provider"]');
  if (providerTab) providerTab.hidden = !allowed;
  const roleSwitch = $('#role-switch');
  if (roleSwitch) roleSwitch.hidden = !allowed;
  if (activeFilter !== 'all' && !rights.includes(activeFilter)) activeFilter='all';
  $$('.filter-chip').forEach(chip => {
    chip.hidden = chip.dataset.filter !== 'all' && !rights.includes(chip.dataset.filter);
    chip.classList.toggle('is-active',chip.dataset.filter===activeFilter);
  });
  return allowed;
}
function hasActiveAssignment() {
  const uid = currentUser?.id;
  return Boolean(uid && (Number(currentUser.active_count || 0)>0 ||
    requests.some(r => r.accepted_by === uid && ['accepted','on_the_way'].includes(r.status))));
}
function ownActiveInList() {
  return requests.some(r => r.accepted_by===currentUser?.id && ['accepted','on_the_way'].includes(r.status) && providerRights().includes(r.specialty));
}
function accountVisibleRequests() {
  if (HAS_SUPABASE && (!session || !currentUser)) return [];
  const uid=currentUser?.id || 'demo-guest';
  if (roleView !== 'provider' || !canUseProviderMode()) {
    return requests.filter(r => r.created_by===uid && r.status!=='cancelled');
  }
  const busy=hasActiveAssignment(), rights=providerRights();
  return requests.filter(r => {
    if (r.status==='cancelled' || r.created_by===uid || !rights.includes(r.specialty)) return false;
    if (r.accepted_by===uid && ['accepted','on_the_way','completed'].includes(r.status)) return true;
    return !busy && r.status==='open' && !(r.declined_by||[]).includes(uid);
  });
}

function renderRequestMarkers() {
  if (!map || !mapType) return;
  clearRequestMarkers();
  const visible = accountVisibleRequests().filter(request => request.status === 'open' &&
    (roleView !== 'provider' || activeFilter === 'all' || request.specialty === activeFilter));
  visible.forEach(request => {
    if (request.latitude == null || request.longitude == null || !Number.isFinite(Number(request.latitude)) || !Number.isFinite(Number(request.longitude))) return;
    const position = [Number(request.latitude), Number(request.longitude)];
    const title = `${specialtyName(request.specialty)} · ${request.vehicle || 'Автомобиль'}`;
    const marker = L.circleMarker(position, {
      radius: 9, color: '#fff', weight: 2, fillColor: '#f0a928', fillOpacity: 1,
      bubblingMouseEvents: false
    }).addTo(map);
    const popup = document.createElement('div');
    const heading = document.createElement('b'); heading.textContent = title;
    const description = document.createElement('p'); description.textContent = (request.description || '').slice(0, 200);
    popup.append(heading, description);
    if (canAccept(request)) {
      const group = document.createElement('div'); group.className = 'action-group';
      for (const [action, label, cls] of [['accept','Принять заказ','small-action'],['decline','Отказаться','small-action secondary']]) {
        const button = document.createElement('button'); button.type = 'button'; button.className = cls; button.textContent = label;
        button.dataset.action = action; button.dataset.id = request.id;
        button.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); void handleRequestAction(button); });
        group.append(button);
      }
      popup.append(group);
    }
    L.DomEvent?.disableClickPropagation(popup);
    marker.bindPopup(popup);
    requestMarkers.push(marker);
  });
}

function getDemoRequests() {
  try { return JSON.parse(localStorage.getItem(DEMO_REQUESTS_KEY) || '[]'); }
  catch { return []; }
}
function saveDemoRequests() { localStorage.setItem(DEMO_REQUESTS_KEY, JSON.stringify(requests)); }
function getDemoProfile() {
  try { return JSON.parse(localStorage.getItem(DEMO_PROFILE_KEY) || 'null'); }
  catch { return null; }
}

function renderAccount() {
  if (!syncRoleNavigation() && roleView === 'provider') setRoleView('driver');
  const approval = $('#profile-approval');
  if (approval) {
    const requested = SPECIALTIES.includes(currentUser?.role);
    const rights=providerRights();
    approval.hidden = !requested && !rights.length;
    approval.textContent = rights.length ? '✓ Подтверждённые специализации: '+providerLabel()
      + (requested&&!rights.includes(currentUser.role) ? '. Запрошенная специализация пока не подтверждена.' : '')
      : requested ? 'Ожидает подтверждения администратора. Доступен только режим водителя.' : '';
  }
  const adminEntry = $('#admin-entry');
  if (adminEntry && (!session || !currentUser)) adminEntry.hidden = true;
  const name = currentUser?.full_name || 'Гость';
  $('#account-label').textContent = name.length > 16 ? `${name.slice(0, 15)}…` : name;
  $('#avatar').textContent = name.trim().charAt(0).toUpperCase() || 'Г';
  $('#profile-avatar').textContent = name.trim().charAt(0).toUpperCase() || 'П';
  $('#profile-name').textContent = name;
  $('#profile-role').textContent = canUseProviderMode() ? 'Водитель · '+providerLabel() : 'Водитель';
  $('#profile-phone').textContent = currentUser?.phone || 'Телефон не указан';
  $('#connection-pill span').textContent = HAS_SUPABASE ? 'Общая база подключена · v9' : 'Демо-режим · v9';
  $('#connection-pill i').style.background = HAS_SUPABASE ? '#53c49e' : '#f4b942';
}

function setRoleView(view) {
  if (view === 'provider' && !canUseProviderMode()) view = 'driver';
  syncRoleNavigation();
  const changed = roleView !== view;
  roleView = view;
  $$('.role-tab').forEach((button) => button.classList.toggle('is-active', button.dataset.roleView === view));
  $('#create-panel').hidden = view !== 'driver';
  $('#provider-panel').hidden = view !== 'provider';
  const providerHeader = $('#provider-sheet-header');
  if (providerHeader) providerHeader.hidden = view !== 'provider';
  $('#map-subtitle').textContent = view === 'driver' ? 'Выберите место поломки' : 'Открытые заявки специалистов';
  $('#requests-title').textContent = view === 'driver' ? 'Мои заявки' : 'Мои и доступные заказы';
  if (changed) expandSheet();
  else syncSheetControls($('.side-column').classList.contains('sheet-collapsed'));
  // Keep the driver's editable breakdown pin out of the specialist's map.
  if (map && selectedMarker) {
    if (view === 'provider' && map.hasLayer(selectedMarker)) map.removeLayer(selectedMarker);
    if (view === 'driver' && !map.hasLayer(selectedMarker)) selectedMarker.addTo(map);
  }
  setTimeout(() => map?.invalidateSize(), 180);
  updateProviderNotice();
  renderRequests();
  renderRequestMarkers();
}

function updateProviderNotice() {
  const note=$('#provider-note');
  if(roleView!=='provider')return;
  if(!canUseProviderMode()) {
    note.innerHTML='<b>Нет подтверждённого допуска.</b><span>Доступ к работе назначает администратор.</span>';
  } else if(hasActiveAssignment()) {
    if(!ownActiveInList())note.innerHTML='<b>Есть незакрытый заказ.</b><span>Если допуск к его специализации отозван, обратитесь к администратору. Новые заказы пока недоступны.</span>';
    else note.innerHTML='<b>У вас есть активный заказ.</b><span>Завершите текущий заказ или нажмите «Не договорились». После этого появятся новые заявки.</span>';
  } else {
    note.innerHTML=`<b>Вы работаете как: ${escapeHtml(providerLabel())}.</b><span>Принимайте заявки любой из подтверждённых специализаций. Один активный заказ на все специализации.</span>`;
  }
}

async function loadRequests({ quiet = false } = {}) {
  // Every explicit write/role change gets a fresh read after an outstanding
  // background read. Timer ticks never queue another request.
  while (requestLoadTask) {
    if (quiet) return;
    await requestLoadTask;
  }
  const identity = requestIdentityVersion;
  const snapshot = requestSnapshotVersion;
  const work = (async () => {
    try {
      let next;
      if (HAS_SUPABASE) {
        if (!supabase) return;
        if (!session) next = [];
        else {
          const { data, error } = await supabase.rpc('list_requests');
          if (error) throw error;
          next = data || [];
        }
      } else {
        next = getDemoRequests();
      }
      // Ignore any result obtained for a previous login.
      if (identity !== requestIdentityVersion || snapshot !== requestSnapshotVersion) return;
      const changed = JSON.stringify(requests) !== JSON.stringify(next);
      requests = next;
      if (changed || !quiet) {
        renderRequests();
        renderRequestMarkers();
      }
    } catch (error) {
      if (identity !== requestIdentityVersion) return;
      console.warn('Request refresh:', error);
      // A temporary network failure must not erase the last valid snapshot.
      if (!quiet) showToast('Не удалось обновить заявки. Проверьте интернет и настройки Supabase.');
    }
  })();
  requestLoadTask = work;
  try { await work; }
  finally { if (requestLoadTask === work) requestLoadTask = null; }
}

let privilegeRefreshTask = null;
async function refreshPrivileges() {
  if(!HAS_SUPABASE||!supabase||!session||!currentUser||privilegeRefreshTask)return;
  const identity=requestIdentityVersion, snapshot=requestSnapshotVersion, user=currentUser;
  const task=(async()=>{
    try {
      const [admin,state]=await Promise.all([supabase.rpc('admin_role'),supabase.rpc('my_provider_state')]);
      if(identity!==requestIdentityVersion||currentUser?.id!==user.id)return;
      const adminEntry=$('#admin-entry');
      if(adminEntry)adminEntry.hidden=Boolean(admin.error||!['owner','admin'].includes(admin.data));
      if(!state.error&&state.data){
        const rights=normalizedRights(state.data.specialties);
        const active=snapshot===requestSnapshotVersion ? Number(state.data.active_count||0) : Number(currentUser.active_count||0);
        const changed=JSON.stringify(rights)!==JSON.stringify(providerRights()) || active!==Number(currentUser.active_count||0);
        currentUser.provider_rights=rights;
        currentUser.active_count=active;
        if(changed){renderAccount();updateProviderNotice();renderRequests();renderRequestMarkers();}
      } else if(state.error)console.warn('Provider rights:',state.error.message);
    }catch(error){console.warn('Privilege refresh:',error);}
  })();
  privilegeRefreshTask=task;
  try{await task;}finally{if(privilegeRefreshTask===task)privilegeRefreshTask=null;}
}

function refreshVisibleRequests() {
  if (!HAS_SUPABASE || !supabase || !session || !currentUser ||
      document.hidden || navigator.onLine === false || requestActionBusy) return;
  void loadRequests({ quiet: true });
  void refreshPrivileges();
}

function startRequestRefresh() {
  if (requestRefreshTimer !== null) return;
  requestRefreshTimer = window.setInterval(refreshVisibleRequests, REQUEST_REFRESH_MS);
  document.addEventListener('visibilitychange', refreshVisibleRequests);
  window.addEventListener('focus', refreshVisibleRequests);
  window.addEventListener('online', refreshVisibleRequests);
  window.addEventListener('pageshow', refreshVisibleRequests);
}

function canAccept(request) {
  if (roleView !== 'provider' || !canUseProviderMode() || hasActiveAssignment()) return false;
  if (request.status !== 'open' || (request.declined_by || []).includes(currentUser?.id)) return false;
  if (currentUser && request.created_by === currentUser.id) return false;
  return providerRights().includes(request.specialty);
}

function getRequestCard(request) {
  const isOwner = currentUser && request.created_by === currentUser.id;
  const isAcceptedProvider = currentUser && request.accepted_by === currentUser.id;
  let action = '';
  if (canAccept(request)) {
    action = `<div class="action-group"><button class="small-action" data-action="accept" data-id="${escapeHtml(request.id)}" type="button">Принять заказ</button><button class="small-action secondary" data-action="decline" data-id="${escapeHtml(request.id)}" type="button">Отказаться</button></div>`;
  } else if (request.status === 'accepted' && isAcceptedProvider) {
    action = `<div class="action-group"><button class="small-action secondary" data-action="contact" data-id="${escapeHtml(request.id)}" type="button">Телефон клиента</button><button class="small-action" data-action="next-status" data-id="${escapeHtml(request.id)}" type="button">В пути</button><button class="small-action" data-action="finish" data-id="${escapeHtml(request.id)}" type="button">Завершить</button><button class="small-action secondary" data-action="release" data-id="${escapeHtml(request.id)}" type="button">Не договорились</button></div>`;
  } else if (request.status === 'on_the_way' && isAcceptedProvider) {
    action = `<div class="action-group"><button class="small-action secondary" data-action="contact" data-id="${escapeHtml(request.id)}" type="button">Телефон клиента</button><button class="small-action" data-action="finish" data-id="${escapeHtml(request.id)}" type="button">Завершить</button><button class="small-action secondary" data-action="release" data-id="${escapeHtml(request.id)}" type="button">Не договорились</button></div>`;
  } else if (request.status === 'open' && isOwner) {
    action = `<button class="small-action secondary" data-action="cancel" data-id="${escapeHtml(request.id)}" type="button">Отменить</button>`;
  } else if (request.status === 'accepted' && isOwner) {
    action = `<button class="small-action secondary" data-action="contact" data-id="${escapeHtml(request.id)}" type="button">Контакт мастера</button>`;
  } else if (request.status === 'on_the_way' && isOwner) {
    action = `<button class="small-action secondary" data-action="contact" data-id="${escapeHtml(request.id)}" type="button">Контакт мастера</button>`;
  }

  const statusClass = request.status === 'open' ? 'open' : request.status === 'completed' ? 'completed' : 'accepted';
  const mine = isOwner ? '<span class="request-time">ваша заявка</span>' : isAcceptedProvider ? '<span class="request-time">ваш заказ</span>' : '';
  const exactLocation = isAcceptedProvider && ['accepted','on_the_way'].includes(request.status) && request.latitude != null && request.longitude != null
    ? `<p class="request-description">Точное место: ${Number(request.latitude).toFixed(5)}, ${Number(request.longitude).toFixed(5)} <button class="small-action secondary" data-action="locate-order" data-id="${escapeHtml(request.id)}" type="button">Показать место</button></p>` : '';
  return `<article class="request-card" data-request-id="${escapeHtml(request.id)}">
    <div class="request-topline"><span class="request-type">${request.specialty === 'mechanic' ? '🔧' : '⚡'} ${specialtyName(request.specialty)}</span><span class="request-time">${shortTime(request.created_at)} ${mine}</span></div>
    <h3 class="request-vehicle">${escapeHtml(request.vehicle || 'Автомобиль не указан')}</h3>
    <p class="request-description">${escapeHtml(request.description || '')}</p>${exactLocation}
    <div class="request-meta"><span class="status-pill ${statusClass}">${statusName(request.status)}</span>${action}</div>
  </article>`;
}

function renderRequests() {
  updateProviderNotice();
  const list = $('#requests-list');
  let visible = accountVisibleRequests();
  const sheet = $('.side-column');
  if (sheet) {
    sheet.classList.toggle('provider-mode', roleView === 'provider');
    sheet.classList.toggle('has-driver-requests', roleView === 'driver' && visible.length > 0);
  }
  if (roleView === 'provider') {
    visible = visible.filter((request) => activeFilter === 'all' || request.specialty === activeFilter);
    visible = visible.filter((request) => request.status !== 'completed');
  }
  const mine = r => Number(r.accepted_by === currentUser?.id && ['accepted','on_the_way'].includes(r.status));
  visible.sort((a, b) => mine(b)-mine(a) || new Date(b.created_at)-new Date(a.created_at));
  $('#request-count').textContent = String(visible.length);
  const providerCount = $('#provider-sheet-count');
  if (providerCount) providerCount.textContent = 'В списке: ' + visible.length;
  if (!visible.length) {
    if (!list.querySelector('.empty-state')) {
      list.innerHTML = '<div class="empty-state"><span class="empty-icon">⌖</span><b>Пока заявок нет</b><small>Новые объявления появятся здесь</small></div>';
    }
    return;
  }
  // Reuse unchanged cards. A newly arriving order must not close a contact
  // or reset a pressed button in an unrelated card.
  const existing = new Map([...list.querySelectorAll('.request-card')].map(card => [card.dataset.requestId, card]));
  const keep = new Set();
  visible.forEach((request, index) => {
    const markup = getRequestCard(request);
    let card = existing.get(String(request.id));
    if (!card || requestCardMarkup.get(card) !== markup) {
      const template = document.createElement('template');
      template.innerHTML = markup;
      card = template.content.firstElementChild;
      requestCardMarkup.set(card, markup);
    }
    keep.add(card);
    if (list.children[index] !== card) list.insertBefore(card, list.children[index] || null);
  });
  [...list.children].forEach(card => { if (!keep.has(card)) card.remove(); });
}

async function createRequest(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const formData = new FormData(form);
  const specialty = formData.get('specialty');
  const vehicle = String(formData.get('vehicle') || '').trim();
  const description = String(formData.get('description') || '').trim();
  if (!selectedLocation) return showToast('Сначала отметьте место поломки на карте.');
  if (!vehicle || !description) return showToast('Заполните автомобиль и описание поломки.');
  if (HAS_SUPABASE && !session) {
    openAccount();
    return showToast('Для публикации заявки войдите в аккаунт.');
  }
  if (roleView !== 'driver' || (HAS_SUPABASE && !currentUser)) {
    return showToast('Создавать свои заявки можно в режиме водителя.');
  }
  const payload = {
    specialty,
    vehicle,
    description,
    latitude: selectedLocation.lat,
    longitude: selectedLocation.lng
  };
  if (HAS_SUPABASE) {
    const { error } = await supabase.from('requests').insert({ ...payload, created_by: currentUser.id });
    if (error) {
      console.error(error);
      return showToast(`Не удалось опубликовать: ${error.message}`);
    }
  } else {
    const profile = currentUser || { id: 'demo-guest', full_name: 'Гость', phone: '' };
    requests.unshift({
      id: `demo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      created_by: profile.id,
      specialty,
      vehicle,
      description,
      latitude: payload.latitude,
      longitude: payload.longitude,
      status: 'open',
      accepted_by: null,
      created_at: new Date().toISOString(),
      contact_name: profile.full_name,
      contact_phone: profile.phone
    });
    saveDemoRequests();
  }
  form.reset();
  $('#description-count').textContent = '0 / 700';
  await loadRequests();
  showToast('Заявка опубликована. Мастера увидят её на карте.');
  if (map && selectedLocation) map.panTo([selectedLocation.lat, selectedLocation.lng]);
}

async function acceptRequest(id) {
  const request = requests.find(item => item.id === id);
  if (!request || !canAccept(request)) return showToast('Эта заявка уже недоступна.');
  const identity = requestIdentityVersion;
  if (HAS_SUPABASE) {
    const {error} = await supabase.rpc('accept_request',{p_request_id:id});
    if (error) { await loadRequests(); return showToast(error.message || 'Не удалось принять заказ.'); }
    requestSnapshotVersion++;
    if (identity !== requestIdentityVersion) return;
    currentUser.active_count=Math.max(1,Number(currentUser.active_count||0));
    requests=requests.map(item=>item.id===id ? {...item,status:'accepted',accepted_by:currentUser.id,latitude:null,longitude:null} : item); // do not label the previous approximate pin as exact
    renderRequests(); renderRequestMarkers();
  } else {
    request.status='accepted'; request.accepted_by=currentUser.id;
    request.provider_name=currentUser.full_name; request.provider_phone=currentUser.phone;
    saveDemoRequests();
  }
  await loadRequests();
  expandSheet();
  showToast('Заказ принят. Теперь можно позвонить клиенту.');
  const assigned = requests.find(item => item.id === id && item.accepted_by === currentUser?.id && ['accepted','on_the_way'].includes(item.status));
  if (assigned) {
    await showContact(id);
    document.querySelector(`#requests-list [data-request-id="${CSS.escape(id)}"]`)?.scrollIntoView?.({block:'nearest',behavior:'smooth'});
  }
}

async function declineRequest(id) {
  const request = requests.find(item => item.id === id);
  if (!request || !canAccept(request)) return showToast('Эта заявка уже недоступна.');
  const identity = requestIdentityVersion;
  if (HAS_SUPABASE) {
    const {error} = await supabase.rpc('decline_request',{p_request_id:id});
    if (error) { await loadRequests(); return showToast(error.message || 'Не удалось отказаться.'); }
  } else {
    request.declined_by=[...new Set([...(request.declined_by || []),currentUser.id])]; saveDemoRequests();
  }
  // Immediately remove from this account's UI, even if the refresh fails.
  if (HAS_SUPABASE) { requestSnapshotVersion++; if (identity !== requestIdentityVersion) return; requests=requests.filter(item=>item.id!==id); }
  renderRequests(); renderRequestMarkers();
  await loadRequests();
  showToast('Заявка скрыта только для вас.');
}

async function releaseRequest(id) {
  const request=requests.find(item=>item.id===id && item.accepted_by===currentUser?.id && ['accepted','on_the_way'].includes(item.status));
  if (!request || roleView !== 'provider' || !canUseProviderMode()) return showToast('Заказ уже недоступен.');
  if (!confirm('Не договорились с клиентом? Заказ вернётся в общий список других мастеров и больше не будет показываться вам.')) return;
  const identity = requestIdentityVersion;
  if(HAS_SUPABASE){
    const {error}=await supabase.rpc('release_request',{p_request_id:id});
    if(error){await loadRequests();return showToast(error.message || 'Не удалось вернуть заявку.');}
    requestSnapshotVersion++; if (identity !== requestIdentityVersion) return;
    currentUser.active_count=Math.max(0,Number(currentUser.active_count||0)-1);
    requests=requests.filter(item=>item.id!==id);
  }else{
    request.declined_by=[...new Set([...(request.declined_by || []),currentUser.id])];
    request.status='open'; request.accepted_by=null; delete request.provider_name;delete request.provider_phone; saveDemoRequests();
  }
  renderRequests(); renderRequestMarkers();
  await loadRequests();
  showToast('Заказ снова открыт для других мастеров.');
}

async function changeRequestStatus(id, newStatus) {
  const identity=requestIdentityVersion;
  if (HAS_SUPABASE) {
    const { error } = await supabase.rpc('change_request_status', { p_request_id: id, p_new_status: newStatus });
    if (error) { await loadRequests(); return showToast(`Не удалось обновить статус: ${error.message}`); }
    requestSnapshotVersion++;
    if(identity!==requestIdentityVersion)return;
    if(newStatus==='completed'&&currentUser)currentUser.active_count=Math.max(0,Number(currentUser.active_count||0)-1);
    requests=requests.map(r=>r.id===id ? {...r,status:newStatus} : r);
    renderRequests();renderRequestMarkers();
  } else {
    const request = requests.find((item) => item.id === id);
    if (!request) return;
    request.status = newStatus;
    saveDemoRequests();
  }
  await loadRequests();
  showToast(`Статус: ${statusName(newStatus).toLowerCase()}.`);
}

async function cancelRequest(id) {
  if (!confirm('Отменить эту заявку?')) return;
  await changeRequestStatus(id, 'cancelled');
}

async function showContact(id) {
  const request = requests.find((item) => item.id === id);
  if (!request) return;
  if (HAS_SUPABASE) {
    const identity = requestIdentityVersion;
    const { data, error } = await supabase.rpc('get_counterparty_contact', { p_request_id: id });
    if (identity !== requestIdentityVersion || !requests.some(item => item.id === id && ['accepted','on_the_way','completed'].includes(item.status) && (item.created_by === currentUser?.id || item.accepted_by === currentUser?.id))) return;
    if (error) return showToast(`Контакт пока недоступен: ${error.message}`);
    const contact = Array.isArray(data) ? data[0] : data;
    if (!contact?.phone) return showToast('У пользователя пока не указан телефон.');
    const card = document.querySelector(`#requests-list [data-request-id="${CSS.escape(id)}"]`);
    if (card) {
      let block = card.querySelector('.request-contact');
      if (!block) { block = document.createElement('div'); block.className = 'request-contact'; card.appendChild(block); }
      block.innerHTML = `${escapeHtml(contact.full_name || 'Контакт')}: <a href="tel:${escapeHtml(contact.phone)}">${escapeHtml(contact.phone)}</a>`;
    }
  } else {
    let name = '', phone = '';
    if (currentUser?.id === request.created_by) { name = request.provider_name || 'Мастер'; phone = request.provider_phone || ''; }
    else { name = request.contact_name || 'Водитель'; phone = request.contact_phone || ''; }
    if (!phone) return showToast('В демо-профиле не указан телефон. Добавьте его в профиле.');
    const card = document.querySelector(`#requests-list [data-request-id="${CSS.escape(id)}"]`);
    if (card) {
      let block = card.querySelector('.request-contact');
      if (!block) { block = document.createElement('div'); block.className = 'request-contact'; card.appendChild(block); }
      block.innerHTML = `${escapeHtml(name)}: <a href="tel:${escapeHtml(phone)}">${escapeHtml(phone)}</a>`;
    }
  }
}

async function loadProfile(user) {
  if (!user) { currentUser = null; renderAccount(); return; }
  const { data, error } = await supabase.from('profiles').select('id, full_name, phone, role, is_approved').eq('id', user.id).maybeSingle();
  if (error) console.warn('Profile lookup:', error.message);
  if (accountId() !== user.id) return;
  const state=await supabase.rpc('my_provider_state');
  if(accountId()!==user.id)return;
  if(state.error)console.warn('Provider rights:',state.error.message);
  const metadata = user.user_metadata || {};
  currentUser = data || {
    id: user.id,
    full_name: metadata.full_name || user.email || 'Пользователь',
    phone: metadata.phone || '',
    role: metadata.role || 'driver',
    is_approved: false
  };
  currentUser.provider_rights=state.error ? [] : normalizedRights(state.data?.specialties);
  currentUser.active_count=state.error ? 0 : Number(state.data?.active_count||0);
  renderAccount();
  setRoleView(canUseProviderMode() ? 'provider' : 'driver');
  void refreshPrivileges();
}

function openAccount() {
  $('#account-modal').hidden = false;
  $('#auth-message').textContent = '';
  if (!HAS_SUPABASE) {
    $('#auth-forms').hidden = true;
    $('#signed-profile').hidden = true;
    $('#demo-profile').hidden = false;
    $('#demo-name').value = currentUser?.full_name || 'Гость';
    $('#demo-phone').value = currentUser?.phone || '';
    $('#demo-role').value = currentUser?.role || (roleView === 'provider' ? 'mechanic' : 'driver');
  } else if (session && currentUser) {
    $('#auth-forms').hidden = true;
    $('#demo-profile').hidden = true;
    $('#signed-profile').hidden = false;
  } else {
    $('#auth-forms').hidden = false;
    $('#demo-profile').hidden = true;
    $('#signed-profile').hidden = true;
    updateAuthMode();
  }
}

function closeAccount() { $('#account-modal').hidden = true; }

function updateAuthMode() {
  $('#signup-fields').hidden = !signupMode;
  $('#account-title').textContent = signupMode ? 'Создать аккаунт' : 'Войти в AVTO HELP';
  $('#account-copy').textContent = signupMode ? 'Выберите тип профиля. Мастер будет видеть заявки своей специализации.' : 'Войдите, чтобы публиковать заявки и принимать заказы.';
  $('#auth-submit span').textContent = signupMode ? 'Зарегистрироваться' : 'Войти';
  $('#auth-switch-label').textContent = signupMode ? 'Уже есть аккаунт?' : 'Впервые здесь?';
  $('#auth-switch').textContent = signupMode ? 'Войти' : 'Создать аккаунт';
  $('#auth-password').autocomplete = signupMode ? 'new-password' : 'current-password';
}

async function submitAuth(event) {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const email = String(form.get('email') || '').trim();
  const password = String(form.get('password') || '');
  $('#auth-submit').disabled = true;
  $('#auth-message').textContent = '';
  try {
    if (signupMode) {
      const fullName = String(form.get('name') || '').trim();
      const phone = String(form.get('phone') || '').trim();
      const role = String(form.get('role') || 'driver');
      if (!fullName) throw new Error('Введите имя.');
      const { data, error } = await supabase.auth.signUp({ email, password, options: { data: { full_name: fullName, phone, role } } });
      if (error) throw error;
      if (!data.session) {
        $('#auth-message').textContent = 'Аккаунт создан. Проверьте почту и подтвердите адрес, затем войдите.';
        signupMode = false;
        updateAuthMode();
      } else {
        setSession(data.session);
        await loadProfile(data.user);
        closeAccount();
        await loadRequests();
        showToast('Аккаунт создан. Добро пожаловать!');
      }
    } else {
      const { data, error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) throw error;
      setSession(data.session);
      await loadProfile(data.user);
      closeAccount();
      await loadRequests();
      showToast('Вы вошли в аккаунт.');
    }
  } catch (error) {
    $('#auth-message').textContent = error.message || 'Не удалось выполнить вход.';
  } finally {
    $('#auth-submit').disabled = false;
  }
}

async function logout() {
  if (HAS_SUPABASE) {
    const { error } = await supabase.auth.signOut();
    if (error) return showToast(error.message);
    setSession(null);
    currentUser = null;
  } else {
    localStorage.removeItem(DEMO_PROFILE_KEY);
    currentUser = null;
  }
  renderAccount();
  setRoleView('driver');
  closeAccount();
  await loadRequests();
  showToast('Вы вышли из профиля.');
}

function saveDemoProfile() {
  const role = $('#demo-role').value;
  const previousRole = currentUser?.role;
  const previousId = currentUser?.id;
  currentUser = {
    id: previousId || `demo-${role}`,
    full_name: $('#demo-name').value.trim() || 'Гость',
    phone: $('#demo-phone').value.trim(),
    role,
    is_approved: true
  };
  if (!previousId || previousRole !== role) currentUser.id = `demo-${role}`;
  localStorage.setItem(DEMO_PROFILE_KEY, JSON.stringify(currentUser));
  renderAccount();
  setRoleView(role === 'driver' ? 'driver' : 'provider');
  closeAccount();
  showToast('Демо-профиль сохранён на этом устройстве.');
}

function setLocateButtonLoading(isLoading) {
  const button = $('#locate-button');
  if (!button) return;
  button.disabled = isLoading;
  button.classList.toggle('is-loading', isLoading);
  button.setAttribute('aria-busy', String(isLoading));
  button.setAttribute('aria-label', isLoading ? 'Определяем местоположение' : 'Моё местоположение');
  button.title = isLoading ? 'Определяем местоположение…' : 'Моё местоположение';
}

function locateUser(silent = false) {
  if (!navigator.geolocation) {
    if (!silent) showToast('Этот браузер не поддерживает GPS.');
    return;
  }
  if (!silent) setLocateButtonLoading(true);
  navigator.geolocation.getCurrentPosition((position) => {
    // Every tap requests a fresh GPS fix, then moves and zooms the map to it.
    if (roleView === 'provider') {
      if (map) {
        map.stop();
        map.flyTo([position.coords.latitude, position.coords.longitude], LOCATION_ZOOM, {animate:true,duration:1.15});
      }
    } else {
      updateSelectedLocation(position.coords.latitude, position.coords.longitude);
    }
    if (!silent) {
      setLocateButtonLoading(false);
      showToast('Карта обновлена по GPS.');
    }
  }, (error) => {
    if (!silent) {
      setLocateButtonLoading(false);
      const message = error.code === 1 ? 'Разрешите доступ к местоположению в настройках браузера.' : 'Не удалось определить местоположение. Проверьте GPS и разрешения.';
      showToast(message);
    } else if (roleView === 'driver') {
      $('#map-subtitle').textContent = 'Выберите место поломки на карте';
      $('#location-prompt-text').textContent = 'GPS пока недоступен. Коснитесь карты, чтобы отметить точное место, или нажмите кнопку геолокации справа, чтобы попробовать ещё раз.';
    }
  }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 3000 });
}

async function handleRequestAction(button) {
  if (requestActionBusy) return;
  const {action,id}=button.dataset;
  button.disabled=true; requestActionBusy++;
  try {
    if(action==='accept') await acceptRequest(id);
    else if(action==='decline') await declineRequest(id);
    else if(action==='release') await releaseRequest(id);
    else if(action==='finish') {
      if (roleView==='provider' && canUseProviderMode() && confirm('Завершить этот заказ?')) await changeRequestStatus(id,'completed');
    }
    else if(action==='next-status'){
      const request=requests.find(item=>item.id===id);
      if(request && roleView==='provider' && canUseProviderMode())await changeRequestStatus(id,request.status==='accepted'?'on_the_way':'completed');
    }else if(action==='cancel')await cancelRequest(id);
    else if(action==='contact')await showContact(id);
    else if(action==='locate-order'){
      const request = requests.find(item=>item.id===id && item.accepted_by===currentUser?.id && ['accepted','on_the_way'].includes(item.status));
      if(request && map){ map.stop(); map.flyTo([Number(request.latitude),Number(request.longitude)],LOCATION_ZOOM); collapseSheet(); showToast('Карта центрирована на месте заказа.'); }
    }
  }catch(error){ console.warn(error);showToast('Не удалось выполнить действие. Проверьте соединение.'); }
  finally { requestActionBusy--;button.disabled=false; }
}
function wireEvents() {
  $('#account-open').addEventListener('click', openAccount);
  $('#account-close').addEventListener('click', closeAccount);
  $('#account-modal').addEventListener('click', (event) => { if (event.target === $('#account-modal')) closeAccount(); });
  $('#request-form').addEventListener('submit', createRequest);
  $('#locate-button').addEventListener('click', () => locateUser(false));
  $('#choose-location').addEventListener('click', () => { collapseSheet(); showToast('Коснитесь карты или передвиньте метку в нужное место.'); });
  $('#location-start').addEventListener('click', () => locateUser(false));
  $('#sheet-toggle').addEventListener('click', toggleSheet);
  $('#provider-sheet-toggle')?.addEventListener('click', toggleSheet);
  $('#description').addEventListener('input', (event) => { $('#description-count').textContent = `${event.target.value.length} / 700`; });
  $$('.role-tab').forEach((button) => button.addEventListener('click', () => setRoleView(button.dataset.roleView)));
  $$('.filter-chip').forEach((button) => button.addEventListener('click', () => {
    activeFilter = button.dataset.filter;
    $$('.filter-chip').forEach((chip) => chip.classList.toggle('is-active', chip === button));
    renderRequests();
    renderRequestMarkers();
  }));
  $('#requests-list').addEventListener('click', event => {
    const button = event.target.closest('[data-action]');
    if (button) void handleRequestAction(button);
  });
  $('#auth-switch').addEventListener('click', () => { signupMode = !signupMode; $('#auth-message').textContent = ''; updateAuthMode(); });
  $('#auth-form').addEventListener('submit', submitAuth);
  $('#save-demo-profile').addEventListener('click', saveDemoProfile);
  $('#demo-logout').addEventListener('click', logout);
  $('#account-logout').addEventListener('click', logout);
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeAccount(); });
}

async function initializeBackend() {
  if (!HAS_SUPABASE) {
    currentUser = getDemoProfile();
    requests = getDemoRequests();
    renderAccount();
    return;
  }
  try {
    const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
    supabase = createClient(CONFIG.supabaseUrl, CONFIG.supabaseAnonKey, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    setSession(data.session);
    if (session?.user) await loadProfile(session.user);
    else renderAccount();
    supabase.auth.onAuthStateChange((_event, newSession) => {
      const changed = setSession(newSession);
      if (!changed) return;
      const identity = requestIdentityVersion;
      // Run database calls outside Supabase's auth callback/lock.
      window.setTimeout(async () => {
        if (identity !== requestIdentityVersion) return;
        if (newSession?.user) await loadProfile(newSession.user);
        else { renderAccount(); setRoleView('driver'); }
        if (identity === requestIdentityVersion) await loadRequests();
      }, 0);
    });
  } catch (error) {
    console.error(error);
    showToast('Не удалось подключиться к Supabase. Проверьте настройки config.js.');
    supabase = null;
    currentUser = getDemoProfile();
    renderAccount();
  }
}

async function main() {
  wireEvents();
  syncLocationStep();
  await initializeBackend();
  await initializeMap();
  await loadRequests();
  startRequestRefresh();
  setRoleView(canUseProviderMode() ? 'provider' : 'driver');
  // Ask for GPS on first load; users can decline and pick a point manually.
  locateUser(true);
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('./sw.js').catch((error) => console.warn('Service worker:', error));
  }
}

main();
