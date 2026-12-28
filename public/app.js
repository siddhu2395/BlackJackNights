/* Blackjack Night - client */
(() => {
  'use strict';

  const $app = document.getElementById('app');
  const $modal = document.getElementById('modal-root');
  const $toasts = document.getElementById('toasts');

  const S = {
    user: null,
    defaults: null,
    historyDays: 30,
    idleHours: 6,
    route: { name: 'home' },
    game: null,          // live game view from ws
    gameId: null,
    ws: null,
    wsRetry: 0,
    betAmount: 0,
    logOpen: false,
    seenCards: new Set(),
    seenRound: null,
    revealed: false,
    pendingRoute: null,
    home: null,
    history: null,
    detail: null,
    players: null,
    lastError: null,
  };

  // ---------------- utils ----------------
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = n => { n = Number(n) || 0; const a = Math.abs(n); const s = Number.isInteger(a) ? String(a) : a.toFixed(2); return (n < 0 ? '-$' : '$') + s; };
  const signed = n => (n >= 0 ? '+' : '') + money(n);
  const netClass = n => n > 0 ? 'good' : n < 0 ? 'bad' : '';
  const initials = name => name.trim().split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase();
  const fmtDate = ts => ts ? new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  const fmtTime = ts => ts ? new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
  const SUIT = { S: '♠', H: '♥', D: '♦', C: '♣' };

  function toast(msg, kind = '') {
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = msg;
    $toasts.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; setTimeout(() => el.remove(), 300); }, kind === 'error' ? 3500 : 2200);
  }

  async function api(path, opts = {}) {
    const res = await fetch('/api' + path, {
      method: opts.method || (opts.body ? 'POST' : 'GET'),
      headers: opts.body ? { 'Content-Type': 'application/json' } : {},
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: 'same-origin',
    });
    let data = {};
    try { data = await res.json(); } catch { /* ignore */ }
    if (res.status === 401 && path !== '/auth') { S.user = null; render(); }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  // ---------------- modal ----------------
  function openModal(html, { onMount } = {}) {
    $modal.innerHTML = `<div class="modal-backdrop" data-close><div class="modal">${html}</div></div>`;
    $modal.querySelector('[data-close]').addEventListener('click', e => { if (e.target === e.currentTarget) closeModal(); });
    if (onMount) onMount($modal.querySelector('.modal'));
  }
  function closeModal() { $modal.innerHTML = ''; }

  function confirmModal({ title, body, okLabel = 'Confirm', danger = false }) {
    return new Promise(resolve => {
      openModal(`
        <h2>${esc(title)}</h2>
        <p class="muted" style="margin:6px 0 16px">${body}</p>
        <div class="buttons" style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
          <button class="btn ghost" data-cancel>Cancel</button>
          <button class="btn ${danger ? 'danger' : 'primary'}" data-ok>${esc(okLabel)}</button>
        </div>`, {
        onMount: m => {
          m.querySelector('[data-cancel]').onclick = () => { closeModal(); resolve(false); };
          m.querySelector('[data-ok]').onclick = () => { closeModal(); resolve(true); };
        },
      });
    });
  }

  function amountModal({ title, body, min, initial, okLabel, quick = [5, 10, 20, 50, 100] }) {
    return new Promise(resolve => {
      let amount = initial;
      openModal(`
        <h2>${esc(title)}</h2>
        <p class="muted" style="margin:6px 0 14px">${body}</p>
        <div class="chips-row" style="margin-bottom:12px">${quick.filter(q => q >= min).map(q => `<button class="chip" data-q="${q}">$${q}</button>`).join('')}</div>
        <label class="field"><span>Amount (min $${min})</span><input class="input big" inputmode="decimal" data-amt value="${amount}"></label>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:16px">
          <button class="btn ghost" data-cancel>Cancel</button>
          <button class="btn primary" data-ok>${esc(okLabel)}</button>
        </div>`, {
        onMount: m => {
          const inp = m.querySelector('[data-amt]');
          m.querySelectorAll('[data-q]').forEach(b => b.onclick = () => { inp.value = b.dataset.q; inp.focus(); });
          m.querySelector('[data-cancel]').onclick = () => { closeModal(); resolve(null); };
          m.querySelector('[data-ok]').onclick = () => {
            const v = Number(inp.value);
            if (!Number.isFinite(v) || v < min) { toast(`Minimum is $${min}`, 'error'); return; }
            closeModal(); resolve(Math.round(v * 100) / 100);
          };
          setTimeout(() => inp.focus(), 50);
        },
      });
    });
  }

  // ---------------- routing ----------------
  function parseRoute() {
    const h = location.hash.replace(/^#\/?/, '');
    const [a, b] = h.split('/');
    if (a === 'game' && b) return { name: 'game', id: b };
    if (a === 'join' && b) return { name: 'join', code: b.toUpperCase() };
    if (a === 'history' && b) return { name: 'historyDetail', id: b };
    if (a === 'history') return { name: 'history' };
    return { name: 'home' };
  }
  function go(hash) { location.hash = hash; }

  async function onRoute() {
    S.route = parseRoute();
    closeModal();
    if (!S.user) { render(); return; }
    if (S.route.name !== 'game') disconnect();
    if (S.route.name === 'home') { render(); loadHome(); }
    else if (S.route.name === 'join') {
      try { const r = await api('/games/code/' + encodeURIComponent(S.route.code)); location.replace('#/game/' + r.id); }
      catch (e) { toast(e.message, 'error'); go('#/'); }
    }
    else if (S.route.name === 'game') { connect(S.route.id); render(); }
    else if (S.route.name === 'history') { render(); loadHistory(); }
    else if (S.route.name === 'historyDetail') { render(); loadDetail(S.route.id); }
  }

  async function loadHome() {
    try { S.home = await api('/games'); } catch (e) { toast(e.message, 'error'); }
    if (S.route.name === 'home') render();
  }
  async function loadHistory() {
    try { S.history = await api('/history'); } catch (e) { toast(e.message, 'error'); }
    if (S.route.name === 'history') render();
  }
  async function loadDetail(id) {
    S.detail = null;
    try { S.detail = await api('/history/' + id); } catch (e) { toast(e.message, 'error'); go('#/history'); return; }
    if (S.route.name === 'historyDetail') render();
  }

  // ---------------- websocket ----------------
  function connect(gameId) {
    if (S.ws && S.gameId === gameId && S.ws.readyState <= 1) return;
    disconnect();
    S.gameId = gameId;
    S.game = null;
    S.seenCards = new Set();
    S.seenRound = null;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws?game=${encodeURIComponent(gameId)}`);
    S.ws = ws;
    ws.onopen = () => { S.wsRetry = 0; };
    ws.onmessage = ev => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'state') { applyState(msg.game); }
      else if (msg.type === 'error') { toast(msg.message, 'error'); if (msg.fatal) go('#/'); }
      else if (msg.type === 'ended') { api('/games/' + msg.id).then(r => { applyState(r.game); }).catch(() => go('#/')); }
      else if (msg.type === 'closed') { S.ws = null; toast(msg.by === 'system' ? `Table closed after ${S.idleHours}h of inactivity` : 'The table was closed'); go('#/'); }
    };
    ws.onclose = () => {
      if (S.ws !== ws) return;
      if (S.game && S.game.status === 'ended') return;
      const delay = Math.min(8000, 500 * 2 ** S.wsRetry++);
      setTimeout(() => { if (S.ws === ws && S.route.name === 'game') { S.ws = null; connect(gameId); } }, delay);
    };
  }
  function disconnect() {
    if (S.ws) { const w = S.ws; S.ws = null; try { w.close(); } catch { /* ignore */ } }
    S.gameId = null; S.game = null;
  }
  function send(msg) {
    if (!S.ws || S.ws.readyState !== 1) { toast('Reconnecting…', 'error'); return; }
    S.ws.send(JSON.stringify(msg));
  }

  function applyState(g) {
    const prev = S.game;
    S.game = g;
    if (g.round && g.round.no !== S.seenRound) { S.seenRound = g.round.no; S.seenCards = new Set(); S.revealed = false; }
    if (prev && prev.phase === 'betting' && g.phase !== 'betting') S.betAmount = 0;
    if (g.round && g.phase === 'betting' && !S.betAmount) {
      const mine = g.round.bets[S.user.id];
      S.betAmount = mine || Math.max(g.settings.minBet, Math.min(5, myBalance(g)));
    }
    render();
  }

  const me = g => (g ? g.players.find(p => p.id === S.user.id) : null);
  const myBalance = g => { const m = me(g); return m ? m.balance : 0; };

  // ---------------- rendering ----------------
  function render() {
    const r = S.route;
    if (!S.user) { $app.innerHTML = viewAuth(); bindAuth(); return; }
    if (r.name === 'home') { $app.innerHTML = viewHome(); bindHome(); }
    else if (r.name === 'game') {
      const g = S.game;
      if (!g) { $app.innerHTML = viewLoading('Joining table…'); }
      else if (g.status === 'lobby') { $app.innerHTML = viewLobby(g); bindLobby(g); }
      else if (g.status === 'ended') { $app.innerHTML = viewEnded(g, null); bindEnded(); }
      else { $app.innerHTML = viewTable(g); bindTable(g); }
    }
    else if (r.name === 'history') { $app.innerHTML = viewHistory(); bindHistory(); }
    else if (r.name === 'historyDetail') { $app.innerHTML = S.detail ? viewEnded(S.detail.game, S.detail.rounds) : viewLoading('Loading game…'); bindEnded(); }
    else if (r.name === 'join') { $app.innerHTML = viewLoading('Finding table…'); }
  }

  const viewLoading = t => `<div class="screen auth"><div class="brand">Blackjack Night</div><p class="center muted">${esc(t)}</p></div>`;

  // ----- auth -----
  function viewAuth() {
    return `
      <div class="screen auth">
        <div class="brand">Blackjack Night<small>Sidwala Labs</small></div>
        <form class="panel stack" id="auth-form" autocomplete="off">
          <label class="field"><span>Your name</span><input class="input" name="name" placeholder="e.g. Sid" maxlength="20" autocapitalize="words" required></label>
          <label class="field"><span>4-digit PIN</span><input class="input big" name="pin" inputmode="numeric" pattern="\\d{4}" maxlength="4" placeholder="••••" required></label>
          <button class="btn primary lg block" type="submit">Enter</button>
          <p class="pin-hint">New here? Pick a name and a PIN and you're in. Use the same PIN next time.</p>
        </form>
      </div>`;
  }
  function bindAuth() {
    const form = document.getElementById('auth-form');
    form.onsubmit = async e => {
      e.preventDefault();
      const name = form.name.value.trim(), pin = form.pin.value.trim();
      try {
        const r = await api('/auth', { body: { name, pin } });
        if (r.needsRegister) {
          const ok = await confirmModal({ title: `Create "${name}"?`, body: `No player named <b>${esc(name)}</b> yet. Create it with this PIN? Check the spelling if you already have an account.`, okLabel: 'Create player' });
          if (!ok) return;
          const r2 = await api('/register', { body: { name, pin } });
          S.user = r2.user;
        } else S.user = r.user;
        toast(`Welcome, ${S.user.name}!`);
        onRoute();
      } catch (err) { toast(err.message, 'error'); }
    };
  }

  // ----- home -----
  function viewHome() {
    const h = S.home;
    const card = g => `
      <div class="list-item clickable" data-go="#/game/${g.id}">
        <div class="avatar ${g.status === 'active' ? 'gold' : ''}">${g.status === 'active' ? '♠' : '⏳'}</div>
        <div class="grow">
          <div class="row"><b>${esc(g.hostName)}'s table</b> <span class="badge ${g.status === 'active' ? 'good' : ''}">${g.status === 'active' ? 'Round ' + g.roundNo : 'Lobby'}</span>${g.invited ? '<span class="badge gold">Invited</span>' : ''}</div>
          <div class="small muted ellipsis">${g.players.length ? esc(g.players.join(', ')) : 'No players yet'} · code ${g.code}</div>
        </div>
        <span class="muted">›</span>
      </div>`;
    return `
      <div class="screen">
        <div class="topbar">
          <div class="row" style="gap:8px"><div class="avatar">${initials(S.user.name)}</div><b>${esc(S.user.name)}</b></div>
          <div class="grow"></div>
          <button class="btn sm ghost" id="logout">Sign out</button>
        </div>
        <div class="brand">Blackjack Night<small>Dealer rotates · Bank is the dealer</small></div>
        <div class="stack">
          <button class="btn primary lg block" id="host">♠ Host a new table</button>
          <form class="row" id="join-form">
            <input class="input grow" name="code" placeholder="Enter table code" maxlength="6" autocapitalize="characters" style="text-transform:uppercase;letter-spacing:.15em">
            <button class="btn" type="submit">Join</button>
          </form>
        </div>
        ${!h ? '<p class="center muted">Loading…</p>' : `
        ${h.mine.length ? `<div class="panel"><h3>Your tables</h3><div class="list">${h.mine.map(card).join('')}</div></div>` : ''}
        ${h.open.length ? `<div class="panel"><h3>Open tables</h3><div class="list">${h.open.map(card).join('')}</div></div>` : ''}
        ${!h.mine.length && !h.open.length ? '<div class="empty">No tables open right now. Host one and share the code.</div>' : ''}`}
        <button class="btn ghost block" data-go="#/history">📜 Past games (last ${S.historyDays} days)</button>
      </div>`;
  }
  function bindHome() {
    document.getElementById('logout').onclick = async () => { await api('/logout', { method: 'POST' }); S.user = null; S.home = null; render(); };
    document.getElementById('host').onclick = hostModal;
    document.getElementById('join-form').onsubmit = async e => {
      e.preventDefault();
      const code = e.target.code.value.trim().toUpperCase();
      if (!code) return;
      go('#/join/' + code);
    };
    bindGo();
  }
  function bindGo() { $app.querySelectorAll('[data-go]').forEach(el => el.onclick = () => go(el.dataset.go)); }

  function settingsFields(s) {
    return `
      <div class="field-row">
        <label class="field"><span>Min bet ($)</span><input class="input" name="minBet" inputmode="decimal" value="${s.minBet}"></label>
        <label class="field"><span>Max bet ($, 0 = none)</span><input class="input" name="maxBet" inputmode="decimal" value="${s.maxBet}"></label>
        <label class="field"><span>Min buy-in ($5 floor)</span><input class="input" name="minBuyIn" inputmode="decimal" value="${s.minBuyIn}"></label>
        <label class="field"><span>Dealer rotates every</span><input class="input" name="dealerRotateEvery" inputmode="numeric" value="${s.dealerRotateEvery}"></label>
        <label class="field"><span>Decks in shoe</span><input class="input" name="decks" inputmode="numeric" value="${s.decks}"></label>
        <label class="field"><span>Blackjack pays</span><select class="input" name="blackjackPayout"><option value="1.5" ${s.blackjackPayout === 1.5 ? 'selected' : ''}>3 to 2</option><option value="1" ${s.blackjackPayout === 1 ? 'selected' : ''}>1 to 1</option></select></label>
      </div>
      <label class="check"><input type="checkbox" name="dealerHitsSoft17" ${s.dealerHitsSoft17 ? 'checked' : ''}> Dealer hits soft 17</label>`;
  }
  function readSettings(form) {
    return {
      minBet: form.minBet.value, maxBet: form.maxBet.value, minBuyIn: form.minBuyIn.value, dealerRotateEvery: form.dealerRotateEvery.value,
      decks: form.decks.value, blackjackPayout: form.blackjackPayout.value, dealerHitsSoft17: form.dealerHitsSoft17.checked,
    };
  }
  function hostModal() {
    openModal(`
      <h2>Host a table</h2>
      <p class="muted" style="margin:4px 0 14px">You can tweak these until the first deal.</p>
      <form id="host-form">${settingsFields(S.defaults)}
        <button class="btn primary lg block" style="margin-top:14px" type="submit">Open table</button>
      </form>`, {
      onMount: m => {
        m.querySelector('#host-form').onsubmit = async e => {
          e.preventDefault();
          try { const r = await api('/games', { body: { settings: readSettings(e.target) } }); closeModal(); go('#/game/' + r.id); }
          catch (err) { toast(err.message, 'error'); }
        };
      },
    });
  }

  // ----- lobby -----
  function viewLobby(g) {
    const m = me(g);
    const joined = m && m.active;
    const isHost = g.hostId === S.user.id;
    const active = g.players.filter(p => p.active).sort((a, b) => a.seat - b.seat);
    return `
      <div class="screen">
        <div class="topbar">
          <button class="btn icon ghost" data-go="#/">‹</button>
          <div class="title">${esc(g.hostName)}'s table</div>
          <div class="spacer"></div>
        </div>
        <div class="code-box">
          <div class="tiny muted" style="letter-spacing:.2em;text-transform:uppercase">Table code</div>
          <div class="code">${g.code}</div>
          <div class="row" style="justify-content:center;margin-top:10px;gap:8px">
            <button class="btn sm" id="copy-link">Copy link</button>
            ${navigator.share ? '<button class="btn sm" id="share-link">Share…</button>' : ''}
          </div>
        </div>
        <div class="panel">
          <h3>Players (${active.length})</h3>
          <div class="list">
            ${active.map(p => `
              <div class="list-item">
                <div class="avatar ${p.isHost ? 'gold' : ''}">${initials(p.name)}</div>
                <div class="grow"><b>${esc(p.name)}</b>${p.id === S.user.id ? ' <span class="muted small">(you)</span>' : ''}
                  <div class="small muted">Buy-in ${money(p.buyIn)}${p.isHost ? ' · Host' : ''} · seat ${p.seat}</div></div>
                <span class="dot ${p.connected ? 'on' : ''}" title="${p.connected ? 'online' : 'offline'}"></span>
                ${isHost && p.id !== S.user.id ? `<button class="btn sm ghost" data-kick="${p.id}">Remove</button>` : ''}
              </div>`).join('')}
            ${g.invited.map(i => `
              <div class="list-item" style="opacity:.7">
                <div class="avatar">${initials(i.name)}</div>
                <div class="grow"><b>${esc(i.name)}</b><div class="small muted">Invited · waiting to buy in</div></div>
                ${isHost ? `<button class="btn sm ghost" data-uninvite="${i.id}">✕</button>` : ''}
              </div>`).join('')}
            ${!active.length && !g.invited.length ? '<div class="empty">Nobody has bought in yet.</div>' : ''}
          </div>
        </div>
        ${joined ? '' : `
        <div class="panel">
          <h3>Take a seat</h3>
          <p class="muted small" style="margin:0 0 10px">Minimum buy-in is ${money(g.settings.minBuyIn)}. You can rebuy any time between rounds.</p>
          <div class="chips-row" style="margin-bottom:10px">${[5, 10, 20, 50, 100].filter(q => q >= g.settings.minBuyIn).map(q => `<button class="chip" data-q="${q}">$${q}</button>`).join('')}</div>
          <div class="row"><input class="input big grow" id="buyin" inputmode="decimal" value="${Math.max(20, g.settings.minBuyIn)}"><button class="btn primary" id="join-btn">Buy in</button></div>
        </div>`}
        ${isHost ? `
        <div class="panel">
          <h3>Host controls</h3>
          <div class="stack">
            <div class="row"><select class="input grow" id="invite-sel"><option value="">Add a registered player…</option></select><button class="btn" id="invite-btn">Add</button></div>
            <button class="btn ghost block" id="settings-btn">Table settings</button>
            <button class="btn primary lg block" id="start-btn" ${active.length < 2 ? 'disabled' : ''}>Start game${active.length < 2 ? ' (need 2+ players)' : ''}</button>
          </div>
        </div>` : `<p class="center muted">Waiting for ${esc(g.hostName)} to start the game…</p>`}
        <div class="panel">
          <h3>Table rules</h3>
          <ul class="rules-list">${rulesList(g.settings)}</ul>
        </div>
        ${joined ? '<button class="btn ghost block" id="leave-btn">Leave table</button>' : ''}
        ${isHost || active.length === 0 ? `<button class="btn danger block" id="close-btn">${active.length === 0 && !isHost ? 'Close empty table' : 'Close table'}</button>` : ''}
        <p class="center muted tiny">Tables left untouched for ${S.idleHours} hours close on their own.</p>
      </div>`;
  }
  function rulesList(s) {
    return [
      `${s.decks}-deck shoe, reshuffled at the cut card`,
      `Dealer rotates every ${s.dealerRotateEvery} round${s.dealerRotateEvery === 1 ? '' : 's'} and is the bank`,
      `Blackjack pays ${s.blackjackPayout === 1.5 ? '3 to 2' : '1 to 1'}`,
      `Dealer ${s.dealerHitsSoft17 ? 'hits' : 'stands on'} soft 17`,
      `Double on any first two cards · split up to ${s.maxSplitHands} hands · split aces get one card`,
      `Min buy-in ${money(s.minBuyIn)} · min bet ${money(s.minBet)}${s.maxBet ? ' · max bet ' + money(s.maxBet) : ''}`,
    ].map(t => `<li>${t}</li>`).join('');
  }
  function inviteLink(g) { return `${location.origin}/#/join/${g.code}`; }
  async function copyLink(g) {
    try { await navigator.clipboard.writeText(inviteLink(g)); toast('Invite link copied'); }
    catch { prompt('Copy this link:', inviteLink(g)); }
  }
  function bindLobby(g) {
    bindGo();
    const q = id => document.getElementById(id);
    q('copy-link').onclick = () => copyLink(g);
    if (q('share-link')) q('share-link').onclick = () => navigator.share({ title: 'Blackjack Night', text: `Join ${g.hostName}'s blackjack table (code ${g.code})`, url: inviteLink(g) }).catch(() => {});
    $app.querySelectorAll('[data-q]').forEach(b => b.onclick = () => { q('buyin').value = b.dataset.q; });
    if (q('join-btn')) q('join-btn').onclick = () => send({ type: 'join', buyIn: Number(q('buyin').value) });
    if (q('close-btn')) q('close-btn').onclick = async () => { if (await confirmModal({ title: 'Close this table?', body: 'The lobby is removed for everyone. Nothing has been played, so there is nothing to settle.', okLabel: 'Close table', danger: true })) send({ type: 'close' }); };
    if (q('leave-btn')) q('leave-btn').onclick = async () => { if (await confirmModal({ title: 'Leave table?', body: 'Your buy-in is simply returned since the game has not started.', okLabel: 'Leave' })) send({ type: 'leave' }); };
    $app.querySelectorAll('[data-kick]').forEach(b => b.onclick = () => send({ type: 'kick', playerId: b.dataset.kick }));
    $app.querySelectorAll('[data-uninvite]').forEach(b => b.onclick = () => send({ type: 'uninvite', playerId: b.dataset.uninvite }));
    if (q('start-btn')) q('start-btn').onclick = () => send({ type: 'start' });
    if (q('settings-btn')) q('settings-btn').onclick = () => openModal(`<h2>Table settings</h2><form id="set-form" style="margin-top:10px">${settingsFields(g.settings)}<button class="btn primary block" style="margin-top:14px" type="submit">Save</button></form>`, {
      onMount: m => { m.querySelector('#set-form').onsubmit = e => { e.preventDefault(); send({ type: 'settings', settings: readSettings(e.target) }); closeModal(); }; },
    });
    if (q('invite-sel')) {
      const sel = q('invite-sel');
      const fill = () => {
        const taken = new Set([...g.players.filter(p => p.active).map(p => p.id), ...g.invited.map(i => i.id)]);
        sel.innerHTML = '<option value="">Add a registered player…</option>' + (S.players || []).filter(p => !taken.has(p.id)).map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
      };
      if (S.players) fill(); else api('/players').then(r => { S.players = r.players; fill(); }).catch(() => {});
      q('invite-btn').onclick = () => { if (sel.value) { send({ type: 'invite', playerId: sel.value }); S.players = null; } };
    }
  }

  // ----- table -----
  function cardHtml(card, key, size) {
    if (!card) return `<div class="pcard back" data-key="${key}"></div>`;
    const rank = card.slice(0, -1), suit = SUIT[card.slice(-1)];
    const red = card.endsWith('H') || card.endsWith('D');
    return `<div class="pcard ${red ? 'red' : ''}" data-key="${key}"><span class="rank">${rank}</span><span class="suit-sm">${suit}</span><span class="suit">${suit}</span></div>`;
  }
  function totalHtml(v, natural) {
    if (natural) return `<span class="total bj">Blackjack</span>`;
    return `<span class="total ${v.bust ? 'bust' : ''}">${v.bust ? 'Bust ' : ''}${v.soft && !v.bust && v.total !== 21 ? 'Soft ' : ''}${v.total}</span>`;
  }

  function viewTable(g) {
    const m = me(g);
    const dealer = g.players.find(p => p.id === g.dealerId);
    const r = g.round;
    const seatPlayers = g.players.filter(p => p.active && p.id !== g.dealerId).sort((a, b) => a.seat - b.seat);
    const rotateIn = g.settings.dealerRotateEvery - g.dealerRounds;
    const dealerCards = r && r.dealer.cards.length ? r.dealer.cards : [];

    const seatHtml = p => {
      const hands = r ? r.hands.map((h, i) => ({ ...h, idx: i })).filter(h => h.playerId === p.id) : [];
      const bet = r ? r.bets[p.id] : undefined;
      const isTurn = r && g.phase === 'playing' && hands.some(h => h.idx === r.turn);
      const isMe = p.id === S.user.id;
      let body = '';
      if (hands.length) {
        body = `<div class="hands">${hands.map(h => `
          <div class="hand-row ${g.phase === 'playing' && h.idx === r.turn ? 'active' : ''}">
            <div class="cards">${h.cards.map((c, i) => cardHtml(c, `${h.id}-${i}`)).join('')}</div>
            <div class="hand-meta">
              ${totalHtml(h.value, h.natural)}
              <span class="bet-chip">${money(h.bet)}${h.doubled ? ' ×2' : ''}</span>
              ${h.outcome ? `<span class="outcome ${h.outcome}">${outcomeLabel(h)}</span>` : ''}
            </div>
          </div>`).join('')}</div>`;
      } else if (g.phase === 'betting') {
        body = bet > 0 ? `<span class="bet-chip">${money(bet)}</span>` : bet === 0 ? '<span class="bet-chip none">Sitting out</span>' : '<span class="bet-chip none">Waiting for bet…</span>';
      } else if (g.phase === 'playing' || g.phase === 'result') {
        body = '<span class="bet-chip none">Sat out</span>';
      }
      return `
        <div class="seat ${isTurn ? 'turn' : ''} ${isMe ? 'me' : ''} ${p.connected ? '' : 'away'}">
          <div class="head">
            <div class="avatar">${initials(p.name)}</div>
            <div class="name">${esc(p.name)}${isMe ? ' <span class="muted tiny">(you)</span>' : ''}${p.isHost ? ' <span class="badge gold">host</span>' : ''}${p.pendingLeave ? ' <span class="badge warn">leaving</span>' : ''}</div>
            <div class="bal">${money(p.balance)}</div>
          </div>
          ${body}
        </div>`;
    };

    return `
      <div class="screen table-screen">
        <div class="table-top">
          <button class="btn icon ghost" data-go="#/">‹</button>
          <div class="info"><b>Round ${g.roundNo}${g.phase === 'waiting' ? ' · paused' : ''}</b><span>${dealer ? esc(dealer.name) + ' deals · ' + rotateIn + ' more round' + (rotateIn === 1 ? '' : 's') : 'No dealer'} · code ${g.code}</span></div>
          <button class="btn icon ghost" id="log-btn" title="Activity">☰</button>
          <button class="btn icon ghost" id="menu-btn" title="Menu">⋯</button>
        </div>
        <div class="felt">
          <div class="dealer-zone">
            <div class="who"><span class="avatar gold" style="width:26px;height:26px;font-size:11px">${dealer ? initials(dealer.name) : '?'}</span> ${dealer ? esc(dealer.name) : '—'} is dealing · bank ${dealer ? money(dealer.balance) : ''}</div>
            <div class="hand">${dealerCards.length ? `<div class="cards">${dealerCards.map((c, i) => cardHtml(c, `dealer-${r.no}-${i}`)).join('')}</div>` : `<span class="muted small">${g.phase === 'betting' ? 'Place your bets' : g.phase === 'waiting' ? 'Waiting for players' : ''}</span>`}</div>
            ${dealerCards.length ? `<div>${totalHtml(r.dealer.value, !r.dealer.hidden && r.dealer.cards.length === 2 && r.dealer.value.total === 21)}${g.phase === 'result' ? ` <span class="badge ${r.dealerNet >= 0 ? 'good' : 'bad'}">bank ${signed(r.dealerNet)}</span>` : ''}</div>` : ''}
          </div>
          <div class="seats">${seatPlayers.map(seatHtml).join('') || '<div class="empty">No players seated</div>'}</div>
          ${g.invited.length ? `<div class="center tiny muted">Invited: ${esc(g.invited.map(i => i.name).join(', '))}</div>` : ''}
        </div>
        <div class="action-bar"><div class="inner">
          ${g.round?.endRequestedBy ? '<div class="status">Game ends after this round.</div>' : ''}
          ${actionBar(g, m)}
        </div></div>
        <div class="log ${S.logOpen ? 'open' : ''}" id="log">
          <div class="row between" style="margin-bottom:10px"><b>Activity</b><button class="btn sm ghost" id="log-close">Close</button></div>
          <div class="entries">${[...g.log].reverse().map(e => `<div class="entry">${esc(e.text)}<time>${fmtTime(e.t)}</time></div>`).join('')}</div>
        </div>
        ${S.logOpen ? '<div class="scrim" id="scrim"></div>' : ''}
      </div>`;
  }
  function outcomeLabel(h) {
    const net = h.payout - h.bet;
    return { blackjack: 'Blackjack ' + signed(net), win: 'Win ' + signed(net), push: 'Push', lose: 'Lose ' + signed(net), bust: 'Bust ' + signed(net) }[h.outcome] || h.outcome;
  }

  function actionBar(g, m) {
    const r = g.round;
    const isDealer = m && g.dealerId === m.id;
    const canRun = m && (isDealer || g.hostId === m.id);
    if (!m || !m.active) {
      return `<div class="status">You're watching. Buy in to play from the next round.</div><div class="buttons"><button class="btn primary lg" id="join-mid">Buy in (min ${money(g.settings.minBuyIn)})</button></div>`;
    }
    if (g.phase === 'waiting') {
      return `<div class="status">Need at least two players. Share code <b>${g.code}</b>.</div><div class="buttons"><button class="btn" id="copy-link">Copy invite link</button></div>`;
    }
    if (g.phase === 'betting') {
      const active = g.players.filter(p => p.active && p.id !== g.dealerId);
      const acted = active.filter(p => r.bets[p.id] !== undefined).length;
      const bets = active.filter(p => r.bets[p.id] > 0).length;
      if (isDealer) {
        return `<div class="status">You're the bank this round. Bets in: <b>${acted}/${active.length}</b></div>
          <div class="buttons"><button class="btn primary lg" id="deal" ${bets === 0 ? 'disabled' : ''}>${acted < active.length && bets > 0 ? 'Deal now (skip stragglers)' : 'Deal'}</button></div>`;
      }
      const mine = r.bets[m.id];
      const bal = m.balance + (mine || 0);
      const steps = [1, 5, 10, 25].filter(s => s >= g.settings.minBet || s === 1);
      return `
        <div class="status">${mine > 0 ? `Bet placed: <b>${money(mine)}</b> · you can change it until the deal` : mine === 0 ? 'Sitting this round out' : `Your balance <b>${money(m.balance)}</b> · min bet ${money(g.settings.minBet)}`}${canRun ? ` · <b>${acted}/${active.length}</b> in` : ''}</div>
        <div class="bet-amount"><button class="btn sm ghost" data-bet="-5">−5</button><button class="btn sm ghost" data-bet="-1">−1</button><span>${money(S.betAmount)}</span><button class="btn sm ghost" data-bet="1">+1</button><button class="btn sm ghost" data-bet="5">+5</button></div>
        <div class="chips-row" style="justify-content:center">${steps.map(s => `<button class="chip" data-set="${s}">$${s}</button>`).join('')}<button class="chip" data-set="${bal}">All in</button></div>
        <div class="buttons">
          <button class="btn ghost" id="sitout">Sit out</button>
          ${bal < g.settings.minBet ? '<button class="btn good" id="rebuy">Rebuy</button>' : `<button class="btn primary lg" id="bet" ${S.betAmount < g.settings.minBet || S.betAmount > bal ? 'disabled' : ''}>${mine > 0 ? 'Change bet' : 'Bet'} ${money(S.betAmount)}</button>`}
          ${canRun ? `<button class="btn" id="deal" ${bets === 0 ? 'disabled' : ''}>Deal</button>` : ''}
        </div>`;
    }
    if (g.phase === 'playing') {
      const h = r.hands[r.turn];
      if (h && h.playerId === m.id) {
        const canDouble = h.cards.length === 2 && m.balance >= h.bet && !(h.fromSplit && h.cards[0].startsWith('A'));
        const myHands = r.hands.filter(x => x.playerId === m.id).length;
        const canSplit = h.canSplit && m.balance >= h.bet && myHands < g.settings.maxSplitHands && !(h.fromSplit && h.cards[0].startsWith('A'));
        return `<div class="status">Your turn · ${totalHtml(h.value)} vs dealer ${r.dealer.value.total}</div>
          <div class="buttons">
            <button class="btn good lg" id="hit">Hit</button>
            <button class="btn danger lg" id="stand">Stand</button>
            <button class="btn lg" id="double" ${canDouble ? '' : 'disabled'}>Double</button>
            <button class="btn lg" id="split" ${canSplit ? '' : 'disabled'}>Split</button>
          </div>`;
      }
      const who = h ? g.players.find(p => p.id === h.playerId) : null;
      return `<div class="status">${isDealer ? 'You are the bank. ' : ''}Waiting for <b>${who ? esc(who.name) : 'the dealer'}</b>…</div>`;
    }
    if (g.phase === 'result') {
      let net;
      if (isDealer) net = r.dealerNet;
      else net = r.hands.filter(h => h.playerId === m.id).reduce((s, h) => s + h.payout - h.bet, 0);
      const sat = !isDealer && !r.hands.some(h => h.playerId === m.id);
      return `<div class="result-banner ${netClass(net)}">${sat ? 'You sat this one out' : isDealer ? `Bank result ${signed(net)}` : net > 0 ? `You won ${money(net)}` : net < 0 ? `You lost ${money(-net)}` : 'Push'}</div>
        <div class="buttons">${canRun ? '<button class="btn primary lg" id="next">Next round</button>' : `<div class="status">Waiting for ${esc((g.players.find(p => p.id === g.dealerId) || {}).name || 'the dealer')} to deal the next round</div>`}${m.balance < g.settings.minBet ? '<button class="btn good" id="rebuy">Rebuy</button>' : ''}</div>`;
    }
    return '';
  }

  function bindTable(g) {
    bindGo();
    const q = id => document.getElementById(id);
    const on = (id, fn) => { const el = q(id); if (el) el.onclick = fn; };
    on('log-btn', () => { S.logOpen = true; render(); });
    on('log-close', () => { S.logOpen = false; render(); });
    on('scrim', () => { S.logOpen = false; render(); });
    on('menu-btn', () => tableMenu(g));
    on('copy-link', () => copyLink(g));
    on('join-mid', async () => { const v = await amountModal({ title: 'Buy in', body: `Minimum ${money(g.settings.minBuyIn)}. You'll be dealt in from the next round.`, min: g.settings.minBuyIn, initial: Math.max(20, g.settings.minBuyIn), okLabel: 'Take a seat' }); if (v) send({ type: 'join', buyIn: v }); });
    on('deal', () => send({ type: 'deal' }));
    on('bet', () => send({ type: 'bet', amount: S.betAmount }));
    on('sitout', () => send({ type: 'sitOut' }));
    on('rebuy', () => rebuy(g));
    on('hit', () => send({ type: 'hit' }));
    on('stand', () => send({ type: 'stand' }));
    on('double', () => send({ type: 'double' }));
    on('split', () => send({ type: 'split' }));
    on('next', () => send({ type: 'nextRound' }));
    $app.querySelectorAll('[data-bet]').forEach(b => b.onclick = () => { S.betAmount = Math.max(0, Math.round((S.betAmount + Number(b.dataset.bet)) * 100) / 100); render(); });
    $app.querySelectorAll('[data-set]').forEach(b => b.onclick = () => { S.betAmount = Number(b.dataset.set); render(); });
    animateCards();
  }
  function animateCards() {
    $app.querySelectorAll('.pcard[data-key]').forEach(el => {
      const key = el.dataset.key;
      const isBack = el.classList.contains('back');
      const seenKey = key + (isBack ? ':back' : '');
      if (!S.seenCards.has(key)) { el.classList.add('deal'); S.seenCards.add(key); if (isBack) S.seenCards.add(seenKey); }
      else if (!isBack && S.seenCards.has(key + ':back')) { el.classList.add('flip'); S.seenCards.delete(key + ':back'); }
    });
  }
  async function rebuy(g) {
    const v = await amountModal({ title: 'Rebuy', body: `Add chips to your stack. Minimum ${money(g.settings.minBuyIn)}.`, min: g.settings.minBuyIn, initial: Math.max(20, g.settings.minBuyIn), okLabel: 'Add chips' });
    if (v) send({ type: 'rebuy', amount: v });
  }
  function tableMenu(g) {
    const m = me(g);
    const canRebuy = m && ['betting', 'result', 'waiting'].includes(g.phase);
    openModal(`
      <h2>Table menu</h2>
      <div class="stack" style="margin-top:12px">
        ${m ? `<button class="btn good block" id="m-rebuy" ${canRebuy ? '' : 'disabled'}>Rebuy chips${canRebuy ? '' : ' (between rounds)'}</button>` : ''}
        <button class="btn block" id="m-link">Copy invite link · code ${g.code}</button>
        <button class="btn ghost block" id="m-rules">Table rules</button>
        ${m ? '<button class="btn ghost block" id="m-leave">Cash out & leave</button>' : ''}
        ${m ? '<button class="btn danger block" id="m-end">End game for everyone</button>' : ''}
        <button class="btn ghost block" id="m-close">Close</button>
      </div>`, {
      onMount: mod => {
        const on = (id, fn) => { const el = mod.querySelector('#' + id); if (el) el.onclick = fn; };
        on('m-close', closeModal);
        on('m-rebuy', () => { closeModal(); rebuy(g); });
        on('m-link', () => { closeModal(); copyLink(g); });
        on('m-rules', () => openModal(`<h2>Table rules</h2><ul class="rules-list" style="margin-top:10px">${rulesList(g.settings)}</ul><button class="btn block" style="margin-top:14px" onclick="document.getElementById('modal-root').innerHTML=''">Close</button>`));
        on('m-leave', async () => { closeModal(); if (await confirmModal({ title: 'Cash out?', body: `You'll leave the table with <b>${money(m.balance)}</b>. Your result stays in the game summary.`, okLabel: 'Cash out' })) send({ type: 'leave' }); });
        on('m-end', async () => { closeModal(); if (await confirmModal({ title: 'End the game for everyone?', body: 'If cards are out, everyone finishes the round first. Otherwise, the game ends immediately. The summary shows who pays whom.', okLabel: 'End game', danger: true })) send({ type: 'end' }); });
      },
    });
  }

  // ----- ended / history detail -----
  function viewEnded(g, rounds) {
    const s = g.summary;
    if (!s) return viewLoading('Loading summary…');
    const mine = s.players.find(p => p.id === S.user.id);
    return `
      <div class="screen">
        <div class="topbar">
          <button class="btn icon ghost" data-go="${rounds ? '#/history' : '#/'}">‹</button>
          <div class="title">Game summary</div>
          <div class="spacer"></div>
        </div>
        <div class="center">
          <div class="brand" style="font-size:28px">${esc(s.host)}'s table</div>
          <div class="muted small" style="margin-top:6px">${fmtDate(s.startedAt || g.createdAt)} → ${fmtTime(s.endedAt)} · ${s.roundsPlayed} round${s.roundsPlayed === 1 ? '' : 's'} · ended by ${esc(s.endedBy)}</div>
          ${mine ? `<div style="margin-top:14px;font-size:34px;font-weight:800" class="${netClass(mine.net)}">${signed(mine.net)}</div><div class="muted small">your result</div>` : ''}
        </div>
        <div class="panel">
          <h3>Payouts</h3>
          <table class="summary-table">
            <thead><tr><th>Player</th><th>Buy-in</th><th>Cash out</th><th>Net</th></tr></thead>
            <tbody>${s.players.map(p => `<tr><td><b>${esc(p.name)}</b>${p.left ? ' <span class="muted tiny">left early</span>' : ''}</td><td>${money(p.buyIn)}</td><td>${money(p.finalBalance)}</td><td class="net ${netClass(p.net)}">${signed(p.net)}</td></tr>`).join('')}</tbody>
          </table>
          <div class="tiny muted" style="margin-top:8px">Total on the table: ${money(s.totalBuyIn)}</div>
        </div>
        <div class="panel">
          <h3>Who pays whom</h3>
          ${s.settlement.length ? `<div class="stack">${s.settlement.map(t => `<div class="settle-line"><b>${esc(t.from)}</b><span class="arrow">pays</span><b>${esc(t.to)}</b><span class="grow"></span><b class="gold">${money(t.amount)}</b></div>`).join('')}</div>` : '<div class="muted">Everyone is even. Nothing to settle.</div>'}
        </div>
        <div class="panel">
          <h3>Dealers</h3>
          <div class="small muted">${s.dealers.map(d => `${esc(d.name)} from round ${d.fromRound}`).join(' · ') || '—'}</div>
        </div>
        ${rounds ? `
        <div class="panel">
          <h3>Rounds (${rounds.length})</h3>
          <div class="stack">${rounds.map(r => `
            <details class="round-card">
              <summary><b>Round ${r.no}</b><span class="muted small">${esc(r.dealerName)} dealt</span><span class="grow"></span><span class="net-pill ${netClass(r.dealerNet)}">bank ${signed(r.dealerNet)}</span></summary>
              <div class="body">
                <div class="row"><span class="small muted" style="width:80px">Dealer</span><span class="mini-cards">${r.dealerCards.map(miniCard).join('')}</span></div>
                ${r.hands.map(h => `<div class="row"><span class="small ellipsis" style="width:80px">${esc(h.name)}</span><span class="mini-cards">${h.cards.map(miniCard).join('')}</span><span class="grow"></span><span class="net-pill ${netClass(h.net)}">${h.outcome} ${signed(h.net)}</span></div>`).join('')}
              </div>
            </details>`).join('') || '<div class="muted">No rounds were played.</div>'}</div>
        </div>` : `<button class="btn ghost block" data-go="#/history/${g.id}">View round-by-round</button>`}
        <button class="btn primary block" data-go="#/">Back to home</button>
      </div>`;
  }
  function miniCard(c) { if (!c) return '<span class="mini-card back">?</span>'; const red = c.endsWith('H') || c.endsWith('D'); return `<span class="mini-card ${red ? 'red' : ''}">${c.slice(0, -1)}${SUIT[c.slice(-1)]}</span>`; }
  function bindEnded() { bindGo(); }

  // ----- history -----
  function viewHistory() {
    const h = S.history;
    return `
      <div class="screen">
        <div class="topbar"><button class="btn icon ghost" data-go="#/">‹</button><div class="title">Past games</div><div class="spacer"></div></div>
        <p class="center muted small" style="margin:0">Games are kept for ${S.historyDays} days after they end.</p>
        ${!h ? '<p class="center muted">Loading…</p>' : h.games.length ? `<div class="list">${h.games.map(g => {
          const mine = g.players.find(p => p.id === S.user.id);
          return `<div class="list-item clickable" data-go="#/history/${g.id}">
            <div class="grow">
              <div class="row"><b>${esc(g.host)}'s table</b><span class="muted small">${fmtDate(g.endedAt)}</span></div>
              <div class="small muted">${g.roundsPlayed} rounds · ${money(g.totalBuyIn)} on the table · ended by ${esc(g.endedBy)}</div>
              <div class="chips-row" style="margin-top:6px;gap:4px">${g.players.map(p => `<span class="net-pill ${netClass(p.net)}">${esc(p.name)} ${signed(p.net)}</span>`).join('')}</div>
            </div>
            ${mine ? `<b class="${netClass(mine.net)}">${signed(mine.net)}</b>` : ''}
            <span class="muted">›</span>
          </div>`; }).join('')}</div>` : '<div class="empty">No finished games yet.</div>'}
      </div>`;
  }
  function bindHistory() { bindGo(); }

  // ---------------- boot ----------------
  async function boot() {
    try {
      const r = await api('/me');
      S.user = r.user; S.defaults = r.defaults; S.historyDays = r.historyDays; S.idleHours = r.idleHours || 6;
    } catch { /* offline */ }
    window.addEventListener('hashchange', onRoute);
    document.addEventListener('visibilitychange', () => { if (!document.hidden && S.route.name === 'game' && (!S.ws || S.ws.readyState > 1)) connect(S.route.id); });
    onRoute();
  }
  boot();
})();
