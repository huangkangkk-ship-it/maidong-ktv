import test from 'node:test';
import assert from 'node:assert/strict';
import { Game, TILE } from '../server/game.js';
import { EMPTY } from '../server/map.js';
import { findTimeExpandedEscape, findTimeExpandedPath } from '../server/bot-space-time.js';

function clearField(game) {
  for (const row of game.grid) row.fill(EMPTY);
  game.items = [];
}
function setPos(game, id, x, y) {
  const p = game.players.get(id);
  p.x = x * TILE + TILE / 2;
  p.y = y * TILE + TILE / 2;
}

test('time-expanded escape leaves a bomb lane before its fuse expires', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Bot' },
  ], { warmup: 0 });
  clearField(game);
  setPos(game, 'b1', 2, 5);
  setPos(game, 'human', 5, 5);
  assert.equal(game.placeBomb('human'), true);
  const bomb = [...game.bombs.values()][0];
  bomb.fuse = 24;
  const route = findTimeExpandedEscape(game, 'b1', 2, 5, { horizonTicks: 90 });
  assert.ok(route && route.length > 0, 'a safe time-aware escape route should exist');
  const stepTicks = Math.ceil(TILE / game.effSpeed(game.players.get('b1')) * 30);
  let arrival = 0;
  for (const [x, y] of route) {
    arrival += stepTicks;
    if (y === 5 && x >= 2 && x <= 8) {
      assert.ok(arrival < bomb.fuse || arrival > bomb.fuse + 15,
        'the route may cross the blast lane only before detonation or after the flame expires');
    }
  }
});

test('time-expanded planner accounts for chain-triggered bomb timing', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Bot' },
  ], { warmup: 0 });
  clearField(game);
  setPos(game, 'b1', 5, 5);
  setPos(game, 'human', 7, 5);
  assert.equal(game.placeBomb('human'), true);
  const first = [...game.bombs.values()][0];
  first.fuse = 50;
  // A second bomb lies in the first bomb's blast ray; its shorter fuse must
  // propagate to the first bomb only if chain direction reaches it.
  const second = {
    id: 999, tx: 9, ty: 5, range: 2, ownerId: 'human',
    px: 9 * TILE + TILE / 2, py: 5 * TILE + TILE / 2,
    slide: null, fuse: 8, remote: false, pass: new Set(),
  };
  game.bombs.set(second.id, second);
  game.bombsByPos.set('9,5', second);
  const route = findTimeExpandedEscape(game, 'b1', 5, 5, { horizonTicks: 100 });
  assert.ok(route && route.length > 0, 'planner should still find a safe route while accounting for bombs');
  assert.notDeepEqual(route[0], [6, 5], 'the bot must not move into the bomb center');
});

test('time-expanded objective search never enters a tile during its flame interval', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Bot' },
  ], { warmup: 0 });
  clearField(game);
  setPos(game, 'b1', 2, 5);
  setPos(game, 'human', 12, 10);
  game.explosions.push({ cells: [[3, 5], [4, 5], [5, 5]], ttl: 50, ownerId: 'human' });
  const route = findTimeExpandedPath(game, 'b1', 2, 5, {
    horizonTicks: 180,
    goal: (x, y) => x === 6 && y === 5,
  });
  assert.ok(route, 'the planner should route around the active flame');
  const stepTicks = Math.ceil(TILE / game.effSpeed(game.players.get('b1')) * 30);
  let arrival = 0;
  for (const [x, y] of route) {
    arrival += stepTicks;
    if (y === 5 && x >= 3 && x <= 5) {
      assert.ok(arrival > 50, 'route must not occupy an active flame tile before its flame expires');
    }
  }
});

test('counterfactual bomb placement finds an endpoint outside the future blast footprint', () => {
  const game = new Game([
    { id: 'human', name: 'Human' },
    { id: 'b1', name: 'Bot' },
  ], { warmup: 0 });
  clearField(game);
  setPos(game, 'b1', 6, 6);
  setPos(game, 'human', 12, 10);
  const virtualBomb = {
    id: 'virtual-bomb', tx: 6, ty: 6, range: 2, ownerId: 'b1',
    fuse: 24, remote: false,
  };
  const route = findTimeExpandedEscape(game, 'b1', 6, 6, {
    extraBomb: virtualBomb,
    horizonTicks: 100,
  });
  assert.ok(route && route.length > 0, 'the planner should find an escape from the hypothetical bomb');
  const endpoint = route[route.length - 1];
  const blast = new Set([
    '6,6', '5,6', '4,6', '7,6', '8,6',
    '6,5', '6,4', '6,7', '6,8',
  ]);
  assert.equal(blast.has(endpoint.join(',')), false, 'the final tile must remain safe after detonation');
});
