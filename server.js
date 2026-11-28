// Revoada — servidor do piloto
// Telão:     https://SEU-ENDERECO/
// Celular:   https://SEU-ENDERECO/c    (aberto pelo QR code do telão)
// Operador:  https://SEU-ENDERECO/op   (protegido por PIN)

const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const { Server } = require('socket.io');

// ---------- Configuração (pode mudar por variável de ambiente) ----------
const PRICE = Number(process.env.PRICE || 5);          // R$ por jogador por partida
const OP_PIN = String(process.env.OP_PIN || '1234');   // PIN do painel do operador — TROQUE!
const TZ = process.env.TZ_LOCAL || 'America/Sao_Paulo';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  pingInterval: 10000,
  perMessageDeflate: false,   // compressão atrasa mensagens pequenas e frequentes
});

// ---------- Métricas do piloto (salvas em data/stats.json) ----------
const STATS_FILE = path.join(DATA_DIR, 'stats.json');
let stats = {};
try { stats = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')); } catch (e) { stats = {}; }

function today() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function day() {
  const d = today();
  if (!stats[d]) stats[d] = { qrOpens: 0, devices: [], rounds: 0, paidPlayers: 0, revenue: 0, playedDevices: [], replays: 0, lookers: 0, log: [] };
  return stats[d];
}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(STATS_FILE, JSON.stringify(stats)); } catch (e) { console.error('Erro ao salvar métricas:', e.message); }
  }, 500);
  pushStats();
}
function summary() {
  const d = day();
  return {
    date: today(), price: PRICE,
    qrOpens: d.qrOpens, joined: d.devices.length, rounds: d.rounds,
    paidPlayers: d.paidPlayers, revenue: d.revenue, replays: d.replays, lookers: d.lookers,
    log: d.log.slice(-8).reverse(),
  };
}

// ---------- Rotas ----------
const PUBLIC = path.join(__dirname, 'public');
app.get('/', (req, res) => res.sendFile(path.join(PUBLIC, 'screen.html')));
app.get('/c', (req, res) => { day().qrOpens++; save(); res.sendFile(path.join(PUBLIC, 'controller.html')); });
app.get('/op', (req, res) => res.sendFile(path.join(PUBLIC, 'operator.html')));
app.use(express.static(PUBLIC, { index: false }));

app.get('/qr', async (req, res) => {
  try {
    const url = String(req.query.u || '').slice(0, 500);
    const png = await QRCode.toBuffer(url, { width: 480, margin: 1 });
    res.type('png').send(png);
  } catch (e) { res.status(400).end(); }
});

// Planilha com o resumo de cada dia (abre no Excel / Google Planilhas)
app.get('/op/stats.csv', (req, res) => {
  if (String(req.query.pin || '') !== OP_PIN) return res.status(403).send('PIN inválido');
  const rows = [['data', 'qr_abertos', 'entraram', 'pararam_para_olhar', 'partidas', 'jogadores_pagos', 'receita_rs', 'jogaram_de_novo']];
  for (const [d, s] of Object.entries(stats).sort()) {
    rows.push([d, s.qrOpens, s.devices.length, s.lookers, s.rounds, s.paidPlayers, s.revenue.toFixed(2).replace('.', ','), s.replays]);
  }
  res.type('text/csv; charset=utf-8').attachment('revoada-piloto.csv').send('﻿' + rows.map((r) => r.join(';')).join('\n'));
});

// ---------- Filtro simples de apelidos (vão aparecer no telão e na voz do cowboy) ----------
const BAD = ['porra', 'caralho', 'buceta', 'boceta', 'cu', 'puta', 'puto', 'merda', 'bosta', 'foda', 'fdp', 'pqp', 'vtnc', 'arrombad', 'viado', 'bicha', 'piroca', 'pau', 'rola', 'xota', 'xoxota', 'cacete', 'corno', 'vagabund', 'otario', 'babaca', 'retardad', 'macaco', 'nazi', 'hitler', 'penis', 'pinto', 'xereca', 'safad', 'punheta', 'siririca', 'transa', 'sexo', 'gozar', 'gozo', 'estupr'];
function cleanName(raw) {
  let n = String(raw || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 12);
  const flat = n.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z]/g, '')
    .replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a');
  const words = n.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/);
  const bad = BAD.some((w) => (w.length <= 4 ? words.includes(w) : flat.includes(w)));
  return bad || !n ? 'Jogador' : n;
}

// ---------- Estado do jogo ----------
const COLORS = ['#ff4d4d', '#3d8bff', '#ffc531', '#2ecc71', '#b06cff', '#ff8c42', '#20c9b8', '#ff5fae'];
const players = {};
let colorIdx = 0;
let gameState = { state: 'lobby' };

function pushStats() {
  io.to('ops').emit('stats', {
    ...summary(),
    screens: io.sockets.adapter.rooms.get('screens')?.size || 0,
    game: gameState.state,
    players: Object.values(players).map((p) => ({ name: p.name, color: p.color })),
  });
}

io.on('connection', (s) => {
  s.on('screen', () => {
    s.join('screens');
    s.emit('config', { price: PRICE });
    s.emit('players', Object.values(players));
    pushStats();
  });

  // Celular entra no jogo
  s.on('join', (data) => {
    const d = typeof data === 'object' && data ? data : { name: data };
    const dev = String(d.dev || s.id).slice(0, 40);
    const p = { id: s.id, dev, name: cleanName(d.name), color: COLORS[colorIdx++ % COLORS.length] };
    players[s.id] = p;
    s.join('controllers');
    s.emit('joined', { id: p.id, name: p.name, color: p.color, price: PRICE });
    s.emit('state', gameState);
    io.to('screens').emit('playerJoined', p);
    const today = day();
    if (!today.devices.includes(dev)) today.devices.push(dev);
    save();
  });

  s.on('aim', (a) => {
    if (!players[s.id] || !a) return;
    io.to('screens').volatile.emit('aim', { id: s.id, x: +a.x, y: +a.y });
  });

  s.on('shoot', (a) => {
    if (!players[s.id] || !a) return;
    io.to('screens').emit('shoot', { id: s.id, x: +a.x, y: +a.y, lag: Math.max(0, Math.min(300, +a.lag || 0)) });
  });

  s.on('lat', (cb) => { if (typeof cb === 'function') cb(); });

  // Telão → celular: acertou/errou
  s.on('result', (r) => { if (r && r.id) io.to(r.id).emit('result', r); });

  // Telão → todos: início/fim de partida
  s.on('state', (st) => {
    gameState = st || { state: 'lobby' };
    io.to('controllers').emit('state', gameState);
    if (gameState.state === 'over' && Array.isArray(gameState.ranking)) {
      const top = gameState.ranking[0];
      const entry = day().log[day().log.length - 1];
      if (entry && !entry.top) { entry.top = top ? `${top.name} (${top.score})` : '-'; }
    }
    if (gameState.state === 'playing') {
      // conta quem está jogando de novo hoje
      const d = day();
      for (const p of Object.values(players)) {
        if (d.playedDevices.includes(p.dev)) d.replays++;
        else d.playedDevices.push(p.dev);
      }
    }
    save();
  });

  // ---------- Operador ----------
  s.on('op:login', (pin, cb) => {
    if (typeof cb !== 'function') return;
    if (String(pin) !== OP_PIN) return cb({ ok: false });
    s.data.op = true;
    s.join('ops');
    cb({ ok: true });
    pushStats();
  });

  s.on('op:release', (paid, cb) => {
    if (!s.data.op) return;
    const n = Math.max(0, Math.min(8, parseInt(paid, 10) || 0));
    const reply = typeof cb === 'function' ? cb : () => {};
    if (!io.sockets.adapter.rooms.get('screens')?.size) return reply({ ok: false, msg: 'O telão não está conectado.' });
    if (gameState.state === 'playing' || gameState.state === 'intro') return reply({ ok: false, msg: 'Já tem uma partida rolando.' });
    if (!Object.keys(players).length) return reply({ ok: false, msg: 'Nenhum jogador conectado ainda.' });
    const d = day();
    d.rounds++; d.paidPlayers += n; d.revenue += n * PRICE;
    const time = new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(new Date());
    d.log.push({ time, paid: n, players: Object.keys(players).length });
    gameState = { state: 'intro' };
    io.to('screens').emit('release', { paid: n });
    reply({ ok: true });
    save();
  });

  s.on('op:tally', (delta) => {
    if (!s.data.op) return;
    const d = day();
    d.lookers = Math.max(0, d.lookers + (delta < 0 ? -1 : 1));
    save();
  });

  s.on('disconnect', () => {
    if (players[s.id]) {
      delete players[s.id];
      io.to('screens').emit('playerLeft', s.id);
    }
    pushStats();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Revoada rodando em http://localhost:${PORT}`);
  console.log(`Painel do operador em /op  (PIN: ${OP_PIN === '1234' ? '1234 — troque com a variável OP_PIN' : 'definido'})`);
  console.log('Para os celulares funcionarem, exponha via HTTPS (veja o README).');
});
