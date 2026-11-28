/**
 * @fileoverview Regression tests for issues found during code review:
 *  - Watchdog decay must start at the 4s staleness boundary (no abrupt drop on first stale tick).
 *  - Switching between simulated and live fixes must not inject "teleport" distance/speed.
 *  - WakeLockManager must not leak a sentinel when release() races a pending request().
 * Run with: node --test tests/
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { TelemetryEngine } from '../js/telemetry-engine.js';
import { WakeLockManager } from '../js/wake-lock.js';

describe('Review regressions: TelemetryEngine', () => {
  it('decays velocity from the 4s stale boundary instead of from the last fix time', () => {
    const engine = new TelemetryEngine();
    const t0 = 1000000;
    engine.processPosition(
      { coords: { latitude: 0, longitude: 0, accuracy: 4, speed: 20 }, timestamp: t0 },
      t0
    );

    // First stale tick 250ms after the 4s boundary: expect ~0.2s of decay (0.55^0.2 ≈ 0.887),
    // not ~4.25s of decay (0.55^4.25 ≈ 0.079).
    const snap = engine.tickWatchdog(t0 + 4250);
    assert.equal(snap.isStale, true);
    assert.ok(snap.speedMps > 17, `expected gentle decay, got ${snap.speedMps}`);

    // Continued ticks keep decaying smoothly.
    const later = engine.tickWatchdog(t0 + 4500);
    assert.ok(later.speedMps < snap.speedMps);
  });

  it('does not add distance or speed spikes when switching between simulated and live fixes', () => {
    const engine = new TelemetryEngine();
    const t0 = 1000000;

    // Simulator fixes near San Francisco
    engine.processPosition(
      {
        coords: { latitude: 37.7955, longitude: -122.3937, accuracy: 4, speed: 20 },
        timestamp: t0,
        isSimulated: true,
      },
      t0
    );
    engine.processPosition(
      {
        coords: { latitude: 37.7957, longitude: -122.3935, accuracy: 4, speed: 20 },
        timestamp: t0 + 1000,
        isSimulated: true,
      },
      t0 + 1000
    );
    const distBefore = engine.getSnapshot(t0 + 1000).totalDistanceMeters;
    engine.pause(t0 + 2000);

    // Live fix from a different city a few seconds later (within the 15s gap window)
    const live = engine.processPosition(
      {
        coords: { latitude: 51.5074, longitude: -0.1278, accuracy: 5, speed: null },
        timestamp: t0 + 5000,
      },
      t0 + 5000
    );
    assert.equal(live.totalDistanceMeters, distBefore);
    assert.equal(live.speedMps, 0);

    // Subsequent live fixes are measured normally.
    const next = engine.processPosition(
      {
        coords: { latitude: 51.5074, longitude: -0.1278, accuracy: 5, speed: 1.5 },
        timestamp: t0 + 6000,
      },
      t0 + 6000
    );
    assert.equal(next.speedSource, 'doppler');
    assert.ok(next.totalDistanceMeters - distBefore < 10);
  });
});

describe('Review regressions: WakeLockManager', () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  afterEach(() => {
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  function installFakeWakeLock() {
    const sentinels = [];
    let resolvers = [];
    const fake = {
      wakeLock: {
        request: () =>
          new Promise((resolve) => {
            resolvers.push(() => {
              const listeners = [];
              const s = {
                released: false,
                async release() {
                  if (this.released) return;
                  this.released = true;
                  listeners.forEach((fn) => fn());
                },
                addEventListener(_type, fn) {
                  listeners.push(fn);
                },
              };
              sentinels.push(s);
              resolve(s);
            });
          }),
      },
    };
    Object.defineProperty(globalThis, 'navigator', { value: fake, configurable: true, writable: true });
    return {
      sentinels,
      resolveAll() {
        const pending = resolvers;
        resolvers = [];
        pending.forEach((r) => r());
      },
      pendingCount: () => resolvers.length,
    };
  }

  it('releases a sentinel that resolves after release() was called', async () => {
    const fake = installFakeWakeLock();
    const wl = new WakeLockManager();

    const reqPromise = wl.request();
    await wl.release();
    fake.resolveAll();
    const acquired = await reqPromise;

    assert.equal(acquired, false);
    assert.equal(fake.sentinels.length, 1);
    assert.equal(fake.sentinels[0].released, true);
    assert.equal(wl.getStatus().active, false);
  });

  it('coalesces concurrent requests into a single sentinel', async () => {
    const fake = installFakeWakeLock();
    const wl = new WakeLockManager();

    const a = wl.request();
    const b = wl.request();
    assert.equal(fake.pendingCount(), 1);
    fake.resolveAll();
    assert.deepEqual(await Promise.all([a, b]), [true, true]);
    assert.equal(fake.sentinels.length, 1);
    assert.equal(wl.getStatus().active, true);

    await wl.release();
    assert.equal(fake.sentinels[0].released, true);
    assert.equal(wl.getStatus().active, false);
  });
});
