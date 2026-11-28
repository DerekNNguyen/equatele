'use strict';
/* Equate online server. Node 18+, one dependency (ws).
   Serves equation-wordle.html and runs authoritative game rooms over WebSocket.
   Game rules are NOT duplicated: the engine block is read out of the HTML file.
   The server owns: room settings, both secret equations, the round timer and the
   between-rounds countdown. Clients only send input and draw what they are sent. */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');
const HTML = path.join(__dirname, 'equation-wordle.html');
const E = (() => {
  const code = fs.readFileSync(HTML, 'utf8').split('//#ENGINE-START')[1].split('//#ENGINE-END')[0];
  return new Function(code + '\nreturn { validateTarget, validateGuess, feedback, normSettings, allowedFor, COUNTDOWN_SECONDS };')();
})();
const COUNTDOWN_MS = E.COUNTDOWN_SECONDS * 1000;

const rooms = new Map(), CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const mkPlayer = () => ({ token: null, ws: null, T: '', draft: '', locked: false, ready: false, hist: [] });
function newRoom(settings) {
  let code; do { code = Array.from({ length: 4 }, () => CH[crypto.randomInt(CH.length)]).join(''); } while (rooms.has(code));
  // gen is bumped every time a timer is (re)started or cancelled, so a stale timer callback can never act.
  const r = { code, settings, phase: 'lobby', round: 1, players: [mkPlayer(), mkPlayer()], solved: [false, false], over: false,
    deadline: null, nextAt: null, timer: null, gen: 0, touched: Date.now() };
  rooms.set(code, r); return r;
}
/* What a player may see: own draft, both players' REVEALED rows, never the opponent's target until the game ends. */
function snap(r, pi) {
  const me = r.players[pi], opp = r.players[1 - pi], now = Date.now();
  return { t: 'state', code: r.code, you: pi, phase: r.phase, round: r.round, settings: r.settings, hist: r.players.map(p => p.hist),
    locked: r.players.map(p => p.locked), tset: r.players.map(p => !!p.T), solved: r.solved, ready: r.players.map(p => p.ready),
    opp: !!opp.ws, remMs: r.phase === 'play' ? Math.max(0, r.deadline - now) : null,
    cdMs: r.phase === 'reveal' && r.nextAt ? Math.max(0, r.nextAt - now) : null, // null while paused for a reconnect
    T: r.phase === 'end' ? r.players.map(p => p.T) : null, draft: me.draft };
}
function broadcast(r) {
  r.touched = Date.now();
  r.players.forEach((p, i) => { if (p.ws && p.ws.readyState === 1) p.ws.send(JSON.stringify(snap(r, i))); });
}
const bothHere = r => r.players.every(p => p.ws);
const clean = (s, S) => { const ok = E.allowedFor(S); return [...s].filter(c => ok.includes(c)).slice(0, S.len).join(''); };

function startRound(r) {
  const gen = ++r.gen, ms = r.settings.secs * 1000;
  clearTimeout(r.timer);
  r.phase = 'play'; r.solved = [false, false]; r.over = false; r.nextAt = null;
  r.players.forEach(p => { p.locked = false; p.ready = false; p.draft = ''; });
  r.deadline = Date.now() + ms;
  r.timer = setTimeout(() => { if (r.gen === gen && r.phase === 'play') { r.players.forEach(p => p.locked = true); reveal(r); } }, ms);
  broadcast(r);
}
function reveal(r) { // each player's guess is scored against the OPPONENT's target
  clearTimeout(r.timer); r.phase = 'reveal'; r.deadline = null; r.gen++;
  r.players.forEach((p, i) => { const t = r.players[1 - i].T; p.hist.push({ g: p.draft, fb: E.feedback(p.draft, t, r.settings.len) }); r.solved[i] = p.draft === t; });
  r.over = r.solved.some(Boolean);
  if (bothHere(r)) startCountdown(r); else r.nextAt = null; // someone is away: hold until they are back
  broadcast(r);
}
/* The 5-second countdown lives on the server so both players always advance together. */
function startCountdown(r) {
  clearTimeout(r.timer);
  const gen = ++r.gen;
  r.nextAt = Date.now() + COUNTDOWN_MS;
  r.timer = setTimeout(() => { if (r.gen === gen && r.phase === 'reveal') advance(r); }, COUNTDOWN_MS);
}
function advance(r) {
  if (!bothHere(r)) { r.nextAt = null; return broadcast(r); } // wait; attach() restarts the countdown on reconnect
  r.nextAt = null;
  if (r.over) { r.phase = 'end'; r.players.forEach(p => p.ready = false); return broadcast(r); } // win or tie: final screen
  r.round++; startRound(r);
}
function reset(r) { // rematch: same settings, fresh equations
  clearTimeout(r.timer); r.gen++; r.phase = 'setup'; r.round = 1; r.solved = [false, false]; r.over = false; r.nextAt = null;
  r.players.forEach(p => { p.T = ''; p.draft = ''; p.locked = false; p.ready = false; p.hist = []; });
  broadcast(r);
}
function attach(r, pi, ws, rejoin) {
  const p = r.players[pi];
  if (!rejoin) p.token = crypto.randomBytes(8).toString('hex');
  if (p.ws && p.ws !== ws) { p.ws.room = null; p.ws.close(); }
  p.ws = ws; ws.room = r; ws.pi = pi;
  ws.send(JSON.stringify({ t: 'room', code: r.code, you: pi, token: p.token }));
  if (r.phase === 'lobby' && r.players.every(x => x.token)) r.phase = 'setup';
  if (r.phase === 'reveal' && !r.nextAt && bothHere(r)) startCountdown(r); // everyone is back: fresh 5 seconds for both
  broadcast(r);
}
function handle(ws, m) {
  const send = o => ws.send(JSON.stringify(o)), err = (title, list) => send({ t: 'err', title, list });
  if (m.t === 'create') {
    if (ws.room) return;
    const v = E.normSettings(m.settings);
    if (!v.ok) return err('Settings not accepted', v.errs);
    return attach(newRoom(v.s), 0, ws, false);
  }
  if (m.t === 'join') {
    const r = rooms.get(String(m.code || '').toUpperCase());
    if (!r) return err('Room not found', ['Check the code and try again.']);
    if (r.players[1].token) return err('Room is full', ['That game already has two players.']);
    return attach(r, 1, ws, false);
  }
  if (m.t === 'rejoin') {
    const r = rooms.get(String(m.code || '')), pi = r ? r.players.findIndex(p => p.token && p.token === m.token) : -1;
    return pi < 0 ? send({ t: 'gone' }) : attach(r, pi, ws, true);
  }
  const r = ws.room; if (!r) return;
  const me = r.players[ws.pi], S = r.settings;
  // There is deliberately no message that changes settings after a room exists: nobody (host or guest) can alter them.
  switch (m.t) {
    case 'target': {
      if (r.phase !== 'setup' || me.T) return;
      const errs = E.validateTarget(String(m.eq), S);
      if (errs.length) return err('Equation not accepted', errs);
      me.T = String(m.eq);
      return r.players.every(p => p.T) ? startRound(r) : broadcast(r);
    }
    case 'draft': // stored privately; used if the timer runs out. Never forwarded.
      if (r.phase === 'play' && !me.locked) me.draft = clean(String(m.g), S);
      return;
    case 'lock': {
      if (r.phase !== 'play' || me.locked) return;
      const errs = E.validateGuess(String(m.g), S);
      if (errs.length) return err('Guess not accepted', errs);
      me.draft = String(m.g); me.locked = true;
      return r.players.every(p => p.locked) ? reveal(r) : broadcast(r);
    }
    case 'next': { // only used for the rematch button on the final screen (both players must press)
      if (r.phase !== 'end' || me.ready) return;
      me.ready = true;
      return r.players.every(p => p.ready) ? reset(r) : broadcast(r);
    }
  }
}

const server = http.createServer((req, res) => {
  if (req.url === '/health') return res.end('ok');
  fs.readFile(HTML, (e, d) => {
    if (e) { res.writeHead(500); return res.end('error'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(d);
  });
});
const wss = new WebSocketServer({ server, maxPayload: 2048 });
wss.on('connection', ws => {
  ws.isAlive = true; ws.on('pong', () => ws.isAlive = true);
  ws.on('message', raw => { let m; try { m = JSON.parse(raw); } catch (e) { return; } if (m && typeof m.t === 'string') handle(ws, m); });
  ws.on('close', () => {
    const r = ws.room;
    if (r && r.players[ws.pi].ws === ws) {
      r.players[ws.pi].ws = null;
      if (r.phase === 'reveal') { clearTimeout(r.timer); r.gen++; r.nextAt = null; } // pause the countdown until they are back
      broadcast(r);
    }
  });
});
setInterval(() => wss.clients.forEach(ws => { if (!ws.isAlive) return ws.terminate(); ws.isAlive = false; ws.ping(); }), 25000); // keeps hosts from idling sockets out
setInterval(() => { for (const [c, r] of rooms) if (!r.players.some(p => p.ws) && Date.now() - r.touched > 15 * 60000) { clearTimeout(r.timer); rooms.delete(c); } }, 60000);
server.listen(process.env.PORT || 3000, () => console.log('Equate running on port ' + (process.env.PORT || 3000)));
