const config = window.APP_CONFIG || {};
const $ = id => document.getElementById(id);
const pageSize = 50;
const roles = {driver:'Водитель', mechanic:'Автомеханик', electrician:'Автоэлектрик'};
const statuses = {open:'Ищет мастера', accepted:'Принята', on_the_way:'В пути', completed:'Выполнена', cancelled:'Отменена / скрыта'};
const activeStatuses = new Set(['open','accepted','on_the_way']);
let db, access = null, session = null, generation = 0, refreshing = false, queued = false, changing = false;
let section = 'users', usersPage = 0, ordersPage = 0, usersSearch = '', ordersSearch = '', orderStatus = 'all';
let map, layer, mapHasCentered = false;
let lastUsersKey = null, lastOrdersKey = null;
function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text != null) e.textContent = String(text);
  if (cls) e.className = cls;
  return e;
}
function note(text = '', error = false) {
  $('notice').textContent = text; $('notice').classList.toggle('error',error);
}
function showGate(title, copy, retry = false) {
  $('gate').hidden = false; $('dashboard').hidden = true;
  $('gate-title').textContent = title; $('gate-copy').textContent = copy;
  $('retry').hidden = !retry; $('gate-link').hidden = false;
  $('role-badge').hidden = true; $('logout').hidden = !session;
  $('users-list').replaceChildren(); $('orders-list').replaceChildren();
  layer?.clearLayers(); access = null; lastUsersKey = lastOrdersKey = null;
}
function showDashboard(level) {
  access = level; $('dashboard').hidden = false; $('gate').hidden = true;
  $('role-badge').textContent = level === 'owner' ? 'Главный администратор' : 'Администратор';
  $('role-badge').hidden = false; $('logout').hidden = false;
}
async function rpc(name, params = {}) {
  const {data,error} = await db.rpc(name,params);
  if (error) throw error;
  return data;
}
function action(label, klass, fn) {
  const b = el('button',label,klass); b.type='button';
  b.addEventListener('click',()=>perform(b,fn));
  return b;
}
async function perform(button, fn) {
  if (changing || !access) return;
  changing = true; button.disabled = true;
  const id = generation; let shouldRefresh = true;
  try {
    const result = await fn();
    if (result === false) shouldRefresh = false;
    else if (id===generation) note('Изменение сохранено.');
  } catch(e) {
    if (id===generation) note(e.message || 'Не удалось выполнить действие.',true);
  } finally {
    changing = false; button.disabled = false;
    if (id===generation && shouldRefresh) await refresh(true);
  }
}
function badge(text, kind='') { return el('span',text,'badge '+kind); }
function renderUsers(rows) {
  const box=$('users-list');box.replaceChildren();
  if(!rows.length)box.append(el('p','Пользователи не найдены.','empty'));
  $('users-prev').disabled=usersPage===0;
  $('users-next').disabled=rows.length<=pageSize;
  $('users-page').textContent='Страница '+(usersPage+1);
  for(const u of rows.slice(0,pageSize)){
    const card=el('article',null,'card');card.append(el('h3',u.full_name||'Без имени'));
    const rights=['mechanic','electrician'].filter(s=>Array.isArray(u.specialties)&&u.specialties.includes(s));
    const tags=el('div',null,'badges');
    tags.append(badge('Водитель'));
    rights.forEach(s=>tags.append(badge('✓ '+roles[s],'good')));
    if(['mechanic','electrician'].includes(u.role)&&!rights.includes(u.role))tags.append(badge('Запрошено: '+roles[u.role],'warn'));
    if(u.admin_level)tags.append(badge(u.admin_level==='owner'?'Главный админ':'Админ','owner'));
    card.append(tags,el('p',u.email||'Нет email'),el('p',u.phone||'Нет телефона','meta'));
    const section=el('div',null,'permission-controls');
    for(const specialty of ['mechanic','electrician']){
      const granted=rights.includes(specialty);
      const line=el('div',null,'permission-row');
      const label=el('div',null,'permission-label');
      label.append(el('b',roles[specialty]),el('small',granted?'Доступ выдан':'Нет доступа'));
      line.append(label);
      if(access==='owner'||u.role===specialty){
        line.append(action(granted?'Отозвать':'Назначить',granted?'danger':'',async()=>{
          if(granted&&!confirm('Отозвать доступ: '+roles[specialty]+'?'))return false;
          if(!granted&&!confirm('Выдать доступ: '+roles[specialty]+'?'))return false;
          await rpc('admin_set_specialty',{p_user_id:u.user_id,p_specialty:specialty,p_enabled:!granted});
        }));
      }
      section.append(line);
    }
    const adminLine=el('div',null,'permission-row');
    const label=el('div',null,'permission-label');
    label.append(el('b','Администратор'),el('small',u.admin_level==='owner'?'Главный администратор':u.admin_level?'Доступ выдан':'Нет доступа'));
    adminLine.append(label);
    if(access==='owner'&&u.admin_level!=='owner'){
      adminLine.append(action(u.admin_level?'Отозвать':'Назначить',u.admin_level?'danger':'secondary',async()=>{
        if(!confirm(u.admin_level?'Снять права администратора?':'Дать этому аккаунту права администратора?'))return false;
        await rpc('admin_set_admin',{p_user_id:u.user_id,p_enabled:!u.admin_level});
      }));
    }
    section.append(adminLine);card.append(section);box.append(card);
  }
}

function setupMap(){
  if(map) return;
  if(!window.L){$('admin-map').hidden=true;$('map-fallback').hidden=false;return;}
  try{
    map=L.map($('admin-map')).setView([48.0196,66.9237],5);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'&copy; OpenStreetMap'}).addTo(map);
    layer=L.layerGroup().addTo(map);
  }catch(e){map=null;layer=null;$('admin-map').hidden=true;$('map-fallback').hidden=false;}
}
function renderOrders(rows){
  const box=$('orders-list'); box.replaceChildren();
  setupMap(); layer?.clearLayers();
  const positions=[];
  if(!rows.length)box.append(el('p','Заявки не найдены.','empty'));
  $('orders-prev').disabled=ordersPage===0;
  $('orders-next').disabled=rows.length<=pageSize;
  $('orders-page').textContent='Страница '+(ordersPage+1);
  for(const r of rows.slice(0,pageSize)){
    const card=el('article',null,'card');
    card.append(el('h3',r.vehicle || 'Автомобиль'));
    const tags=el('div',null,'badges');tags.append(badge(roles[r.specialty]||r.specialty),badge(statuses[r.status]||r.status,activeStatuses.has(r.status)?'good':''));
    card.append(tags,el('p',r.description||''),el('p','Водитель: '+(r.driver_name||'—')+' · Мастер: '+(r.master_name||'—'),'meta'));
    const date=new Date(r.created_at);
    card.append(el('p',(isNaN(date.getTime())?'':date.toLocaleString('ru-RU'))+' · ID '+r.request_id,'meta'));
    const actions=el('div',null,'card-actions');
    const lat=Number(r.latitude), lng=Number(r.longitude);
    if(layer && activeStatuses.has(r.status) && r.latitude!=null && r.longitude!=null && Number.isFinite(lat)&&Number.isFinite(lng)){
      positions.push([lat,lng]);
      const marker=L.circleMarker([lat,lng],{radius:8,color:'#fff',weight:2,fillColor:r.status==='open'?'#e4a127':'#176b5c',fillOpacity:1}).addTo(layer);
      const popup=el('div'); popup.append(el('b',r.vehicle),el('p',r.description)); marker.bindPopup(popup);
      actions.append(action('На карте','secondary',async()=>{map.setView([lat,lng],16);marker.openPopup(); $('admin-map').scrollIntoView({behavior:'smooth'}); return false;}));
    }
    const history=el('div',null,'card'); history.hidden=true;
    actions.append(action('История мастеров','secondary',async()=>{
      if(!history.hidden){history.hidden=true;history.replaceChildren();return false;}
      const identity=generation;
      const events=await rpc('admin_request_history',{p_request_id:r.request_id});
      if(identity!==generation||!access)return false;
      history.replaceChildren(el('h3','История предложений'));
      const labels={accepted:'Принял заказ',declined:'Отказался',not_agreed:'Не договорились — вернул заказ'};
      for(const e of events||[]){
        const d=new Date(e.created_at);
        history.append(el('p',e.master_name+' · '+(labels[e.action]||e.action)+' · '+(isNaN(d.getTime())?'':d.toLocaleString('ru-RU')),'meta'));
      }
      if(!events?.length)history.append(el('p','Пока нет действий после перехода на v8.','meta'));
      history.hidden=false;return false;
    }));
    if(r.status!=='cancelled')actions.append(action('Удалить с карты','danger',async()=>{
      if(!confirm('Скрыть эту заявку из карты и списка пользователей? Данные останутся в истории администратора.'))return false;
      await rpc('admin_remove_request',{p_request_id:r.request_id});
    }));
    if(actions.children.length)card.append(actions);card.append(history);box.append(card);
  }
  if(map){
    map.invalidateSize();
    if(positions.length&&!mapHasCentered){map.fitBounds(positions,{padding:[25,25],maxZoom:14});mapHasCentered=true;}
  }
}
async function refresh(force=false){
  if(!db||changing){if(force)queued=true;return;}
  if(refreshing){if(force)queued=true;return;}
  refreshing=true;
  const id=generation, view=section, uPage=usersPage, oPage=ordersPage;
  const uQuery=usersSearch, oQuery=ordersSearch, status=orderStatus;
  try{
    if(!session){showGate('Войдите в аккаунт','Сначала войдите в свой аккаунт AVTO HELP.');return;}
    const level=await rpc('admin_role');
    if(id!==generation)return;
    if(level!=='admin'&&level!=='owner'){showGate('Доступ закрыт','Вашему аккаунту не назначены права администратора.');return;}
    showDashboard(level);
    if(view==='users'){
      const rows=await rpc('admin_list_users_v9',{p_search:uQuery,p_limit:pageSize+1,p_offset:uPage*pageSize});
      if(id===generation&&view===section&&uPage===usersPage&&uQuery===usersSearch){
        const key=JSON.stringify([level,uPage,uQuery,rows]);
        if(key!==lastUsersKey){renderUsers(rows||[]);lastUsersKey=key;}
      }
    }else{
      const rows=await rpc('admin_list_requests',{p_search:oQuery,p_status:status,p_limit:pageSize+1,p_offset:oPage*pageSize});
      if(id===generation&&view===section&&oPage===ordersPage&&oQuery===ordersSearch&&status===orderStatus){
        const key=JSON.stringify([level,oPage,oQuery,status,rows]);
        if(key!==lastOrdersKey){renderOrders(rows||[]);lastOrdersKey=key;}
      }
    }
  }catch(e){
    if(id===generation)showGate('Проверка не пройдена','Доступ или соединение недоступны. Проверьте выполнение SQL-миграции и повторите.',true);
    console.warn('Admin refresh',e);
  }finally{
    refreshing=false;
    if(queued){queued=false;void refresh();}
  }
}
function setSection(s){
  section=s;
  $('users-panel').hidden=s!=='users';$('orders-panel').hidden=s!=='orders';
  $('tab-users').setAttribute('aria-selected',String(s==='users'));$('tab-orders').setAttribute('aria-selected',String(s==='orders'));
  if(s==='orders')map?.invalidateSize();
  void refresh(true);
}
function setSession(s){
  const changed=(s?.user?.id??null)!==(session?.user?.id??null);
  session=s;
  if(changed){generation++;usersPage=ordersPage=0;showGate('Проверяем аккаунт…','Доступ только у назначенных администраторов.');}
  return changed;
}
async function init(){
  $('tab-users').onclick=()=>setSection('users'); $('tab-orders').onclick=()=>setSection('orders');
  $('refresh').onclick=()=>refresh(true);$('retry').onclick=()=>refresh(true);
  $('user-search').onsubmit=e=>{e.preventDefault();usersSearch=$('user-query').value.trim();usersPage=0;void refresh(true);};
  $('order-search').onsubmit=e=>{e.preventDefault();ordersSearch=$('order-query').value.trim();orderStatus=$('order-status').value;ordersPage=0;mapHasCentered=false;void refresh(true);};
  $('order-status').onchange=()=>{$('order-search').requestSubmit();};
  $('users-prev').onclick=()=>{usersPage=Math.max(0,usersPage-1);void refresh(true);};
  $('users-next').onclick=()=>{usersPage++;void refresh(true);};
  $('orders-prev').onclick=()=>{ordersPage=Math.max(0,ordersPage-1);mapHasCentered=false;void refresh(true);};
  $('orders-next').onclick=()=>{ordersPage++;mapHasCentered=false;void refresh(true);};
  $('logout').onclick=async()=>{try{const {error}=await db.auth.signOut();if(error)throw error;setSession(null);await refresh(true);}catch(e){note(e.message,true);}};
  if(!config.supabaseUrl||!config.supabaseAnonKey){showGate('База не подключена','Проверьте config.js; демонстрационный режим не даёт прав администратора.');return;}
  try{
    const {createClient}=await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
    db=createClient(config.supabaseUrl,config.supabaseAnonKey,{auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}});
    const {data,error}=await db.auth.getSession();if(error)throw error;setSession(data.session);
    db.auth.onAuthStateChange((_e,s)=>{if(setSession(s))setTimeout(()=>refresh(true),0);});
    await refresh(true);
    setInterval(()=>{if(!document.hidden&&navigator.onLine!==false&&!changing)void refresh();},15000);
    document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refresh(true);});
    window.addEventListener('online',()=>refresh(true));
  }catch(e){console.warn(e);showGate('Не удалось подключиться','Проверьте интернет и config.js, затем обновите страницу.');}
}
init();
