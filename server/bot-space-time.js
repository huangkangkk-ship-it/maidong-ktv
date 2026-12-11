// Time-expanded tactical navigation inspired by BnbEmu BotSpaceTimeGrid.
// Models bomb fuse times, chain reactions, flame occupancy windows and movement travel time.
import { TILE, COLS, ROWS, EMPTY } from './map.js';
import { computeFlameCells, TICK_RATE, EXPLOSION_TICKS } from './game.js';

const dirs = [[1, 0, 'right'], [-1, 0, 'left'], [0, 1, 'down'], [0, -1, 'up']];
const key = (x, y) => y * COLS + x;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function blastMap(game, botId) {
  const bombs = [...game.bombs.values()];
  const times = new Map();
  for (const b of bombs) {
    // A remote bomb controlled by an enemy can be triggered immediately.
    // Our own remote bomb is not assumed to detonate unless chained.
    times.set(b.id, b.remote
      ? (b.ownerId === botId ? Infinity : 0)
      : Math.max(0, b.fuse));
  }
  for (let pass = 0; pass < bombs.length; pass++) {
    let changed = false;
    for (const source of bombs) {
      const when = times.get(source.id);
      if (!Number.isFinite(when)) continue;
      const cells = computeFlameCells(game.grid, source.tx, source.ty, source.range);
      for (const target of bombs) {
        if (target.id === source.id) continue;
        if (cells.some(([x, y]) => x === target.tx && y === target.ty)
          && when < times.get(target.id)) {
          times.set(target.id, when);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  const hazards = new Map();
  for (const b of bombs) {
    const when = times.get(b.id);
    if (!Number.isFinite(when)) continue;
    for (const [x, y] of computeFlameCells(game.grid, b.tx, b.ty, b.range)) {
      const id = key(x, y);
      const list = hazards.get(id) ?? [];
      list.push([when, when + EXPLOSION_TICKS]);
      hazards.set(id, list);
    }
  }
  for (const e of game.explosions) {
    for (const [x, y] of e.cells) {
      const id = key(x, y);
      const list = hazards.get(id) ?? [];
      list.push([0, Math.max(1, e.ttl)]);
      hazards.set(id, list);
    }
  }
  return { hazards, bombTimes: times };
}

function overlapsHazard(hazards, cell, from, to) {
  const intervals = hazards.get(cell);
  if (!intervals) return false;
  return intervals.some(([start, end]) => from < end && to >= start);
}

function travelTicks(game, player, fromX, fromY, toX, toY) {
  const speed = Math.max(1, game.effSpeed(player));
  const first = fromX !== Math.floor(player.x / TILE) || fromY !== Math.floor(player.y / TILE);
  const pixels = first
    ? Math.abs((toX * TILE + TILE / 2) - player.x) + Math.abs((toY * TILE + TILE / 2) - player.y)
    : TILE;
  return Math.max(1, Math.ceil(pixels / speed * TICK_RATE));
}

/**
 * Find a route in cell/time space. The result is an ordered array of [x,y]
 * excluding the start cell, or null if no safe route exists before the horizon.
 */
export function findTimeExpandedPath(game, botId, startX, startY, {
  horizonTicks = 110,
  maxStates = 12000,
  avoidPlayers = true,
  requireSafeEnd = true,
  allowStartDanger = true,
  blockedCells = [],
  goal = null,
} = {}) {
  const player = game.players.get(botId);
  if (!player) return null;
  const { hazards, bombTimes } = blastMap(game, botId);
  const blocked = new Set(blockedCells.map(([x, y]) => key(x, y)));
  const bombUntil = new Map();
  for (const b of game.bombs.values()) {
    const when = bombTimes.get(b.id);
    // Bombs remain solid until they detonate. Remote friendly bombs remain solid.
    bombUntil.set(key(b.tx, b.ty), Number.isFinite(when) ? when : horizonTicks + 1);
  }
  const start = key(startX, startY);
  const queue = [{ x: startX, y: startY, t: 0, parent: -1, first: null }];
  const visited = new Map([[start + ':0', 0]]);
  let bestIndex = -1;
  let bestScore = -Infinity;
  let head = 0;
  const safeDegree = (x, y, t) => {
    let n = 0;
    for (const [dx, dy] of dirs) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= COLS || ny >= ROWS) continue;
      if (game.grid[ny][nx] !== EMPTY || blocked.has(key(nx, ny))) continue;
      if (game.bombAt(nx, ny)) continue;
      if (!overlapsHazard(hazards, key(nx, ny), t, t + 8)) n++;
    }
    return n;
  };
  while (head < queue.length && queue.length < maxStates) {
    const curIndex = head++;
    const cur = queue[curIndex];
    const cell = key(cur.x, cur.y);
    const safe = !overlapsHazard(hazards, cell, Math.max(0, cur.t - 1), cur.t + 1);
    const isGoal = goal ? goal(cur.x, cur.y, cur.t) : safe && cur.t >= Math.min(18, horizonTicks);
    if ((!requireSafeEnd || safe) && isGoal) {
      const degree = safeDegree(cur.x, cur.y, cur.t);
      const score = degree * 100 - cur.t + Math.min(cur.t, 45) * 0.15;
      if (score > bestScore) {
        bestScore = score;
        bestIndex = curIndex;
      }
    }
    if (cur.t >= horizonTicks) continue;
    for (const [dx, dy] of dirs) {
      const nx = cur.x + dx, ny = cur.y + dy;
      if (nx < 0 || ny < 0 || nx >= COLS || ny >= ROWS) continue;
      const nextCell = key(nx, ny);
      if (blocked.has(nextCell)) continue;
      const terrain = game.grid[ny][nx];
      if (terrain !== EMPTY) continue;
      const bomb = game.bombAt(nx, ny);
      if (bomb) {
        const opensAt = bombTimes.get(bomb.id);
        if (!Number.isFinite(opensAt) || cur.t + 1 < opensAt) continue;
      }
      if (avoidPlayers) {
        let occupied = false;
        for (const p of game.players.values()) {
          if (p.id !== botId && p.alive && !p.trapped && game.overlapsTile(p, nx, ny)) {
            occupied = true;
            break;
          }
        }
        if (occupied) continue;
      }
      const dt = travelTicks(game, player, cur.x, cur.y, nx, ny);
      const arrival = cur.t + dt;
      if (arrival > horizonTicks) continue;
      // Do not enter a flame tile if the route occupies it during its blast window.
      if (overlapsHazard(hazards, nextCell, cur.t, arrival + 2)) continue;
      const stateKey = nextCell + ':' + arrival;
      if (visited.has(stateKey)) continue;
      visited.set(stateKey, queue.length);
      queue.push({
        x: nx, y: ny, t: arrival, parent: curIndex,
        first: cur.first ?? [nx, ny],
      });
    }
  }
  if (bestIndex < 0) return null;
  const route = [];
  let idx = bestIndex;
  while (idx >= 0) {
    const node = queue[idx];
    route.push([node.x, node.y]);
    idx = node.parent;
  }
  route.reverse();
  route.shift();
  return route.length ? route : null;
}

export function findTimeExpandedEscape(game, botId, startX, startY, options = {}) {
  return findTimeExpandedPath(game, botId, startX, startY, {
    ...options,
    horizonTicks: options.horizonTicks ?? 110,
    requireSafeEnd: true,
    allowStartDanger: true,
    goal: (x, y, t) => t >= 20 && !overlapsHazard(blastMap(game, botId).hazards, key(x, y), t, t + 8),
  });
}
