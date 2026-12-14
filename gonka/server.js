// «Громкая гонка» — сервер игры
// Запуск: npm install && npm start
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const HOST_KEY = process.env.HOST_KEY || '';          // если задан — экран ведущего открывается только с ?key=...
const MAX_PLAYERS = Number(process.env.MAX_PLAYERS || 150);

// ---- Настройки гонки (ведущий может менять длительность на экране) ----
const FINISH = 100;          // длина трассы в «метрах»
const MAX_SPEED = 6.5;       // метров в секунду при максимальном крике (≈15 с до финиша)
const TICK_MS = 100;         // шаг симуляции
const STALE_MS = 600;        // если телефон молчит дольше — считаем громкость нулём

const COLORS = ['#ff3b6b', '#ff8a00', '#ffd400', '#7cff4f', '#00e5a0', '#00d5ff', '#3d7bff', '#a45bff',
  '#ff4fd8', '#ff6b4a', '#c6ff00', '#00ffd5', '#5ac8fa', '#ff2d55', '#ffcc00', '#34c759'];

const app = express();
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 10000, pingTimeout: 20000 });

app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
app.get('/host', (req, res) => res.sendFile(path.join(__dirname, 'public', 'host.html')));
app.get('/qr.svg', async (req, res) => {
  const url = String(req.query.u || '').slice(0, 300);
  if (!/^https?:\/\//.test(url)) return res.status(400).end();
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M',
    color: { dark: '#0b0b1a', light: '#ffffff' } });
  res.type('image/svg+xml').send(svg);
});
app.get('/health', (req, res) => res.send('ok'));

// ---- Состояние игры ----
const game = {
  phase: 'lobby',          // lobby | countdown | race | results
  duration: 30,            // секунд
  startAt: 0,              // время старта гонки (мс)
  endAt: 0,
  sensitivity: 1,          // множитель чувствительности (0.6 … 1.6)
};
const players = new Map(); // id -> {id, name, color, score, level, levelAt, finishedAt, socketId, online}
let colorIdx = 0;

function cleanName(s) {
  return String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 18);
}

function publicPlayers() {
  return [...players.values()].map(p => ({
    id: p.id, n: p.name, c: p.color, s: Math.round(p.score * 10) / 10,
    l: Math.round(p.level * 100) / 100, f: p.finishedAt || 0, o: p.online ? 1 : 0,
  }));
}

function ranking() {
  return [...players.values()].sort((a, b) => {
    if (a.finishedAt && b.finishedAt) return a.finishedAt - b.finishedAt;
    if (a.finishedAt) return -1;
    if (b.finishedAt) return 1;
    return b.score - a.score;
  });
}

function stateMsg() {
  return { phase: game.phase, duration: game.duration, startAt: game.startAt, endAt: game.endAt,
    now: Date.now(), sensitivity: game.sensitivity, count: players.size };
}

function broadcastState() {
  io.emit('state', stateMsg());
}

function sendResults() {
  const r = ranking().map((p, i) => ({ id: p.id, n: p.name, c: p.color, s: Math.round(p.score), f: p.finishedAt ? (p.finishedAt - game.startAt) : 0, place: i + 1 }));
  io.to('hosts').emit('results', r);
  for (const row of r) {
    const p = players.get(row.id);
    if (p && p.socketId) io.to(p.socketId).emit('myResult', { place: row.place, total: r.length, score: row.s, finished: !!row.f });
  }
}

let countdownTimer = null;
function startCountdown() {
  if (game.phase === 'countdown' || game.phase === 'race') return;
  for (const p of players.values()) { p.score = 0; p.finishedAt = 0; p.level = 0; }
  game.phase = 'countdown';
  game.startAt = Date.now() + 3500;
  game.endAt = game.startAt + game.duration * 1000;
  broadcastState();
  clearTimeout(countdownTimer);
  countdownTimer = setTimeout(() => { game.phase = 'race'; broadcastState(); }, 3500);
}

function finishRace() {
  if (game.phase !== 'race') return;
  game.phase = 'results';
  broadcastState();
  sendResults();
}

// Симуляция: каждые 100 мс продвигаем игроков в зависимости от громкости
setInterval(() => {
  if (game.phase === 'race') {
    const now = Date.now();
    const dt = TICK_MS / 1000;
    let allDone = players.size > 0;
    for (const p of players.values()) {
      if (p.finishedAt) continue;
      const lvl = (now - p.levelAt > STALE_MS) ? 0 : p.level;
      // кривая: тихий фон не двигает, крик — разгоняет
      const v = Math.max(0, Math.min(1, lvl * game.sensitivity));
      const speed = MAX_SPEED * Math.pow(Math.max(0, (v - 0.12) / 0.88), 1.3);
      p.score += speed * dt;
      if (p.score >= FINISH) { p.score = FINISH; p.finishedAt = now; }
      else allDone = false;
    }
    if (now >= game.endAt || allDone) finishRace();
  }
  if (game.phase === 'race' || game.phase === 'countdown' || game.phase === 'lobby') {
    io.to('hosts').emit('players', publicPlayers());
  }
}, TICK_MS);

// Каждому игроку раз в 0.5 с — его текущее место
setInterval(() => {
  if (game.phase !== 'race') return;
  const r = ranking();
  r.forEach((p, i) => { if (p.socketId) io.to(p.socketId).emit('me', { place: i + 1, total: r.length, score: Math.round(p.score), finished: !!p.finishedAt }); });
}, 500);

io.on('connection', (socket) => {
  socket.emit('state', stateMsg());

  // ---- Ведущий ----
  socket.on('host:hello', (key, cb) => {
    if (HOST_KEY && key !== HOST_KEY) return cb && cb({ ok: false });
    socket.join('hosts');
    socket.data.host = true;
    cb && cb({ ok: true });
    socket.emit('players', publicPlayers());
    if (game.phase === 'results') sendResults();
  });
  const hostOnly = (fn) => (...args) => { if (socket.data.host) fn(...args); };
  socket.on('host:start', hostOnly(() => startCountdown()));
  socket.on('host:stop', hostOnly(() => { if (game.phase === 'race') finishRace(); }));
  socket.on('host:lobby', hostOnly(() => {
    clearTimeout(countdownTimer);
    game.phase = 'lobby';
    for (const p of players.values()) { p.score = 0; p.finishedAt = 0; }
    broadcastState();
  }));
  socket.on('host:reset', hostOnly(() => {
    clearTimeout(countdownTimer);
    game.phase = 'lobby';
    for (const p of players.values()) if (p.socketId) io.to(p.socketId).emit('kicked');
    players.clear(); colorIdx = 0;
    broadcastState();
  }));
  socket.on('host:kick', hostOnly((id) => {
    const p = players.get(id);
    if (!p) return;
    if (p.socketId) io.to(p.socketId).emit('kicked');
    players.delete(id);
    broadcastState();
  }));
  socket.on('host:settings', hostOnly((s) => {
    if (game.phase === 'race' || game.phase === 'countdown') return;
    const d = Number(s && s.duration);
    if ([15, 20, 30, 45, 60].includes(d)) game.duration = d;
    const k = Number(s && s.sensitivity);
    if (k >= 0.5 && k <= 2) game.sensitivity = k;
    broadcastState();
  }));

  // ---- Игрок ----
  socket.on('join', (data, cb) => {
    const name = cleanName(data && data.name);
    let id = String((data && data.id) || '').slice(0, 40);
    if (!name) return cb && cb({ ok: false, error: 'Введите имя' });
    let p = id && players.get(id);
    if (!p) {
      if (players.size >= MAX_PLAYERS) return cb && cb({ ok: false, error: 'Все места заняты' });
      id = id || Math.random().toString(36).slice(2, 12);
      p = { id, name, color: COLORS[colorIdx++ % COLORS.length], score: 0, level: 0, levelAt: 0, finishedAt: 0 };
      players.set(id, p);
    }
    p.name = name;
    p.socketId = socket.id;
    p.online = true;
    socket.data.playerId = id;
    cb && cb({ ok: true, id, color: p.color });
    broadcastState();
  });

  let lastLvl = 0;
  socket.on('lvl', (v) => {
    const now = Date.now();
    if (now - lastLvl < 40) return;           // не чаще 25 раз в секунду
    lastLvl = now;
    const p = players.get(socket.data.playerId);
    if (!p || p.socketId !== socket.id) return;
    const n = Number(v);
    p.level = Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
    p.levelAt = now;
  });

  socket.on('disconnect', () => {
    const p = players.get(socket.data.playerId);
    if (p && p.socketId === socket.id) { p.online = false; p.level = 0; }
  });
});

server.listen(PORT, () => {
  console.log(`Громкая гонка запущена: http://localhost:${PORT}  (экран ведущего: /host${HOST_KEY ? '?key=' + HOST_KEY : ''})`);
});
