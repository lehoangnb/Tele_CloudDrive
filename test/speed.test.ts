import assert from 'node:assert/strict';
import { test } from 'node:test';
import { roughly, Speed } from '../web/src/speed.ts';

test('upload speed follows the last five seconds', () => {
  const s = new Speed(0);
  s.add(1000);
  assert.equal(s.tick(1000), 1000);
  for (let at = 2000; at <= 10_000; at += 1000) {
    s.add(3000);
    s.tick(at);
  }
  assert.equal(s.tick(10_000), 3000, 'the slow start is forgotten');
  let last = 0;
  for (let at = 11_000; at <= 15_000; at += 1000) last = s.tick(at);
  assert.equal(last, 0, 'a stalled upload drops to zero');
});

test('upload speed stays right when timers are slowed down', () => {
  const s = new Speed(0);
  s.tick(1000);
  s.add(120_000);
  assert.equal(s.tick(61_000), 2000);
});

test('time left waits for a few seconds, then follows a steadier average than the speed', () => {
  const s = new Speed(0);
  s.add(1000);
  s.tick(1000);
  assert.equal(s.left(10_000), undefined, 'too early to say');
  for (let at = 2000; at <= 20_000; at += 1000) {
    s.add(1000);
    s.tick(at);
  }
  assert.equal(s.left(10_000), 10);
  assert.equal(s.left(0), undefined);
  for (let at = 21_000; at <= 30_000; at += 1000) s.tick(at);
  assert.equal(s.tick(30_000), 0);
  assert.equal(s.left(10_000), 20, 'a pause makes it longer, not unknown');
  for (let at = 31_000; at <= 40_000; at += 1000) s.tick(at);
  assert.equal(s.left(10_000), undefined, 'nothing has moved for a long while');
});

test('time left is rounded to what an estimate can claim', () => {
  assert.deepEqual(roughly(0.2), [[5, 'second']]);
  assert.deepEqual(roughly(31), [[35, 'second']]);
  assert.deepEqual(roughly(56), [[1, 'minute']]);
  assert.deepEqual(roughly(200), [[4, 'minute']]);
  assert.deepEqual(roughly(59.5 * 60), [[1, 'hour']]);
  assert.deepEqual(roughly(7500), [[2, 'hour'], [5, 'minute']]);
  assert.deepEqual(roughly(9.99 * 3600), [[10, 'hour']]);
  assert.deepEqual(roughly(11.2 * 3600), [[12, 'hour']]);
  assert.deepEqual(roughly(50 * 3600), [[3, 'day']]);
});
