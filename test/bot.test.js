// Bot AI regression and simulation tests
import test from 'node:test';
import assert from 'node:assert/strict';
import { Game, TILE, BOMB_FUSE_TICKS } from '../server/game.js';
import { BotBrain } from '../server/bot.js';
import { EMPTY, ROWS, COLS } from '../server/map.js';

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
  let placeActions = 0;
  let failedPlacements = 0;
  let decisions = 0;
  const firstActions = [];
  for (let tick = 0; tick < 1200 && !game.over; tick++) {
    for (const brain of brains) {
      const act = brain.decide(game);
      if (tick === 0) {
        const p = game.players.get(brain.id);
        const tx = Math.floor(p.x / TILE), ty = Math.floor(p.y / TILE);
        console.error('BOT_START', brain.id, { tile: [tx,ty], neighbors: [[1,0],[-1,0],[0,1],[0,-1]].map(([dx,dy]) => game.grid[ty+dy]?.[tx+dx]), targetTile: brain.path[0], targetValue: brain.path[0] ? game.grid[brain.path[0][1]][brain.path[0][0]] : null, collisionAhead: game.collides(game.players.get(brain.id), p.x, p.y - 5), act, path: brain.path });
      }
      assert.ok(Array.isArray(act.dirs), 'directions must be an array');
      assert.ok(act.dirs.every(d => ['up','down','left','right'].includes(d)), 'only legal directions');
      game.setInput(brain.id, act.dirs);
      if (act.place) {
        placeActions++;
        const placed = game.placeBomb(brain.id);
        if (placed) placements++;
        else failedPlacements++;
        if (firstActions.length < 20) {
          const p = game.players.get(brain.id);
          firstActions.push({ id: brain.id, x: p.x, y: p.y, tile: [Math.floor(p.x/TILE), Math.floor(p.y/TILE)], placed, path: brain.path.slice(0,3) });
        }
      }
      if (act.use) game.useItem(brain.id);
      decisions++;
    }
    game.tick();
  }
  const movedBots = brains.filter(brain => {
    const p = game.players.get(brain.id);
    const [x,y] = initial.get(brain.id);
    return Math.abs(p.x-x) + Math.abs(p.y-y) > 20;
  }).length;
  assert.equal(decisions, 6000, 'all five bots should decide on every simulated tick');
  assert.ok(movedBots >= 3, `at least three bots should move; moved=${movedBots}`);
  assert.ok(placements > 0, `bots should place at least one bomb; actions=${placeActions}, failed=${failedPlacements}, first=${JSON.stringify(firstActions)}, positions=${JSON.stringify(brains.map(brain => { const p=game.players.get(brain.id); return {id:p.id,x:p.x,y:p.y,dirs:p.dirs,path:brain.path,escape:brain.escape,stuck:brain.stuck,collideUp:game.collides(p,p.x,p.y-5),collideDown:game.collides(p,p.x,p.y+5),row:game.grid.slice(Math.max(0,Math.floor(p.y/TILE)-1),Math.floor(p.y/TILE)+2).map(r=>r[Math.floor(p.x/TILE)])}; })) }`);
  assert.ok([...game.players.values()].every(p => Number.isFinite(p.x) && Number.isFinite(p.y)), 'all player coordinates remain finite');
});

test('AI tactical placement always checks a reachable escape route', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Bot' },
  ], { warmup: 0 });
  clearField(game);
  setPos(game, 'b1', 3, 3);
  setPos(game, 'human', 5, 3);
  const bot = game.players.get('b1');
  bot.range = 3;
  const brain = new BotBrain('b1');
  brain.updateEnemyTracks(game);
  const act = brain.tryPlace(game, bot, 3, 3, new Set(), new Set());
  assert.ok(act === null || act.place === true || act.use === true);
  if (act) {
    assert.ok(brain.path.length > 0, 'a placement action must have a planned escape path');
    assert.equal(brain.escape, true);
  }
});
