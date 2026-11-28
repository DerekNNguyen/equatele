'use strict';
/* Equate online server. Node 18+, one dependency (ws).
   Serves equation-wordle.html and runs authoritative game rooms over WebSocket.
   Game rules are NOT duplicated: the engine block is read out of the HTML file. */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');
const HTML = path.join(__dirname, 'equation-wordle.html');
const E = (() => {
  const code = fs.readFileSync(HTML, 'utf8').split('//#ENGINE-START')[1].split('//#ENGINE-END')[0];
  return new Function(code + '\nreturn { validateTarget, validateGuess, feedback, hardCheck, ROUND_SECONDS };')();
})();

const rooms = new Map(), CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const mkPlayer = () => ({ token: null, ws: null, T: '', draft: '', locked: false, ready: false, hist: [] });
const int = (v, lo, hi, d) => { v = Math.floor(+v); return v >= lo && v <= hi ? v : d; };
const cleanCfg = c => { c = c || {}; return { secs: int(c.secs, 20, 300, 60), len: int(c.len, 5, 12, 9), hard: c.hard === true }; }; // server-side validation of host settings
function newRoom(cfg) {
  let code; do { code = Array.from({ length: 4 }, () => CH[crypto.randomInt(CH.length)]).join(''); } while (rooms.has(code));
  const r = { code, cfg, acked: [false, false], nextAt: null, phase: 'lobby', round: 1, players: [mkPlayer(), mkPlayer()], solved: [false, false], over: false, deadline: null, timer: null, touched: Date.now() };
  rooms.set(code, r); return r;
}
/* What a player may see: own draft, both players' REVEALED rows, never the opponent's target until the game ends. */
function snap(r, pi) {
  const me = r.players[pi], opp = r.players[1 - pi];
  return { t: 'state', cfg: r.cfg, acked: r.acked, nextMs: r.nextAt ? Math.max(0, r.nextAt - Date.now()) : null, code: r.code, you: pi, phase: r.phase, round: r.round, hist: r.players.map(p => p.hist),
    locked: r.players.map(p => p.locked), tset: r.players.map(p => !!p.T), solved: r.solved, ready: r.players.map(p => p.ready),
    opp: !!opp.ws, remMs: r.phase === 'play' ? Math.max(0, r.deadline - Date.now()) : null,
    T: r.phase === 'end' ? r.players.map(p => p.T) : null, draft: me.draft };
}
function broadcast(r) {
  r.touched = Date.now();
  r.players.forEach((p, i) => { if (p.ws && p.ws.readyState === 1) p.ws.send(JSON.stringify(snap(r, i))); });
}
function startRound(r) {
  r.phase = 'play'; r.nextAt = null; r.solved = [false, false]; r.over = false;
  r.players.forEach(p => { p.locked = false; p.ready = false; p.draft = ''; });
  r.deadline = Date.now() + r.cfg.secs * 1000;
  clearTimeout(r.timer);
  r.timer = setTimeout(() => { if (r.phase === 'play') { r.players.forEach(p => p.locked = true); reveal(r); } }, r.cfg.secs * 1000);
  broadcast(r);
}
function reveal(r) { // each player's guess is scored against the OPPONENT's target
  clearTimeout(r.timer); r.phase = 'reveal';
  r.players.forEach((p, i) => { const t = r.players[1 - i].T; p.hist.push({ g: p.draft, fb: E.feedback(p.draft, t, r.cfg.len) }); r.solved[i] = p.draft === t; });
  r.over = r.solved.some(Boolean); r.acked = [false, false]; r.nextAt = null;
  waitAck(r); broadcast(r);
}
/* Countdown: starts only once BOTH clients confirm the results are on screen (a disconnected player
   can't block forever). The server owns the clock, so both players change round together. */
function waitAck(r) {
  r.timer = setTimeout(() => {
    if (r.phase !== 'reveal' || r.nextAt) return;
    r.players.some((p, i) => !r.acked[i] && !p.ws) ? schedule(r) : waitAck(r);
  }, 10000);
}
function schedule(r) {
  const round = r.round, d = r.over ? 2500 : 5000; // wins/ties go to the final screen, not another round
  clearTimeout(r.timer); r.nextAt = Date.now() + d;
  r.timer = setTimeout(() => {
    if (r.phase !== 'reveal' || r.round !== round) return; // guards against duplicate advances
    r.nextAt = null;
    if (r.over) { r.phase = 'end'; r.players.forEach(p => p.ready = false); broadcast(r); } else { r.round++; startRound(r); }
  }, d);
  broadcast(r);
}
function reset(r) {
  clearTimeout(r.timer); r.phase = 'setup'; r.nextAt = null; r.round = 1; r.solved = [false, false]; r.over = false;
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
  broadcast(r);
}
function handle(ws, m) {
  const send = o => ws.send(JSON.stringify(o)), err = (title, list) => send({ t: 'err', title, list });
  if (m.t === 'create') return attach(newRoom(cleanCfg(m.cfg)), 0, ws, false);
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
  const me = r.players[ws.pi];
  switch (m.t) {
    case 'target': {
      if (r.phase !== 'setup' || me.T) return;
      const errs = E.validateTarget(String(m.eq), r.cfg.len);
      if (errs.length) return err('Equation not accepted', errs);
      me.T = String(m.eq);
      return r.players.every(p => p.T) ? startRound(r) : broadcast(r);
    }
    case 'draft': // stored privately; used if the timer runs out. Never forwarded.
      if (r.phase === 'play' && !me.locked) me.draft = String(m.g).slice(0, r.cfg.len).replace(/[^0-9+\-*\/^= ]/g, '');
      return;
    case 'lock': {
      if (r.phase !== 'play' || me.locked) return;
      const g = String(m.g), errs = E.validateGuess(g, r.cfg.len);
      if (!errs.length && r.cfg.hard) errs.push(...E.hardCheck(g, me.hist));
      if (errs.length) return err('Guess not accepted', errs);
      me.draft = String(m.g); me.locked = true;
      return r.players.every(p => p.locked) ? reveal(r) : broadcast(r);
    }
    case 'leave': // explicit leave: tell the opponent and close the room so nobody waits forever
      clearTimeout(r.timer); rooms.delete(r.code);
      r.players.forEach((p, i) => { if (p.ws) { p.ws.room = null; if (i !== ws.pi && p.ws.readyState === 1) p.ws.send(JSON.stringify({ t: 'closed' })); } });
      ws.room = null; return;
    case 'ack': // client confirms the revealed results are displayed
      if (r.phase === 'reveal' && Number(m.round) === r.round && !r.nextAt && !r.acked[ws.pi]) { r.acked[ws.pi] = true; if (r.acked.every(Boolean)) schedule(r); }
      return;
    case 'next': { // rematch only (both players must press)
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
  ws.on('close', () => { const r = ws.room; if (r && r.players[ws.pi].ws === ws) { r.players[ws.pi].ws = null; broadcast(r); } });
});
setInterval(() => wss.clients.forEach(ws => { if (!ws.isAlive) return ws.terminate(); ws.isAlive = false; ws.ping(); }), 25000); // keeps hosts from idling sockets out
setInterval(() => { for (const [c, r] of rooms) if (!r.players.some(p => p.ws) && Date.now() - r.touched > 15 * 60000) { clearTimeout(r.timer); rooms.delete(c); } }, 60000);
server.listen(process.env.PORT || 3000, () => console.log('Equate running on port ' + (process.env.PORT || 3000)));
