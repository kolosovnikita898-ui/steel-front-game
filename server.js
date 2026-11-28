
const http = require('http');
const WebSocket = require('ws');
const crypto = require('crypto');

const PORT = process.env.PORT || 10000;
const rooms = new Map();

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'ok' }));
  }

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(require('fs').readFileSync('index.html'));
});

const wss = new WebSocket.Server({ server });

function send(ws, data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

function broadcast(room, data) {
  room.players.forEach(p => send(p.ws, data));
}

function playerData(p) {
  return { ...p.state, id: p.id };
}

function startRoom(room) {
  room.started = true;

  room.players.forEach((p, index) => {
    send(p.ws, {
      type: 'start',
      code: room.code,
      playerId: p.id,
      slot: index + 1,
      players: room.players.map(playerData)
    });
  });
}

function roomState(room) {
  if (room.players.length !== 2) return;

  room.players.forEach(p => {
    const other = room.players.find(q => q.id !== p.id);

    send(p.ws, {
      type: 'state',
      players: room.players.map(playerData),
      capture: room.capture,
      health: p.state.hp,
      remoteHealth: other.state.hp,
      winner: room.winner || null
    });
  });
}

function endRoom(room, winner, reason = 'destroyed') {
  if (room.winner) return;
  room.winner = winner;
  broadcast(room, { type: 'ended', winner, reason });
}

function distanceToShot(px, pz, shot) {
  const dx = shot.dx;
  const dz = shot.dz;
  const len = Math.sqrt(dx * dx + dz * dz) || 1;
  const ux = dx / len;
  const uz = dz / len;
  const vx = px - shot.x;
  const vz = pz - shot.z;
  const t = Math.max(0, Math.min(65, vx * ux + vz * uz));
  return Math.hypot(vx - ux * t, vz - uz * t);
}

wss.on('connection', ws => {
  ws.on('message', raw => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'create') {
      let code;
      do {
        code = Math.random().toString(36).slice(2, 7).toUpperCase();
      } while (rooms.has(code));

      const room = {
        code,
        players: [],
        started: false,
        capture: 0,
        winner: null
      };

      const p = {
        id: crypto.randomUUID(),
        ws,
        state: { x: -18, z: 0, yaw: 0, turret: 0, hp: 100, alive: true, tank: 'scout' }
      };

      room.players.push(p);
      rooms.set(code, room);

      ws.roomCode = code;
      ws.playerId = p.id;

      send(ws, {
        type: 'room',
        code,
        playerId: p.id,
        slot: 1,
        players: 1
      });
      send(ws, { type: 'waiting' });
      return;
    }

    if (msg.type === 'join') {
      const code = String(msg.code || '').toUpperCase();
      const room = rooms.get(code);

      if (!room || room.players.length !== 1 || room.started) {
        return send(ws, { type: 'error', message: 'Комната не найдена или уже заполнена.' });
      }

      const p = {
        id: crypto.randomUUID(),
        ws,
        state: { x: 18, z: 0, yaw: Math.PI, turret: Math.PI, hp: 100, alive: true, tank: 'scout' }
      };

      room.players.push(p);
      ws.roomCode = code;
      ws.playerId = p.id;

      room.players.forEach(q => send(q.ws, {
        type: 'room',
        code,
        playerId: q.id,
        slot: room.players.indexOf(q) + 1,
        players: 2
      }));

      startRoom(room);
      return;
    }

    const room = rooms.get(ws.roomCode);
    if (!room || !room.started || room.winner) return;

    const player = room.players.find(p => p.id === ws.playerId);
    if (!player) return;

    if (msg.type === 'state') {
      player.state = {
        x: Number(msg.x) || 0,
        z: Number(msg.z) || 0,
        yaw: Number(msg.yaw) || 0,
        turret: Number(msg.turret) || 0,
        hp: Math.max(0, Math.min(100, Number(msg.hp) || 0)),
        alive: msg.alive !== false,
        tank: String(msg.tank || 'scout')
      };

      if (player.state.hp <= 0) {
        const other = room.players.find(p => p.id !== player.id);
        endRoom(room, other.id);
      }

      roomState(room);
      return;
    }

    if (msg.type === 'shoot') {
      const other = room.players.find(p => p.id !== player.id);
      if (!other || !other.state.alive) return;

      const shot = {
        from: player.id,
        x: Number(msg.x) || 0,
        y: Number(msg.y) || 0,
        z: Number(msg.z) || 0,
        dx: Number(msg.dx) || 0,
        dy: Number(msg.dy) || 0,
        dz: Number(msg.dz) || 0,
        hit: false,
        hx: 0,
        hy: 0,
        hz: 0
      };

      const d = distanceToShot(other.state.x, other.state.z, shot);

      if (d < 3.5) {
        shot.hit = true;
        shot.hx = other.state.x;
        shot.hy = 1;
        shot.hz = other.state.z;
        other.state.hp = Math.max(0, other.state.hp - 25);

        send(other.ws, { type: 'damage', target: other.id, amount: 25 });
        if (other.state.hp <= 0) endRoom(room, player.id);
      }

      broadcast(room, { type: 'shot', ...shot });
      roomState(room);
    }
  });

  ws.on('close', () => {
    const room = rooms.get(ws.roomCode);
    if (!room) return;

    const other = room.players.find(p => p.ws !== ws);
    if (room.started && other) {
      send(other.ws, {
        type: 'ended',
        winner: other.id,
        reason: 'opponent-disconnected'
      });
    }

    rooms.delete(room.code);
  });
});

setInterval(() => {
  for (const room of rooms.values()) {
    if (!room.started || room.winner) continue;

    const [a, b] = room.players;
    const inZone = p => Math.hypot(p.state.x, p.state.z) < 7;

    if (inZone(a) && !inZone(b)) room.capture = Math.min(100, room.capture + 1);
    else if (inZone(b) && !inZone(a)) room.capture = Math.max(0, room.capture - 1);

    if (room.capture >= 100) endRoom(room, a.id, 'capture');
    if (room.capture <= 0 && room.capture !== 0) endRoom(room, b.id, 'capture');

    roomState(room);
  }
}, 100);

server.listen(PORT, '0.0.0.0', () => {
  console.log('STEEL FRONT server running on port ' + PORT);
});

