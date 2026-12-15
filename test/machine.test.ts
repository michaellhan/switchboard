import { test } from 'node:test';
import assert from 'node:assert/strict';
import { meminfoFree, jpegCommand, sandboxWorks, freeMemPct, normalCores, cpuLoad } from '../src/machine.ts';

test('free memory on Linux counts what the kernel could hand out', () => {
  assert.equal(meminfoFree('MemTotal:        8000000 kB\nMemFree:          400000 kB\nMemAvailable:    6000000 kB\n'), 75);
  assert.equal(meminfoFree('nothing here'), 50);
  const now = freeMemPct();
  assert.ok(now >= 0 && now <= 100);
});

test('low-priority jobs do not make a Mac busy', () => {
  assert.equal(normalCores(' 402.6 10\n  88.5 15\n  50.0  0\n  25.0 -5\n\n'), 0.75);
  const now = cpuLoad();
  assert.ok(now >= 0 && Number.isFinite(now));
});

test('pictures are shrunk with sips on a Mac and ImageMagick on a server', () => {
  assert.equal(jpegCommand('/a.heic', '/a.jpg', true)[0], '/usr/bin/sips');
  const [cmd, args] = jpegCommand('/a.heic', '/a.jpg', false);
  assert.equal(cmd, 'convert');
  assert.deepEqual([args[0], args.at(-1)], ['/a.heic[0]', 'jpeg:/a.jpg']);
});

test('a machine whose agents can be sandboxed says so', { skip: process.platform !== 'darwin' }, () => assert.equal(sandboxWorks(), true));
