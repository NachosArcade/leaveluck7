"use strict";
/* =====================================================================
   LEAVELUCK SERVER
   Rooms of 8 (humans fill seats, bots take the rest), synced series,
   merged standings, winner's phrase, accounts, all-time leaderboard,
   WebRTC voice signaling relay, and a lockstep frame relay (v2-ready).

   Run:      node server.js                         (PORT=8080 default)
   Storage:  ./data.json (accounts + all-time board), written atomically.
   Zero dependencies: the WebSocket protocol (RFC 6455) is implemented
   below on node's http module. No npm install. Node 18+.
   ===================================================================== */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

/* ------------------ WebSocket, from scratch (RFC 6455) --------------- */
class WSConn extends EventEmitter {
  constructor(sock) {
    super();
    this.sock = sock; this.buf = Buffer.alloc(0); this.dead = false; this.frag = null;
    sock.on('data', d => { this.buf = Buffer.concat([this.buf, d]); this._parse(); });
    sock.on('close', () => this._die());
    sock.on('error', () => { try { sock.destroy(); } catch (e) {} this._die(); });
    sock.setNoDelay(true);
  }
  _die() { if (!this.dead) { this.dead = true; this.emit('close'); } }
  _parse() {
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (b.length < 10) return;
        if (b.readUInt32BE(2) !== 0) { this.close(); return; } // >4GB: no
        len = b.readUInt32BE(6); off = 10;
      }
      if (len > 1 << 20) { this.close(); return; } // 1 MB cap
      const mlen = masked ? 4 : 0;
      if (b.length < off + mlen + len) return;
      let mask = null;
      if (masked) { mask = b.subarray(off, off + 4); off += 4; }
      let payload = Buffer.from(b.subarray(off, off + len));
      this.buf = Buffer.from(b.subarray(off + len));
      if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      if (op === 8) { this.close(); return; }
      else if (op === 9) this._frame(10, payload);           // ping -> pong
      else if (op === 10) this.emit('pong');
      else if (op === 1 || op === 2 || op === 0) {
        if (!fin) { this.frag = this.frag ? Buffer.concat([this.frag, payload]) : payload; continue; }
        if (this.frag) { payload = Buffer.concat([this.frag, payload]); this.frag = null; }
        this.emit('message', payload);
      }
    }
  }
  _frame(op, payload) {
    if (this.dead) return;
    payload = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
    let hdr;
    if (payload.length < 126) hdr = Buffer.from([0x80 | op, payload.length]);
    else if (payload.length < 65536) { hdr = Buffer.alloc(4); hdr[0] = 0x80 | op; hdr[1] = 126; hdr.writeUInt16BE(payload.length, 2); }
    else { hdr = Buffer.alloc(10); hdr[0] = 0x80 | op; hdr[1] = 127; hdr.writeUInt32BE(0, 2); hdr.writeUInt32BE(payload.length, 6); }
    try { this.sock.write(Buffer.concat([hdr, payload])); } catch (e) {}
  }
  send(s) { this._frame(1, s); }
  ping() { this._frame(9, Buffer.alloc(0)); }
  close() { if (this.dead) return; try { this._frame(8, Buffer.alloc(0)); this.sock.end(); } catch (e) {} this._die(); }
}
function attachWS(server, onConn) {
  const clients = new Set();
  server.on('upgrade', (req, sock) => {
    if ((req.headers.upgrade || '').toLowerCase() !== 'websocket' || !req.headers['sec-websocket-key']) { sock.destroy(); return; }
    const acc = crypto.createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
    const ws = new WSConn(sock);
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
    onConn(ws, req);
  });
  return { clients };
}

const PORT = process.env.PORT || 8080;
const TEST = process.env.LL_TEST === '1';
const STANDINGS_DWELL = TEST ? 150 : 6500;   // ms between standings and next game
const REPORT_GRACE    = TEST ? 400 : 12000;  // ms to wait for stragglers' results
const PTS = [10,7,5,4,3,2,1,0];
const GAME_KEYS = ['pass','seven','burden','door','spotlight','floor','glint']; // fixed order + lap finale
const PHRASES = ['Good game!','Haha you suck!','You remind me of losers.','We need to fix climate change.'];

/* ------------------- the censor: bleep the filth --------------------- */
const BAD_EXACT = new Set(['ass','arse','sex','sexy','cum','tit','tits','cock','cocks','dick','dicks',
  'rape','raped','rapes','rapist','nude','nudes','anal','fag','fags','hoe','hoes','kys','stfu','smd',
  'thot','thots','pussies','puss']);
const BAD_SUB = ['fuck','shit','bitch','cunt','nigg','faggot','porn','penis','vagin','boob','dildo',
  'blowjob','handjob','jizz','horny','whore','slut','hentai','masturb','orgasm','molest','pedo',
  'paedo','incest','bastard','retard','semen','clit','cooch','pussy','wank','bollock','deepthroat',
  'rimjob','cumshot','gangbang','goatse'];
const BAD_PHRASE = ['killyourself','killurself','gokillyourself'];
function bleep(s) {
  s = String(s).slice(0, 120);
  const nrm = t => t.toLowerCase()
    .replace(/@/g,'a').replace(/0/g,'o').replace(/[1!]/g,'i').replace(/3/g,'e').replace(/\$/g,'s')
    .replace(/[^a-z]/g,'');
  const whole = nrm(s);
  for (const ph of BAD_PHRASE) if (whole.indexOf(ph) >= 0) return '████████';
  return s.split(/(\s+)/).map(tok => {
    const w = nrm(tok);
    if (!w) return tok;
    const w2 = w.replace(/(.)\1+/g, '$1');
    let bad = BAD_EXACT.has(w) || BAD_EXACT.has(w2);
    if (!bad) for (const b of BAD_SUB) { if (w.indexOf(b) >= 0 || w2.indexOf(b) >= 0) { bad = true; break; } }
    return bad ? '█'.repeat(Math.max(3, Math.min(9, tok.length))) : tok;
  }).join('');
}

/* ----------------------------- storage ------------------------------ */
const DATA_FILE = path.join(__dirname, 'data.json');
let DB = { users: {}, board: {} };
try { DB = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) {}
let saveT = null;
function save() {
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(DB));
    fs.renameSync(tmp, DATA_FILE);
  }, 120);
}

/* ----------------------------- accounts ----------------------------- */
function hashPass(pass, salt) {
  return crypto.scryptSync(String(pass), salt, 32).toString('hex');
}
function signup(user, pass) {
  user = String(user || '').trim().slice(0, 14);
  if (!/^[A-Za-z0-9_]{3,14}$/.test(user)) return { ok: false, err: '3-14 LETTERS/DIGITS/_' };
  if (bleep(user) !== user) return { ok: false, err: 'PICK A NICER NAME' };
  if (DB.users[user.toLowerCase()]) return { ok: false, err: 'NAME TAKEN' };
  if (String(pass || '').length < 4) return { ok: false, err: 'PASSWORD TOO SHORT' };
  const salt = crypto.randomBytes(12).toString('hex');
  DB.users[user.toLowerCase()] = { name: user, salt, hash: hashPass(pass, salt) };
  save();
  return { ok: true, user };
}
function login(user, pass) {
  const u = DB.users[String(user || '').trim().toLowerCase()];
  if (!u) return { ok: false, err: 'NO SUCH ACCOUNT' };
  if (hashPass(pass, u.salt) !== u.hash) return { ok: false, err: 'WRONG PASSWORD' };
  return { ok: true, user: u.name };
}
function boardKey(c) { return c.user ? '@' + c.user : '~' + c.name; }
function boardRows() {
  return Object.entries(DB.board)
    .map(([k, v]) => ({ name: k.startsWith('@') ? k.slice(1) : k.slice(1) + ' (GUEST)', ...v }))
    .sort((a, b) => b.wins - a.wins || b.pts - a.pts)
    .slice(0, 20);
}

/* ------------------------------ rooms -------------------------------- */
const rooms = new Map();   // code -> room
let quickQueue = [];       // clients waiting for strangers

function makeCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c = '';
  do { c = Array.from({length:4}, () => A[(Math.random()*A.length)|0]).join(''); }
  while (rooms.has(c));
  return c;
}
function makeRoom() {
  const room = {
    code: makeCode(), clients: [], hostId: null, state: 'lobby',
    seedBase: 0, gi: 0, totals: new Array(8).fill(0),
    reports: {}, hostRank: null, reportTimer: null, winner: -1,
    ticks: {},   // lockstep v2: tick -> {seat: input}
  };
  rooms.set(room.code, room);
  return room;
}
function seatOf(room, c) { return room.clients.indexOf(c); }
function roster(room) {
  const seats = new Array(8).fill(null);
  room.clients.forEach((c, i) => { if (c) seats[i] = { id: c.id, name: c.name }; });
  return seats;
}
function send(c, m) { try { c.ws.send(JSON.stringify(m)); } catch (e) {} }
function cast(room, m) { for (const c of room.clients) if (c) send(c, m); }
function castRoster(room) {
  for (const c of room.clients) if (c)
    send(c, { t: 'roster', seats: roster(room), you: c.id, host: room.hostId });
}
function joinRoom(room, c) {
  if (room.clients.filter(Boolean).length >= 8) { send(c, { t: 'err', err: 'ROOM FULL' }); return; }
  if (room.state !== 'lobby') { send(c, { t: 'err', err: 'SERIES IN PROGRESS' }); return; }
  let seat = room.clients.findIndex(x => !x);
  if (seat < 0) { seat = room.clients.length; room.clients.push(c); }
  else room.clients[seat] = c;
  c.room = room;
  if (!room.hostId) room.hostId = c.id;
  send(c, { t: 'room', code: room.code, seat, host: room.hostId === c.id, quick: !!room.quick });
  castRoster(room);
}
function leaveRoom(c) {
  const room = c.room;
  if (!room) return;
  const i = seatOf(room, c);
  if (i >= 0) room.clients[i] = null;
  c.room = null;
  if (!room.clients.some(Boolean)) { rooms.delete(room.code); return; }
  if (room.hostId === c.id) {
    const next = room.clients.find(Boolean);
    room.hostId = next ? next.id : null;
  }
  castRoster(room);
}

/* --------------------------- series flow ----------------------------- */
function startSeries(room) {
  room.state = 'playing';
  room.clients.forEach(cl => { if (cl) cl.deadGi = -1; });
  room.gi = 0;
  room.totals = new Array(8).fill(0);
  room.reports = {};
  room.hostRank = null;
  room.winner = -1;
  room.seedBase = (Math.random() * 1e9) | 0;
  cast(room, { t: 'series', seedBase: room.seedBase, games: GAME_KEYS.concat(['lap']) });
}
function humanSeats(room) {
  return room.clients.map((c, i) => c ? i : -1).filter(i => i >= 0);
}
function onResult(room, c, m) {
  if (room.state !== 'playing' || m.gi !== room.gi) return;
  const seat = seatOf(room, c);
  if (seat < 0) return;
  if (!room.reports[room.gi]) room.reports[room.gi] = {};
  room.reports[room.gi][seat] = Math.max(0, Math.min(7, m.myPlace | 0));
  if (room.hostId === c.id && Array.isArray(m.rank) && m.rank.length === 8) room.hostRank = m.rank;
  const humans = humanSeats(room);
  const got = Object.keys(room.reports[room.gi]).length;
  if (got >= humans.length) finishGame(room);
  else if (!room.reportTimer) room.reportTimer = setTimeout(() => finishGame(room), REPORT_GRACE);
}
function finishGame(room) {
  clearTimeout(room.reportTimer); room.reportTimer = null;
  if (room.state !== 'playing') return;
  const finale = room.gi === 7;
  const mult = finale ? 2 : 1;
  const humans = humanSeats(room);
  const rep = room.reports[room.gi] || {};
  // humans: scored by the place they earned in their own world
  for (const s of humans) {
    const place = (s in rep) ? rep[s] : 7;
    room.totals[s] += PTS[place] * mult;
  }
  // bots: scored from the host's world
  const rank = room.hostRank && room.hostRank.length === 8
    ? room.hostRank : [0,1,2,3,4,5,6,7];
  rank.forEach((seat, pos) => {
    if (!humans.includes(seat)) room.totals[seat] += PTS[pos] * mult;
  });
  room.hostRank = null;
  cast(room, { t: 'standings', gi: room.gi, totals: room.totals.slice(), rank });
  setTimeout(() => {
    if (room.state !== 'playing') return;
    room.gi++;
    room.clients.forEach(cl => { if (cl) cl.deadGi = -1; }); // the next game raises everyone
    if (room.gi < 8) cast(room, { t: 'go', gi: room.gi });
    else endSeries(room);
  }, STANDINGS_DWELL);
}
function endSeries(room) {
  room.state = 'podium';
  let w = 0;
  for (let i = 1; i < 8; i++) if (room.totals[i] > room.totals[w]) w = i;
  room.winner = w;
  cast(room, { t: 'podium', totals: room.totals.slice(), winner: w });
  // all-time: every human logs the series; a human winner logs the win
  for (const s of humanSeats(room)) {
    const c = room.clients[s];
    const k = boardKey(c);
    if (!DB.board[k]) DB.board[k] = { wins: 0, pts: 0, series: 0 };
    DB.board[k].pts += room.totals[s];
    DB.board[k].series += 1;
    if (s === w) DB.board[k].wins += 1;
  }
  save();
}

/* ------------------------------ wiring ------------------------------- */
/* one URL for everything: this process serves the game AND runs the rooms */
const SITE = path.join(__dirname, '..');
const MIME = { html:'text/html; charset=utf-8', js:'text/javascript; charset=utf-8',
  css:'text/css', mp3:'audio/mpeg', wav:'audio/wav', ogg:'audio/ogg',
  png:'image/png', jpg:'image/jpeg', json:'application/json', md:'text/plain; charset=utf-8' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent((req.url || '/').split('?')[0]);
  if (p === '/' || p === '') p = '/leaveluck.html';
  const file = path.normalize(path.join(SITE, p));
  if (!file.startsWith(SITE)) { res.writeHead(403); res.end('no'); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
    const ext = file.split('.').pop().toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': ext === 'html' || ext === 'js' ? 'no-cache' : 'public, max-age=86400',
    });
    res.end(data);
  });
});
let nextId = 1;

const wss = attachWS(server, (ws) => {
  const c = { ws, id: nextId++, name: 'SOMEONE', user: null, room: null, alive: true };
  ws.on('pong', () => { c.alive = true; });
  ws.on('close', () => {
    quickQueue = quickQueue.filter(x => x !== c);
    leaveRoom(c);
  });
  ws.on('message', (buf) => {
    let m; try { m = JSON.parse(buf); } catch (e) { return; }
    const room = c.room;
    switch (m.t) {
      case 'hello':
        c.name = bleep(String(m.name || 'SOMEONE').slice(0, 10).toUpperCase()) || 'SOMEONE';
        break;
      case 'dead':
        if (room && room.state === 'playing' && (m.gi | 0) === room.gi) c.deadGi = room.gi;
        break;
      case 'chat': {
        if (!room || room.state !== 'playing') break;      // the dead speak between rounds too: state stays 'playing' until the podium
        if (c.deadGi !== room.gi) break;                    // the living hold their tongues
        const now = Date.now();
        if (now - (c.lastChat || 0) < 600) break;           // no flooding the afterlife
        c.lastChat = now;
        const text = bleep(String(m.text || ''));
        if (!text.trim()) break;
        const seat = seatOf(room, c);
        for (const o of room.clients) if (o && o.deadGi === room.gi) send(o, { t: 'chat', seat, name: c.name, text });
        break;
      }
      case 'signup': { const r = signup(m.user, m.pass); if (r.ok) { c.user = r.user; } send(c, { t: 'auth', ...r }); break; }
      case 'login':  { const r = login(m.user, m.pass);  if (r.ok) { c.user = r.user; } send(c, { t: 'auth', ...r }); break; }
      case 'create': leaveRoom(c); joinRoom(makeRoom(), c); break;
      case 'join': {
        const r = rooms.get(String(m.code || '').toUpperCase());
        if (!r) { send(c, { t: 'err', err: 'NO SUCH ROOM' }); break; }
        leaveRoom(c); joinRoom(r, c); break;
      }
      case 'quick': {
        leaveRoom(c);
        // Quick Play: seat them in the fullest open room — closest to starting
        let r = [...rooms.values()]
          .filter(x => x.quick && x.state === 'lobby' && x.clients.filter(Boolean).length < 8)
          .sort((p, q) => q.clients.filter(Boolean).length - p.clients.filter(Boolean).length)[0];
        if (!r) { r = makeRoom(); r.quick = true; }
        joinRoom(r, c);
        break;
      }
      case 'leave': leaveRoom(c); break;
      case 'start': if (room && room.hostId === c.id && room.state === 'lobby') startSeries(room); break;
      case 'again': if (room && room.state === 'podium') { room.state = 'lobby'; castRoster(room); } break;
      case 'result': if (room) onResult(room, c, m); break;
      case 'phrase': {
        if (!room || room.state !== 'podium') break;
        if (seatOf(room, c) !== room.winner) break; // only the winner speaks
        const text = PHRASES.includes(m.text) ? m.text : PHRASES[0];
        cast(room, { t: 'phrase', seat: room.winner, text });
        break;
      }
      case 'board': send(c, { t: 'board', rows: boardRows() }); break;
      case 'rtc': {
        if (!room) break;
        const from = seatOf(room, c);
        if (m.to !== undefined) { const tc = room.clients[m.to]; if (tc) send(tc, { t: 'rtc', kind: m.kind, from, payload: m.payload }); }
        else for (const o of room.clients) if (o && o !== c) send(o, { t: 'rtc', kind: m.kind, from, payload: m.payload });
        break;
      }
      /* ---- lockstep relay (v2: true shared-world mode) ---- */
      case 'in': {
        if (!room || room.state !== 'playing') break;
        const seat = seatOf(room, c);
        const tick = m.tick | 0;
        if (!room.ticks[tick]) room.ticks[tick] = {};
        room.ticks[tick][seat] = m.data;
        const humans = humanSeats(room);
        if (humans.every(s => s in room.ticks[tick])) {
          cast(room, { t: 'frame', tick, inputs: room.ticks[tick] });
          delete room.ticks[tick];
        }
        break;
      }
    }
  });
});

setInterval(() => {
  for (const ws of wss.clients) { try { ws.ping(); } catch (e) {} }
}, 25000);

server.listen(PORT, () => console.log('LEAVELUCK server on :' + PORT + (TEST ? ' (test mode)' : '')));
