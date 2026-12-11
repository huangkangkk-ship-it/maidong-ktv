// Tactical AI port for the 海盗14 JavaScript ruleset.
// Algorithmic design adapted from krrr/BnbEmu TacticalBotBrain and BotSpaceTimeGrid.
// Upstream: https://github.com/krrr/BnbEmu (AGPL-3.0); see THIRD_PARTY_NOTICES.md.
// This is a JavaScript reimplementation, not a drop-in Kotlin source copy.

import { BotBrain, flameDangerMap, explosionSet } from './bot.js';
import { TILE, COLS, ROWS, EMPTY, isSoft } from './map.js';
import { computeFlameCells, BOMB_FUSE_TICKS, TICK_RATE, EXPLOSION_TICKS } from './game.js';
import { findTimeExpandedEscape } from './bot-space-time.js';

const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const cellKey = (x, y) => `${x},${y}`;
const tile = (pixel) => Math.floor(pixel / TILE);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * TacticalBotBrain ports the upstream tactical decision model into this game's
 * simpler observation model: enemy intercept fields, marginal item valuation,
 * multi-box yield, counterfactual bomb placement, escape validation and
 * two-bomb trap look-ahead. Existing base pathing/chain-reaction safety remains
 * the final movement and emergency-escape layer.
 */
export class TacticalBotBrain extends BotBrain {
  constructor(id, params = {}) {
    super(id);
    this.params = {
      interceptBonus: 620,
      chokepointBonus: 380,
      linePressureBonus: 180,
      bombKillTrapScore: 2600,
      bombCornerScore: 650,
      bombCompressPerCell: 42,
      bombDirectHitScore: 240,
      bombChainSurpriseScore: 380,
      bombBoxBaseScore: 420,
      maxBombSiteDist: 9,
      tacticalHorizonTicks: 72, // 1.8 s pressure window, as in upstream
      ...params,
    };
    this.lastPlanTick = -999;
    this.lastEnemyCells = new Map();
    this.lastDir = null;
  }

  // 最高难度：正常追击/搜刮途中也持续评估安全放泡机会，
  // 不再等整条寻路结束才考虑攻击或炸箱。
  decide(game) {
    const action = super.decide(game);
    const me = game.players.get(this.id);
    if (!me || !me.alive || me.trapped || action.place || action.use || this.escape || !this.path.length) {
      return action;
    }
    const tx = tile(me.x);
    const ty = tile(me.y);
    const placed = this.tryPlace(
      game, me, tx, ty,
      flameDangerMap(game, this.id),
      explosionSet(game),
    );
    return placed ?? action;
  }

  reset() {
    this.path = [];
    this.enemyTracks.clear();
    this.lastPlanTick = -999;
    this.lastEnemyCells.clear();
    this.lastDir = null;
    this.stuck = 0;
  }

  farmNeed(me) {
    const cap = me.caps ?? { bombs: 1, range: 1, speed: me.speed };
    const bombRatio = clamp(me.maxBombs / Math.max(1, Math.min(cap.bombs ?? me.maxBombs, 4)), 0, 1);
    const powerRatio = clamp(me.range / Math.max(1, Math.min(cap.range ?? me.range, 4)), 0, 1);
    const speedRatio = clamp((me.speed - 84) / Math.max(1, (cap.speed ?? me.speed) - 84), 0, 1);
    return clamp(1 - (0.45 * bombRatio + 0.30 * powerRatio + 0.25 * speedRatio), 0, 1);
  }

  itemValue(me, item) {
    if (me.mount === 'ufo') return 0;
    const missing = {
      bombs: Math.max(0, (me.caps?.bombs ?? me.maxBombs) - me.maxBombs),
      range: Math.max(0, (me.caps?.range ?? me.range) - me.range),
      speed: Math.max(0, (me.caps?.speed ?? me.speed) - me.speed),
    };
    const values = {
      bomb: missing.bombs ? 900 + missing.bombs * 120 : 0,
      range: missing.range ? 850 + missing.range * 100 : 0,
      shoe: missing.speed ? 760 + missing.speed * 80 : 0,
      turtle: 320,
      owl: 500,
      pirateTurtle: 760,
      ufo: me.mount ? 120 : 1050,
      needle: me.inv?.needle < 2 ? 430 : 0,
      remote: me.inv?.remote < 2 ? 380 : 0,
    };
    return values[item.kind] ?? 300;
  }

  countReachable(game, sx, sy, blocked, maxDepth = 9) {
    const q = [[sx, sy, 0]];
    const seen = new Set([cellKey(sx, sy)]);
    let head = 0;
    while (head < q.length) {
      const [x, y, d] = q[head++];
      if (d >= maxDepth) continue;
      for (const [dx, dy] of dirs) {
        const nx = x + dx, ny = y + dy, k = cellKey(nx, ny);
        if (seen.has(k) || blocked.has(k) || !this.walkable(game, nx, ny, false)) continue;
        seen.add(k);
        q.push([nx, ny, d + 1]);
      }
    }
    return seen;
  }

  lineClear(game, x, y, ex, ey) {
    if (x !== ex && y !== ey) return false;
    const dx = Math.sign(ex - x), dy = Math.sign(ey - y);
    let cx = x + dx, cy = y + dy;
    while (cx !== ex || cy !== ey) {
      if (game.grid[cy]?.[cx] !== EMPTY || game.bombAt(cx, cy)) return false;
      cx += dx; cy += dy;
    }
    return true;
  }

  enemyPressure(game, x, y, range, flame) {
    let score = 0;
    let compressed = 0;
    let closest = null;
    for (const enemy of game.players.values()) {
      if (!this.isEnemy(game, enemy) || !enemy.alive || enemy.trapped) continue;
      const [ex, ey] = this.predictEnemy(enemy, 12);
      const actual = [tile(enemy.x), tile(enemy.y)];
      const direct = flame.has(cellKey(...actual)) || flame.has(cellKey(ex, ey));
      const before = this.countReachable(game, actual[0], actual[1], new Set(), 7);
      const after = this.countReachable(game, actual[0], actual[1], flame, 7);
      const delta = Math.max(0, before.size - after.size);
      compressed += delta;
      let exits = 0;
      for (const [dx, dy] of dirs) {
        const nx = actual[0] + dx, ny = actual[1] + dy;
        if (this.walkable(game, nx, ny, false) && !flame.has(cellKey(nx, ny))) exits++;
      }
      const line = this.lineClear(game, x, y, ex, ey) &&
        Math.abs(x - ex) + Math.abs(y - ey) <= range;
      let local = delta * this.params.bombCompressPerCell;
      if (direct) local += this.params.bombDirectHitScore + 900;
      if (line) local += this.params.linePressureBonus;
      if (exits <= 2) local += this.params.bombCornerScore;
      if (exits === 0) local += this.params.bombKillTrapScore;
      if (enemy.range >= range && !direct) local -= 80;
      score += local;
      if (!closest || local > closest.score) closest = { score: local, enemy, exits, direct, line };
    }
    return { score, compressed, closest };
  }

  safeEscapeRoutes(game, me, tx, ty, ownFlame, existingDanger) {
    const speed = Math.max(1, game.effSpeed(me));
    const safeTicks = BOMB_FUSE_TICKS - Math.round(0.55 * TICK_RATE);
    const routes = [];
    // Counterfactual placement: insert a virtual bomb into the time-space grid,
    // then search a route that remains outside its future blast zone after detonation.
    const simulatedBomb = {
      id: `sim-${this.id}-${game.tickCount}`,
      tx, ty, range: me.range, ownerId: this.id,
      fuse: Math.max(1, BOMB_FUSE_TICKS - Math.round(0.55 * TICK_RATE)),
      remote: false,
    };
    const timedRoute = findTimeExpandedEscape(game, this.id, tx, ty, {
      extraBomb: simulatedBomb,
      horizonTicks: BOMB_FUSE_TICKS + EXPLOSION_TICKS + 30,
      avoidPlayers: true,
    });
    if (timedRoute) {
      routes.push({
        path: timedRoute,
        ticks: this.pathTravelTicks(timedRoute, tx, ty, speed),
      });
    }
    if (!timedRoute) for (const [dx, dy] of dirs) {
      const nx = tx + dx, ny = ty + dy;
      const k = cellKey(nx, ny);
      if (!this.walkable(game, nx, ny, true) || existingDanger.has(k)) continue;
      const tail = this.bfs(
        game, nx, ny,
        (x, y) => !ownFlame.has(cellKey(x, y)) && !existingDanger.has(cellKey(x, y)),
        { avoid: existingDanger, blocked: new Set([cellKey(tx, ty)]), maxDepth: 30, avoidPlayers: true },
      );
      if (!tail) continue;
      const path = [[nx, ny], ...tail];
      const ticks = this.pathTravelTicks(path, tx, ty, speed);
      if (ticks <= safeTicks) routes.push({ path, ticks, first: [dx, dy] });
    }
    return routes.sort((a, b) => a.ticks - b.ticks);
  }

  tryPlace(game, me, tx, ty, flame, boom) {
    let owned = 0;
    for (const b of game.bombs.values()) if (b.ownerId === this.id) owned++;
    if (owned >= me.maxBombs || game.bombAt(tx, ty)) return null;

    const existingDanger = new Set([...flame, ...boom]);
    const ownCells = computeFlameCells(game.grid, tx, ty, me.range);
    const ownFlame = new Set(ownCells.map(([x, y]) => cellKey(x, y)));
    const routes = this.safeEscapeRoutes(game, me, tx, ty, ownFlame, existingDanger);
    if (!routes.length) return null;

    const enemies = [...game.players.values()].filter(p => this.isEnemy(game, p) && p.alive && !p.trapped);
    const nearSoft = dirs.some(([dx, dy]) => isSoft(game.grid[ty + dy]?.[tx + dx]));
    const boxHits = ownCells.filter(([x, y]) => isSoft(game.grid[y]?.[x])).length;
    const pressure = this.enemyPressure(game, tx, ty, me.range, ownFlame);
    const farm = this.farmNeed(me);
    const spareAfter = me.maxBombs - owned - 1;

    // Upstream TacticalBotBrain scores enemy-space compression, direct hits,
    // corner traps, chain surprises and box yield, rather than bombing merely
    // because a destructible tile happens to be adjacent.
    let score = pressure.score;
    score += Math.round(boxHits * this.params.bombBoxBaseScore * (0.65 + 0.75 * farm));
    if (enemies.length && pressure.closest?.direct) score += 500;
    if (spareAfter >= 1 && pressure.closest && pressure.closest.exits <= 3) {
      score += pressure.closest.exits <= 1 ? 950 : 420;
    }
    // A single verified escape route is sufficient for controlled box farming.
    // Requiring two exits at spawn traps bots in one-tile pockets and prevents
    // the opening from ever progressing. Keep the stricter threshold for
    // attack-only placements, but allow safe box-clearing placements.
    const hasBoxYield = boxHits > 0;
    if (routes.length === 1 && !hasBoxYield
      && !pressure.closest?.direct && !pressure.closest?.line) return null;
    const threshold = routes.length <= 1 && enemies.length && !hasBoxYield ? 420 : 90;
    if (score < threshold || (!hasBoxYield && !pressure.closest?.line
      && !pressure.closest?.direct && pressure.compressed < 3)) {
      return null;
    }

    this.setPath(routes[0].path, true);
    return { dirs: this.followPath(me), place: true, use: false };
  }

  findObjective(game, me, tx, ty, danger) {
    const items = game.items
      .map(it => ({ ...it, value: this.itemValue(me, it) }))
      .filter(it => it.value > 0);
    const enemies = [...game.players.values()].filter(p => this.isEnemy(game, p) && p.alive && !p.trapped);
    const farm = this.farmNeed(me);
    let bestPath = null;
    let bestUtility = -Infinity;

    const consider = (gx, gy, utility, maxDepth = 64) => {
      if (danger.has(cellKey(gx, gy))) return;
      const path = this.bfs(game, tx, ty, (x, y) => x === gx && y === gy,
        { avoid: danger, maxDepth });
      if (!path) return;
      const cost = Math.max(1, path.length);
      const score = utility / (1 + cost * 0.22);
      if (score > bestUtility) {
        bestUtility = score;
        bestPath = path;
      }
    };

    // Attribute-aware item utility with distance decay.
    for (const item of items) {
      const utility = item.value * (0.45 + 0.55 * farm);
      consider(item.x, item.y, utility);
    }

    // Bomb sites: score multi-box yield and enemy intercept lanes.
    const maxD = this.params.maxBombSiteDist;
    for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) {
      if (!this.walkable(game, x, y, true) || danger.has(cellKey(x, y))) continue;
      const flame = new Set(computeFlameCells(game.grid, x, y, me.range).map(([fx, fy]) => cellKey(fx, fy)));
      const boxes = [...flame].filter(k => {
        const [bx, by] = k.split(',').map(Number);
        return isSoft(game.grid[by]?.[bx]);
      }).length;
      // Cheap prefilter: avoid running enemy reachability searches for bomb
      // sites that neither hit boxes nor threaten an enemy firing lane.
      const possibleThreat = enemies.some(enemy => {
        const [ex, ey] = this.predictEnemy(enemy, 12);
        return flame.has(cellKey(tile(enemy.x), tile(enemy.y))) ||
          flame.has(cellKey(ex, ey)) ||
          (Math.abs(x - ex) + Math.abs(y - ey) <= me.range && this.lineClear(game, x, y, ex, ey));
      });
      if (boxes === 0 && !possibleThreat) continue;
      const path = this.bfs(game, tx, ty, (cx, cy) => cx === x && cy === y,
        { avoid: danger, maxDepth: maxD });
      if (!path || path.length === 0) continue;
      const threat = possibleThreat
        ? this.enemyPressure(game, x, y, me.range, flame)
        : { score: 0, closest: null }; 
      const utility = boxes * this.params.bombBoxBaseScore * (0.55 + farm)
        + threat.score * 0.85
        + (threat.closest?.line ? this.params.interceptBonus : 0)
        + (threat.closest?.exits <= 2 ? this.params.chokepointBonus : 0);
      if (utility <= 0) continue;
      const cost = path.length;
      const score = utility / (1 + cost * 0.24);
      if (score > bestUtility) {
        bestUtility = score;
        bestPath = path;
      }
    }

    // Strategic attack positions: stand on a safe tile with a clear blast lane
    // to the predicted enemy tile; different bot IDs favor different flanks.
    const side = [[0,-1],[1,0],[0,1],[-1,0]][this.attackSide];
    for (const enemy of enemies) {
      const [ex, ey] = this.predictEnemy(enemy, 12);
      for (const [dx, dy] of dirs) {
        for (let d = 1; d <= Math.min(me.range, 4); d++) {
          const gx = ex + dx * d, gy = ey + dy * d;
          if (!this.walkable(game, gx, gy, true) || danger.has(cellKey(gx, gy))) continue;
          if (!this.lineClear(game, gx, gy, ex, ey)) continue;
          const path = this.bfs(game, tx, ty, (x, y) => x === gx && y === gy,
            { avoid: danger, maxDepth: 64 });
          if (!path || !path.length) continue;
          const flank = dx === side[0] && dy === side[1] ? 1.25 : 1;
          const utility = (this.params.enemyChaseBase ?? 3400) * flank
            + this.params.interceptBonus * 2
            + (enemy.range >= me.range ? 100 : 0);
          const score = utility / (1 + path.length * 0.45);
          if (score > bestUtility) {
            bestUtility = score;
            bestPath = path;
          }
        }
      }
    }
    return bestPath;
  }
}
