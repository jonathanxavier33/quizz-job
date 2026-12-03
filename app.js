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
const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
];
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
      at(duelNoBuzz, S.duel.buzzStart + DUEL_BUZZ_MS
