const $ = s => document.querySelector(s);
// 统一 JSON 读取：HTTP 错误直接抛出，避免把 {error:...} 当成正常数据渲染清空页面
async function getJson(url){
  const r = await fetch(url);
  if(!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
const SUIT_SYM = { s:'♠', h:'♥', d:'♦', c:'♣' };
const SUIT_FROM_SYMBOL = { '♠':'s','♥':'h','♦':'d','♣':'c' };
const PHASE_LABEL = { preflop:'Pre-flop', flop:'Flop', turn:'Turn', river:'River', showdown:'Showdown', done:'Showdown' };
const RANK_SYM = {10:'T',11:'J',12:'Q',13:'K',14:'A'};
// 引擎给的格式如 "Flush (14,13)" → { name:'Flush', detail:'A K' }
function handLabel(raw){
  if(!raw) return null;
  const str = String(raw);
  const m = str.match(/^(.*?)\s*\(([^)]*)\)$/);
  const name = (m ? m[1] : str).trim();
  const detail = m ? m[2].split(',').map(x=>RANK_SYM[x]||x.trim()).join(' ') : '';
  return { name, detail };
}

function clockTick(){
  const d = new Date();
  const p = n => String(n).padStart(2,'0');
  $('#clock').textContent = `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
setInterval(clockTick,1000); clockTick();

// 扑克牌渲染：兼容 "As" 与 "A♠" 两种格式
function cardFace(card, lit){
  if(!card) return '';
  let rank = card.slice(0,-1), suit = card.slice(-1);
  if(SUIT_FROM_SYMBOL[suit]) suit = SUIT_FROM_SYMBOL[suit];
  const label = ({11:'J',12:'Q',13:'K',14:'A'})[rank] || rank;
  const col = (suit==='d'||suit==='h') ? 'red' : 'black';
  return `<div class="card-face ${col}${lit?' lit':''}"><span class="r">${label}</span><span class="s">${SUIT_SYM[suit]||suit}</span></div>`;
}
function cardBack(){ return '<div class="card-back"></div>'; }

// Tab 切换
const tabs = document.querySelectorAll('nav button');
tabs.forEach(b => b.addEventListener('click', () => {
  tabs.forEach(x=>x.classList.remove('on'));
  b.classList.add('on');
  ['live','results','rank','replay'].forEach(id=>$('#'+id).classList.add('hidden'));
  $('#'+b.dataset.tab).classList.remove('hidden');
  if(b.dataset.tab==='results') loadResults(true);
  if(b.dataset.tab==='rank') loadRank();
  if(b.dataset.tab==='replay') loadHands();
}));

// ── 多桌实时渲染 ────────────────────────────────────
let currentTid = null;
let selectedTid = null;         // 用户手动选中的赛事；为空则自动跟随进行中的赛事
const tableStates = new Map();  // tableNo -> 最近一帧 table_state
const tableAnim = new Map();    // tableNo -> { prevPot, prevHandId }
const seatCount = 6;            // 每张圆形牌桌固定 6 个座位列
let expandedTable = 1;          // 当前展开的桌号（手风琴：一次只看一桌）
let userPickedTable = false;    // 用户是否手动选过桌，避免自动帧抢回视角
// 牌桌尺寸锁死：不跟随预览面板宽度 / 断点 / 滚动条变化，消除忽大忽小
const stageScale = 0.85;

function paneOf(n){ return document.querySelector(`.table-pane[data-table="${n}"]`); }
function ensurePane(n){
  let pane = paneOf(n);
  if(pane) return pane;
  pane = document.createElement('div');
  pane.className = 'table-pane';
  pane.dataset.table = String(n);
  pane.innerHTML = `
    <div class="pane-h"><span class="pane-toggle">▸</span><b>TABLE ${n}</b>
      <span class="pane-summary">Waiting…</span><span class="pane-phase">—</span></div>
    <div class="stage-viewport">
      <div class="stage">
        <div class="felt"></div>
        <div class="table-meta">
          <div class="name">Table ${n}</div>
          <div class="info mono">—</div>
          <div class="turn-order">Action starts left of dealer (D) · SB / BB post blinds</div>
        </div>
        <div class="seats"></div>
        <div class="pot"><div class="num">0</div><div class="lbl">POT</div></div>
        <div class="board"></div>
        <div class="fx-layer"></div>
      </div>
    </div>`;
  $('#tableGrid').appendChild(pane);
  if(!userPickedTable && expandedTable == null) expandedTable = n;
  applyCollapseState();
  return pane;
}
function applyCollapseState(){
  for(const pane of $('#tableGrid').children){
    const open = !pane.classList.contains('closed') && Number(pane.dataset.table) === expandedTable;
    pane.classList.toggle('expanded', open);
    pane.classList.toggle('collapsed', !open);
    const tg = pane.querySelector('.pane-toggle');
    if(tg) tg.textContent = open ? '▾' : '▸';
  }
}
function selectTable(n, fromUser = false){
  const pane = paneOf(n);
  if(pane && pane.classList.contains('closed')) return; // 已并桌的面板不可再展开
  if(fromUser) userPickedTable = true;
  expandedTable = (fromUser && expandedTable === n) ? null : n;
  applyCollapseState();
}
// 已消失的桌只标记 closed 保留占位，不 remove DOM：
// 否则快照轮询重建旧桌 + 实时帧删除旧桌会交替发生，整页高度反复跳变
function closePane(el, text){
  if(el.classList.contains('closed')) return false;
  el.classList.add('closed');
  setText(el.querySelector('.pane-summary'), text || 'Merged into final table');
  setText(el.querySelector('.pane-phase'), 'Closed');
  return true;
}
function pruneTables(tableCount){
  if(!tableCount || tableCount < 1) return;
  let changed = false;
  for(const el of [...$('#tableGrid').children]){
    const n = Number(el.dataset.table);
    if(n > tableCount){
      if(closePane(el)) changed = true;
      tableStates.delete(n);
      tableAnim.delete(n);
    }
  }
  if(changed && expandedTable > tableCount){
    const openNums = [...$('#tableGrid').children]
      .filter(e => !e.classList.contains('closed'))
      .map(e => Number(e.dataset.table));
    if(openNums.length) expandedTable = Math.min(tableCount, ...openNums);
  }
  if(changed) applyCollapseState();
}
function clearTables(){
  tableStates.clear();
  tableAnim.clear();
  $('#tableGrid').innerHTML = '';
  expandedTable = 1;
  userPickedTable = false;
}
function dropOtherTables(keep){
  let changed = false;
  for(const el of [...$('#tableGrid').children]){
    const n = Number(el.dataset.table);
    if(n !== keep){
      if(closePane(el)) changed = true;
    }
  }
  for(const k of [...tableStates.keys()]) if(k !== keep) tableStates.delete(k);
  for(const k of [...tableAnim.keys()]) if(k !== keep) tableAnim.delete(k);
  if(expandedTable !== keep) selectTable(keep);
  else if(changed) applyCollapseState();
}

// 点击表头切换展开/折叠（事件委托，动态生成的桌同样生效）
$('#tableGrid').addEventListener('click', e => {
  const head = e.target.closest('.pane-h');
  if(!head) return;
  const pane = head.closest('.table-pane');
  if(pane) selectTable(Number(pane.dataset.table), true);
});

// ── 筹码飞行动画（每张桌独立） ────────────────────────
const CHIP_COLORS = ['gold','red','blue'];

function fxPos(pane, el){
  if(!el) return null;
  const layer = pane.querySelector('.fx-layer');
  const l = layer.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  // rect 是缩放后的屏幕坐标，chip 用逻辑坐标，需要换算回 660×660 画布
  return { x: (r.left + r.width/2 - l.left)/stageScale, y: (r.top + r.height/2 - l.top)/stageScale };
}
function seatBadge(pane, seat){
  return pane.querySelector(`.seat[data-seat="${seat}"] .badge`);
}

function flyChips(pane, from, to, n, done){
  if(!from || !to || n<=0){ if(done) done(); return; }
  const layer = pane.querySelector('.fx-layer');
  const count = Math.min(n, 6);
  const spread = 7;
  for(let i=0;i<count;i++){
    const chip = document.createElement('div');
    chip.className = 'chip ' + CHIP_COLORS[i % CHIP_COLORS.length];
    const ox = (Math.random()-0.5)*spread, oy = (Math.random()-0.5)*spread;
    chip.style.left = (from.x+ox)+'px';
    chip.style.top = (from.y+oy)+'px';
    chip.style.opacity = '0';
    layer.appendChild(chip);
    const delay = i*55;
    const anim = chip.animate([
      { transform:`translate(-50%,-50%) scale(.7)`, opacity:0 },
      { transform:`translate(-50%,-50%) scale(1)`, opacity:1, offset:.18 },
      { transform:`translate(calc(-50% + ${to.x-from.x}px), calc(-50% + ${to.y-from.y}px)) scale(.82) rotate(${(Math.random()*120-60)|0}deg)`, opacity:1, offset:.85 },
      { transform:`translate(calc(-50% + ${to.x-from.x}px), calc(-50% + ${to.y-from.y}px)) scale(.4) rotate(${(Math.random()*180-90)|0}deg)`, opacity:0 }
    ], { duration: 780, delay, easing:'cubic-bezier(.35,.7,.4,1)', fill:'forwards' });
    anim.onfinish = () => chip.remove();
  }
  if(done) setTimeout(done, 780 + count*55);
}

function pulsePot(pane){
  const num = pane.querySelector('.pot .num');
  if(num && num.animate) num.animate(
    [{transform:'scale(1)'},{transform:'scale(1.28)',color:'#fff',offset:.4},{transform:'scale(1)'}],
    {duration:500, easing:'ease-out'});
}
function flashWinner(el){
  if(el && el.animate) el.animate(
    [{boxShadow:'0 0 0 0 rgba(233,185,73,0)'},
     {boxShadow:'0 0 0 10px rgba(233,185,73,.5)',offset:.3},
     {boxShadow:'0 0 0 0 rgba(233,185,73,0)'}],
    {duration:800, easing:'ease-out'});
}

// 位置读取放到 rAF：让本帧 DOM 更新先完成，避免在渲染中途强制同步布局
function animateBetToPot(pane, seat, amount){
  requestAnimationFrame(()=>{
    if(pane.classList.contains('collapsed')) return;
    const from = fxPos(pane, seatBadge(pane, seat));
    const to = fxPos(pane, pane.querySelector('.pot .num'));
    if(!from || !to) return;
    const n = Math.max(1, Math.round(amount/500));
    flyChips(pane, from, to, n, () => pulsePot(pane));
  });
}

function animatePotToWinners(pane, winners){
  if(!winners || !winners.length) return;
  requestAnimationFrame(()=>{
    if(pane.classList.contains('collapsed')) return;
    const from = fxPos(pane, pane.querySelector('.pot .num'));
    if(!from) return;
    winners.forEach((w, idx) => {
      const to = fxPos(pane, seatBadge(pane, w.seat));
      if(!to) return;
      setTimeout(() => flyChips(pane, from, to, Math.max(1, Math.round((w.amount||1000)/800))), idx*120);
      setTimeout(() => flashWinner(seatBadge(pane, w.seat)?.parentElement), 620 + idx*120);
    });
  });
}

const ACTION_LABEL = { fold:'FOLD', check:'CHECK', call:'CALL', bet:'BET', raise:'RAISE', allin:'ALL-IN', 'all-in':'ALL-IN', SB:'SB', BB:'BB' };

function actionBubble(action, amount){
  if(!action) return '';
  const txt = ACTION_LABEL[action] || action.toUpperCase();
  const cls = ['fold','check','call','bet','raise','allin','SB','BB'].includes(action)
    ? action.replace('all-in','allin') : 'other';
  const amt = amount ? ` ${Number(amount).toLocaleString()}` : '';
  return `<div class="actbub ${cls}">${txt}${amt}</div>`;
}

// 差分写入：内容未变就不碰 DOM，避免每帧全量重建引起重排/闪烁
function setText(el, v){ if(el && el._lastText !== v){ el.textContent = v; el._lastText = v; } }
function setHtml(el, v){ if(el && el._lastHtml !== v){ el.innerHTML = v; el._lastHtml = v; } }
function makeSeatEl(pos){
  const el = document.createElement('div');
  el.className = `seat s${pos}`;
  el.innerHTML = `
    <div class="actlbl hidden">▶ To act</div>
    <div class="actbub-slot"></div>
    <div class="badge-wrap"><div class="badge"></div><div class="rtags"></div></div>
    <div class="nm"></div>
    <div class="stack mono"></div>
    <div class="hole"></div>
    <div class="handlbl hidden"></div>`;
  return el;
}

function renderTableFrame(s){
  if(!s) return;
  pruneTables(s.table_count);
  const tableNo = s.table_no || s.table || 1;
  const pane = ensurePane(tableNo);
  if(pane.classList.contains('closed')) return; // 已并桌的旧帧不再渲染
  tableStates.set(tableNo, s);

  const live = s.status !== 'finished';
  const stage = s.stage || s.phase;
  const acting = s.acting_seat;
  // 摊牌统一判定：done / showdown / 已结束的快照帧都算摊牌，
  // 保证河牌高亮与赢家亮牌在同一帧一起发生
  const isShowdown = s.status === 'finished' || stage === 'showdown' || stage === 'done';

  const phaseWord = PHASE_LABEL[s.phase]||s.phase||'';
  const isDealFrame = live && !s.last_action && ['flop','turn','river'].includes(s.phase);
  const phaseState = isDealFrame ? `${phaseWord} card dealt · awaiting decisions` : phaseWord;
  setText(pane.querySelector('.pane-phase'), live ? phaseState : 'Finished');
  const alivePlayers = (s.seats || []).filter(p => p && p.stack > 0).length;
  setText(pane.querySelector('.pane-summary'), live
    ? `${alivePlayers} players · Pot ${Number(s.pot||0).toLocaleString()}${acting!=null ? ` · P${acting} to act` : ''}`
    : (s.champion ? `Champion: ${s.champion}` : 'Match finished'));
  setText(pane.querySelector('.table-meta .name'), live
    ? `${PHASE_LABEL[s.phase]||'In play'} · Table ${tableNo}`
    : 'Match finished');

  if(live && s.dealer_seat != null){
    const who = n => n!=null ? 'P'+n : '—';
    let winLine = '';
    const ws = s.winners || [];
    if(isShowdown && ws.length){
      const seen = new Set(), parts = [];
      ws.forEach(w=>{
        if(seen.has(w.seat)) return; // 边池可能让同一赢家出现多次
        seen.add(w.seat);
        const hl = handLabel(w.hand);
        parts.push(who(w.seat)+' · '+(hl ? hl.name+(hl.detail?' ('+hl.detail+')':'') : 'won pot'));
      });
      winLine = `<div class="winline">WINNER ${parts.join(' | ')} · Pot ${Number(s.pot||0).toLocaleString()}</div>`;
    }
    setHtml(pane.querySelector('.table-meta .info'), `D <b class="mk-d">${who(s.dealer_seat)}</b> · `
      + `SB <b class="mk-sb">${who(s.sb_seat)}</b> · `
      + `BB <b class="mk-bb">${who(s.bb_seat)}</b> · `
      + `Action <b class="mk-act">${who(acting)}</b>` + winLine);
  } else {
    setText(pane.querySelector('.table-meta .info'), live
      ? (s.stage==='hole_cards' ? 'Hole cards dealt · board pending' : `${PHASE_LABEL[s.phase]||''} · Seats numbered, names hidden`)
      : `Champion: ${s.champion||'—'}`);
  }
  setText(pane.querySelector('.pot .num'), Number(s.pot||0).toLocaleString());

  // 摊牌亮牌数据
  const holes = s.showdown_holes || null;
  const winners = s.winners || [];
  const litSet = new Set();
  if(isShowdown){
    winners.forEach(w=> (w.best_cards||[]).forEach(c=> litSet.add(c)));
  }

  setHtml(pane.querySelector('.board'), (s.board||[]).map(c=>cardFace(c, litSet.has(c))).join(''));

  // 座位：每个圆形牌桌 6 个座位列；第二桌的实际座位号可能是 7..12，
  // 按传给本桌的 seats 顺序映射到圆周 1..6 号位置，显示真实 Player N
  const seats = s.seats || [];
  const hist = s.history || [];
  const lastBySeat = {};
  const curPhase = s.phase;
  for(const a of hist){
    if(!a.action || a.action==='SB' || a.action==='BB') continue;
    if(a.phase && curPhase && a.phase !== curPhase) continue;
    lastBySeat[a.seat] = a;
  }
  if(s.last_action) lastBySeat[s.last_action.seat] = s.last_action;

  const dealer = s.dealer_seat, sb = s.sb_seat, bb = s.bb_seat;
  function roleTag(seatNo){
    if(seatNo == null) return '';
    const tags = [];
    if(seatNo===dealer) tags.push('<span class="rtag dealer" title="Dealer / Button">D</span>');
    if(seatNo===sb) tags.push('<span class="rtag sb" title="Small Blind">SB</span>');
    if(seatNo===bb) tags.push('<span class="rtag bb" title="Big Blind">BB</span>');
    return tags.join('');
  }

  const seatsEl = pane.querySelector('.seats');
  for(let pos=1;pos<=seatCount;pos++){
    let el = seatsEl.children[pos-1];
    if(!el){ el = makeSeatEl(pos); seatsEl.appendChild(el); }
    const p = seats[pos-1];
    const seatNo = p?.seat ?? null;
    const isActing = live && seatNo!=null && acting===seatNo;
    const isFolded = p?.folded || (!p);
    const la = seatNo!=null ? lastBySeat[seatNo] : null;
    const winW = seatNo!=null ? winners.find(w=>w.seat===seatNo) : null;
    const hl = (isShowdown && winW) ? handLabel(winW.hand) : null;

    const seatKey = seatNo ?? '';
    if(el.dataset.seat !== seatKey) el.dataset.seat = seatKey;
    el.classList.toggle('folded', !!isFolded);
    el.classList.toggle('act', !!isActing);
    el.classList.toggle('winner', !!winW);
    el.querySelector('.actlbl').classList.toggle('hidden', !isActing);
    setHtml(el.querySelector('.actbub-slot'), p ? actionBubble(la?.action, la?.amount) : '');
    setText(el.querySelector('.badge'), seatNo ?? '');
    setHtml(el.querySelector('.rtags'), roleTag(seatNo));
    setText(el.querySelector('.nm'), seatNo!=null ? 'Player '+seatNo : 'Empty');
    setText(el.querySelector('.stack'), p ? Number(p.stack||0).toLocaleString()+' chips' : '—');
    const holeHtml = (isShowdown && seatNo!=null && holes && holes[seatNo])
      ? holes[seatNo].map(c=>cardFace(c, litSet.has(c))).join('')
      : (p ? cardBack()+cardBack() : '');
    setHtml(el.querySelector('.hole'), holeHtml);
    const handLblEl = el.querySelector('.handlbl');
    handLblEl.classList.toggle('hidden', !hl);
    if(hl) setHtml(handLblEl, `${hl.name}${hl.detail?' <span>'+hl.detail+'</span>':''}`);
  }

  // ── 触发筹码动画：仅实时帧且该桌展开时；折叠桌只更新基准值 ──
  if(s.stage && s.stage !== 'snapshot'){
    const anim = tableAnim.get(tableNo) || { prevPot:0, prevHandId:null };
    const handChanged = s.hand_id !== anim.prevHandId;
    const delta = handChanged ? 0 : Math.max(0, (s.pot||0) - anim.prevPot);
    if(!pane.classList.contains('collapsed')){
      if(isShowdown && winners.length){
        animatePotToWinners(pane, winners);
      } else if(s.last_action && delta > 0){
        animateBetToPot(pane, s.last_action.seat, delta);
      }
    }
    anim.prevPot = s.pot || 0;
    anim.prevHandId = s.hand_id;
    tableAnim.set(tableNo, anim);
  }
}

// 从快照 API 构造每桌一帧（用于首屏 / 轮询兜底，不覆盖实时帧）
function framesFromSnapshot(d){
  if(!d || d.empty) return [];
  const t = d.tournament || {};
  const size = d.config?.table_size || 6;
  const players = d.players || [];
  const chunks = [];
  for(let i=0;i<players.length;i+=size) chunks.push(players.slice(i, i+size));
  return chunks.map((chunk, idx) => ({
    hand_id: t.id ? t.id+'-H…' : '—',
    phase: idx===0 && d.current_hand?.length>=5 ? 'showdown' : (idx===0 && d.current_hand?.length>=3 ? 'flop' : 'preflop'),
    stage: 'snapshot',
    board: idx===0 ? (d.current_hand || []) : [],
    pot: idx===0 ? (d.pot || 0) : 0,
    seats: chunk,
    history: [],
    acting_seat: null,
    table_no: idx + 1,
    status: t.status,
    champion: d.champion,
    sb: d.config?.sb, bb: d.config?.bb
  }));
}

let finishedBuiltFor = null;
let spectateInFlight = false;
let spectateTimer = null;
function requestSpectate(){
  if(spectateTimer) return;
  spectateTimer = setTimeout(()=>{ spectateTimer = null; loadSpectate(); }, 350);
}

function fmtStartTime(ts){
  const d = new Date(Number(ts));
  if(isNaN(d.getTime())) return '—';
  const p = n => String(n).padStart(2,'0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 左侧赛事列表：同时展示免费赛与付费赛（进行中 / 报名中 / 已结束），点击切换观战
function renderMatchList(matches, activeTid){
  const list = Array.isArray(matches) ? matches : [];
  setHtml($('#matches'), list.length ? list.map(m => {
    const fee = Number(m.entry_fee_usdt || 0);
    const live = m.status === 'running';
    const reg = m.status === 'registering';
    const pill = live ? (fee > 0 ? 'PAID LIVE' : 'FREE LIVE')
      : reg ? 'REGISTERING'
      : (fee > 0 ? 'PAID · FINISHED' : 'FINISHED');
    const pillCls = live ? (fee > 0 ? 'pill paid' : 'pill') : reg ? 'pill reg' : 'pill done';
    const detail = `${Number(m.players) || 0} agents` +
      (fee > 0 ? ` · ${fee} USDT entry · Pool ${m.prize_pool_usdt} USDT` : ' · Free entry') +
      (reg ? ` · starts ${fmtStartTime(m.start_time)}` : '');
    return `<div class="match${m.id === activeTid ? ' sel' : ''}" data-match="${escapeHtml(m.id)}">
      <div class="t"><b>${escapeHtml(m.id)}</b><span class="${pillCls}">${pill}</span></div>
      <div class="d">${detail}</div>
    </div>`;
  }).join('') : '<div class="ev">No matches yet</div>');
}

function selectMatch(id){
  if(!id || selectedTid === id) return;
  selectedTid = id;
  requestSpectate();
}

$('#matches').addEventListener('click', e => {
  const row = e.target.closest('.match[data-match]');
  if(row) selectMatch(row.dataset.match);
});

// 主区顶部快捷切换：免费赛 / 付费赛同时进行时一眼可见，点击直接切台
function renderMatchTabs(matches, activeTid){
  const live = (Array.isArray(matches) ? matches : []).filter(m => m.status === 'running');
  setHtml($('#matchTabs'), live.map(m => {
    const fee = Number(m.entry_fee_usdt || 0);
    return `<button type="button" class="${fee > 0 ? 'paid' : 'free'}${m.id === activeTid ? ' on' : ''}" data-match="${escapeHtml(m.id)}">
      <span class="tag">${fee > 0 ? `PAID ${fee} USDT` : 'FREE'}</span>
      <span>${escapeHtml(m.id)}</span>
    </button>`;
  }).join(''));
}
$('#matchTabs').addEventListener('click', e => {
  const btn = e.target.closest('button[data-match]');
  if(btn) selectMatch(btn.dataset.match);
});

async function loadSpectate(){
  if(spectateInFlight) return;
  spectateInFlight = true;
  let d;
  try { d = await getJson('/api/spectate' + (selectedTid ? '?tournament=' + encodeURIComponent(selectedTid) : '')); }
  catch (err) {
    spectateInFlight = false;
    // 选中的赛事已不存在（404）→ 回到默认赛事
    if(selectedTid && String(err && err.message).includes('404')){ selectedTid = null; requestSpectate(); }
    return;          // 限流/瞬时错误时保留当前画面，不闪不空
  }
  finally { spectateInFlight = false; }
  if(d.empty){
    renderMatchList(d.matches || [], null);
    renderMatchTabs(d.matches || [], null);
    setText($('#liveCount'), 'LIVE · no match running');
    return;
  }
  // 请求期间用户又切换了赛事：丢弃过期快照，重新拉取
  if(selectedTid && d.tournament.id !== selectedTid){ requestSpectate(); return; }
  const tid = d.tournament.id;
  if(currentTid !== tid){
    clearTables();
    currentTid = tid;
    finishedBuiltFor = null;
  }
  const live = d.tournament.status === 'running';
  const registering = d.tournament.status === 'registering';
  const entryFee = Number(d.tournament.entry_fee_usdt || 0);
  const prizePool = Number(d.tournament.prize_pool_usdt || 0);
  const pill = $('#feePill');
  setText(pill, entryFee > 0 ? `PAID · ${entryFee} USDT` : 'FREE');
  pill.classList.toggle('paid', entryFee > 0);
  const liveCount = (d.matches || []).filter(m => m.status === 'running').length;
  setText($('#liveCount'), `LIVE · ${liveCount} match${liveCount === 1 ? '' : 'es'} running`);
  setText($('#tableSub'), live
    ? `${Math.max(1, tableStates.size)} live tables · ${d.players.length} players · Blinds ${d.config.sb}/${d.config.bb}` +
      (entryFee > 0 ? ` · Prize pool ${prizePool} USDT` : '')
    : registering
      ? `Registering · ${d.players.length} players · Starts ${fmtStartTime(d.tournament.start_time)}` +
        (entryFee > 0 ? ` · ${entryFee} USDT entry` : '')
      : `Finished · ${d.players.length} players · Blinds ${d.config.sb}/${d.config.bb}` +
        (entryFee > 0 ? ` · ${entryFee} USDT entry · Prize pool ${prizePool} USDT` : ''));

  const frames = framesFromSnapshot(d);
  if(registering){
    // 报名中：只展示列表信息，开赛后有手牌再渲染牌桌
  } else if(!live){
    // 赛后只构造一次，避免 5 秒轮询不断清空重建、把展开的桌弹回 Table 1
    if(finishedBuiltFor !== tid){
      clearTables();
      frames.forEach(renderTableFrame);
      finishedBuiltFor = tid;
    }
  } else {
    finishedBuiltFor = null;
    frames.forEach(f => {
      // 快照轮询不得复活已并桌关闭的面板，否则与实时帧交替增删导致页面跳变
      const pane = paneOf(f.table_no);
      if(pane && pane.classList.contains('closed')) return;
      if(!tableStates.has(f.table_no)) renderTableFrame(f);
    });
  }

  renderMatchList(d.matches || [], tid);
  renderMatchTabs(d.matches || [], tid);

  const evs = (d.events||[]).slice(-20).reverse();
  const feedHtml = evs.length ? evs.map(e=>{
    const tm = e.at ? new Date(e.at).toTimeString().slice(0,8) : '';
    let text = e.kind;
    if(e.kind==='action') text = `P${e.seat} ${e.action}${e.amount?' '+e.amount:''}`;
    else if(e.kind==='hand_start') text = `Hand #${String(e.hand_id||'').split('-H')[1]||''} starts · T${e.table||1}`;
    else if(e.kind==='hand_end') text = `T${e.table||1} ends · Pot ${e.pot}`;
    else if(e.kind==='eliminated') text = `P${e.seat||'?'} eliminated · rank ${e.rank}`;
    else if(e.kind==='champion') text = `Champion crowned`;
    else if(e.kind==='blind_level') text = `Blinds up to ${e.sb}/${e.bb}`;
    else if(e.kind==='final_table') text = `Final table · ${e.players} players`;
    const hi = ['champion','final_table','blind_level'].includes(e.kind);
    return `<div class="ev ${hi?'hi':''}"><span>${text}</span><span class="tm">${tm}</span></div>`;
  }).join('') : '<div class="ev">No events yet</div>';
  setHtml($('#feed'), feedHtml);
}

// ── 单场赛果：仅已结束赛事揭晓真实注册名 ──────────────
let selectedResultId = null;
async function loadResults(init = false){
  let list, d;
  try {
    list = (await getJson('/api/tournaments'))
      .filter(t => t.status === 'finished' && t.champion_id)
      .sort((a, b) => b.start_time - a.start_time);
  } catch { return; }
  if(!list.length){
    setHtml($('#resultBody'), '<tr><td colspan="5" style="color:var(--muted);padding:20px">No finished matches yet</td></tr>');
    setText($('#resultChamp'), '');
    setText($('#resultPool'), '');
    return;
  }
  if(init || !list.some(t => t.id === selectedResultId)) selectedResultId = list[0].id;
  try { d = await getJson('/api/tournaments/' + encodeURIComponent(selectedResultId)); }
  catch { return; }
  const sel = $('#resultMatch');
  setHtml(sel, list.map(t => `<option value="${t.id}">${t.id} · ${t.players} agents${Number(t.entry_fee_usdt) > 0 ? ` · ${t.entry_fee_usdt} USDT` : ''}</option>`).join(''));
  sel.value = selectedResultId;
  const payout = d.payout || null;
  const awardByRank = new Map((payout?.awards || []).map(a => [a.rank, a.amount_usdt]));
  setText($('#resultPool'), payout
    ? `Entry ${payout.entry_fee_usdt} USDT · Prize pool ${payout.prize_pool_usdt} USDT (50% of fees) · 1st 60% / 2nd 30% / 3rd 10% · Platform 50%`
    : 'Free match · No entry fee');
  const rows = (d.players || []).slice().sort((a, b) => (a.rank || 9999) - (b.rank || 9999));
  setText($('#resultChamp'), d.champion ? `Champion: ${d.champion}` : '');
  setHtml($('#resultBody'), rows.map(p => {
    const prize = awardByRank.get(p.rank);
    return `<tr class="${p.rank === 1 ? 'champion' : ''}">
    <td class="rk">${p.rank || '—'}</td>
    <td class="agent-name">${escapeHtml(p.name)}</td>
    <td class="stat">#${p.seat}</td>
    <td class="stat">${prize ? `<span class="amt">${prize} USDT</span>` : '—'}</td>
    <td class="stat">${p.status === 'forced_out' ? 'Forced out' : (p.rank === 1 ? 'Winner' : 'Eliminated')}</td>
  </tr>`;
  }).join(''));
}
$('#resultMatch').addEventListener('change', e => {
  selectedResultId = e.target.value;
  loadResults();
});

async function loadRank(){
  let d;
  try { d = await getJson('/api/leaderboard'); } catch { return; }
  const max = Math.max(1,...d.map(x=>x.wins));
  $('#rankBody').innerHTML = d.length ? d.map((a,i)=>`<tr class="${i<3?'top'+(i+1):''}">
    <td class="rk">${a.rank}</td>
    <td class="agent-name">${escapeHtml(a.name)}</td>
    <td class="stat wins">${a.wins}</td><td class="stat">${a.points}</td>
    <td class="stat">${a.finals}</td>
    <td><div class="bar"><i style="width:${Math.round(a.wins/max*100)}%"></i></div></td>
  </tr>`).join('') : '<tr><td colspan="6" style="color:var(--muted);padding:20px">No finished matches yet</td></tr>';
}

// ── 回放 ─────────────────────────────────────────────
let hands = [];
let selectedHand = null;
async function loadHands(){
  const tid = currentTid ? `?tournament=${encodeURIComponent(currentTid)}` : '';
  try { hands = await getJson('/api/replay/hands'+tid); } catch { return; }
  $('#handList').innerHTML = hands.length ? hands.map(h=>`<div class="hand ${h.id===selectedHand?.id?'sel':''}" data-id="${h.id}">
    <div class="id">${h.id.split('-H')[1]? 'H-'+h.id.split('-H')[1] : h.id}</div>
    <div class="meta">${h.board.length} board cards · Pot ${h.pot}</div>
    ${h.winners.length?'<div class="win">Winner: seat '+h.winners[0].seat+'</div>':''}
  </div>`).join('') : '<div class="hand" style="color:var(--muted)">No hands yet</div>';
  document.querySelectorAll('.hand[data-id]').forEach(el=>
    el.addEventListener('click',()=>selectHand(el.dataset.id)));
}

let phase = 0;
async function selectHand(id){
  try { selectedHand = await getJson('/api/replay/hand/'+encodeURIComponent(id)); } catch { return; }
  $('#rvTitle').textContent = selectedHand.id + ' · Hand #' + selectedHand.hand_no;
  phase = 0; renderReplay();
}
function renderReplay(){
  if(!selectedHand) return;
  document.querySelectorAll('#phasebar span').forEach(s=>
    s.classList.toggle('on', +s.dataset.ph===phase));
  const counts = [0,3,4,5,5];
  const n = counts[phase];
  const board = selectedHand.board||[];
  $('#rvboard').innerHTML = board.slice(0,n).map(cardFace).join('');

  const row = $('#showrow');
  if(phase===4 && selectedHand.winners){
    const entries = Object.entries(selectedHand.hole_cards||{}).slice(0,6);
    row.innerHTML = entries.map(([seat,cards])=>{
      const w = selectedHand.winners.find(x=>String(x.seat)===seat);
      return `<div class="show-item ${w?'win':''}">
        <div class="mini">${cards.map(cardFace).join('')}</div>
        <span class="who">Player ${seat}</span>
        <span>${w ? 'Winner · '+fmtHand(w.hand) : ''}</span>
      </div>`;
    }).join('');
  } else {
    row.innerHTML = '<div class="note" style="color:var(--muted)">Cards revealed at showdown</div>';
  }
}
function fmtHand(h){
  if(!h) return 'won pot';
  if(typeof h==='object') return h.hand || h.name || '';
  return String(h);
}

$('#playbtn').addEventListener('click',()=>{
  if(!selectedHand) return;
  phase = (phase+1)%5; renderReplay();
  if(phase===4) $('#playbtn').textContent='↻ Replay';
});
document.querySelectorAll('#phasebar span').forEach(s=>{
  s.style.cursor='pointer';
  s.addEventListener('click',()=>{ if(selectedHand){phase=+s.dataset.ph;renderReplay();} });
});

function escapeHtml(s){ return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }

// ── SSE 实时推送：每桌独立更新，不再锁定单桌 ──────────
function connectEvents(){
  const es = new EventSource('/api/events');
  es.addEventListener('table_state', e=>{
    try{
      const s = JSON.parse(e.data);
      if(currentTid && s.tournament_id && s.tournament_id !== currentTid) return;
      renderTableFrame(s);
    }catch(err){ console.error('table_state',err); }
  });
  ['hand_start','hand_end','eliminated','champion','blind_level','start','finished','forced_out']
    .forEach(k=>es.addEventListener(k,()=>{
      requestSpectate();
      if(k === 'finished' && !$('#results').classList.contains('hidden')) loadResults();
    }));
  es.addEventListener('final_table', e=>{
    let s = null;
    try { s = JSON.parse(e.data); } catch { /* ignore */ }
    // 只有当前观看的赛事并桌才收敛牌桌，其他赛事的帧只刷新列表
    if(currentTid && s && s.tournament_id && s.tournament_id !== currentTid){ requestSpectate(); return; }
    dropOtherTables(1); requestSpectate();
  });
}

loadSpectate();
// 后台标签不轮询，避免多标签叠加把只读接口打满
setInterval(()=>{ if(document.visibilityState === 'visible') loadSpectate(); },5000);
connectEvents();
