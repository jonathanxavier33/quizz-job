'use strict';
/* =====================================================================
   QUIZ SHOW — moteur du jeu (animateur + candidats)
   - Même navigateur : onglets reliés par BroadcastChannel (sans réseau).
   - Appareils différents : WebRTC via PeerJS (serveur de signalisation
     public gratuit 0.peerjs.com). L'onglet animateur est le serveur.
   Paramètres d'URL :
     ?salle=ABCD   ouvre directement l'écran « rejoindre » avec ce code
     ?offline      désactive la connexion entre appareils
     ?peer=hote:port[/chemin]   utilise votre propre serveur PeerJS
     ?fast         bots plus rapides (tests)
   ===================================================================== */

/* ===== Données ===== */
const DATA = (window.QS_DATA || []).filter(validTheme);
function validTheme(t) {
  const okQ = (q) => q && typeof q.question === 'string' && Array.isArray(q.choices) && q.choices.length === 4 && Number.isInteger(q.answer) && q.answer >= 0 && q.answer < 4;
  const ok = t && Array.isArray(t.qcm) && t.qcm.filter(okQ).length >= 15 && Array.isArray(t.words) && t.words.length >= 12 &&
    Array.isArray(t.rapids) && t.rapids.length >= 8 && Array.isArray(t.polls) && t.polls.some((p) => Array.isArray(p.options) && p.options.length >= 2);
  if (!ok) console.warn('Thème ignoré (données incomplètes) :', t && t.id);
  if (ok) { t.qcm = t.qcm.filter(okQ); t.polls = t.polls.filter((p) => Array.isArray(p.options) && p.options.length >= 2 && p.options.length <= 4); }
  return ok;
}

/* ===== Règles ===== */
const QCM_COUNT = 15, QCM_DURATION = 20000, DUEL_COUNT = 2, DUEL_BUZZ_MS = 15000, STEAL_WINDOW_MS = 60000;
const FINALE_BUZZ_MS = 10000, FINALE_QUESTIONS = 6;
const STEAL_CARDS = 4, STEAL_DIVISOR = 4, STEAL_MAX = 200, STEAL_MIN_VICTIM = 10;
const PTS = { duelGood: 300, duelBad: 100, pronPerfect: 200, pronAlmost: 100, poll: 50, finaleGood: 400, finaleBad: 200 };
const MAX_HUMANS = 14, MIN_PLAYERS = 2, PRON_TARGET = 12;
const STEAL_WINDOWS = ['1/4 — après les QCM', '2/4 — après les duels', '3/4 — après la prononciation', '4/4 — avant la grande finale'];
const AVATARS = ['🐼', '🦊', '🦄', '🐸', '🐵', '🐯', '🐨', '🐷', '🦉', '🐙', '🦖', '🐝', '🐬', '🐧'];
const LETTERS = 'ABCD';
const BOTS = [{ name: 'Léa', av: '🤖', skill: 0.8 }, { name: 'Marco', av: '👾', skill: 0.68 }, { name: 'Sofia', av: '🦾', skill: 0.55 }];
const QS = new URLSearchParams(location.search);
const FAST = QS.has('fast');
const BOT_DELAY = FAST ? 0.12 : 1;
const OFFLINE = QS.has('offline');
const PEER_PREFIX = 'quizshow-v2-';
/* Serveurs ICE (WebRTC). Les serveurs STUN suffisent quand tout le monde est sur le même Wi-Fi.
   Pour relier des téléphones en 4G/5G derrière des réseaux stricts, ajoutez un serveur TURN, par ex. :
   { urls: 'turn:turn.exemple.com:3478', username: 'utilisateur', credential: 'motdepasse' } */
const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }];
const ONLINE_TIMEOUT = 12000;

/* ===== État ===== */
const S = freshState();
function freshState() {
  return { v: 2, phase: 'themes', themeId: null, code: null, players: [], botsEnabled: false, deck: null,
    qi: 0, qStart: 0, lastGains: [], stealWin: 0, stealStart: 0, plays: [], duelNo: 0, duel: null, dueled: {},
    pron: null, poll: null, finale: null, winnerIds: [], log: [], logSeq: 0, banned: [] };
}
let ROLE = 'home';   // 'home' | 'host' | 'player'
let P = null;        // dernière vue reçue (candidat)
let ME = null;       // session candidat { cid, pid, code, name, av }
let PCLOSED = false; // la salle a été fermée par l'animateur
let PREJECT = null;  // raison d'un refus
let PA = 0;          // avatar choisi
let myAns = null;    // { qi, c } réponse QCM locale
let lastLogSeen = -1;
let timers = [];
const clearTimers = () => { timers.forEach(clearTimeout); timers = []; };
const at = (fn, ms) => { timers.push(setTimeout(fn, Math.max(0, ms))); };
const botLater = (fn, ms) => at(fn, Math.max(60, ms * BOT_DELAY));

/* ===== Utilitaires ===== */
const $ = (s) => document.querySelector(s);
const shuffle = (a) => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rid = (n = 10) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => 'abcdefghijkmnopqrstuvwxyz23456789'[b % 33]).join('');
const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[b % 24]).join('');
const theme = () => DATA.find((t) => t.id === S.themeId) || null;
const byId = (id) => S.players.find((p) => p.id === id) || null;
const byCid = (cid) => (cid ? S.players.find((p) => p.cid === cid) || null : null);
const sortedPlayers = () => S.players.slice().sort((a, b) => b.score - a.score);
const isOnline = (p) => p.bot || Date.now() - (p.seen || 0) < ONLINE_TIMEOUT;
const activePlayers = () => S.players.filter(isOnline);
const humans = () => S.players.filter((p) => !p.bot);
const stealAmount = (score) => Math.min(STEAL_MAX, Math.floor(score / STEAL_DIVISOR));
const who = (p) => (p ? `${p.av} ${p.name}` : '?');
const ord = (n) => (n === 1 ? '1ʳᵉ' : n + 'ᵉ');
const store = {
  get(k, s) { try { return JSON.parse((s ? sessionStorage : localStorage).getItem(k) || 'null'); } catch (e) { return null; } },
  set(k, v, s) { try { (s ? sessionStorage : localStorage).setItem(k, JSON.stringify(v)); } catch (e) {} },
  del(k, s) { try { (s ? sessionStorage : localStorage).removeItem(k); } catch (e) {} },
};
function cleanName(n) { return String(n || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 14); }
function showToast(msg, type = 'info', ms = 3800) {
  const t = document.createElement('div');
  t.className = 'toast ' + type; t.textContent = msg;
  const box = $('#toasts'); box.appendChild(t);
  while (box.children.length > 4) box.firstChild.remove();
  setTimeout(() => t.remove(), ms);
}
/* Annonce : affichée chez l'animateur ET relayée aux candidats */
function say(msg, type = 'info', ms) {
  showToast(msg, type, ms);
  if (ROLE === 'host') { S.log.push({ id: ++S.logSeq, msg, type }); if (S.log.length > 8) S.log.shift(); }
}

/* ===================================================================
   RÉSEAU
   =================================================================== */
const NET = { tag: rid(8), seq: 0, last: {}, bc: null, peer: null, conns: new Set(), hostConn: null,
  status: 'off', detail: '', retry: null, fresh: false, connectTimer: null };
const myCode = () => (ROLE === 'host' ? S.code : ME && ME.code);
function peerOpts() {
  const o = { debug: 0, config: { iceServers: ICE_SERVERS } };
  const custom = QS.get('peer');
  if (custom) {
    const m = custom.match(/^([^:/]+)(?::(\d+))?(\/.*)?$/);
    if (m) { o.host = m[1]; o.port = m[2] ? +m[2] : 443; o.path = m[3] || '/'; o.secure = !/^(localhost|127\.|192\.168\.|10\.)/.test(m[1]) && o.port === 443; }
  }
  return o;
}
function setNet(status, detail) { NET.status = status; NET.detail = detail || ''; renderHeader(); if (ROLE === 'host' && S.phase === 'lobby') render(); }
function netStop() {
  clearTimeout(NET.retry); clearTimeout(NET.connectTimer);
  try { NET.bc && NET.bc.close(); } catch (e) {}
  NET.bc = null;
  NET.conns.forEach((c) => { try { c.close(); } catch (e) {} });
  NET.conns.clear();
  try { NET.hostConn && NET.hostConn.close(); } catch (e) {}
  NET.hostConn = null;
  try { NET.peer && NET.peer.destroy(); } catch (e) {}
  NET.peer = null; NET.status = 'off'; NET.detail = '';
}
function bcInit(code) {
  try { NET.bc = new BroadcastChannel('qs-v2-' + code); NET.bc.onmessage = (e) => onMsg(e.data, null); } catch (e) { NET.bc = null; }
}
function netSend(m) {
  m._from = NET.tag; m._seq = ++NET.seq; m.code = myCode();
  if (NET.bc) { try { NET.bc.postMessage(m); } catch (e) {} }
  if (ROLE === 'host') NET.conns.forEach((c) => { if (c.open) { try { c.send(m); } catch (e) {} } });
  else if (NET.hostConn && NET.hostConn.open) { try { NET.hostConn.send(m); } catch (e) {} }
}
function onMsg(m, conn) {
  if (!m || typeof m !== 'object' || !m._from || m._from === NET.tag || m.code !== myCode()) return;
  if ((NET.last[m._from] || 0) >= m._seq) return; // doublon (reçu par les deux canaux)
  NET.last[m._from] = m._seq;
  if (ROLE === 'host') hostOnMsg(m, conn);
  else if (ROLE === 'player') playerOnMsg(m, conn);
}

/* --- Animateur : ouverture de la salle en ligne --- */
function hostNetStart() {
  bcInit(S.code);
  if (OFFLINE || typeof Peer === 'undefined') { setNet('off', OFFLINE ? 'désactivé (?offline)' : 'bibliothèque réseau indisponible'); return; }
  setNet('wait', 'connexion au relais…');
  let peer;
  try { peer = new Peer(PEER_PREFIX + S.code, peerOpts()); } catch (e) { setNet('off', 'WebRTC indisponible'); return; }
  NET.peer = peer;
  peer.on('open', () => { if (NET.peer === peer) setNet('on'); });
  peer.on('connection', (conn) => {
    conn.on('open', () => { NET.conns.add(conn); try { conn.send(stateMsg()); } catch (e) {} });
    conn.on('data', (m) => onMsg(m, conn));
    conn.on('close', () => { NET.conns.delete(conn); const p = byCid(conn.qsCid); if (p) { p.seen = 0; commit(false); } });
    conn.on('error', () => NET.conns.delete(conn));
  });
  peer.on('disconnected', () => { if (NET.peer === peer && !peer.destroyed) { setNet('wait', 'reconnexion au relais…'); setTimeout(() => { try { peer.reconnect(); } catch (e) {} }, 1500); } });
  peer.on('error', (err) => {
    if (NET.peer !== peer) return;
    const type = err && err.type;
    if (type === 'unavailable-id') {
      try { peer.destroy(); } catch (e) {}
      NET.peer = null;
      if (NET.fresh && !humans().length) { // code déjà pris ailleurs : on en tire un autre
        try { NET.bc && NET.bc.close(); } catch (e) {}
        S.code = newCode(); hostNetStart(); commit(); return;
      }
      setNet('wait', 'libération de l\'ancienne salle…');
      NET.retry = setTimeout(() => { try { NET.bc && NET.bc.close(); } catch (e) {} hostNetStart(); }, 4000);
      return;
    }
    if (type === 'peer-unavailable') return;
    setNet('off', 'relais injoignable — nouvel essai…');
    try { peer.destroy(); } catch (e) {}
    NET.peer = null;
    NET.retry = setTimeout(() => { try { NET.bc && NET.bc.close(); } catch (e) {} hostNetStart(); }, 6000);
  });
}
function stateMsg() { return { t: 'state', view: buildView(), _from: NET.tag, _seq: ++NET.seq, code: S.code }; }
function hostOnMsg(m, conn) {
  if (conn && m.cid) conn.qsCid = m.cid;
  if (m.t === 'join') joinPlayer(m);
  else if (m.t === 'ping') { const p = byCid(m.cid); if (p) { const was = isOnline(p); p.seen = Date.now(); if (!was) commit(false); } else joinPlayer(m); }
  else if (m.t === 'action') { const p = byCid(m.cid); if (p) { p.seen = Date.now(); applyAction(p, m.act || {}); } }
  else if (m.t === 'leave') leavePlayer(m.cid);
}

/* --- Candidat : connexion à la salle --- */
function playerNetStart() {
  bcInit(ME.code);
  if (OFFLINE || typeof Peer === 'undefined') { setNet('off'); return; }
  setNet('wait', 'connexion…');
  let peer;
  try { peer = new Peer(peerOpts()); } catch (e) { setNet('off'); return; }
  NET.peer = peer;
  peer.on('open', () => { if (NET.peer === peer) connectHost(); });
  peer.on('disconnected', () => { if (NET.peer === peer && !peer.destroyed) setTimeout(() => { try { peer.reconnect(); } catch (e) {} }, 1500); });
  peer.on('error', (err) => {
    if (NET.peer !== peer) return;
    const type = err && err.type;
    if (type === 'peer-unavailable') { setNet('wait', 'salle introuvable pour l\'instant…'); scheduleConnect(3000); return; }
    if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(type)) {
      setNet('off', 'relais injoignable');
      try { peer.destroy(); } catch (e) {}
      NET.peer = null;
      NET.retry = setTimeout(() => { if (ROLE === 'player' && ME && !NET.peer) { try { NET.bc && NET.bc.close(); } catch (e) {} playerNetStart(); } }, 5000);
    }
  });
}
function scheduleConnect(ms) { clearTimeout(NET.retry); NET.retry = setTimeout(connectHost, ms); }
function connectHost() {
  const peer = NET.peer;
  if (ROLE !== 'player' || !ME || !peer || peer.destroyed || PCLOSED || PREJECT) return;
  if (peer.disconnected) { try { peer.reconnect(); } catch (e) {} scheduleConnect(2000); return; }
  try { NET.hostConn && NET.hostConn.close(); } catch (e) {}
  const conn = peer.connect(PEER_PREFIX + ME.code, { reliable: true, serialization: 'json' });
  NET.hostConn = conn;
  clearTimeout(NET.connectTimer);
  NET.connectTimer = setTimeout(() => { if (NET.hostConn === conn && !conn.open) { try { conn.close(); } catch (e) {} scheduleConnect(500); } }, 9000);
  conn.on('open', () => { if (NET.hostConn !== conn) return; clearTimeout(NET.connectTimer); setNet('on'); sendJoin(); });
  conn.on('data', (m) => { if (NET.hostConn === conn) onMsg(m, conn); });
  conn.on('close', () => { if (NET.hostConn === conn) { NET.hostConn = null; if (!PCLOSED) { setNet('wait', 'reconnexion…'); scheduleConnect(1500); } } });
  conn.on('error', () => {});
}
function sendJoin() { if (ME) netSend({ t: 'join', cid: ME.cid, pid: ME.pid, name: ME.name, av: ME.av }); }
function playerOnMsg(m) {
  if (m.t === 'state' && m.view) {
    P = m.view; P.recvAt = Date.now(); PCLOSED = false;
    if (ME && P.players && P.players.some((p) => p.id === ME.pid)) PREJECT = null;
    if (P.log) {
      const fresh = lastLogSeen < 0 ? [] : P.log.filter((l) => l.id > lastLogSeen);
      fresh.forEach((l) => showToast(l.msg, l.type));
      P.log.forEach((l) => { lastLogSeen = Math.max(lastLogSeen, l.id); });
      if (lastLogSeen < 0) lastLogSeen = 0;
    }
    if (P.phase !== 'qcm' && P.phase !== 'reveal') myAns = null;
    render();
  } else if (m.t === 'closed') {
    PCLOSED = true; P = null; render();
  } else if (m.t === 'reject' && ME && m.pid === ME.pid) {
    PREJECT = m.reason || 'Accès refusé.'; render();
  }
}
setInterval(() => { if (ROLE === 'player' && ME && !PCLOSED && !PREJECT) netSend({ t: 'ping', cid: ME.cid, pid: ME.pid, name: ME.name, av: ME.av }); }, 4000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || ROLE !== 'player' || !ME || PCLOSED) return;
  if (NET.peer && !(NET.hostConn && NET.hostConn.open)) connectHost();
  sendJoin();
});

/* ===================================================================
   ANIMATEUR — logique du jeu
   =================================================================== */
function broadcast() { if (ROLE === 'host' && S.code) netSend({ t: 'state', view: buildView() }); }
function saveSnap() { if (ROLE === 'host' && S.code) store.set('qs-host-snap', { at: Date.now(), S }); }
/* À appeler après chaque changement d'état */
function commit(rerender = true) { broadcast(); saveSnap(); if (rerender) render(); else renderHeader(), renderPlayersStrip(), (S.phase === 'lobby' && render()); }
function go(phase) { S.phase = phase; armPhase(); commit(); }

function backHome() {
  if (ROLE === 'host' && S.code && !confirm('Fermer la salle ' + S.code + ' ? Les candidats seront déconnectés.')) return;
  if (ROLE === 'player' && ME && !confirm('Quitter la salle ?')) return;
  clearTimers();
  if (ROLE === 'host' && S.code) { netSend({ t: 'closed' }); store.del('qs-host-snap'); }
  if (ROLE === 'player' && ME) { netSend({ t: 'leave', cid: ME.cid }); store.del('qs-me', true); }
  setTimeout(netStop, 300);
  ROLE = 'home'; P = null; ME = null; PCLOSED = false; PREJECT = null;
  Object.assign(S, freshState());
  history.replaceState(null, '', location.pathname);
  render();
}
function becomeHost() {
  netStop(); clearTimers();
  Object.assign(S, freshState());
  ROLE = 'host'; render();
}
function becomePlayer(code) { netStop(); ROLE = 'player'; ME = null; P = null; PCLOSED = false; PREJECT = null; render(); if (code) { const i = $('#join-code'); if (i) i.value = code; } }

/* --- Salon --- */
function pickTheme(id) {
  if (!DATA.some((t) => t.id === id)) return;
  S.themeId = id; S.deck = null; S.winnerIds = [];
  S.players.forEach(resetPlayer);
  if (!S.code) { S.code = newCode(); NET.fresh = true; hostNetStart(); say(`Salle ${S.code} ouverte !`, 'good'); }
  go('lobby');
}
function changeTheme() { clearTimers(); S.winnerIds = []; go('themes'); }
function resetPlayer(p) { p.score = 0; p.cards = STEAL_CARDS; p.stole = false; p.passed = false; p.answer = null; }
function toggleBots(on) {
  S.botsEnabled = !!on;
  if (S.botsEnabled) BOTS.forEach((b, i) => { if (!byId('bot' + i)) S.players.push({ id: 'bot' + i, cid: null, name: b.name, av: b.av, skill: b.skill, bot: true, score: 0, cards: STEAL_CARDS, stole: false, answer: null }); });
  else S.players = S.players.filter((p) => !p.bot);
  commit();
}
function uniqueName(name, selfId) {
  let n = name, k = 2;
  while (S.players.some((p) => p.id !== selfId && p.name.toLowerCase() === n.toLowerCase())) n = name.slice(0, 12) + ' ' + k++;
  return n;
}
function joinPlayer(m) {
  if (!m.cid || typeof m.cid !== 'string') return;
  const av = AVATARS.includes(m.av) ? m.av : '🐧';
  const name = cleanName(m.name) || 'Candidat';
  const ex = byCid(m.cid);
  if (ex) {
    const was = isOnline(ex);
    ex.seen = Date.now();
    if (ex.av !== av || cleanName(ex.name) !== name) { ex.av = av; ex.name = uniqueName(name, ex.id); }
    if (!was) say(`🔌 ${who(ex)} est de retour.`, 'good', 2500);
    commit(); return;
  }
  const reject = (reason) => netSend({ t: 'reject', pid: m.pid, reason });
  if (S.banned.includes(m.cid)) return reject('L\'animateur t\'a retiré de la salle.');
  if (!/^[a-z0-9]{6,16}$/.test(m.pid || '') || byId(m.pid)) return reject('Identifiant invalide, recharge la page.');
  if (humans().length >= MAX_HUMANS) return reject(`La salle est pleine (${MAX_HUMANS} candidats maximum).`);
  const p = { id: m.pid, cid: m.cid, name: uniqueName(name), av, bot: false, score: 0, cards: STEAL_CARDS, stole: false, answer: null, seen: Date.now() };
  S.players.push(p);
  say(`👋 ${who(p)} a rejoint la salle${S.phase !== 'lobby' && S.phase !== 'themes' ? ' en cours de partie' : ''} !`, 'good', 2500);
  if (S.phase === 'qcm') checkQcmDone();
  commit();
}
function leavePlayer(cid) {
  const p = byCid(cid);
  if (!p) return;
  if (S.phase === 'lobby' || S.phase === 'themes') { S.players = S.players.filter((x) => x !== p); say(`🚪 ${who(p)} a quitté la salle.`, 'info', 2500); }
  else p.seen = 0;
  commit();
}
function kickPlayer(id) {
  const p = byId(id);
  if (!p) return;
  if (p.bot) { S.players = S.players.filter((x) => x !== p); if (!S.players.some((x) => x.bot)) S.botsEnabled = false; commit(); return; }
  if (!confirm(`Retirer ${p.name} de la salle ?`)) return;
  S.players = S.players.filter((x) => x !== p);
  S.banned.push(p.cid);
  netSend({ t: 'reject', pid: p.id, reason: 'L\'animateur t\'a retiré de la salle.' });
  commit();
}

/* --- Démarrage --- */
function startShow() {
  const t = theme();
  if (!t || S.players.length < MIN_PLAYERS) return;
  clearTimers();
  const rapids = shuffle(t.rapids);
  const n = S.players.length, per = Math.max(1, Math.floor(PRON_TARGET / n));
  const nWords = Math.min(t.words.length, n * per);
  S.deck = {
    qcm: shuffle(t.qcm).slice(0, QCM_COUNT).map((q) => {
      const order = shuffle([0, 1, 2, 3]);
      return { question: q.question, explain: q.explain || null, choices: order.map((i) => q.choices[i]), answer: order.indexOf(q.answer) };
    }),
    words: shuffle(t.words).slice(0, nWords),
    duels: rapids.slice(0, DUEL_COUNT + 6),          // 2 duels + 6 questions de rechange
    finale: rapids.slice(DUEL_COUNT + 6, DUEL_COUNT + 6 + FINALE_QUESTIONS + 4),
    poll: shuffle(t.polls)[0],
  };
  S.qi = 0; S.stealWin = 0; S.duelNo = 0; S.duel = null; S.dueled = {}; S.pron = null; S.poll = null; S.finale = null; S.winnerIds = []; S.plays = [];
  S.players.forEach(resetPlayer);
  say(`🎬 Le spectacle commence ! ${QCM_COUNT} QCM en simultané.`, 'vol');
  startQcm();
}

/* --- QCM --- */
function startQcm() {
  S.qStart = Date.now(); S.lastGains = [];
  S.players.forEach((p) => { p.answer = null; });
  go('qcm');
}
function checkQcmDone() {
  if (S.phase !== 'qcm') return false;
  const act = activePlayers();
  if (act.length && act.every((p) => p.answer)) { revealQcm(); return true; }
  return false;
}
function botAnswerQcm(p) {
  if (S.phase !== 'qcm' || p.answer || !byId(p.id)) return;
  const q = S.deck.qcm[S.qi];
  const ok = Math.random() < p.skill;
  p.answer = { c: ok ? q.answer : (q.answer + 1 + Math.floor(Math.random() * 3)) % 4, spent: Math.min(QCM_DURATION, Date.now() - S.qStart) };
  if (!checkQcmDone()) commit();
}
function revealQcm() {
  if (S.phase !== 'qcm') return;
  const q = S.deck.qcm[S.qi];
  S.lastGains = S.players.map((p) => {
    if (!p.answer) return { id: p.id, ok: false, delta: 0, answered: false, c: null };
    const ok = p.answer.c === q.answer;
    const bonus = ok ? Math.max(0, Math.round(100 * (1 - Math.min(1, p.answer.spent / QCM_DURATION)))) : 0;
    const delta = ok ? 100 + bonus : 0;
    p.score += delta;
    return { id: p.id, ok, delta, bonus, answered: true, c: p.answer.c };
  });
  const best = S.lastGains.filter((g) => g.ok).sort((a, b) => b.delta - a.delta)[0];
  if (best) say(`✅ ${who(byId(best.id))} marque +${best.delta} pts (bonus de rapidité +${best.bonus}) !`, 'good');
  else say('❌ Personne n\'a trouvé la bonne réponse.', 'bad');
  go('reveal');
}
function nextAfterQcm() { S.qi++; S.qi < QCM_COUNT ? startQcm() : openSteal(1); }

/* --- Cartes Vol --- */
function openSteal(w) {
  S.stealWin = w; S.plays = []; S.stealStart = Date.now();
  S.players.forEach((p) => { p.stole = false; p.passed = false; });
  say(`🃏 Fenêtre de vol ${STEAL_WINDOWS[w - 1]} : à vous de jouer !`, 'vol');
  go('steal');
  maybeEndSteal();
}
const canSteal = (p) => p.cards > 0 && !p.stole && !p.passed && S.players.some((v) => v !== p && v.score >= STEAL_MIN_VICTIM);
function doSteal(thief, victim) {
  if (S.phase !== 'steal' || !thief || !victim || thief === victim) return;
  if (thief.cards <= 0 || thief.stole || victim.score < STEAL_MIN_VICTIM) return;
  const amount = stealAmount(victim.score);
  if (amount <= 0) return;
  victim.score -= amount; thief.score += amount;
  thief.cards--; thief.stole = true;
  S.plays.push({ t: thief.id, v: victim.id, amount });
  say(`🃏 ${who(thief)} vole ${amount} pts à ${who(victim)} !`, 'vol');
  commit();
  maybeEndSteal();
}
function maybeEndSteal() {
  if (S.phase !== 'steal') return;
  if (!activePlayers().some(canSteal)) {
    const w = S.stealWin;
    at(() => { if (S.phase === 'steal' && S.stealWin === w && !activePlayers().some(canSteal)) { say('🃏 Plus aucune carte jouable : fenêtre fermée.', 'info', 2500); closeSteal(); } }, 3500);
  }
}
function closeSteal() {
  if (S.phase !== 'steal') return;
  if (S.stealWin === 1) go('duel_select');
  else if (S.stealWin === 2) openPron();
  else if (S.stealWin === 3) openPoll();
  else finaleIntro();
}

/* --- Duels de buzz --- */
function pickDuelists(exclude) {
  let pool = S.players.filter((p) => isOnline(p));
  if (pool.length < 2) pool = S.players.slice();
  const ex = exclude || [];
  const rank = (p) => (S.dueled[p.id] || 0) * 10 + (ex.includes(p.id) ? 5 : 0) + (p.bot ? 1 : 0) + Math.random();
  return pool.slice().sort((a, b) => rank(a) - rank(b)).slice(0, 2);
}
function startDuel(reroll) {
  const prev = reroll && S.duel ? [S.duel.aId, S.duel.bId] : [];
  const [a, b] = pickDuelists(prev);
  if (!a || !b) return;
  const item = S.deck.duels[S.duelNo] || S.deck.duels[0];
  S.duel = { aId: a.id, bId: b.id, item, buzzerId: null, buzzStart: Date.now(), verdict: null, botSays: null };
  if (!reroll) say(`⚡ Duel ${S.duelNo + 1}/${DUEL_COUNT} : ${who(a)} contre ${who(b)} !`);
  go('duel_buzz');
}
function buzz(p) {
  if (S.phase === 'duel_buzz' && S.duel && !S.duel.buzzerId && (p.id === S.duel.aId || p.id === S.duel.bId)) {
    S.duel.buzzerId = p.id; say(`⚡ ${who(p)} buzze le premier !`); go('duel_judge');
  } else if (S.phase === 'finale_buzz' && S.finale && !S.finale.buzzerId && (p.id === S.finale.aId || p.id === S.finale.bId)) {
    S.finale.buzzerId = p.id; say(`⚡ ${who(p)} buzze le premier !`); go('finale_judge');
  }
}
function botSays(p, item) {
  const ok = Math.random() < p.skill;
  return { ok, text: ok ? item.answer : 'euh… je ne sais plus !' };
}
function judgeDuel(good) {
  if (S.phase !== 'duel_judge' || !S.duel || !S.duel.buzzerId) return;
  const b = byId(S.duel.buzzerId);
  if (b) {
    if (good) { b.score += PTS.duelGood; say(`✅ +${PTS.duelGood} pts pour ${who(b)} !`, 'good'); }
    else { b.score = Math.max(0, b.score - PTS.duelBad); say(`❌ −${PTS.duelBad} pts pour ${who(b)}`, 'bad'); }
  }
  S.duel.verdict = good ? 'good' : 'bad';
  S.dueled[S.duel.aId] = (S.dueled[S.duel.aId] || 0) + 1; S.dueled[S.duel.bId] = (S.dueled[S.duel.bId] || 0) + 1;
  go('duel_after');
}
function duelNoBuzz() {
  if (S.phase !== 'duel_buzz') return;
  S.duel.verdict = 'none';
  S.dueled[S.duel.aId] = (S.dueled[S.duel.aId] || 0) + 1; S.dueled[S.duel.bId] = (S.dueled[S.duel.bId] || 0) + 1;
  say('🤫 Personne n\'a buzzé : question perdue !', 'bad');
  go('duel_after');
}
function afterDuel() { S.duelNo++; S.duelNo < DUEL_COUNT ? startDuel() : openSteal(2); }

/* --- Prononciation --- */
function openPron() {
  const order = shuffle(S.players.map((p) => p.id));
  S.pron = { wi: 0, order, total: S.deck.words.length, speakerId: null, result: null };
  say(`🎙️ Défi de prononciation : ${S.pron.total} mots, chacun son tour !`);
  startWord();
}
function startWord() {
  const ids = S.pron.order.filter((id) => byId(id));
  S.pron.speakerId = ids.length ? ids[S.pron.wi % ids.length] : null;
  S.pron.result = null;
  if (!S.pron.speakerId) return openSteal(3);
  go('pron_judge');
}
function judgePron(verdict) {
  if (S.phase !== 'pron_judge') return;
  const sp = byId(S.pron.speakerId);
  const delta = verdict === 'parfait' ? PTS.pronPerfect : verdict === 'presque' ? PTS.pronAlmost : 0;
  if (sp) {
    sp.score += delta;
    if (delta > 0) say(`${verdict === 'parfait' ? '🌟' : '😊'} +${delta} pts pour ${who(sp)} !`, 'good');
    else say(`❌ Raté pour ${who(sp)} : 0 pt.`, 'bad');
  }
  nextWord();
}
function nextWord() {
  if (!S.pron) return;
  S.pron.wi++;
  S.pron.wi < S.pron.total ? startWord() : openSteal(3);
}
let VOICES = [];
function loadVoices() { try { VOICES = speechSynthesis.getVoices() || []; } catch (e) { VOICES = []; } }
try { loadVoices(); speechSynthesis.onvoiceschanged = loadVoices; } catch (e) {}
function speakText(text) {
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-GB'; u.rate = 0.82;
    const v = VOICES.find((x) => x.lang === 'en-GB') || VOICES.find((x) => /^en[-_]GB/i.test(x.lang)) || VOICES.find((x) => /^en/i.test(x.lang));
    if (v) { u.voice = v; u.lang = v.lang; }
    speechSynthesis.cancel(); speechSynthesis.speak(u);
  } catch (e) { showToast('🔊 Voix indisponible sur ce navigateur.', 'info'); }
}
function speakWord() { if (S.pron && S.deck) speakText(S.deck.words[S.pron.wi].word); }

/* --- Sondage --- */
function openPoll() {
  S.poll = { votes: {}, counts: null, winners: null };
  say('📊 Sondage surprise : votez en secret !');
  go('poll');
}
function vote(p, i) {
  const n = S.deck.poll.options.length;
  if (S.phase !== 'poll' || !Number.isInteger(i) || i < 0 || i >= n || S.poll.votes[p.id] !== undefined) return;
  S.poll.votes[p.id] = i;
  if (!checkPollDone()) commit();
}
function checkPollDone() {
  if (S.phase !== 'poll') return false;
  const act = activePlayers();
  if (act.length && act.every((p) => S.poll.votes[p.id] !== undefined)) { pollResult(); return true; }
  return false;
}
function pollResult() {
  if (S.phase !== 'poll') return;
  const counts = S.deck.poll.options.map(() => 0);
  Object.values(S.poll.votes).forEach((v) => { if (counts[v] !== undefined) counts[v]++; });
  const max = Math.max(...counts);
  S.poll.counts = counts; S.poll.winners = [];
  if (max > 0) S.players.forEach((p) => { const v = S.poll.votes[p.id]; if (v !== undefined && counts[v] === max) { p.score += PTS.poll; S.poll.winners.push(p.id); } });
  const top = counts.map((c, i) => (c === max && max > 0 ? LETTERS[i] : null)).filter(Boolean);
  say(max > 0 ? `📊 Majorité : option ${top.join(' et ')} (${max} voix). Ses électeurs gagnent +${PTS.poll} pts !` : '📊 Aucun vote reçu.', 'good');
  go('poll_result');
}

/* --- Grande finale --- */
function finaleIntro() {
  const top = sortedPlayers().slice(0, 2);
  S.finale = { aId: top[0].id, bId: top[1].id, qi: 0, buzzerId: null, buzzStart: 0, verdict: null, botSays: null };
  say('👑 La grande finale : les 2 premiers du classement s\'affrontent !', 'vol');
  go('finale_intro');
}
function finaleStart() {
  if (!S.finale) return;
  S.finale.buzzerId = null; S.finale.verdict = null; S.finale.botSays = null; S.finale.buzzStart = Date.now();
  go('finale_buzz');
}
function finaleJudge(good) {
  if (S.phase !== 'finale_judge' || !S.finale.buzzerId) return;
  const b = byId(S.finale.buzzerId);
  if (b) {
    if (good) { b.score += PTS.finaleGood; say(`✅ +${PTS.finaleGood} pts pour ${who(b)} !`, 'good'); }
    else { b.score = Math.max(0, b.score - PTS.finaleBad); say(`❌ −${PTS.finaleBad} pts pour ${who(b)}`, 'bad'); }
  }
  S.finale.verdict = good ? 'good' : 'bad';
  go('finale_after');
}
function finaleNoBuzz() {
  if (S.phase !== 'finale_buzz') return;
  S.finale.verdict = 'none';
  say('🤫 Aucun buzz : on passe !', 'bad');
  go('finale_after');
}
function finaleNext() {
  S.finale.qi++;
  if (S.finale.qi >= FINALE_QUESTIONS) declareWinner(); else finaleStart();
}
function declareWinner() {
  const max = Math.max(...S.players.map((p) => p.score));
  S.winnerIds = S.players.filter((p) => p.score === max).map((p) => p.id);
  const ws = S.winnerIds.map((id) => who(byId(id)));
  say(ws.length > 1 ? `🏆 Égalité parfaite : ${ws.join(' et ')} !` : `🏆 ${ws[0]} remporte le show !`, 'vol', 6000);
  go('winner');
}
function replay() { say('🔄 Nouvelle partie : nouveau tirage de questions !', 'vol'); startShow(); }

/* --- Minuteurs et bots de la phase courante (aussi utilisé à la reprise) --- */
function armPhase() {
  clearTimers();
  const now = Date.now(), bots = S.players.filter((p) => p.bot);
  switch (S.phase) {
    case 'qcm':
      at(revealQcm, S.qStart + QCM_DURATION - now);
      bots.filter((p) => !p.answer).forEach((p) => botLater(() => botAnswerQcm(p), 1500 + Math.random() * 5500));
      break;
    case 'steal': {
      at(() => { if (S.phase === 'steal') { say('⏱️ Fenêtre fermée automatiquement.', 'info', 2200); closeSteal(); } }, S.stealStart + STEAL_WINDOW_MS - now);
      bots.filter((p) => p.cards > 0 && !p.stole).forEach((p) => botLater(() => {
        if (S.phase !== 'steal' || p.stole) return;
        if (Math.random() > 0.85) { p.passed = true; maybeEndSteal(); return; }
        const victims = S.players.filter((x) => x !== p && x.score >= STEAL_MIN_VICTIM).sort((a, b) => b.score - a.score);
        if (victims.length) doSteal(p, victims[0]); else { p.passed = true; maybeEndSteal(); }
      }, 4000 + Math.random() * 22000));
      break;
    }
    case 'duel_buzz':
      at(duelNoBuzz, S.duel.buzzStart + DUEL_BUZZ_MS - now);
      [byId(S.duel.aId), byId(S.duel.bId)].filter((p) => p && p.bot).forEach((p) => botLater(() => {
        if (S.phase === 'duel_buzz' && !S.duel.buzzerId && Math.random() < 0.75) buzz(p);
      }, 2000 + Math.random() * 9000));
      break;
    case 'duel_judge': {
      const b = byId(S.duel.buzzerId);
      if (b && b.bot) {
        if (!S.duel.botSays) S.duel.botSays = botSays(b, S.duel.item);
        botLater(() => judgeDuel(S.duel.botSays.ok), 2600);
      }
      break;
    }
    case 'pron_judge': {
      const sp = byId(S.pron.speakerId);
      if (sp && sp.bot) {
        if (!S.pron.result) { const r = Math.random(); S.pron.result = r < sp.skill * 0.6 ? 'parfait' : r < sp.skill ? 'presque' : 'rate'; }
        botLater(() => judgePron(S.pron.result), 3200);
      }
      break;
    }
    case 'poll':
      bots.filter((p) => S.poll.votes[p.id] === undefined).forEach((p) => botLater(() => {
        if (S.phase === 'poll') vote(p, Math.floor(Math.random() * S.deck.poll.options.length));
      }, 1500 + Math.random() * 6000));
      break;
    case 'finale_buzz':
      at(finaleNoBuzz, S.finale.buzzStart + FINALE_BUZZ_MS - now);
      [byId(S.finale.aId), byId(S.finale.bId)].filter((p) => p && p.bot).forEach((p) => botLater(() => {
        if (S.phase === 'finale_buzz' && !S.finale.buzzerId && Math.random() < 0.8) buzz(p);
      }, 1500 + Math.random() * 6500));
      break;
    case 'finale_judge': {
      const b = byId(S.finale.buzzerId);
      if (b && b.bot) {
        if (!S.finale.botSays) S.finale.botSays = botSays(b, S.deck.finale[S.finale.qi]);
        botLater(() => finaleJudge(S.finale.botSays.ok), 2600);
      }
      break;
    }
  }
}

/* --- Actions reçues des candidats --- */
function applyAction(p, act) {
  if (act.a === 'answer') {
    if (S.phase === 'qcm' && !p.answer && act.qi === S.qi && Number.isInteger(act.c) && act.c >= 0 && act.c < 4) {
      p.answer = { c: act.c, spent: Date.now() - S.qStart };
      if (!checkQcmDone()) commit();
    }
  } else if (act.a === 'buzz') buzz(p);
  else if (act.a === 'steal') doSteal(p, byId(act.victim));
  else if (act.a === 'pass') { if (S.phase === 'steal' && !p.stole && !p.passed) { p.passed = true; commit(); maybeEndSteal(); } }
  else if (act.a === 'vote') vote(p, act.i);
}

/* --- Vue envoyée aux candidats (jamais de réponse avant la révélation, aucun identifiant secret) --- */
function buildView() {
  const t = theme(), ph = S.phase, now = Date.now();
  const mini = (p) => (p ? { id: p.id, name: p.name, av: p.av } : null);
  const v = {
    phase: ph, code: S.code, themeName: t ? t.name : null,
    players: S.players.map((p) => ({ id: p.id, name: p.name, av: p.av, score: p.score, cards: p.cards, bot: !!p.bot, online: isOnline(p),
      played: !!p.stole, passed: !!p.passed, answered: !!p.answer, voted: !!(S.poll && S.poll.votes && S.poll.votes[p.id] !== undefined) })),
    log: S.log.slice(-6), timer: null,
  };
  const tm = hostTimer(); if (tm) v.timer = { left: Math.max(0, tm.end - now), dur: tm.dur };
  const q = S.deck && S.deck.qcm[S.qi];
  if ((ph === 'qcm' || ph === 'reveal') && q) { v.qi = S.qi; v.qn = QCM_COUNT; v.q = { question: q.question, choices: q.choices }; }
  if (ph === 'reveal' && q) { v.answer = q.answer; v.explain = q.explain; v.gains = S.lastGains; }
  if (ph === 'steal') v.steal = { win: S.stealWin, label: STEAL_WINDOWS[S.stealWin - 1], plays: S.plays.map((pl) => ({ t: mini(byId(pl.t)), v: mini(byId(pl.v)), amount: pl.amount })) };
  if (ph.startsWith('duel_') && ph !== 'duel_select' && S.duel) {
    v.duel = { no: S.duelNo + 1, a: mini(byId(S.duel.aId)), b: mini(byId(S.duel.bId)), prompt: S.duel.item.prompt, buzzerId: S.duel.buzzerId, verdict: S.duel.verdict, botSays: S.duel.botSays && S.duel.botSays.text };
    if (ph === 'duel_after') v.duel.answer = S.duel.item.answer;
  }
  if (ph === 'pron_judge' && S.pron) {
    const w = S.deck.words[S.pron.wi], sp = byId(S.pron.speakerId);
    v.pron = { no: S.pron.wi + 1, total: S.pron.total, word: w.word, ipa: w.ipa, hint: w.hint, speaker: mini(sp) };
  }
  if ((ph === 'poll' || ph === 'poll_result') && S.poll) v.poll = { q: S.deck.poll.question, options: S.deck.poll.options, votes: Object.keys(S.poll.votes).length, counts: S.poll.counts, winners: S.poll.winners };
  if (ph.startsWith('finale_') && S.finale) {
    const a = byId(S.finale.aId), b = byId(S.finale.bId), item = S.deck.finale[S.finale.qi];
    v.finale = { a: a && { ...mini(a), score: a.score }, b: b && { ...mini(b), score: b.score }, no: S.finale.qi + 1, buzzerId: S.finale.buzzerId, verdict: S.finale.verdict, botSays: S.finale.botSays && S.finale.botSays.text };
    if (ph !== 'finale_intro') v.finale.prompt = item.prompt;
    if (ph === 'finale_after') v.finale.answer = item.answer;
  }
  if (ph === 'winner') { v.podium = sortedPlayers().map((p) => ({ id: p.id, name: p.name, av: p.av, score: p.score })); v.winnerIds = S.winnerIds; }
  return v;
}
function hostTimer() {
  if (S.phase === 'qcm') return { end: S.qStart + QCM_DURATION, dur: QCM_DURATION };
  if (S.phase === 'steal') return { end: S.stealStart + STEAL_WINDOW_MS, dur: STEAL_WINDOW_MS };
  if (S.phase === 'duel_buzz' && S.duel) return { end: S.duel.buzzStart + DUEL_BUZZ_MS, dur: DUEL_BUZZ_MS };
  if (S.phase === 'finale_buzz' && S.finale) return { end: S.finale.buzzStart + FINALE_BUZZ_MS, dur: FINALE_BUZZ_MS };
  return null;
}

/* --- Reprise de la salle après rechargement de l'onglet animateur --- */
function resumeHost() {
  const snap = store.get('qs-host-snap');
  if (!snap || !snap.S || snap.S.v !== 2 || !snap.S.code) { store.del('qs-host-snap'); render(); return; }
  netStop(); clearTimers();
  Object.assign(S, freshState(), snap.S);
  // Le temps passé hors ligne ne doit pas faire expirer les phases chronométrées
  const gap = Math.max(0, Date.now() - (snap.at || Date.now()));
  S.qStart += gap; S.stealStart += gap;
  if (S.duel) S.duel.buzzStart += gap;
  if (S.finale) S.finale.buzzStart += gap;
  S.players.forEach((p) => { if (!p.bot) p.seen = Date.now(); });
  ROLE = 'host'; NET.fresh = false;
  hostNetStart();
  armPhase();
  say(`↩️ Salle ${S.code} reprise : les candidats se reconnectent automatiquement.`, 'good');
  commit();
}
// Détection des candidats déconnectés (côté animateur)
let lastOnlineSig = '';
setInterval(() => {
  if (ROLE !== 'host' || !S.code) return;
  const sig = S.players.map((p) => p.id + (isOnline(p) ? 1 : 0)).join(',');
  if (sig !== lastOnlineSig) {
    lastOnlineSig = sig;
    if (S.phase === 'qcm') checkQcmDone();
    else if (S.phase === 'poll') checkPollDone();
    else if (S.phase === 'steal') maybeEndSteal();
    commit(S.phase === 'lobby');
  }
}, 2000);

/* ===================================================================
   RENDU
   =================================================================== */
function renderHeader() {
  const hr = $('#hd-role'), hc = $('#hd-code'), hn = $('#hd-count'), nt = $('#note'), hnet = $('#hd-net');
  hr.hidden = ROLE === 'home';
  hr.textContent = ROLE === 'host' ? '🎬 ANIMATEUR' : '📱 CANDIDAT';
  const code = myCode();
  hc.hidden = !code;
  if (code) hc.innerHTML = 'SALLE <b>' + esc(code) + '</b>';
  const count = ROLE === 'host' ? humans().length : (P && P.players ? P.players.filter((p) => !p.bot).length : 0);
  hn.hidden = !count;
  if (count) hn.innerHTML = '👥 <b>' + count + '</b>/' + MAX_HUMANS;
  hnet.hidden = ROLE === 'home' || !code;
  const labels = ROLE === 'host'
    ? { on: '🟢 En ligne', wait: '🟠 Connexion…', off: '⚪ Local' }
    : { on: '🟢 Connecté', wait: '🟠 Connexion…', off: '⚪ Local' };
  hnet.className = 'pill net-' + NET.status;
  hnet.textContent = labels[NET.status] || '';
  hnet.title = NET.detail || '';
  nt.hidden = ROLE === 'player' && !!(P && P.players);
  nt.innerHTML = ROLE === 'home'
    ? '🧩 <b>Un écran 🎬 animateur + un téléphone 📱 par candidat</b> (jusqu\'à 14). Les candidats scannent le QR code ou entrent le code de salle. Sans connexion, le jeu marche aussi entre onglets d\'un même navigateur.'
    : ROLE === 'host'
      ? '🎬 Tu animes : garde cet onglet ouvert (idéalement projeté). Les boutons d\'animation sont en bas de l\'écran.'
      : '📱 Tu es candidat : garde cet écran allumé, tes boutons arrivent à chaque étape.';
}
function renderPlayersStrip() {
  const el = $('#players'); el.innerHTML = '';
  if (ROLE === 'home' || (ROLE === 'host' && (S.phase === 'themes' || S.phase === 'lobby'))) return;
  const list = ROLE === 'host' ? sortedPlayers().map((p) => ({ ...p, online: isOnline(p) })) : (P && P.players ? P.players.slice().sort((a, b) => b.score - a.score) : []);
  const winners = ROLE === 'host' ? S.winnerIds : (P && P.winnerIds) || [];
  list.forEach((p) => {
    const d = document.createElement('div');
    d.className = 'pbadge' + (winners.includes(p.id) ? ' win' : '') + (p.online ? '' : ' off') + (ME && p.id === ME.pid ? ' me' : '');
    d.title = p.online ? '' : 'Déconnecté';
    d.innerHTML = `<span>${esc(p.av)} ${esc(p.name)}</span><span class="sc">${p.score}</span><span class="cd">🃏×${p.cards}</span>${p.online ? '' : '<span class="cd">📵</span>'}`;
    el.appendChild(d);
  });
}
function hostBtns(list) {
  const hb = $('#hostbar'), ib = $('#hostbtns');
  hb.hidden = ROLE !== 'host' || !list || !list.length;
  ib.innerHTML = '';
  (list || []).forEach(([label, fn, cls, dis]) => {
    const b = document.createElement('button');
    b.className = 'btn small ' + (cls || ''); b.textContent = label; b.disabled = !!dis;
    b.onclick = () => { b.disabled = true; fn(); };
    ib.appendChild(b);
  });
}
function choiceBtns(choices, opt) {
  const { picked = null, answer = null, locked = false, onclick = null } = opt || {};
  return choices.map((c, i) => {
    let cls = 'chbtn';
    if (answer !== null) cls += i === answer ? ' ok' : i === picked ? ' ko' : ' dim';
    else if (i === picked) cls += ' picked';
    const click = onclick && !locked ? ` onclick="${onclick}(${i})"` : '';
    return `<button class="${cls}"${click} ${locked || !onclick ? 'disabled' : ''}><span class="letter">${LETTERS[i]}</span>${esc(c)}</button>`;
  }).join('');
}
const timerHTML = () => '<div class="timerbar"><i id="tbar"></i></div><div class="tlabel" id="tlabel"></div>';
const expected = (item) => `<div class="explain">🗣️ Réponse attendue : <b>${esc(item.answer)}</b>${item.alts && item.alts.length ? ' <span class="mini">(ou ' + esc(item.alts.join(', ')) + ')</span>' : ''}</div>`;
function podiumHTML(list, winnerIds) {
  const heights = [150, 110, 80];
  const ws = list.filter((p) => winnerIds.includes(p.id));
  const title = ws.length > 1 ? `Égalité : ${ws.map((p) => esc(p.av) + ' ' + esc(p.name)).join(' et ')} !` : ws.length ? `${esc(ws[0].av)} ${esc(ws[0].name)} remporte le show !` : '';
  return `<div class="finalname">${title}</div>
    <div class="podium">${list.slice(0, 3).map((p, i) => `<div class="pcol"><div class="av">${esc(p.av)}</div><div class="nm">${esc(p.name)}</div><div class="pt">${p.score} pts</div><div class="bar" style="height:${heights[i]}px"></div><div class="medal">${['🥇', '🥈', '🥉'][i]}</div></div>`).join('')}</div>`;
}
function pollResHTML(poll, extra) {
  const c = poll.counts || poll.options.map(() => 0), tot = Math.max(1, c.reduce((a, b) => a + b, 0)), max = Math.max(...c);
  return poll.options.map((o, i) => `<div class="pbar ${c[i] > 0 && c[i] === max ? 'win' : ''}"><div class="lbl">${LETTERS[i]} — ${esc(o)}</div><div class="track"><i style="width:${(c[i] / tot) * 100}%"></i></div><div class="mini" style="margin-top:4px">${c[i]} voix${c[i] > 0 && c[i] === max ? extra : ''}</div></div>`).join('');
}
function joinUrl() { return location.origin + location.pathname + '?salle=' + S.code + (QS.get('peer') ? '&peer=' + encodeURIComponent(QS.get('peer')) : ''); }
function qrHTML(text) {
  if (typeof qrcode === 'undefined') return '';
  try { const q = qrcode(0, 'M'); q.addData(text); q.make(); return `<div class="qrbox">${q.createImgTag(6, 8, 'QR code pour rejoindre la salle')}</div>`; } catch (e) { return ''; }
}

/* ----- Écrans animateur ----- */
function renderHost() {
  const st = $('#stage'); const H = (html) => { st.innerHTML = html; };
  const ph = S.phase;

  if (ph === 'themes') {
    H(`<div class="center"><h2 class="big">Choisis ton thème</h2>
      <p class="sub">5 métiers de bouche : QCM, mots à prononcer, réponses rapides et sondages par thème.</p>
      <div class="themes">${DATA.map((t) => `<button class="tcard" style="--acc:${esc(t.accent)}" onclick="pickTheme('${esc(t.id)}')">
        <div class="em">${esc(t.emoji)}</div><div class="nm">${esc(t.name)}</div><div class="tg">${esc(t.tagline)}</div><span class="bd">${S.code ? 'Choisir' : 'Ouvrir le plateau'}</span></button>`).join('')}</div></div>`);
    return hostBtns(S.code && S.themeId ? [['↩️ RETOUR AU SALON', () => go('lobby'), 'ghost']] : null);
  }

  if (ph === 'lobby') {
    const t = theme(), url = joinUrl(), isFile = location.protocol === 'file:';
    const netMsg = NET.status === 'on' ? '🟢 Salle en ligne : les téléphones peuvent rejoindre.'
      : NET.status === 'wait' ? '🟠 Connexion au relais… (' + esc(NET.detail) + ')'
      : '⚪ Mode local : seuls les onglets de ce navigateur peuvent rejoindre.' + (NET.detail ? ' (' + esc(NET.detail) + ')' : '');
    H(`<div class="lobbygrid">
      <div class="center">
        <p class="mini">${esc(t.emoji)} ${esc(t.name)}</p>
        <p class="mini" style="margin-top:10px">CODE DE LA SALLE</p>
        <div class="code-big">${esc(S.code)}</div>
        ${isFile ? '<p class="status">ℹ️ Fichier ouvert en local : publie le jeu (GitHub Pages) pour que les téléphones puissent scanner le QR code.</p>' : qrHTML(url) + `<div class="joinurl">ou ouvre <a href="${esc(url)}" target="_blank" rel="noopener">${esc(url.replace(/^https?:\/\//, ''))}</a></div>`}
        <p class="status${NET.status === 'off' ? ' err' : ''}">${netMsg}</p>
      </div>
      <div class="center">
        <div style="font-size:15px;font-weight:800;text-transform:uppercase;letter-spacing:.06em">Candidats (${humans().length}/${MAX_HUMANS})</div>
        <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin-top:12px">
          ${S.players.map((p) => `<div class="pbadge${isOnline(p) ? '' : ' off'}"><span>${esc(p.av)} ${esc(p.name)}</span>${p.bot ? '<span class="cd">bot</span>' : ''}${isOnline(p) ? '' : '<span class="cd">📵</span>'}<button class="kick" title="Retirer" onclick="kickPlayer('${esc(p.id)}')">✕</button></div>`).join('') || '<span class="mini">Personne pour l\'instant…</span>'}
        </div>
        <label class="checkline"><input type="checkbox" ${S.botsEnabled ? 'checked' : ''} onchange="toggleBots(this.checked)"> 🤖 Ajouter 3 bots (pour tester)</label>
        <p class="sub" style="margin-top:14px">Chaque candidat reçoit <b style="color:var(--gold)">4 cartes Vol 🃏</b>, jouables pendant les 4 fenêtres du spectacle.</p>
        ${S.players.length < MIN_PLAYERS ? `<p class="status">Il faut au moins ${MIN_PLAYERS} candidats (bots compris) pour lancer.</p>` : ''}
      </div></div>`);
    return hostBtns([['▶️ LANCER LE SPECTACLE', startShow, '', S.players.length < MIN_PLAYERS], ['🎭 CHANGER DE THÈME', changeTheme, 'ghost']]);
  }

  if (ph === 'qcm' || ph === 'reveal') {
    const q = S.deck.qcm[S.qi], rev = ph === 'reveal';
    const gains = rev ? S.lastGains.filter((g) => g.ok).map((g) => `<span class="voltag">✅ ${esc(who(byId(g.id)))} +${g.delta}</span>`).join('') || '<span class="mini">Personne n\'a trouvé.</span>' : '';
    H(`<div class="center"><span class="voltag">${rev ? 'RÉVÉLATION' : 'QCM'} ${S.qi + 1}/${QCM_COUNT}</span>
      <div class="qcard"><div class="qtext">${esc(q.question)}</div>
      <div class="choices">${choiceBtns(q.choices, { answer: rev ? q.answer : null, locked: true })}</div>
      ${rev ? (q.explain ? `<div class="explain">💡 ${esc(q.explain)}</div>` : '') : timerHTML()}</div>
      ${rev ? `<div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:10px">${gains}</div>` : '<p class="mini">Les candidats répondent sur leur téléphone. Révélation automatique quand tout le monde a répondu.</p>'}</div>`);
    return hostBtns(rev ? [['▶️ ' + (S.qi === QCM_COUNT - 1 ? 'OUVRIR LA FENÊTRE DE VOL 1/4' : 'QUESTION SUIVANTE'), nextAfterQcm]] : [['👁️ RÉVÉLER MAINTENANT', revealQcm]]);
  }

  if (ph === 'steal') {
    H(`<div>
      <div class="stealhead"><h3 class="mid">🃏 Cartes Vol · fenêtre ${S.stealWin}/4</h3><span class="fbadge">${STEAL_WINDOWS[S.stealWin - 1]}</span></div>
      <div class="rules">Voler = prendre <b>un quart des points</b> d'un autre candidat (<b>max ${STEAL_MAX} pts</b>). Il faut au moins <b>${STEAL_MIN_VICTIM} pts</b> pour être la cible. <b>Une seule carte par fenêtre</b>, jouée depuis son téléphone.</div>
      ${S.plays.length ? `<div class="plays">${S.plays.map((pl) => `<div class="playrow">🃏 ${esc(who(byId(pl.t)))} → ${esc(who(byId(pl.v)))} : <b style="color:var(--gold)">${pl.amount} pts</b></div>`).join('')}</div>` : '<p class="mini" style="margin-top:10px">Aucun vol joué pour l\'instant…</p>'}
      ${timerHTML()}</div>`);
    return hostBtns([['▶️ ' + ['LANCER LES DUELS', 'DÉFI DE PRONONCIATION', 'SONDAGE SURPRISE', '👑 GRANDE FINALE'][S.stealWin - 1], closeSteal]]);
  }

  if (ph === 'duel_select') {
    H(`<div class="center"><h2 class="big">⚡ Duels de buzz</h2>
      <p class="sub">${DUEL_COUNT} duels : deux candidats s'affrontent sur une réponse rapide. Le premier qui buzze répond à voix haute, tu juges. Bonne réponse <b style="color:var(--good)">+${PTS.duelGood} pts</b>, ratée <b style="color:var(--bad)">−${PTS.duelBad} pts</b>.</p></div>`);
    return hostBtns([[`⚡ LANCER LE DUEL 1/${DUEL_COUNT}`, () => startDuel()]]);
  }
  if (ph === 'duel_buzz' || ph === 'duel_judge' || ph === 'duel_after') {
    const d = S.duel, a = byId(d.aId), b = byId(d.bId), bz = byId(d.buzzerId);
    H(`<div class="center"><span class="voltag">DUEL ${S.duelNo + 1}/${DUEL_COUNT}</span>
      <div class="duelvs"><span class="who">${esc(who(a))}</span><span class="vs">VS</span><span class="who">${esc(who(b))}</span></div>
      <div class="qcard"><p class="mini">RÉPONSE RAPIDE : TRADUIS EN ANGLAIS</p><div class="qtext">« ${esc(d.item.prompt)} »</div>
      ${ph === 'duel_buzz' ? timerHTML() : expected(d.item)}
      ${bz ? `<div class="buzzflash">⚡ ${esc(who(bz))} a buzzé${ph === 'duel_judge' ? (bz.bot ? '' : ' : il/elle répond à voix haute !') : ''}</div>` : ''}
      ${ph === 'duel_judge' && bz && bz.bot && d.botSays ? `<div class="botline">🤖 « ${esc(d.botSays.text)} »</div><p class="mini">Jugement automatique…</p>` : ''}
      ${ph === 'duel_after' ? `<p class="botline">${d.verdict === 'good' ? '✅ Bonne réponse !' : d.verdict === 'bad' ? '❌ Raté !' : '🤫 Personne n\'a buzzé.'}</p>` : ''}
      </div></div>`);
    const bts = [];
    if (ph === 'duel_judge' && !(bz && bz.bot)) bts.push([`✅ BONNE RÉPONSE (+${PTS.duelGood})`, () => judgeDuel(true), 'good'], [`❌ RATÉ (−${PTS.duelBad})`, () => judgeDuel(false), 'bad']);
    if (ph === 'duel_after') bts.push([S.duelNo < DUEL_COUNT - 1 ? '⚡ DUEL SUIVANT' : '🃏 FENÊTRE DE VOL 2/4', afterDuel]);
    if (ph === 'duel_buzz') bts.push(['⏭️ PERSONNE NE BUZZE', duelNoBuzz], ['🎲 AUTRES CANDIDATS', () => startDuel(true), 'ghost']);
    return hostBtns(bts);
  }

  if (ph === 'pron_judge') {
    const w = S.deck.words[S.pron.wi], sp = byId(S.pron.speakerId), bot = sp && sp.bot;
    const res = { parfait: '🌟 Parfait !', presque: '😊 Presque !', rate: '❌ Raté' };
    H(`<div class="center wordcard"><span class="voltag">PRONONCIATION · MOT ${S.pron.wi + 1}/${S.pron.total}</span>
      <div class="word">${esc(w.word)}</div><div class="ipa">${esc(w.ipa)}</div><div class="hint">💡 ${esc(w.hint)}</div>
      <div class="speaker ${bot ? 'speaking' : ''}">🎙️ Au micro : ${esc(who(sp))}${sp && !isOnline(sp) ? ' (📵 déconnecté)' : ''}</div>
      ${bot ? `<div class="botline">🤖 ${esc(sp.name)} prononce… ${S.pron.result ? res[S.pron.result] : ''}</div>` : ''}
      <div class="btnrow"><button class="btn ghost small" onclick="speakWord()">🔊 Écouter le mot</button></div>
      <p class="mini" style="margin-top:10px">Fais écouter le mot, puis le candidat le répète à voix haute : 🌟 parfait +${PTS.pronPerfect} · 😊 presque +${PTS.pronAlmost} · ❌ raté 0.</p></div>`);
    return hostBtns(bot ? [['⏭️ PASSER', nextWord, 'ghost']]
      : [[`🌟 PARFAIT (+${PTS.pronPerfect})`, () => judgePron('parfait'), 'good'], [`😊 PRESQUE (+${PTS.pronAlmost})`, () => judgePron('presque')], ['❌ RATÉ (0)', () => judgePron('rate'), 'bad'], ['⏭️ PASSER', nextWord, 'ghost']]);
  }

  if (ph === 'poll') {
    const n = Object.keys(S.poll.votes).length;
    H(`<div class="center"><span class="voltag">SONDAGE SURPRISE</span>
      <h3 class="mid" style="margin-top:12px">${esc(S.deck.poll.question)}</h3>
      <p class="mini">Vote en secret sur les téléphones : l'option majoritaire rapporte <b style="color:var(--gold)">+${PTS.poll} pts</b> à ses électeurs.</p>
      <div class="pollOpts">${choiceBtns(S.deck.poll.options, { locked: true })}</div>
      <div class="tlabel" style="text-align:center">${n}/${activePlayers().length} votes reçus</div></div>`);
    return hostBtns([['📊 RÉVÉLER LE RÉSULTAT', pollResult], ['🔄 RELANCER LE VOTE', openPoll, 'ghost']]);
  }
  if (ph === 'poll_result') {
    H(`<div class="center"><span class="voltag">RÉSULTAT DU SONDAGE</span>
      <h3 class="mid" style="margin-top:12px">${esc(S.deck.poll.question)}</h3>
      <div class="pollres">${pollResHTML({ options: S.deck.poll.options, counts: S.poll.counts }, ` : majorité, électeurs +${PTS.poll} pts`)}</div></div>`);
    return hostBtns([['🃏 FENÊTRE DE VOL 4/4', () => openSteal(4)]]);
  }

  if (ph.startsWith('finale_')) {
    const f = S.finale, a = byId(f.aId), b = byId(f.bId);
    if (ph === 'finale_intro') {
      H(`<div class="center"><div style="font-size:40px">👑</div><h2 class="big">La grande finale</h2>
        <div class="vsline">${[a, b].map((p) => `<div class="center"><div class="avatar">${esc(p.av)}</div><div class="finalname" style="font-size:20px">${esc(p.name)}</div><div style="color:var(--gold);font-weight:800">${p.score} pts</div></div>`).join('<div style="font-weight:900;color:var(--gold);letter-spacing:.1em">VS</div>')}</div>
        <p class="sub">${FINALE_QUESTIONS} réponses rapides : le premier qui buzze répond, tu juges. Bonne réponse <b style="color:var(--good)">+${PTS.finaleGood}</b>, ratée <b style="color:var(--bad)">−${PTS.finaleBad}</b>.</p></div>`);
      return hostBtns([['👑 LANCER LA FINALE', finaleStart]]);
    }
    const item = S.deck.finale[f.qi], bz = byId(f.buzzerId);
    H(`<div class="center"><span class="voltag">GRANDE FINALE · QUESTION ${f.qi + 1}/${FINALE_QUESTIONS}</span>
      <div class="duelvs"><span class="who">${esc(who(a))} <span class="mini">${a.score}</span></span><span class="vs">VS</span><span class="who"><span class="mini">${b.score}</span> ${esc(who(b))}</span></div>
      <div class="qcard"><p class="mini">RÉPONSE RAPIDE : TRADUIS EN ANGLAIS</p><div class="qtext">« ${esc(item.prompt)} »</div>
      ${ph === 'finale_buzz' ? timerHTML() : expected(item)}
      ${bz ? `<div class="buzzflash">⚡ ${esc(who(bz))} a buzzé${ph === 'finale_judge' && !bz.bot ? ' : il/elle répond à voix haute !' : ''}</div>` : ''}
      ${ph === 'finale_judge' && bz && bz.bot && f.botSays ? `<div class="botline">🤖 « ${esc(f.botSays.text)} »</div><p class="mini">Jugement automatique…</p>` : ''}
      ${ph === 'finale_after' ? `<p class="botline">${f.verdict === 'good' ? '✅ Bonne réponse !' : f.verdict === 'bad' ? '❌ Raté !' : '🤫 Aucun buzz.'}</p>` : ''}
      </div></div>`);
    const bts = [];
    if (ph === 'finale_buzz') bts.push(['⏭️ PERSONNE NE BUZZE', finaleNoBuzz]);
    if (ph === 'finale_judge' && !(bz && bz.bot)) bts.push([`✅ BONNE RÉPONSE (+${PTS.finaleGood})`, () => finaleJudge(true), 'good'], [`❌ RATÉ (−${PTS.finaleBad})`, () => finaleJudge(false), 'bad']);
    if (ph === 'finale_after') bts.push([f.qi < FINALE_QUESTIONS - 1 ? '▶️ QUESTION SUIVANTE' : '🏆 RÉSULTATS', finaleNext]);
    return hostBtns(bts);
  }

  if (ph === 'winner') {
    H(`<div class="center"><h2 class="big">Résultats finaux</h2>${podiumHTML(sortedPlayers(), S.winnerIds)}</div>`);
    return hostBtns([['🔄 REJOUER (MÊME SALLE)', replay], ['🎭 CHANGER DE THÈME', changeTheme, 'ghost']]);
  }
  H('');
  hostBtns(null);
}

/* ----- Écrans candidat ----- */
function joinGame() {
  const code = ($('#join-code').value || '').trim().toUpperCase().replace(/[^A-Z]/g, '');
  const name = cleanName($('#join-name').value);
  if (code.length !== 4 || !name) { showToast('⚠️ Entre le code à 4 lettres et ton prénom.', 'bad'); return; }
  ME = { cid: rid(16), pid: rid(10), code, name, av: AVATARS[PA] };
  startPlayerSession();
}
function startPlayerSession() {
  store.set('qs-me', ME, true); store.set('qs-last', ME);
  netStop(); P = null; PCLOSED = false; PREJECT = null; lastLogSeen = -1; myAns = null;
  ROLE = 'player';
  playerNetStart(); sendJoin();
  history.replaceState(null, '', location.pathname + (QS.get('peer') ? '?peer=' + encodeURIComponent(QS.get('peer')) : ''));
  render();
}
function resumePlayer() {
  const saved = store.get('qs-me', true) || store.get('qs-last');
  if (!saved || !saved.cid) return;
  ME = saved; PA = Math.max(0, AVATARS.indexOf(ME.av));
  startPlayerSession();
}
function sendAct(act) { if (ROLE === 'player' && ME) netSend({ t: 'action', cid: ME.cid, act }); }
function pAnswer(i) {
  if (!P || P.phase !== 'qcm' || (myAns && myAns.qi === P.qi)) return;
  myAns = { qi: P.qi, c: i };
  sendAct({ a: 'answer', c: i, qi: P.qi });
  render();
}
function pBuzz() { sendAct({ a: 'buzz' }); const b = $('#buzzbtn'); if (b) { b.disabled = true; b.textContent = '⚡ BUZZ ENVOYÉ !'; } }
function pSteal(id) { sendAct({ a: 'steal', victim: id }); document.querySelectorAll('.victim').forEach((b) => { b.disabled = true; }); }
function pPass() { sendAct({ a: 'pass' }); document.querySelectorAll('.victim, .btnrow .btn').forEach((b) => { b.disabled = true; }); }
function pVote(i) { sendAct({ a: 'vote', i }); document.querySelectorAll('.pollOpts .chbtn').forEach((b, j) => { b.disabled = true; if (j === i) b.classList.add('picked'); }); }

function renderPlayerHome() {
  const saved = store.get('qs-last');
  const pre = (QS.get('salle') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  const prevCode = ($('#join-code') && $('#join-code').value) || pre;
  const prevName = ($('#join-name') && $('#join-name').value) || (saved && saved.name) || '';
  $('#stage').innerHTML = `<div class="phone center">
    <h2 class="big">📱 Rejoindre la partie</h2>
    <p class="sub">Le code de salle à 4 lettres s'affiche sur l'écran de l'animateur.</p>
    <div style="max-width:340px;margin:16px auto 0;text-align:left">
      <p class="mini">CODE DE SALLE</p>
      <input class="inp" id="join-code" maxlength="4" placeholder="ABCD" style="text-transform:uppercase" autocomplete="off" autocapitalize="characters" value="${esc(prevCode)}">
      <p class="mini" style="margin-top:12px">TON PRÉNOM</p>
      <input class="inp" id="join-name" maxlength="14" placeholder="Ton prénom" style="text-transform:none;letter-spacing:.02em" autocomplete="off" value="${esc(prevName)}">
      <p class="mini" style="margin-top:12px">TON AVATAR</p>
      <div class="avgrid">${AVATARS.map((a, i) => `<button class="avbtn ${i === PA ? 'on' : ''}" onclick="PA=${i};renderPlayer()" aria-label="Avatar ${i + 1}">${a}</button>`).join('')}</div>
      <div class="btnrow"><button class="btn" onclick="joinGame()">✋ JE REJOINS LA SALLE</button></div>
      ${saved && saved.code ? `<div class="btnrow"><button class="btn ghost small" onclick="resumePlayer()">↩️ Reprendre en tant que ${esc(saved.av)} ${esc(saved.name)} (salle ${esc(saved.code)})</button></div>` : ''}
    </div></div>`;
  const nameInput = $('#join-name'), codeInput = $('#join-code');
  [nameInput, codeInput].forEach((el) => el.addEventListener('keydown', (e) => { if (e.key === 'Enter') joinGame(); }));
  if (prevCode && !prevName) nameInput.focus();
}
function renderPlayer() {
  const st = $('#stage');
  hostBtns(null);
  if (!ME) return renderPlayerHome();
  const H = (html) => { st.innerHTML = `<div class="phone">${html}</div>`; };
  if (PCLOSED) return H(`<div class="wait"><div class="av">🚪</div><h2 class="big">Salle fermée</h2><p class="sub">L'animateur a fermé la salle ${esc(ME.code)}.</p><div class="btnrow"><button class="btn" onclick="ME=null;store.del('qs-me',true);backHome()">Retour à l'accueil</button></div></div>`);
  if (PREJECT) return H(`<div class="wait"><div class="av">⛔</div><p class="sub">${esc(PREJECT)}</p><div class="btnrow"><button class="btn" onclick="netStop();ME=null;store.del('qs-me',true);PREJECT=null;render()">Retour</button></div></div>`);
  const self = P && P.players ? P.players.find((p) => p.id === ME.pid) : null;
  if (!self) {
    return H(`<div class="wait"><div class="av">${esc(ME.av)}</div><h2 class="big">${esc(ME.name)}</h2>
      <p class="sub">Connexion à la salle <b style="color:var(--gold)">${esc(ME.code)}</b>…<br>Vérifie que l'animateur a bien ouvert cette salle.</p>
      <p class="status">${NET.status === 'on' ? '🟢 Connecté au relais, en attente de la salle…' : NET.status === 'wait' ? '🟠 ' + esc(NET.detail || 'connexion…') : '⚪ Mode local : l\'animateur doit être dans un autre onglet de ce navigateur.'}</p>
      <div class="btnrow"><button class="btn ghost small" onclick="netStop();ME=null;store.del('qs-me',true);render()">Changer de code</button></div></div>`);
  }
  const others = P.players.filter((p) => p.id !== self.id);
  const nameOf = (id) => { const p = P.players.find((x) => x.id === id); return p ? `${esc(p.av)} ${esc(p.name)}` : '?'; };
  const ph = P.phase;

  if (ph === 'themes') return H(`<div class="wait"><div class="av">🎭</div><p class="sub">L'animateur choisit le thème…</p></div>`);
  if (ph === 'lobby') {
    return H(`<div class="wait"><div class="av">${esc(self.av)}</div><h2 class="big">${esc(self.name)}</h2>
      <p class="sub">Salle <b style="color:var(--gold)">${esc(P.code)}</b> : tu es bien connecté !<br>${esc(P.themeName || '')}<br>⏳ L'animateur prépare le spectacle… (${P.players.length} candidats)</p></div>`);
  }
  if (ph === 'qcm') {
    const mine = myAns && myAns.qi === P.qi ? myAns.c : null;
    const done = mine !== null || self.answered;
    return H(`<div class="center"><span class="voltag">QCM ${P.qi + 1}/${P.qn}</span>
      <div class="qcard"><div class="qtext">${esc(P.q.question)}</div>
      <div class="choices">${choiceBtns(P.q.choices, { picked: mine, locked: done, onclick: 'pAnswer' })}</div>
      ${timerHTML()}</div>
      <p class="mini" style="text-align:center">${done ? '✅ Réponse envoyée, attends la révélation…' : '100 pts + bonus de rapidité (jusqu\'à +100) : réponds vite !'}</p></div>`);
  }
  if (ph === 'reveal') {
    const g = (P.gains || []).find((x) => x.id === self.id) || { delta: 0, ok: false, c: null, answered: false };
    return H(`<div class="center"><span class="voltag">RÉVÉLATION ${P.qi + 1}/${P.qn}</span>
      <div class="qcard"><div class="qtext">${esc(P.q.question)}</div>
      <div class="choices">${choiceBtns(P.q.choices, { picked: g.c, answer: P.answer, locked: true })}</div>
      ${P.explain ? `<div class="explain">💡 ${esc(P.explain)}</div>` : ''}</div>
      <div class="gain">${g.ok ? `🎉 Tu gagnes +${g.delta} pts !` : g.answered ? '😕 Mauvaise réponse : +0 pt' : '⏱️ Pas de réponse : +0 pt'}</div>
      <p class="mini" style="margin-top:6px">Score : ${self.score} pts</p></div>`);
  }
  if (ph === 'steal') {
    const plays = P.steal.plays.length ? `<div class="plays">${P.steal.plays.map((pl) => `<div class="playrow">🃏 ${pl.t ? esc(pl.t.av + ' ' + pl.t.name) : '?'} → ${pl.v ? esc(pl.v.av + ' ' + pl.v.name) : '?'} : <b style="color:var(--gold)">${pl.amount} pts</b></div>`).join('')}</div>` : '';
    const body = self.played ? '<p class="mini" style="text-align:center;margin-top:12px">✅ Ta carte de cette fenêtre est jouée.</p>'
      : self.passed ? '<p class="mini" style="text-align:center;margin-top:12px">🤚 Tu gardes ta carte pour plus tard.</p>'
      : !self.cards ? '<p class="mini" style="text-align:center;margin-top:12px">🃏 Tu n\'as plus de carte Vol.</p>'
      : `<h3 class="mid" style="margin-top:14px">🎯 Choisis ta victime :</h3>
        <div class="victims">${others.map((p) => { const ok = p.score >= STEAL_MIN_VICTIM; return `<button class="victim" ${ok ? `onclick="pSteal('${esc(p.id)}')"` : 'disabled'}>${esc(p.av)} ${esc(p.name)}<span class="pts">${p.score} pts · ${ok ? 'vol : ' + stealAmount(p.score) + ' pts' : 'trop peu de points'}</span></button>`; }).join('')}</div>
        <div class="btnrow"><button class="btn ghost small" onclick="pPass()">🤚 Je garde ma carte</button></div>`;
    return H(`<div><div class="stealhead"><h3 class="mid">🃏 Cartes Vol · fenêtre ${P.steal.win}/4</h3><span class="fbadge">${esc(P.steal.label)}</span></div>
      <div class="rules">Il te reste <b>${self.cards} carte(s) Vol</b>. Voler = prendre <b>un quart des points</b> d'un autre candidat (<b>max ${STEAL_MAX}</b>). Cible : au moins <b>${STEAL_MIN_VICTIM} pts</b>. <b>Une carte par fenêtre.</b></div>
      ${plays}${body}${timerHTML()}</div>`);
  }
  if (ph === 'duel_select') return H(`<div class="wait"><div class="av">⚡</div><h2 class="big">Duels de buzz</h2><p class="sub">Deux candidats vont être tirés au sort… Prépare ton doigt !</p></div>`);
  if (ph === 'duel_buzz' || ph === 'duel_judge' || ph === 'duel_after') {
    const d = P.duel, me = d.a && d.b && (self.id === d.a.id || self.id === d.b.id);
    return H(`<div class="center"><span class="voltag">DUEL DE BUZZ ${d.no}/${DUEL_COUNT}</span>
      <div class="duelvs"><span class="who">${d.a ? esc(d.a.av + ' ' + d.a.name) : '?'}</span><span class="vs">VS</span><span class="who">${d.b ? esc(d.b.av + ' ' + d.b.name) : '?'}</span></div>
      <div class="qcard"><p class="mini">TRADUIS EN ANGLAIS</p><div class="qtext">« ${esc(d.prompt)} »</div>
      ${ph === 'duel_buzz' ? timerHTML() : ''}
      ${d.buzzerId ? `<div class="buzzflash">⚡ ${nameOf(d.buzzerId)} a buzzé !</div>` : ''}
      ${d.botSays && ph !== 'duel_buzz' ? `<div class="botline">🤖 « ${esc(d.botSays)} »</div>` : ''}
      ${ph === 'duel_after' ? `<div class="explain">🗣️ Réponse attendue : <b>${esc(d.answer)}</b></div><p class="botline">${d.verdict === 'good' ? '✅ Bonne réponse !' : d.verdict === 'bad' ? '❌ Raté !' : '🤫 Personne n\'a buzzé.'}</p>` : ''}
      </div>
      ${ph === 'duel_buzz' && me && !d.buzzerId ? '<button class="btn buzz" id="buzzbtn" onclick="pBuzz()">⚡ BUZZ !</button>' : ''}
      ${ph === 'duel_buzz' && !me ? '<p class="mini" style="text-align:center">Ce duel se joue entre deux autres candidats.</p>' : ''}
      ${ph === 'duel_judge' && d.buzzerId === self.id ? '<p class="sub" style="margin-top:10px">🎙️ <b>Réponds à voix haute !</b> L\'animateur juge ta réponse.</p>' : ''}
      ${ph === 'duel_judge' && d.buzzerId !== self.id ? '<p class="mini" style="text-align:center;margin-top:10px">L\'animateur juge la réponse…</p>' : ''}
    </div>`);
  }
  if (ph === 'pron_judge') {
    const pr = P.pron, me = pr.speaker && self.id === pr.speaker.id;
    return H(`<div class="center wordcard"><span class="voltag">PRONONCIATION · MOT ${pr.no}/${pr.total}</span>
      <div class="word">${esc(pr.word)}</div><div class="ipa">${esc(pr.ipa)}</div><div class="hint">💡 ${esc(pr.hint)}</div>
      <div class="speaker ${me ? 'speaking' : ''}">${me ? '🎙️ C\'EST À TOI : prononce ce mot à voix haute !' : `🎙️ Au micro : ${pr.speaker ? esc(pr.speaker.av + ' ' + pr.speaker.name) : '?'}`}</div>
      <p class="mini" style="margin-top:10px">${me ? `Écoute l'animateur puis répète : 🌟 parfait +${PTS.pronPerfect} · 😊 presque +${PTS.pronAlmost} · ❌ raté 0.` : 'L\'animateur juge la prononciation.'}</p></div>`);
  }
  if (ph === 'poll') {
    return H(`<div class="center"><span class="voltag">SONDAGE SURPRISE · VOTE EN SECRET</span>
      <h3 class="mid" style="margin-top:12px">${esc(P.poll.q)}</h3>
      <p class="mini">Vote comme la majorité : ses électeurs gagnent +${PTS.poll} pts.</p>
      <div class="pollOpts">${choiceBtns(P.poll.options, { locked: self.voted, onclick: 'pVote' })}</div>
      ${self.voted ? '<p class="mini" style="margin-top:10px">✅ Vote envoyé, attends les autres…</p>' : ''}
      <div class="tlabel" style="text-align:center">${P.poll.votes}/${P.players.filter((p) => p.online).length} votes reçus</div></div>`);
  }
  if (ph === 'poll_result') {
    const won = P.poll.winners && P.poll.winners.includes(self.id);
    return H(`<div class="center"><span class="voltag">RÉSULTAT DU SONDAGE</span>
      <h3 class="mid" style="margin-top:12px">${esc(P.poll.q)}</h3>
      <div class="pollres">${pollResHTML(P.poll, ` : majorité, +${PTS.poll} pts`)}</div>
      <div class="gain" style="margin-top:12px">${won ? `🎉 Tu étais dans la majorité : +${PTS.poll} pts !` : self.voted ? '😕 La majorité t\'a échappé' : '⏱️ Tu n\'as pas voté'}</div></div>`);
  }
  if (ph.startsWith('finale_')) {
    const f = P.finale, me = f.a && f.b && (self.id === f.a.id || self.id === f.b.id);
    if (ph === 'finale_intro') {
      return H(`<div class="center"><div style="font-size:40px">👑</div><h2 class="big">La grande finale</h2>
        <div class="vsline">${[f.a, f.b].map((p) => `<div class="center"><div class="avatar">${esc(p.av)}</div><div class="finalname" style="font-size:20px">${esc(p.name)}</div><div style="color:var(--gold);font-weight:800">${p.score} pts</div></div>`).join('<div style="font-weight:900;color:var(--gold);letter-spacing:.1em">VS</div>')}</div>
        <p class="sub">${me ? '🌟 TU ES EN FINALE ! Buzze sur ton téléphone, puis réponds à voix haute.' : `Les deux finalistes s'affrontent sur ${FINALE_QUESTIONS} réponses rapides : +${PTS.finaleGood} / −${PTS.finaleBad}.`}</p></div>`);
    }
    return H(`<div class="center"><span class="voltag">GRANDE FINALE · QUESTION ${f.no}/${FINALE_QUESTIONS}</span>
      <div class="duelvs"><span class="who">${esc(f.a.av + ' ' + f.a.name)} <span class="mini">${f.a.score}</span></span><span class="vs">VS</span><span class="who"><span class="mini">${f.b.score}</span> ${esc(f.b.name + ' ' + f.b.av)}</span></div>
      <div class="qcard"><p class="mini">TRADUIS EN ANGLAIS</p><div class="qtext">« ${esc(f.prompt)} »</div>
      ${ph === 'finale_buzz' ? timerHTML() : ''}
      ${f.buzzerId ? `<div class="buzzflash">⚡ ${nameOf(f.buzzerId)} a buzzé !</div>` : ''}
      ${f.botSays && ph !== 'finale_buzz' ? `<div class="botline">🤖 « ${esc(f.botSays)} »</div>` : ''}
      ${ph === 'finale_after' ? `<div class="explain">🗣️ Réponse attendue : <b>${esc(f.answer)}</b></div><p class="botline">${f.verdict === 'good' ? '✅ Bonne réponse !' : f.verdict === 'bad' ? '❌ Raté !' : '🤫 Aucun buzz.'}</p>` : ''}
      </div>
      ${ph === 'finale_buzz' && me && !f.buzzerId ? '<button class="btn buzz" id="buzzbtn" onclick="pBuzz()">⚡ BUZZ !</button>' : ''}
      ${ph === 'finale_judge' && f.buzzerId === self.id ? '<p class="sub" style="margin-top:10px">🎙️ <b>Réponds à voix haute !</b></p>' : ''}
      ${!me && ph === 'finale_buzz' ? '<p class="mini" style="text-align:center">Tu es spectateur de la finale : à toi de deviner aussi !</p>' : ''}
    </div>`);
  }
  if (ph === 'winner') {
    const rank = P.podium.findIndex((p) => p.id === self.id) + 1;
    const champ = (P.winnerIds || []).includes(self.id);
    return H(`<div class="center"><h2 class="big">Résultats finaux</h2>${podiumHTML(P.podium, P.winnerIds || [])}
      <div class="gain">${champ ? '🏆 CHAMPION !' : `Tu termines ${ord(rank)} avec ${self.score} pts`}</div></div>`);
  }
  H(`<div class="wait"><p class="sub">⏳ L'animateur anime…</p></div>`);
}

/* ----- Accueil ----- */
function renderHome() {
  const snap = store.get('qs-host-snap');
  const okSnap = snap && snap.S && snap.S.v === 2 && snap.S.code && Date.now() - (snap.at || 0) < 6 * 3600 * 1000;
  $('#stage').innerHTML = `<div class="center">
    <div style="font-size:44px">🎬</div>
    <h2 class="big">Quiz Show</h2>
    <p class="sub">Le jeu télévisé d'anglais des métiers de bouche : ${QCM_COUNT} QCM, 4 fenêtres de cartes Vol, duels de buzz, prononciation jugée en direct, sondage surprise et grande finale.</p>
    <div class="rolegrid">
      <button class="mode" onclick="becomeHost()"><div class="t">🎬 ANIMATEUR</div><p>Sur l'ordinateur relié au projecteur : tu choisis le thème, affiches le QR code, lances le spectacle et juges les réponses orales.</p></button>
      <button class="mode" onclick="becomePlayer()"><div class="t">📱 CANDIDAT</div><p>Sur ton téléphone : tu rejoins avec le code, réponds aux QCM, buzzes, joues tes cartes Vol et votes.</p></button>
    </div>
    ${okSnap ? `<div class="btnrow"><button class="btn ghost small" onclick="resumeHost()">↩️ Reprendre la salle ${esc(snap.S.code)} (animateur)</button></div>` : ''}
  </div>`;
  hostBtns(null);
}

/* ===== Boucles ===== */
function render() {
  renderHeader(); renderPlayersStrip();
  if (ROLE === 'host') renderHost();
  else if (ROLE === 'player') renderPlayer();
  else renderHome();
  tick();
}
function tick() {
  const bar = document.getElementById('tbar'), lbl = document.getElementById('tlabel');
  if (!bar && !lbl) return;
  let end = 0, dur = 1, extra = '';
  if (ROLE === 'host') {
    const t = hostTimer(); if (!t) return;
    end = t.end; dur = t.dur;
    if (S.phase === 'qcm') extra = ' · ' + S.players.filter((p) => p.answer).length + '/' + activePlayers().length + ' réponses';
  } else if (ROLE === 'player' && P && P.timer) {
    end = P.recvAt + P.timer.left; dur = P.timer.dur;
  } else return;
  const left = Math.max(0, end - Date.now());
  if (bar) bar.style.width = (left / dur) * 100 + '%';
  if (lbl) lbl.textContent = '⏱️ ' + (dur >= 30000 ? Math.ceil(left / 1000) + ' s' : (left / 1000).toFixed(1) + ' s') + extra;
}
setInterval(tick, 150);
window.addEventListener('beforeunload', (e) => { if (ROLE === 'host' && S.code && S.phase !== 'themes') { saveSnap(); e.preventDefault(); e.returnValue = ''; } });

/* ===== Démarrage ===== */
(function boot() {
  if (!DATA.length) { $('#stage').innerHTML = '<p class="sub center">⚠️ Données du jeu introuvables (data.js).</p>'; return; }
  const me = store.get('qs-me', true);
  const salle = (QS.get('salle') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  if (me && me.cid && (!salle || salle === me.code)) { ME = me; PA = Math.max(0, AVATARS.indexOf(me.av)); startPlayerSession(); return; }
  if (salle.length === 4) { becomePlayer(salle); return; }
  render();
})();
