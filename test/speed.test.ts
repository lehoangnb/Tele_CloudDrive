import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Speed } from '../web/src/speed.ts';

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
