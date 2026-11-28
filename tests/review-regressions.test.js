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

  it('starts a fresh session when switching between simulated and live fixes', () => {
    const engine = new TelemetryEngine();
    const t0 = 1000000;
    engine.updateCompassHeading(123);

    // Airplane-speed simulator fixes near San Francisco
    for (let i = 0; i < 3; i++) {
      engine.processPosition(
        {
          coords: { latitude: 37.7955 + i * 0.0025, longitude: -122.3937, accuracy: 4, speed: 280 },
          timestamp: t0 + i * 1000,
          isSimulated: true,
        },
        t0 + i * 1000
      );
    }
    const simSnap = engine.getSnapshot(t0 + 2000);
    assert.ok(simSnap.maxSpeedMps >= 280);
    assert.ok(simSnap.totalDistanceMeters > 0);
    engine.pause(t0 + 2500);

    // Live fix from a different city a few seconds later (within the 15s gap window)
    const live = engine.processPosition(
      {
        coords: { latitude: 51.5074, longitude: -0.1278, accuracy: 5, speed: null },
        timestamp: t0 + 5000,
      },
      t0 + 5000
    );
    assert.equal(live.sessionResetBySourceSwitch, true);
    assert.equal(live.isSimulated, false);
    assert.equal(live.speedMps, 0);
    assert.equal(live.maxSpeedMps, 0);
    assert.equal(live.avgSpeedMps, 0);
    assert.equal(live.totalDistanceMeters, 0);
    assert.equal(live.elapsedMs, 0);
    assert.equal(live.history.length, 1);
    assert.equal(engine.compassHeadingDeg, 123);

    // Subsequent live fixes are measured normally and no longer flagged as a reset.
    const next = engine.processPosition(
      {
        coords: { latitude: 51.5074, longitude: -0.1278, accuracy: 5, speed: 1.5 },
        timestamp: t0 + 6000,
      },
      t0 + 6000
    );
    assert.equal(next.sessionResetBySourceSwitch, false);
    assert.equal(next.speedSource, 'doppler');
    assert.ok(Math.abs(next.maxSpeedMps - 1.5) < 1e-9);
    assert.ok(next.totalDistanceMeters < 10);

    // Switching back to the simulator also starts a fresh session.
    const backToSim = engine.processPosition(
      {
        coords: { latitude: 37.7955, longitude: -122.3937, accuracy: 4, speed: 10 },
        timestamp: t0 + 7000,
        isSimulated: true,
      },
      t0 + 7000
    );
    assert.equal(backToSim.sessionResetBySourceSwitch, true);
    assert.equal(backToSim.totalDistanceMeters, 0);
    assert.equal(backToSim.maxSpeedMps, 10);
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
