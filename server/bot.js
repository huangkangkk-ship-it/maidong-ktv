// Bot AI：危险图 + BFS 寻路的状态机
// 优先级：逃命 > 放泡（确认有逃生路线）> 捡道具 / 找炸点 / 追人

import { TILE, COLS, ROWS, EMPTY, isSoft } from './map.js';
import { computeFlameCells, BOMB_FUSE_TICKS, ROUND_TICKS, TICK_RATE, DT } from './game.js';
import { findTimeExpandedEscape } from './bot-space-time.js';

const tile = (v) => Math.floor(v / TILE);
const key = (x, y) => `${x},${y}`;
const DIRS4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];

// 计算普通水泡及连锁引爆后的最早爆炸时间。
// 遥控泡自身不倒计时；敌方遥控泡按“可能立即引爆”处理，自己的遥控泡除非被连锁否则不视为自动爆炸。
function bombDetonationTimes(game, botId = null) {
  const bombs = [...game.bombs.values()];
  const times = new Map(bombs.map(b => [
    b.id,
    b.remote ? (botId !== null && b.ownerId === botId ? Infinity : 0) : Math.max(0, b.fuse),
  ]));
  for (let pass = 0; pass < bombs.length; pass++) {
    let changed = false;
    for (const source of bombs) {
      const when = times.get(source.id);
      if (!Number.isFinite(when)) continue;
      const cells = computeFlameCells(game.grid, source.tx, source.ty, source.range);
      for (const target of bombs) {
        if (target.id === source.id) continue;
        if (cells.some(([x, y]) => x === target.tx && y === target.ty)
          && when < (times.get(target.id) ?? Infinity)) {
          times.set(target.id, when);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return times;
}

// 所有可预见的爆炸覆盖（软危险：可以在爆炸前穿过，但不能停留）。
// 计算链式引爆，避免只看每颗水泡自己的倒计时而低估危险。
export function flameDangerMap(game, botId = null) {
  const danger = new Set();
  const times = bombDetonationTimes(game, botId);
  for (const b of game.bombs.values()) {
    if (!Number.isFinite(times.get(b.id))) continue;
    for (const [x, y] of computeFlameCells(game.grid, b.tx, b.ty, b.range)) danger.add(key(x, y));
  }
  return danger;
}

// 正在爆炸的格子（硬危险：绝不踏入）
export function explosionSet(game) {
  const set = new Set();
  for (const e of game.explosions) for (const [x, y] of e.cells) set.add(key(x, y));
  return set;
}

export class BotBrain {
  constructor(id) {
    this.id = id;
    this.path = [];      // 剩余路径（格坐标，不含当前格）
    this.lastX = 0;
    this.lastY = 0;
    this.stuck = 0;
    this.escape = false; // 当前路径是否为逃生路径（逃生路径允许穿过未来火焰格）
    this._wp = null;     // followPath 正在走向的路径点标识
    this.enemyTracks = new Map(); // 敌人最近位置，用于估算移动方向
    this.attackSide = this.botSide(id); // 不同 Bot 优先从不同方向接近
  }

  // Bot 编号映射为不同进攻侧，避免五个 Bot 长期挤在同一条路线
  botSide(id) {
    const n = Number(String(id).replace(/^\D+/, '')) || 0;
    return n % 4;
  }

  isEnemy(game, player) {
    const me = game.players.get(this.id);
    return !!me && player.id !== this.id && player.teamId !== me.teamId;
  }

  updateEnemyTracks(game) {
    for (const p of game.players.values()) {
      if (!this.isEnemy(game, p) || !p.alive || p.trapped) continue;
      const old = this.enemyTracks.get(p.id);
      if (!old) {
        this.enemyTracks.set(p.id, { x: p.x, y: p.y, vx: 0, vy: 0, tick: game.tickCount });
        continue;
      }
      const dt = Math.max(1, game.tickCount - old.tick);
      const vx = Math.max(-8, Math.min(8, (p.x - old.x) / dt));
      const vy = Math.max(-8, Math.min(8, (p.y - old.y) / dt));
      this.enemyTracks.set(p.id, {
        x: p.x, y: p.y,
        vx: old.vx * 0.35 + vx * 0.65,
        vy: old.vy * 0.35 + vy * 0.65,
        tick: game.tickCount,
      });
    }
    for (const id of this.enemyTracks.keys()) {
      const p = game.players.get(id);
      if (!p || !this.isEnemy(game, p) || !p.alive || p.trapped) this.enemyTracks.delete(id);
    }
  }

  predictEnemy(p, ticks = 12) {
    const t = this.enemyTracks.get(p.id);
    if (!t) return [tile(p.x), tile(p.y)];
    // 预测最多约 0.4 秒，并限制在当前格附近，避免高速转向时过度外推
    const x = p.x + Math.max(-TILE * 0.65, Math.min(TILE * 0.65, t.vx * ticks));
    const y = p.y + Math.max(-TILE * 0.65, Math.min(TILE * 0.65, t.vy * ticks));
    return [tile(x), tile(y)];
  }

  setPath(path, escape = false) {
    this.path = path ?? [];
    this.escape = escape;
    // 路径替换后清除旧 waypoint 的方向符号，避免 crossed 判定误删新路径第一格。
    this._wp = null;
    this._pdx = 0;
    this._pdy = 0;
  }

  // 返回 {dirs: [...], place: boolean, use: boolean}
  decide(game) {
    const me = game.players.get(this.id);
    if (!me || !me.alive) return { dirs: [], place: false, use: false };
    this.updateEnemyTracks(game);
    // 被困时有针就自救
    if (me.trapped) return { dirs: [], place: false, use: me.inv.needle > 0 };
    const tx = tile(me.x);
    const ty = tile(me.y);
    const k = key(tx, ty);
    const flame = flameDangerMap(game, this.id);
    const boom = explosionSet(game);
    const union = new Set([...flame, ...boom]);

    // 自己的遥控水泡：一旦脱离其火焰范围就引爆（place = 空格语义，引擎内仲裁为引爆）
    for (const b of game.bombs.values()) {
      if (b.remote && b.ownerId === this.id) {
        const cells = computeFlameCells(game.grid, b.tx, b.ty, b.range);
        if (!cells.some(([x, y]) => x === tx && y === ty)) {
          return { dirs: this.followPath(me), place: true, use: false };
        }
      }
    }

    // 卡死检测：长时间没挪动就清空路径重新决策
    if (Math.abs(me.x - this.lastX) < 1 && Math.abs(me.y - this.lastY) < 1) this.stuck++;
    else this.stuck = 0;
    this.lastX = me.x;
    this.lastY = me.y;
    if (this.stuck > Math.round(1.25 * TICK_RATE)) { // 约 1.25s 没挪动
      this.setPath([], false);
      this.stuck = 0;
    }

    // 路径保持粘性：只在路径失效，或身处危险且无路可走时才重算逃生路。
    // 每 tick 按当前格重算会让路径点在格子边界处提前切换，导致斜切拐弯卡进砖块
    const invalid = this.pathInvalid(game, union, boom, me);
    if (invalid || (union.has(k) && this.path.length === 0)) {
      // 紧急逃生时，允许穿过自己刚放下的普通水泡火焰区；
      // 但其他玩家的水泡/爆炸区域仍然避开，随后由 pathInvalid 按剩余引信逐格验算。
      const escapeAvoid = new Set(union);
      for (const b of game.bombs.values()) {
        if (b.ownerId !== this.id || b.remote) continue;
        for (const [x, y] of computeFlameCells(game.grid, b.tx, b.ty, b.range)) {
          escapeAvoid.delete(key(x, y));
        }
      }
      // First use a time-expanded search: each node is (tile, arrival tick),
      // so a corridor that is safe now but explodes before arrival is rejected.
      const timedEscape = findTimeExpandedEscape(game, this.id, tx, ty, {
        horizonTicks: Math.min(150, Math.max(45, BOMB_FUSE_TICKS + 12)),
        avoidPlayers: true,
      });
      this.setPath(
        timedEscape
          ?? this.bfs(game, tx, ty, (x, y) => !union.has(key(x, y)), { avoid: escapeAvoid, avoidPlayers: true })
          ?? [],
        true,
      );
      if (this.path.length && this.pathInvalid(game, union, boom, me)) this.setPath([], true);
      if (!this.path.length) this.setPath(this.randomStep(game, tx, ty, union) ?? [], true);
    } else if (this.path.length === 0) {
      const placed = this.tryPlace(game, me, tx, ty, flame, boom);
      if (placed) return placed;
      // 目标寻路失败时也随意挪一步，避免呆站
      this.setPath(
        this.findObjective(game, me, tx, ty, union)
          ?? this.randomStep(game, tx, ty, union)
          ?? [],
        false,
      );
    }
    return { dirs: this.followPath(me), place: false };
  }

  // 路径是否失效：终点必须仍是安全格；途经格不能踩正爆炸的火焰、不能被新水泡堵住；
  // 非逃生路径额外要求不穿过任何危险格
  pathInvalid(game, union, boom, me) {
    if (this.path.length === 0) return false;
    const speed = Math.max(1, game.effSpeed(me));
    const dangerAt = new Map();
    // 使用链式引爆后的最早爆炸时间，而不是只相信每颗泡自己的 fuse。
    const detonationTimes = bombDetonationTimes(game, this.id);
    for (const b of game.bombs.values()) {
      const when = detonationTimes.get(b.id) ?? Infinity;
      if (!Number.isFinite(when)) continue;
      for (const [x, y] of computeFlameCells(game.grid, b.tx, b.ty, b.range)) {
        const k = key(x, y);
        dangerAt.set(k, Math.min(dangerAt.get(k) ?? Infinity, when));
      }
    }
    let turns = 0;
    let previous = [this.path[0][0] - tile(me.x), this.path[0][1] - tile(me.y)];
    for (let i = 0; i < this.path.length; i++) {
      const [x, y] = this.path[i];
      const k = key(x, y);
      if (boom.has(k) || game.bombAt(x, y)) return true;
      if (!this.escape && union.has(k)) return true;
      if (this.escape) {
        for (const p of game.players.values()) {
          if (p.id !== this.id && p.alive && !p.trapped && game.overlapsTile(p, x, y)) return true;
        }
      }
      if (i > 0) {
        const dir = [x - this.path[i - 1][0], y - this.path[i - 1][1]];
        if (dir[0] !== previous[0] || dir[1] !== previous[1]) turns++;
        previous = dir;
      }
      if (this.escape && union.has(k)) {
        // 逃生路线可以在引信足够长时穿过未来火焰格，但不能赌最后一刻。
        const travelTicks = Math.ceil((i + 1) * TILE / speed * TICK_RATE + turns * 4 + 6);
        const explodesAt = dangerAt.get(k) ?? Infinity;
        if (explodesAt <= travelTicks + Math.round(0.35 * TICK_RATE)) return true;
      }
    }
    const [ex, ey] = this.path[this.path.length - 1];
    // 终点必须完全避开所有已知未来爆炸区域，不能只靠“赶在引信前到达”。
    return union.has(key(ex, ey));
  }

  // 战术放泡：优先选择能威胁敌人预测位置或清理邻近软块的时机；
  // 必须保留真实逃生路线，不以无意义自爆换取攻击。
  tryPlace(game, me, tx, ty, flame, boom) {
    let owned = 0;
    for (const b of game.bombs.values()) if (b.ownerId === this.id) owned++;
    if (owned >= me.maxBombs || game.bombAt(tx, ty)) return null;

    const nearSoft = DIRS4.some(([dx, dy]) => isSoft(game.grid[ty + dy]?.[tx + dx]));
    const ownCells = computeFlameCells(game.grid, tx, ty, me.range);
    const ownFlame = new Set(ownCells.map(([x, y]) => key(x, y)));
    const enemies = [...game.players.values()].filter(
      (p) => this.isEnemy(game, p) && p.alive && !p.trapped,
    );
    // 只有火焰实际覆盖到敌人当前位置或短期预测位置，才算有效进攻机会。
    // 单纯“敌人在附近”不等于能炸到：隔墙、隔箱时禁止为了追人盲目放泡。
    const threatened = enemies.some((p) => {
      const [ex, ey] = this.predictEnemy(p, 8);
      return ownFlame.has(key(tile(p.x), tile(p.y))) || ownFlame.has(key(ex, ey));
    });
    if (!nearSoft && !threatened) return null;

    // 逃生时允许短暂穿过“自己刚放下的水泡”未来火焰格，
    // 但终点必须在其火焰范围之外；否则出生口袋里的 Bot 会因误判无路可逃而永远不敢进攻。
    // 其他水泡的未来火焰与正在爆炸的格子仍然完全禁止进入。
    const existingDanger = new Set([...flame, ...boom]);
    const speed = Math.max(1, game.effSpeed(me));
    const safetyMargin = BOMB_FUSE_TICKS - Math.round(0.65 * TICK_RATE);
    const escapeRoutes = [];
    // 不只找“一个能逃出去的终点”：至少保留两个不同方向的出口，
    // 否则一个玩家/木箱/连锁爆炸堵住唯一通道，Bot 就会被自己的泡封死。
    for (const [dx, dy] of DIRS4) {
      const nx = tx + dx, ny = ty + dy;
      if (!this.walkable(game, nx, ny, true) || existingDanger.has(key(nx, ny))) continue;
      const tail = this.bfs(game, nx, ny,
        (x, y) => !ownFlame.has(key(x, y)) && !existingDanger.has(key(x, y)),
        { avoid: existingDanger, blocked: new Set([key(tx, ty)]), avoidPlayers: true });
      if (!tail) continue;
      const route = [[nx, ny], ...tail];
      const ticks = this.pathTravelTicks(route, tx, ty, speed);
      if (ticks <= safetyMargin) escapeRoutes.push({ path: route, ticks });
    }
    if (escapeRoutes.length === 0 || (escapeRoutes.length < 2 && !threatened)) return null;
    escapeRoutes.sort((a, b) => a.ticks - b.ticks);
    const escape = escapeRoutes[0].path;
    this.setPath(escape, true);
    // 只有确认敌人处于爆炸覆盖或有明确进攻机会时才用遥控泡
    if (threatened && me.inv.remote > 0) {
      return { dirs: this.followPath(me), place: false, use: true };
    }
    return { dirs: this.followPath(me), place: true };
  }

  findObjective(game, me, tx, ty, danger) {
    const items = game.items.filter((it) => it.kind !== 'ufo' || me.mount !== 'ufo');
    const enemies = [...game.players.values()].filter(
      (p) => this.isEnemy(game, p) && p.alive && !p.trapped,
    );
    const itemGoal = (x, y) => items.some((it) => it.x === x && it.y === y);
    const softGoal = (x, y) => DIRS4.some(([dx, dy]) => isSoft(game.grid[y + dy]?.[x + dx]));

    // 计算可以放泡攻击敌人的站位：与目标同行/同列，且中间没有不可穿透障碍。
    const attackSpots = [];
    for (const enemy of enemies) {
      const [ex, ey] = this.predictEnemy(enemy, 12);
      for (const [dx, dy] of DIRS4) {
        for (let d = 1; d <= Math.min(me.range, 4); d++) {
          const x = ex + dx * d;
          const y = ey + dy * d;
          if (!this.walkable(game, x, y, true) || danger.has(key(x, y))) continue;
          let clear = true;
          for (let n = 1; n < d; n++) {
            const bx = ex + dx * n;
            const by = ey + dy * n;
            if (game.grid[by]?.[bx] !== EMPTY || game.bombAt(bx, by)) {
              clear = false;
              break;
            }
          }
          if (clear) attackSpots.push([x, y, enemy.id, dx, dy]);
        }
      }
    }

    // 不同 Bot 的进攻侧偏好不同，促使队伍分散包抄。
    const sideVector = [[0, -1], [1, 0], [0, 1], [-1, 0]][this.attackSide];
    let best = null;
    let bestScore = Infinity;
    const candidates = [
      { goal: itemGoal, kind: 'item', bias: -5 },
      { goal: softGoal, kind: 'soft', bias: 0 },
    ];
    for (const candidate of candidates) {
      const path = this.bfs(game, tx, ty, candidate.goal, { avoid: danger, maxDepth: 64 });
      if (!path || !path.length) continue;
      const score = path.length + candidate.bias;
      if (score < bestScore) { best = path; bestScore = score; }
    }

    // 攻击站位按路径长度评分；偏好从分配侧接近，避免所有 Bot 追同一格。
    for (const [gx, gy, enemyId, dx, dy] of attackSpots) {
      const path = this.bfs(game, tx, ty, (x, y) => x === gx && y === gy,
        { avoid: danger, maxDepth: 64 });
      if (!path || !path.length) continue;
      const flankPenalty = (dx === sideVector[0] && dy === sideVector[1]) ? -3 : 1;
      const enemy = game.players.get(enemyId);
      const threatBonus = enemy && (enemy.range >= me.range) ? 0 : -1;
      const score = path.length + flankPenalty + threatBonus - 6; // 敌人可达时，优先截击而不是继续绕场捡箱子
      if (score < bestScore) { best = path; bestScore = score; }
    }

    return best;
  }

  randomStep(game, tx, ty, danger) {
    const options = [];
    for (const [dx, dy] of DIRS4) {
      const x = tx + dx;
      const y = ty + dy;
      if (this.walkable(game, x, y, true) && !danger.has(key(x, y))) options.push([x, y]);
    }
    return options.length ? [options[Math.floor(game.random() * options.length)]] : [];
  }

  walkable(game, x, y, avoidPlayers = false) {
    if (x < 0 || y < 0 || x >= COLS || y >= ROWS) return false;
    if (game.grid[y][x] !== EMPTY || game.bombAt(x, y)) return false;
    if (avoidPlayers) {
      for (const p of game.players.values()) {
        if (p.id === this.id || !p.alive || p.trapped) continue;
        if (game.overlapsTile(p, x, y)) return false;
      }
    }
    return true;
  }

  pathTravelTicks(path, sx, sy, speed) {
    let x = sx, y = sy, turns = 0, previous = null;
    for (const [nx, ny] of path) {
      const dir = [nx - x, ny - y];
      if (previous && (dir[0] !== previous[0] || dir[1] !== previous[1])) turns++;
      previous = dir;
      x = nx; y = ny;
    }
    return Math.ceil(path.length * TILE / speed * TICK_RATE + turns * 5 + 8);
  }

  // BFS 最短路；avoid 中的格子不可进入也不可作终点；返回不含起点的路径，找不到返回 null
  bfs(game, sx, sy, isGoal, { avoid = new Set(), blocked = new Set(), maxDepth = 64, avoidPlayers = false } = {}) {
    if (isGoal(sx, sy) && !avoid.has(key(sx, sy))) return [];
    const visited = new Set([key(sx, sy), ...blocked]);
    const queue = [[sx, sy, []]];
    while (queue.length) {
      const [x, y, path] = queue.shift();
      if (path.length >= maxDepth) continue;
      for (const [dx, dy] of DIRS4) {
        const nx = x + dx;
        const ny = y + dy;
        const nk = key(nx, ny);
        if (visited.has(nk) || !this.walkable(game, nx, ny, avoidPlayers)) continue;
        visited.add(nk);
        const np = [...path, [nx, ny]];
        if (isGoal(nx, ny) && !avoid.has(nk)) return np;
        if (!avoid.has(nk)) queue.push([nx, ny, np]);
      }
    }
    return null;
  }

  // 沿路径下一格输出方向（取像素偏差较大的轴）
  // 路径点必须走到格中心附近才算到达：提前转向会让碰撞盒横跨两列/两行，
  // 在窄通道里被砖块卡住（转角辅助只能纠正 ≤12px 的偏差）。
  // 到达判定 = 距中心 ≤3px，或某一轴的偏差符号翻转（防高速时跨过中心来回振荡）
  followPath(me) {
    while (this.path.length) {
      const [nx, ny] = this.path[0];
      const dx = nx * TILE + TILE / 2 - me.x;
      const dy = ny * TILE + TILE / 2 - me.y;
      const wp = `${nx},${ny}`;
      if (this._wp !== wp) {
        this._wp = wp;
        this._pdx = dx;
        this._pdy = dy;
      }
      const crossed = (dx !== 0 && this._pdx !== 0 && Math.sign(dx) !== Math.sign(this._pdx))
        || (dy !== 0 && this._pdy !== 0 && Math.sign(dy) !== Math.sign(this._pdy));
      if ((Math.abs(dx) <= 3 && Math.abs(dy) <= 3) || crossed) {
        this.path.shift();
        this._wp = null;
        continue;
      }
      this._pdx = dx;
      this._pdy = dy;
      if (Math.abs(dx) >= Math.abs(dy)) return [dx > 0 ? 'right' : 'left'];
      return [dy > 0 ? 'down' : 'up'];
    }
    return [];
  }
}
