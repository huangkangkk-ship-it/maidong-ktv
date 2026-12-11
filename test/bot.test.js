// Bot AI regression and simulation tests
import test from 'node:test';
import assert from 'node:assert/strict';
import { Game, TILE, BOMB_FUSE_TICKS, computeFlameCells } from '../server/game.js';
import { BotBrain, flameDangerMap } from '../server/bot.js';
import { EMPTY, WALL, ROWS, COLS } from '../server/map.js';

function clearField(game) {
  for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) game.grid[y][x] = EMPTY;
  game.items = [];
}

function setPos(game, id, x, y) {
  const p = game.players.get(id);
  p.x = x * TILE + TILE / 2;
  p.y = y * TILE + TILE / 2;
}

test('AI tracks enemy movement and predicts a bounded future tile', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Bot' },
  ], { warmup: 0 });
  clearField(game);
  const brain = new BotBrain('b1');
  setPos(game, 'human', 5, 5);
  brain.updateEnemyTracks(game);
  game.tickCount += 3;
  setPos(game, 'human', 6, 5);
  brain.updateEnemyTracks(game);
  const predicted = brain.predictEnemy(game.players.get('human'), 12);
  assert.ok(predicted[0] >= 6 && predicted[0] <= 7, 'prediction should follow horizontal motion but remain bounded');
  assert.equal(predicted[1], 5);
});

test('AI simulation: five bots make valid decisions, move and place bombs without crashing', () => {
  const defs = [{ id: 'human', name: 'Human', char: 'baobao' }];
  for (let i = 1; i <= 5; i++) defs.push({ id: `b${i}`, name: `Bot ${i}`, isBot: true, char: i % 2 ? 'baobao' : 'haidao' });
  const game = new Game(defs, { warmup: 0, random: () => 0.99 });
  const brains = [...game.players.values()].filter(p => p.isBot).map(p => new BotBrain(p.id));
  const initial = new Map([...game.players].map(([id,p]) => [id, [p.x,p.y]]));
  let placements = 0;
  let decisions = 0;
  const deathEvents = [];
  const lastActions = new Map();
  for (let tick = 0; tick < 5400 && !game.over; tick++) {
    const trappedBefore = new Map([...game.players.values()].map(p => [p.id, p.trapped]));
    const bombsBefore = [...game.bombs.values()].map(b => ({ ownerId:b.ownerId, tx:b.tx, ty:b.ty, fuse:b.fuse, range:b.range }));
    for (const brain of brains) {
      const act = brain.decide(game);
      lastActions.set(brain.id, act);
      assert.ok(Array.isArray(act.dirs), 'directions must be an array');
      assert.ok(act.dirs.every(d => ['up','down','left','right'].includes(d)), 'only legal directions');
      game.setInput(brain.id, act.dirs);
      if (act.place) {
        const placed = game.placeBomb(brain.id);
        if (placed) placements++;
      }
      if (act.use) game.useItem(brain.id);
      decisions++;
    }
    game.tick();
    for (const p of game.players.values()) {
      if (!trappedBefore.get(p.id) && p.trapped) {
        const x = Math.floor(p.x / TILE), y = Math.floor(p.y / TILE);
        const source = game.explosions.find(e => e.cells.some(([fx,fy]) => fx === x && fy === y));
        const brain = brains.find(b => b.id === p.id);
        deathEvents.push({
          id: p.id, owner: source?.ownerId ?? null, selfInflicted: source?.ownerId === p.id,
          tick: game.tickCount, pos: [p.x, p.y], tile: [x,y], dirs: p.dirs,
          path: brain?.path, escape: brain?.escape, stuck: brain?.stuck,
          action: lastActions.get(p.id),
          bombs: bombsBefore.filter(b => b.ownerId === source?.ownerId),
        });
      }
    }
  }
  console.log('AI_SURVIVAL_METRICS', JSON.stringify({
    botsAlive: brains.filter(b => game.players.get(b.id).alive).length,
    botDeaths: deathEvents.filter(e => e.id !== 'human'),
    selfInflicted: deathEvents.filter(e => e.id !== 'human' && e.selfInflicted).length,
    teammateInflicted: deathEvents.filter(e => e.id !== 'human' && e.owner && e.owner !== e.id).length,
    placements,
    ticks: game.tickCount,
  }));
  const movedBots = brains.filter(brain => {
    const p = game.players.get(brain.id);
    const [x,y] = initial.get(brain.id);
    return Math.abs(p.x-x) + Math.abs(p.y-y) > 20;
  }).length;
  assert.ok(decisions >= 6000, 'all five bots should make decisions throughout the simulation');
  assert.ok(movedBots >= 2, `at least two bots should move; moved=${movedBots}`);
  assert.ok(placements >= 10, `bots should remain active and place bombs; placements=${placements}`);
  assert.ok([...game.players.values()].every(p => Number.isFinite(p.x) && Number.isFinite(p.y)), 'all player coordinates remain finite');
});

test('AI refuses to bomb from a spawn pocket with only one narrow escape', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Bot' },
  ], { warmup: 0 });
  const bot = game.players.get('b1');
  const brain = new BotBrain('b1');
  const tx = Math.floor(bot.x / TILE), ty = Math.floor(bot.y / TILE);
  const act = brain.tryPlace(game, bot, tx, ty, new Set(), new Set());
  assert.equal(act, null, 'a single narrow exit is too easy to block; move into open ground first');
});

test('AI can attack from open ground while retaining two independent escape routes', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Bot' },
  ], { warmup: 0 });
  clearField(game);
  setPos(game, 'b1', 7, 6);
  setPos(game, 'human', 9, 6);
  const bot = game.players.get('b1');
  bot.range = 2;
  const brain = new BotBrain('b1');
  const act = brain.tryPlace(game, bot, 7, 6, new Set(), new Set());
  assert.ok(act && act.place, 'an attack is allowed when multiple safe exits exist');
  assert.ok(brain.path.length >= 2, 'the bot must leave the blast lane and reach a safe endpoint');
  assert.equal(brain.escape, true);
});

test('AI refuses a proximity-only bomb when a wall blocks the enemy', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Bot' },
  ], { warmup: 0 });
  clearField(game);
  setPos(game, 'b1', 3, 3);
  setPos(game, 'human', 5, 3);
  game.grid[3][4] = WALL;
  const bot = game.players.get('b1');
  const brain = new BotBrain('b1');
  const act = brain.tryPlace(game, bot, 3, 3, new Set(), new Set());
  assert.equal(act, null, 'enemy behind an unbreakable wall is not a valid bomb target');
});

test('AI invalidates an escape route crossing an imminent enemy blast', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Bot' },
  ], { warmup: 0 });
  clearField(game);
  setPos(game, 'b1', 2, 2);
  setPos(game, 'human', 4, 2);
  game.players.get('human').range = 3;
  assert.equal(game.placeBomb('human'), true);
  const bomb = [...game.bombs.values()][0];
  bomb.fuse = 1;
  const brain = new BotBrain('b1');
  brain.path = [[3, 2], [3, 1], [2, 1]];
  brain.escape = true;
  const invalid = brain.pathInvalid(game, new Set([ '3,2', '2,2', '1,2', '4,2' ]), new Set(), game.players.get('b1'));
  assert.equal(invalid, true, 'route must be abandoned before reaching a tile about to explode');
});

test('AI may cross a future blast lane only when there is enough time to clear it', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Bot' },
  ], { warmup: 0 });
  clearField(game);
  setPos(game, 'b1', 2, 2);
  setPos(game, 'human', 4, 2);
  game.players.get('human').range = 3;
  assert.equal(game.placeBomb('human'), true);
  const bomb = [...game.bombs.values()][0];
  bomb.fuse = BOMB_FUSE_TICKS;
  const brain = new BotBrain('b1');
  brain.path = [[3, 2], [3, 1], [2, 1]];
  brain.escape = true;
  const danger = new Set();
  for (const [x, y] of computeFlameCells(game.grid, bomb.tx, bomb.ty, bomb.range)) danger.add(`${x},${y}`);
  assert.equal(brain.pathInvalid(game, danger, new Set(), game.players.get('b1')), false);
});

test('AI treats occupied player tiles as blocked when planning movement', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Bot' },
  ], { warmup: 0 });
  clearField(game);
  setPos(game, 'b1', 2, 2);
  setPos(game, 'human', 3, 2);
  const brain = new BotBrain('b1');
  assert.equal(brain.walkable(game, 3, 2), true, 'objective search may route through a player who can move away');
  assert.equal(brain.walkable(game, 3, 2, true), false, 'an escape route must not depend on moving through another player');
});

test('AI emergency escape route avoids every known future blast tile', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Bot' },
  ], { warmup: 0 });
  clearField(game);
  setPos(game, 'b1', 2, 5);
  setPos(game, 'human', 12, 10);
  game.players.get('human').range = 2;
  assert.equal(game.placeBomb('human'), true);
  const danger = new Set();
  for (const [x, y] of computeFlameCells(game.grid, 12, 10, 2)) danger.add(`${x},${y}`);
  // 额外加入横向封锁带，模拟队友刚刚放下的水泡火焰区。
  for (let x = 3; x <= 8; x++) danger.add(`${x},5`);
  const brain = new BotBrain('b1');
  const path = brain.bfs(game, 2, 5, (x, y) => x === 9 && y === 5, { avoid: danger });
  assert.ok(path, 'the bot should find a route around the danger band');
  assert.ok(path.every(([x,y]) => !danger.has(`${x},${y}`)), 'no escape step may enter a known blast tile');
});

test('AI random fallback never steps into a known blast tile', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Bot' },
  ], { warmup: 0 });
  clearField(game);
  setPos(game, 'b1', 7, 6);
  setPos(game, 'human', 12, 10);
  const brain = new BotBrain('b1');
  const danger = new Set(['8,6', '6,6', '7,7', '7,5']);
  assert.deepEqual(brain.randomStep(game, 7, 6, danger), []);
});

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

test('AI survival stress: repeat full rounds with three deterministic random seeds', () => {
  const results = [];
  for (const seed of [17, 2026, 7319]) {
    const defs = [{ id: 'human', name: 'Human', char: 'baobao' }];
    for (let i = 1; i <= 5; i++) defs.push({ id: `b${i}`, name: `Bot ${i}`, isBot: true, char: i % 2 ? 'baobao' : 'haidao' });
    const game = new Game(defs, { warmup: 0, random: seededRandom(seed) });
    const brains = [...game.players.values()].filter(p => p.isBot).map(p => new BotBrain(p.id));
    let placements = 0;
    let selfDeaths = 0;
    let botDeaths = 0;
    const selfDeathDetails = [];
    for (let tick = 0; tick < 5400 && !game.over; tick++) {
      const trappedBefore = new Map([...game.players.values()].map(p => [p.id, p.trapped]));
      const bombsBefore = [...game.bombs.values()].map(b => ({ ownerId:b.ownerId, tx:b.tx, ty:b.ty, fuse:b.fuse, range:b.range }));
      for (const brain of brains) {
        const act = brain.decide(game);
        game.setInput(brain.id, act.dirs);
        if (act.place && game.placeBomb(brain.id)) placements++;
        if (act.use) game.useItem(brain.id);
      }
      game.tick();
      for (const p of game.players.values()) {
        if (!p.isBot || trappedBefore.get(p.id) || !p.trapped) continue;
        botDeaths++;
        const x = Math.floor(p.x / TILE), y = Math.floor(p.y / TILE);
        const source = game.explosions.find(e => e.cells.some(([fx,fy]) => fx === x && fy === y));
        if (source?.ownerId === p.id) {
          selfDeaths++;
          const brain = brains.find(b => b.id === p.id);
          selfDeathDetails.push({
            id:p.id, tick:game.tickCount, pos:[p.x,p.y], tile:[x,y],
            owner:source.ownerId, dirs:p.dirs, path:brain?.path, escape:brain?.escape,
            stuck:brain?.stuck, bombs:bombsBefore,
          });
        }
      }
    }
    results.push({
      seed,
      botsAlive: brains.filter(b => game.players.get(b.id).alive).length,
      botDeaths,
      selfDeaths,
      selfDeathDetails,
      placements,
      ticks: game.tickCount,
    });
  }
  console.log('AI_MULTI_SEED_SURVIVAL', JSON.stringify(results));
  assert.ok(results.every(r => r.botsAlive >= 1), 'at least one bot should remain in the battle royale each round');
  assert.ok(results.every(r => r.selfDeaths <= 1), 'self-inflicted deaths should remain rare in each seeded round');
});

test('AI predicts chain-triggered early detonation when checking escape routes', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Bot' },
  ], { warmup: 0 });
  clearField(game);
  setPos(game, 'human', 5, 5);
  setPos(game, 'b1', 2, 5);
  game.players.get('human').range = 3;
  game.players.get('b1').range = 3;
  assert.equal(game.placeBomb('human'), true);
  assert.equal(game.placeBomb('b1'), true);
  const bombs = [...game.bombs.values()];
  bombs.find(b => b.ownerId === 'human').fuse = 5;
  bombs.find(b => b.ownerId === 'b1').fuse = BOMB_FUSE_TICKS;
  const brain = new BotBrain('b1');
  brain.path = [[3, 5], [3, 4]];
  brain.escape = true;
  const danger = flameDangerMap(game, 'b1');
  assert.ok(danger.has('3,5'), 'chain reaction should mark the bot bomb blast lane as imminent');
  assert.equal(brain.pathInvalid(game, danger, new Set(), game.players.get('b1')), true);
});

test('AI resets stale waypoint direction when switching to an escape route', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Bot' },
  ], { warmup: 0 });
  const bot = game.players.get('b1');
  setPos(game, 'b1', 7, 6);
  const brain = new BotBrain('b1');
  // 模拟旧路径正朝下走，但新逃生路径第一格要求向上。
  brain._wp = '7,5';
  brain._pdx = 0;
  brain._pdy = 40;
  brain.setPath([[7, 5], [8, 5]], true);
  assert.deepEqual(brain.followPath(bot), ['up'], 'stale crossed state must not skip the first escape waypoint');
});


// Tactical AI port regression tests (BnbEmu TacticalBotBrain concepts).
import { TacticalBotBrain } from '../server/tactical-bot.js';

test('TacticalBotBrain evaluates enemy pressure and attacks from a safe firing lane', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Tactical Bot', isBot: true },
  ], { warmup: 0 });
  clearField(game);
  setPos(game, 'b1', 7, 6);
  setPos(game, 'human', 9, 6);
  const bot = game.players.get('b1');
  bot.range = 2;
  const brain = new TacticalBotBrain('b1');
  const action = brain.tryPlace(game, bot, 7, 6, new Set(), new Set());
  assert.ok(action && action.place, 'tactical AI should recognize a direct, escapable attack');
  assert.equal(brain.escape, true);
  assert.ok(brain.path.length > 0, 'the bot must commit to an escape route');
});

test('TacticalBotBrain values multi-box farming more when underpowered', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Tactical Bot', isBot: true },
  ], { warmup: 0 });
  const bot = game.players.get('b1');
  const brain = new TacticalBotBrain('b1');
  const farmNeed = brain.farmNeed(bot);
  bot.maxBombs = bot.caps.bombs;
  bot.range = bot.caps.range;
  bot.speed = bot.caps.speed;
  const matureNeed = brain.farmNeed(bot);
  assert.ok(farmNeed > matureNeed, 'early-game upgrades should have higher marginal value');
});

test('TacticalBotBrain finds a strategic attack position instead of only wandering', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Tactical Bot', isBot: true },
  ], { warmup: 0 });
  clearField(game);
  setPos(game, 'b1', 3, 3);
  setPos(game, 'human', 8, 3);
  const bot = game.players.get('b1');
  bot.range = 3;
  const brain = new TacticalBotBrain('b1');
  const path = brain.findObjective(game, bot, 3, 3, new Set());
  assert.ok(Array.isArray(path) && path.length > 0, 'a safe route to a firing position should be planned');
});


test('Tactical AI survives a moving human opponent simulation without decision errors', () => {
  let seed = 7319;
  const random = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const defs = [{ id: 'human', name: 'Moving Human', char: 'baobao' }];
  for (let i = 1; i <= 5; i++) defs.push({ id: `b${i}`, name: `Tactical ${i}`, isBot: true, char: i % 2 ? 'baobao' : 'haidao' });
  const game = new Game(defs, { warmup: 0, random });
  const brains = [...game.players.values()].filter(p => p.isBot).map(p => new TacticalBotBrain(p.id));
  let placements = 0;
  let selfDeaths = 0;
  let totalDeaths = 0;
  let previousAlive = new Map([...game.players].map(([id,p]) => [id,p.alive]));
  for (let tick = 0; tick < 1800 && !game.over; tick++) {
    if (tick % 15 === 0) {
      const dirs = ['up', 'right', 'down', 'left'];
      game.setInput('human', [dirs[Math.floor(random() * dirs.length)]]);
    }
    for (const brain of brains) {
      const action = brain.decide(game);
      assert.ok(action && Array.isArray(action.dirs));
      game.setInput(brain.id, action.dirs);
      if (action.place && game.placeBomb(brain.id)) placements++;
      if (action.use) game.useItem(brain.id);
    }
    game.tick();
    for (const p of game.players.values()) {
      if (previousAlive.get(p.id) && !p.alive) {
        totalDeaths++;
        const x = Math.floor(p.x / TILE), y = Math.floor(p.y / TILE);
        const source = game.explosions.find(e => e.cells.some(([fx,fy]) => fx === x && fy === y));
        if (p.isBot && source?.ownerId === p.id) selfDeaths++;
      }
      previousAlive.set(p.id, p.alive);
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
    }
  }
  console.log('TACTICAL_MOVING_HUMAN_METRICS', JSON.stringify({
    placements, selfDeaths, totalDeaths,
    botsAlive: brains.filter(b => game.players.get(b.id).alive).length,
    ticks: game.tickCount,
  }));
  assert.ok(placements >= 5, `tactical bots should actively place bombs; got ${placements}`);
  assert.ok(selfDeaths <= 1, `self-inflicted deaths should remain rare; got ${selfDeaths}`);
});


test('最高难度：五个人机开局第一轮都主动炸箱', () => {
  const defs = [{ id: 'human', name: 'Human' }];
  for (let i = 1; i <= 5; i++) defs.push({ id: `b${i}`, name: `Bot ${i}`, isBot: true });
  const game = new Game(defs, { warmup: 0, random: () => 0.99 });
  const brains = [...game.players.values()].filter(p => p.isBot).map(p => new TacticalBotBrain(p.id));
  const firstActions = brains.map(brain => ({ id: brain.id, action: brain.decide(game) }));
  assert.ok(firstActions.every(x => x.action.place),
    `every bot must place an opening bomb; got ${JSON.stringify(firstActions)}`);
});

test('最高难度：人机沿目标路线移动时也会主动寻找炸箱机会', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Tactical Bot', isBot: true },
  ], { warmup: 0 });
  clearField(game);
  setPos(game, 'b1', 7, 6);
  setPos(game, 'human', 12, 10);
  game.grid[6][8] = 2;
  const brain = new TacticalBotBrain('b1');
  brain.setPath([[7, 5], [8, 5]], false);
  const action = brain.decide(game);
  assert.ok(action.place, 'the bot must interrupt normal pathing to take a safe box-bombing opportunity');
  assert.equal(brain.escape, true);
});
