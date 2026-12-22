const CONFIG = window.APP_CONFIG || {};
const HAS_SUPABASE = Boolean(CONFIG.supabaseUrl && CONFIG.supabaseAnonKey);
const HAS_GOOGLE_MAPS = Boolean(CONFIG.googleMapsApiKey);
const DEMO_REQUESTS_KEY = 'avtohelp-demo-requests-v1';
const DEMO_PROFILE_KEY = 'avtohelp-demo-profile-v1';
const DEFAULT_CENTER = { lat: 48.0196, lng: 66.9237 };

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

function updateSelectedLocation(lat, lng, pan = true) {
  selectedLocation = { lat: Number(lat), lng: Number(lng) };
  const readable = `${selectedLocation.lat.toFixed(5)}, ${selectedLocation.lng.toFixed(5)}`;
  $('#coordinates-label').textContent = `Выбрано: ${readable}`;
  $('#form-location').textContent = readable;

  if (mapType === 'google' && map) {
    if (!selectedMarker) {
      selectedMarker = new google.maps.Marker({ map, draggable: true, title: 'Место поломки', icon: { path: google.maps.SymbolPath.BACKWARD_CLOSED_ARROW, scale: 6, fillColor: '#2478c5', fillOpacity: 1, strokeColor: '#ffffff', strokeWeight: 2 } });
      selectedMarker.addListener('dragend', (event) => updateSelectedLocation(event.latLng.lat(), event.latLng.lng(), false));
    }
    selectedMarker.setPosition(selectedLocation);
    if (pan) map.panTo(selectedLocation);
  } else if (mapType === 'leaflet' && map) {
    if (!selectedMarker) {
      selectedMarker = L.marker([selectedLocation.lat, selectedLocation.lng], { draggable: true }).addTo(map);
      selectedMarker.bindPopup('Место поломки');
      selectedMarker.on('dragend', (event) => {
        const point = event.target.getLatLng();
        updateSelectedLocation(point.lat, point.lng, false);
      });
    }
    selectedMarker.setLatLng([selectedLocation.lat, selectedLocation.lng]);
    if (pan) map.panTo([selectedLocation.lat, selectedLocation.lng]);
  }
}

function googleMapsLoaded() {
  return new Promise((resolve, reject) => {
    if (window.google?.maps) return resolve();
    const callbackName = '__avtoHelpGoogleReady';
    const timeout = setTimeout(() => reject(new Error('Google Maps не загрузилась. Проверьте API-ключ и ограничения ключа.')), 12000);
    window[callbackName] = () => { clearTimeout(timeout); resolve(); };
    const script = document.createElement('script');
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(CONFIG.googleMapsApiKey)}&callback=${callbackName}&language=ru&region=KZ`;
    script.async = true;
    script.defer = true;
    script.onerror = () => { clearTimeout(timeout); reject(new Error('Не удалось загрузить Google Maps.')); };
    document.head.appendChild(script);
  });
}

function addMapClickHandler() {
  if (mapType === 'google') {
    map.addListener('click', (event) => updateSelectedLocation(event.latLng.lat(), event.latLng.lng()));
  } else if (mapType === 'leaflet') {
    map.on('click', (event) => updateSelectedLocation(event.latlng.lat, event.latlng.lng));
  }
}

async function initializeMap() {
  const element = $('#map');
  if (HAS_GOOGLE_MAPS) {
    try {
      await googleMapsLoaded();
      map = new google.maps.Map(element, {
        center: DEFAULT_CENTER,
        zoom: 5,
        mapTypeControl: false,
        streetViewControl: false,
        fullscreenControl: true,
        clickableIcons: false,
        mapId: undefined
      });
      mapType = 'google';
      addMapClickHandler();
      setNotice('Google Карта подключена. Нажмите на карту, чтобы отметить поломку.');
      setTimeout(() => setNotice('', false), 4200);
      renderRequestMarkers();
      return;
    } catch (error) {
      console.warn(error);
      setNotice(`${error.message} Временно показывается OpenStreetMap.`);
      setTimeout(() => setNotice('', false), 7000);
    }
  } else {
    setNotice('Демо-карта OpenStreetMap. Для Google Maps добавьте API-ключ в config.js.');
    setTimeout(() => setNotice('', false), 6000);
  }

  if (!window.L) {
    setNotice('Не удалось загрузить карту. Проверьте подключение к интернету.');
    return;
  }
  map = L.map(element, { zoomControl: true }).setView([DEFAULT_CENTER.lat, DEFAULT_CENTER.lng], 5);
  mapType = 'leaflet';
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap'
  }).addTo(map);
  addMapClickHandler();
  renderRequestMarkers();
}

function clearRequestMarkers() {
  requestMarkers.forEach((marker) => {
    if (mapType === 'google') marker.setMap(null);
    else if (mapType === 'leaflet') map.removeLayer(marker);
  });
  requestMarkers = [];
}

function renderRequestMarkers() {
  if (!map || !mapType) return;
  clearRequestMarkers();
  const visible = requests.filter((request) => ['open', 'accepted', 'on_the_way'].includes(request.status));
  visible.forEach((request) => {
    if (!Number.isFinite(Number(request.latitude)) || !Number.isFinite(Number(request.longitude))) return;
    const position = { lat: Number(request.latitude), lng: Number(request.longitude) };
    const title = `${specialtyName(request.specialty)} · ${request.vehicle || 'Автомобиль'}`;
    const description = escapeHtml((request.description || '').slice(0, 120));
    if (mapType === 'google') {
      const marker = new google.maps.Marker({
        map,
        position,
        title,
        icon: { path: google.maps.SymbolPath.CIRCLE, scale: 8, fillColor: request.status === 'open' ? '#f0a928' : '#16856b', fillOpacity: 1, strokeColor: '#ffffff', strokeWeight: 2 }
      });
      const popup = new google.maps.InfoWindow({ content: `<div style="min-width:140px"><b>${escapeHtml(title)}</b><p style="margin:5px 0 0;color:#647785">${description}</p></div>` });
      marker.addListener('click', () => popup.open({ map, anchor: marker }));
      requestMarkers.push(marker);
    } else {
      const marker = L.circleMarker([position.lat, position.lng], {
        radius: 8,
        color: '#ffffff',
        weight: 2,
        fillColor: request.status === 'open' ? '#f0a928' : '#16856b',
        fillOpacity: 1
      }).addTo(map);
      marker.bindPopup(`<b>${escapeHtml(title)}</b><p>${description}</p>`);
      requestMarkers.push(marker);
    }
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
  const name = currentUser?.full_name || 'Гость';
  $('#account-label').textContent = name.length > 16 ? `${name.slice(0, 15)}…` : name;
  $('#avatar').textContent = name.trim().charAt(0).toUpperCase() || 'Г';
  $('#profile-avatar').textContent = name.trim().charAt(0).toUpperCase() || 'П';
  $('#profile-name').textContent = name;
  $('#profile-role').textContent = roleName(currentUser?.role || 'driver');
  $('#profile-phone').textContent = currentUser?.phone || 'Телефон не указан';
  $('#connection-pill span').textContent = HAS_SUPABASE ? 'Общая база подключена' : 'Демо-режим';
  $('#connection-pill i').style.background = HAS_SUPABASE ? '#53c49e' : '#f4b942';
}

function setRoleView(view) {
  roleView = view;
  $$('.role-tab').forEach((button) => button.classList.toggle('is-active', button.dataset.roleView === view));
  $('#create-panel').hidden = view !== 'driver';
  $('#provider-panel').hidden = view !== 'provider';
  $('#map-subtitle').textContent = view === 'driver' ? 'Выберите место поломки' : 'Открытые заявки специалистов';
  $('#requests-title').textContent = view === 'driver' ? 'Последние заявки' : 'Доступные заказы';
  if (!HAS_SUPABASE && currentUser) {
    const nextRole = view === 'driver' ? 'driver' : (currentUser.role === 'electrician' ? 'electrician' : 'mechanic');
    if (currentUser.role !== nextRole) currentUser.id = `demo-${nextRole}`;
    currentUser.role = nextRole;
    currentUser.is_approved = true;
    localStorage.setItem(DEMO_PROFILE_KEY, JSON.stringify(currentUser));
    renderAccount();
  }
  updateProviderNotice();
  renderRequests();
}

function updateProviderNotice() {
  const note = $('#provider-note');
  if (roleView !== 'provider') return;
  if (!currentUser) {
    note.innerHTML = '<b>Вы вошли как гость.</b><span>Откройте профиль и выберите режим мастера. Для реальных заказов потребуется регистрация.</span>';
  } else if (!['mechanic', 'electrician'].includes(currentUser.role)) {
    note.innerHTML = '<b>Профиль водителя.</b><span>Чтобы принимать реальные заказы, зарегистрируйтесь как автомеханик или автоэлектрик.</span>';
  } else if (HAS_SUPABASE && !currentUser.is_approved) {
    note.innerHTML = '<b>Профиль ожидает проверки.</b><span>После подтверждения администратором вы сможете принимать заявки.</span>';
  } else {
    note.innerHTML = `<b>Вы работаете как: ${escapeHtml(roleName(currentUser.role))}.</b><span>На карте и в списке показаны активные заявки. Принятую заявку можно обновлять по статусу.</span>`;
  }
}

async function loadRequests() {
  if (HAS_SUPABASE && supabase) {
    try {
      const { data, error } = await supabase.rpc('list_requests');
      if (error) throw error;
      requests = data || [];
    } catch (error) {
      console.error(error);
      showToast('Не удалось загрузить заявки. Проверьте SQL-схему Supabase.');
      requests = [];
    }
  } else {
    requests = getDemoRequests();
  }
  renderRequests();
  renderRequestMarkers();
}

function canAccept(request) {
  if (request.status !== 'open') return false;
  if (currentUser && request.created_by === currentUser.id) return false;
  if (HAS_SUPABASE) return Boolean(session && currentUser && currentUser.is_approved && currentUser.role === request.specialty);
  return Boolean(currentUser && currentUser.role === request.specialty);
}

function getRequestCard(request) {
  const isOwner = currentUser && request.created_by === currentUser.id;
  const isAcceptedProvider = currentUser && request.accepted_by === currentUser.id;
  let action = '';
  if (canAccept(request)) {
    action = `<button class="small-action" data-action="accept" data-id="${escapeHtml(request.id)}" type="button">Принять заказ</button>`;
  } else if (request.status === 'accepted' && isAcceptedProvider) {
    action = `<div class="action-group"><button class="small-action secondary" data-action="contact" data-id="${escapeHtml(request.id)}" type="button">Контакт</button><button class="small-action" data-action="next-status" data-id="${escapeHtml(request.id)}" type="button">В пути</button></div>`;
  } else if (request.status === 'on_the_way' && isAcceptedProvider) {
    action = `<div class="action-group"><button class="small-action secondary" data-action="contact" data-id="${escapeHtml(request.id)}" type="button">Контакт</button><button class="small-action" data-action="next-status" data-id="${escapeHtml(request.id)}" type="button">Завершить</button></div>`;
  } else if (request.status === 'open' && isOwner) {
    action = `<button class="small-action secondary" data-action="cancel" data-id="${escapeHtml(request.id)}" type="button">Отменить</button>`;
  } else if (request.status === 'accepted' && isOwner) {
    action = `<button class="small-action secondary" data-action="contact" data-id="${escapeHtml(request.id)}" type="button">Контакт мастера</button>`;
  } else if (request.status === 'on_the_way' && isOwner) {
    action = `<button class="small-action secondary" data-action="contact" data-id="${escapeHtml(request.id)}" type="button">Контакт мастера</button>`;
  }

  const statusClass = request.status === 'open' ? 'open' : request.status === 'completed' ? 'completed' : 'accepted';
  const mine = isOwner ? '<span class="request-time">ваша заявка</span>' : '';
  return `<article class="request-card">
    <div class="request-topline"><span class="request-type">${request.specialty === 'mechanic' ? '🔧' : '⚡'} ${specialtyName(request.specialty)}</span><span class="request-time">${shortTime(request.created_at)} ${mine}</span></div>
    <h3 class="request-vehicle">${escapeHtml(request.vehicle || 'Автомобиль не указан')}</h3>
    <p class="request-description">${escapeHtml(request.description || '')}</p>
    <div class="request-meta"><span class="status-pill ${statusClass}">${statusName(request.status)}</span>${action}</div>
  </article>`;
}

function renderRequests() {
  const list = $('#requests-list');
  let visible = requests.filter((request) => request.status !== 'cancelled');
  if (roleView === 'provider') {
    visible = visible.filter((request) => activeFilter === 'all' || request.specialty === activeFilter);
    visible = visible.filter((request) => request.status !== 'completed');
  }
  visible.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  $('#request-count').textContent = String(visible.length);
  if (!visible.length) {
    list.innerHTML = '<div class="empty-state"><span class="empty-icon">⌖</span><b>Пока заявок нет</b><small>Новые объявления появятся здесь</small></div>';
    return;
  }
  list.innerHTML = visible.map(getRequestCard).join('');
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
  if (HAS_SUPABASE && currentUser?.role !== 'driver') {
    return showToast('Создавать заявки может профиль водителя.');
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
  if (map && selectedLocation) {
    if (mapType === 'google') map.panTo(selectedLocation);
    else map.panTo([selectedLocation.lat, selectedLocation.lng]);
  }
}

async function acceptRequest(id) {
  const request = requests.find((item) => item.id === id);
  if (!request) return;
  if (!currentUser) {
    openAccount();
    return showToast('Войдите как мастер, чтобы принять заказ.');
  }
  if (currentUser.role !== request.specialty) return showToast(`Эта заявка предназначена: ${specialtyName(request.specialty).toLowerCase()}.`);
  if (HAS_SUPABASE) {
    const { error } = await supabase.rpc('accept_request', { p_request_id: id });
    if (error) return showToast(error.message.includes('already') ? 'Эту заявку уже приняли.' : `Не удалось принять: ${error.message}`);
  } else {
    if (request.status !== 'open') return showToast('Эту заявку уже приняли.');
    request.status = 'accepted';
    request.accepted_by = currentUser.id;
    request.provider_name = currentUser.full_name;
    request.provider_phone = currentUser.phone;
    saveDemoRequests();
  }
  await loadRequests();
  showToast('Заказ принят. Теперь можно связаться с заказчиком.');
}

async function changeRequestStatus(id, newStatus) {
  if (HAS_SUPABASE) {
    const { error } = await supabase.rpc('change_request_status', { p_request_id: id, p_new_status: newStatus });
    if (error) return showToast(`Не удалось обновить статус: ${error.message}`);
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
    const { data, error } = await supabase.rpc('get_counterparty_contact', { p_request_id: id });
    if (error) return showToast(`Контакт пока недоступен: ${error.message}`);
    const contact = Array.isArray(data) ? data[0] : data;
    if (!contact?.phone) return showToast('У пользователя пока не указан телефон.');
    const card = document.querySelector(`[data-id="${CSS.escape(id)}"]`)?.closest('.request-card');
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
    const card = document.querySelector(`[data-id="${CSS.escape(id)}"]`)?.closest('.request-card');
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
  const metadata = user.user_metadata || {};
  currentUser = data || {
    id: user.id,
    full_name: metadata.full_name || user.email || 'Пользователь',
    phone: metadata.phone || '',
    role: metadata.role || 'driver',
    is_approved: false
  };
  renderAccount();
  setRoleView(currentUser.role === 'driver' ? 'driver' : 'provider');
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
        session = data.session;
        await loadProfile(data.user);
        closeAccount();
        await loadRequests();
        showToast('Аккаунт создан. Добро пожаловать!');
      }
    } else {
      const { data, error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) throw error;
      session = data.session;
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
    session = null;
    currentUser = null;
  } else {
    localStorage.removeItem(DEMO_PROFILE_KEY);
    currentUser = null;
  }
  renderAccount();
  setRoleView('driver');
  closeAccount();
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

function locateUser(silent = false) {
  if (!navigator.geolocation) {
    if (!silent) showToast('Этот браузер не поддерживает GPS.');
    return;
  }
  if (!silent) {
    $('#locate-button').disabled = true;
    $('#locate-button').textContent = 'Определяем…';
  }
  navigator.geolocation.getCurrentPosition((position) => {
    updateSelectedLocation(position.coords.latitude, position.coords.longitude);
    if (!silent) {
      $('#locate-button').disabled = false;
      $('#locate-button').innerHTML = '<span>◎</span> Моё место';
      showToast('Ваше местоположение отмечено.');
    }
  }, (error) => {
    if (!silent) {
      $('#locate-button').disabled = false;
      $('#locate-button').innerHTML = '<span>◎</span> Моё место';
      const message = error.code === 1 ? 'Разрешите доступ к местоположению в настройках браузера.' : 'Не удалось определить местоположение. Проверьте GPS и разрешения.';
      showToast(message);
    } else {
      $('#map-subtitle').textContent = 'Разрешите GPS или отметьте место вручную';
    }
  }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 });
}

function wireEvents() {
  $('#account-open').addEventListener('click', openAccount);
  $('#account-close').addEventListener('click', closeAccount);
  $('#account-modal').addEventListener('click', (event) => { if (event.target === $('#account-modal')) closeAccount(); });
  $('#request-form').addEventListener('submit', createRequest);
  $('#locate-button').addEventListener('click', locateUser);
  $('#choose-location').addEventListener('click', () => { $('#map').scrollIntoView({ behavior: 'smooth', block: 'center' }); showToast('Нажмите на карту, чтобы поставить метку.'); });
  $('#description').addEventListener('input', (event) => { $('#description-count').textContent = `${event.target.value.length} / 700`; });
  $$('.role-tab').forEach((button) => button.addEventListener('click', () => setRoleView(button.dataset.roleView)));
  $$('.filter-chip').forEach((button) => button.addEventListener('click', () => {
    activeFilter = button.dataset.filter;
    $$('.filter-chip').forEach((chip) => chip.classList.toggle('is-active', chip === button));
    renderRequests();
  }));
  $('#requests-list').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const { action, id } = button.dataset;
    button.disabled = true;
    try {
      if (action === 'accept') await acceptRequest(id);
      else if (action === 'next-status') {
        const request = requests.find((item) => item.id === id);
        if (request) await changeRequestStatus(id, request.status === 'accepted' ? 'on_the_way' : 'completed');
      } else if (action === 'cancel') await cancelRequest(id);
      else if (action === 'contact') await showContact(id);
    } finally { button.disabled = false; }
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
    session = data.session;
    if (session?.user) await loadProfile(session.user);
    else renderAccount();
    supabase.auth.onAuthStateChange(async (_event, newSession) => {
      session = newSession;
      if (newSession?.user) await loadProfile(newSession.user);
      else { currentUser = null; renderAccount(); }
      await loadRequests();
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
  await initializeBackend();
  await initializeMap();
  await loadRequests();
  if (currentUser?.role && currentUser.role !== 'driver') setRoleView('provider');
  else setRoleView('driver');
  // Ask for GPS on first load; users can decline and pick a point manually.
  locateUser(true);
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('./sw.js').catch((error) => console.warn('Service worker:', error));
  }
}

main();
