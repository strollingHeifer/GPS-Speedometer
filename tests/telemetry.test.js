/**
 * @fileoverview Behavioral Test Suite for GPS Speedometer.
 * Covers TelemetryEngine, compass heading math, ThresholdAlertController,
 * WakeLockManager, developer simulator/unlock, and DOM/PWA referential integrity.
 * Run with: node --test tests/*.test.js
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  TelemetryEngine,
  computeCompassHeading,
  computeShortestRotationAngle,
} from '../js/telemetry-engine.js';
import { ThresholdAlertController } from '../js/alerts.js';
import { WakeLockManager } from '../js/wake-lock.js';
import { TelemetrySimulator, createTapUnlockDetector } from '../js/simulator.js';

describe('TelemetryEngine', () => {
  it('prioritizes hardware GNSS Doppler speed when coords.speed >= 0', () => {
    const engine = new TelemetryEngine();
    const t0 = 1000000;
    const snap = engine.processPosition(
      {
        coords: {
          latitude: 37.7749,
          longitude: -122.4194,
          accuracy: 4.0,
          speed: 15.5,
          heading: 90,
          altitude: 25,
        },
        timestamp: t0,
      },
      t0
    );

    assert.equal(snap.speedSource, 'doppler');
    assert.ok(Math.abs(snap.speedMps - 15.5) < 1e-6);
    assert.ok(Math.abs(snap.maxSpeedMps - 15.5) < 1e-6);
  });

  it('falls back to accuracy-gated Haversine with EMA smoothing when coords.speed is null', () => {
    const engine = new TelemetryEngine();
    const t0 = 1000000;

    engine.processPosition(
      { coords: { latitude: 0, longitude: 0, accuracy: 5.0, speed: null }, timestamp: t0 },
      t0
    );

    // Move ~20m North in 1s (~20 m/s), exceeding accuracy gate
    const dLat20m = 20 / 111195.08;
    const snap1 = engine.processPosition(
      { coords: { latitude: dLat20m, longitude: 0, accuracy: 5.0, speed: null }, timestamp: t0 + 1000 },
      t0 + 1000
    );
    assert.equal(snap1.speedSource, 'haversine');
    assert.ok(Math.abs(snap1.speedMps - 20.0) < 0.2);

    // Next fix moves ~30m North in 1s: smoothed between prior 20 m/s and raw 30 m/s
    const snap2 = engine.processPosition(
      {
        coords: { latitude: dLat20m * 2.5, longitude: 0, accuracy: 5.0, speed: null },
        timestamp: t0 + 2000,
      },
      t0 + 2000
    );
    assert.ok(snap2.speedMps > 20.5 && snap2.speedMps < 29.5, `Expected smoothed speed, got ${snap2.speedMps}`);
  });

  it('clamps stationary jitter (< 0.45 m/s within accuracy circle) to 0.0 m/s', () => {
    const engine = new TelemetryEngine();
    const t0 = 1000000;
    const snap = engine.processPosition(
      {
        coords: { latitude: 37.7749, longitude: -122.4194, accuracy: 6.0, speed: 0.32 },
        timestamp: t0,
      },
      t0
    );

    assert.equal(snap.speedMps, 0);
  });

  it('rejects urban-canyon multipath velocity spikes (> 15 m/s² with accuracy > 15m)', () => {
    const engine = new TelemetryEngine();
    const t0 = 1000000;

    engine.processPosition(
      { coords: { latitude: 37.7749, longitude: -122.4194, accuracy: 4.0, speed: 10.0 }, timestamp: t0 },
      t0
    );

    // 1s later, multipath reflection reports 45 m/s with degraded 28m accuracy
    const spikeSnap = engine.processPosition(
      {
        coords: { latitude: 37.775, longitude: -122.4194, accuracy: 28.0, speed: 45.0 },
        timestamp: t0 + 1000,
      },
      t0 + 1000
    );

    assert.equal(spikeSnap.spikeRejected, true);
    assert.equal(spikeSnap.speedMps, 10.0);
    assert.equal(spikeSnap.maxSpeedMps, 10.0);
  });

  it('rejects Haversine multipath coordinate spikes without corrupting trip distance', () => {
    const engine = new TelemetryEngine();
    const t0 = 1000000;
    const dLat10m = 10 / 111195.08;

    engine.processPosition(
      { coords: { latitude: 0, longitude: 0, accuracy: 4.0, speed: null }, timestamp: t0 },
      t0
    );
    const snap1 = engine.processPosition(
      { coords: { latitude: dLat10m, longitude: 0, accuracy: 4.0, speed: null }, timestamp: t0 + 1000 },
      t0 + 1000
    );
    assert.ok(Math.abs(snap1.speedMps - 10.0) < 0.2);

    // Multipath reflection jumps +60m in 1s with 25m accuracy
    const dLat60m = 60 / 111195.08;
    const spikeSnap = engine.processPosition(
      { coords: { latitude: dLat60m, longitude: 0, accuracy: 25.0, speed: null }, timestamp: t0 + 2000 },
      t0 + 2000
    );
    assert.equal(spikeSnap.spikeRejected, true);
    assert.ok(Math.abs(spikeSnap.speedMps - 10.0) < 0.2);

    // Returns to true road path at +20m
    const snapAfter = engine.processPosition(
      {
        coords: { latitude: dLat10m * 2, longitude: 0, accuracy: 4.0, speed: null },
        timestamp: t0 + 3000,
      },
      t0 + 3000
    );
    assert.equal(snapAfter.spikeRejected, false);
    assert.ok(Math.abs(snapAfter.totalDistanceMeters - 20.0) < 0.5);
  });

  it('locks onto sustained aviation speeds (~1100 km/h) when starting tracking mid-flight with cabin accuracy > 15m', () => {
    const engine = new TelemetryEngine();

    engine.processPosition(
      { coords: { latitude: 48.0, longitude: 11.0, accuracy: 24.0, speed: null, heading: 90 }, timestamp: 1000 },
      1000
    );
    // First high-speed jump is held as a candidate
    const snap2 = engine.processPosition(
      { coords: { latitude: 48.0, longitude: 11.0041, accuracy: 24.0, speed: 305.0, heading: 90 }, timestamp: 2000 },
      2000
    );
    assert.equal(snap2.spikeRejected, true);

    // Consecutive fix confirms sustained 305.5 m/s -> locks onto flight speed
    const snap3 = engine.processPosition(
      { coords: { latitude: 48.0, longitude: 11.0082, accuracy: 24.0, speed: 305.5, heading: 90 }, timestamp: 3000 },
      3000
    );
    assert.equal(snap3.spikeRejected, false);
    assert.ok(Math.abs(snap3.speedMps - 305.5) < 0.1);
  });

  it('decays stale fixes gently from the 4s boundary and guards against background tab gaps (dt > 15s)', () => {
    const engine = new TelemetryEngine();
    const t0 = 1000000;

    engine.processPosition(
      { coords: { latitude: 0, longitude: 0, accuracy: 4.0, speed: 20.0 }, timestamp: t0 },
      t0
    );

    // First stale tick 250ms past the 4s boundary decays gently (not from t0)
    const firstStale = engine.tickWatchdog(t0 + 4250);
    assert.equal(firstStale.isStale, true);
    assert.ok(firstStale.speedMps > 17 && firstStale.speedMps < 20, `Expected gentle decay, got ${firstStale.speedMps}`);

    // Continued stale ticks keep decaying smoothly
    const laterStale = engine.tickWatchdog(t0 + 5000);
    assert.ok(laterStale.speedMps < firstStale.speedMps && laterStale.speedMps > 0);

    // Returning after a 25s background gap with coords.speed = null does not spike distance or speed
    const gapSnap = engine.processPosition(
      { coords: { latitude: 0.01, longitude: 0, accuracy: 5.0, speed: null }, timestamp: t0 + 25000 },
      t0 + 25000
    );
    assert.equal(gapSnap.isStale, false);
    assert.equal(gapSnap.speedMps, 0);
    assert.equal(gapSnap.totalDistanceMeters, 0);
  });

  it('zeroes live speed on pause() while preserving stats and excluding paused intervals from elapsed time, distance, and average speed', () => {
    const engine = new TelemetryEngine();
    const t0 = 1000000;
    // ~10 m/s due north at the equator: 1 s step ≈ 0.00009° latitude
    const fixAt = (t, lat) =>
      engine.processPosition(
        { coords: { latitude: lat, longitude: 0, accuracy: 4, speed: 10 }, timestamp: t },
        t
      );

    for (let i = 0; i <= 5; i++) {
      fixAt(t0 + i * 1000, i * 0.00009);
    }
    const beforePause = engine.getSnapshot(t0 + 5000);
    assert.equal(beforePause.elapsedMs, 5000);
    assert.ok(Math.abs(beforePause.avgSpeedMps - 10) < 0.2);

    // Pause freezes elapsed time and zeroes live speed without losing session stats
    const paused = engine.pause(t0 + 6000);
    assert.equal(paused.speedMps, 0);
    assert.equal(paused.speedSource, 'none');
    assert.equal(paused.maxSpeedMps, 10);
    assert.equal(paused.totalDistanceMeters, beforePause.totalDistanceMeters);
    assert.equal(paused.elapsedMs, 6000);
    assert.equal(engine.getSnapshot(t0 + 16000).elapsedMs, 6000);

    // Resume after a 10s pause (below the 15s background-gap threshold) while moving ~100m:
    // paused interval and movement during it are excluded
    const resumed = fixAt(t0 + 16000, 15 * 0.00009);
    assert.equal(resumed.elapsedMs, 6000);
    assert.equal(resumed.totalDistanceMeters, beforePause.totalDistanceMeters);
    assert.ok(Math.abs(resumed.avgSpeedMps - beforePause.avgSpeedMps) < 1e-9);

    // Tracking resumes normally afterward
    const next = fixAt(t0 + 17000, 16 * 0.00009);
    assert.equal(next.elapsedMs, 7000);
    assert.ok(next.totalDistanceMeters > resumed.totalDistanceMeters);
    assert.ok(Math.abs(next.avgSpeedMps - 10) < 0.2);

    // Reset clears accumulated time
    engine.reset(t0 + 20000);
    assert.equal(engine.getSnapshot(t0 + 25000).elapsedMs, 0);
  });

  it('starts a fresh session when switching between simulated and live fixes while retaining compass heading', () => {
    const engine = new TelemetryEngine();
    const t0 = 1000000;
    engine.updateCompassHeading(123);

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
    assert.equal(live.headingDeg, 123);
    assert.equal(live.headingSource, 'Compass');

    // Subsequent live fixes are measured normally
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

    // Switching back to the simulator also starts a fresh session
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

  it('manages hybrid compass heading (Compass -> GPS COG -> Last Course)', () => {
    const engine = new TelemetryEngine();
    const t0 = 1000000;

    // Stationary before any GPS movement -> device magnetometer Compass
    engine.updateCompassHeading(215);
    let snap = engine.getSnapshot(t0);
    assert.equal(snap.headingDeg, 215);
    assert.equal(snap.headingSource, 'Compass');
    assert.equal(snap.headingCardinal, 'SW');

    // Moving >= 0.8 m/s with valid GPS course -> switches to GPS COG
    snap = engine.processPosition(
      {
        coords: { latitude: 37.7749, longitude: -122.4194, accuracy: 4.0, speed: 12.0, heading: 90 },
        timestamp: t0 + 1000,
      },
      t0 + 1000
    );
    assert.equal(snap.headingDeg, 90);
    assert.equal(snap.headingSource, 'GPS COG');
    assert.equal(snap.headingCardinal, 'E');

    // Stopping (< 0.8 m/s) -> retains Last Course
    snap = engine.processPosition(
      {
        coords: { latitude: 37.7749, longitude: -122.4194, accuracy: 4.0, speed: 0.0, heading: null },
        timestamp: t0 + 2000,
      },
      t0 + 2000
    );
    assert.equal(snap.headingDeg, 90);
    assert.equal(snap.headingSource, 'Last Course');
  });

  it('classifies signal confidence tier and GNSS lock state across accuracy, cadence, altitude, and staleness', () => {
    const cases = [
      {
        name: 'high-precision 3D Doppler',
        dtMs: 1000,
        coords: { accuracy: 3.5, altitude: 42, speed: 15 },
        ageMs: 0,
        tier: 'excellent',
        lockState: '3d-doppler',
      },
      {
        name: 'moderate 2D GNSS',
        dtMs: 2000,
        coords: { accuracy: 8.0, altitude: null, speed: null },
        ageMs: 0,
        tier: 'good',
        lockState: '2d-gnss',
      },
      {
        name: 'degraded multipath GNSS',
        dtMs: 4000,
        coords: { accuracy: 22.0, altitude: 15, speed: null },
        ageMs: 0,
        tier: 'fair',
        lockState: 'degraded-gnss',
      },
      {
        name: 'coarse network fallback',
        dtMs: 5000,
        coords: { accuracy: 48.0, altitude: null, speed: null },
        ageMs: 0,
        tier: 'poor',
        lockState: 'coarse-network',
      },
      {
        name: 'stale fix (>6s)',
        dtMs: 1000,
        coords: { accuracy: 3.5, altitude: 42, speed: 15 },
        ageMs: 7500,
        tier: 'poor',
        lockState: 'stale',
      },
    ];

    for (const c of cases) {
      const engine = new TelemetryEngine();
      const t0 = 1000000;
      const base = { latitude: 0, longitude: 0, ...c.coords };
      engine.processPosition({ coords: base, timestamp: t0 }, t0);
      engine.processPosition({ coords: base, timestamp: t0 + c.dtMs }, t0 + c.dtMs);
      const snap =
        c.ageMs > 0
          ? engine.tickWatchdog(t0 + c.dtMs + c.ageMs)
          : engine.getSnapshot(t0 + c.dtMs);
      assert.equal(snap.confidence.tier, c.tier, `${c.name}: confidence.tier`);
      assert.equal(snap.lockState.state, c.lockState, `${c.name}: lockState.state`);
    }
  });
});

describe('Compass Heading & Dial Unwrapping', () => {
  it('derives screen-relative compass heading from iOS webkitCompassHeading or absolute alpha', () => {
    const cases = [
      [{ webkitCompassHeading: 42 }, 0, 42],
      [{ webkitCompassHeading: -1 }, 0, null],
      [{ webkitCompassHeading: 10, alpha: 200, absolute: true }, 0, 10],
      [{ alpha: 90, absolute: true }, 0, 270],
      [{ alpha: 0, absolute: true }, 0, 0],
      [{ alpha: 90, absolute: false }, 0, null],
      [{ alpha: null, absolute: true }, 0, null],
      [null, 0, null],
      // Screen rotation offset (portrait, landscape, inverted, legacy -90, non-finite)
      [{ webkitCompassHeading: 0 }, 90, 90],
      [{ alpha: 0, absolute: true }, 270, 270],
      [{ webkitCompassHeading: 300 }, 90, 30],
      [{ webkitCompassHeading: 45 }, -90, 315],
      [{ webkitCompassHeading: 45 }, 180, 225],
      [{ webkitCompassHeading: 45 }, NaN, 45],
    ];

    for (const [event, screenAngle, expected] of cases) {
      assert.equal(computeCompassHeading(event, screenAngle), expected);
    }
  });

  it('unwraps dial rotation across the 0°/360° boundary along the shortest path', () => {
    assert.equal(computeShortestRotationAngle(null, 359), 359);
    assert.equal(computeShortestRotationAngle(359, 1), 361);
    assert.equal(computeShortestRotationAngle(361, 359), 359);
    assert.equal(computeShortestRotationAngle(0, 359), -1);
    assert.equal(computeShortestRotationAngle(-1, 0), 0);
    assert.equal(computeShortestRotationAngle(719, 1), 721);
    assert.equal(computeShortestRotationAngle(721, 0), 720);
  });
});

describe('ThresholdAlertController', () => {
  it('triggers above limit, holds within hysteresis band, reminds on cadence, and clears below band or when disabled', () => {
    const alerts = new ThresholdAlertController({
      hysteresisMps: 0.42,
      repeatIntervalMs: 10000,
    });
    const limitMps = 20.0;
    const t0 = 50000;

    // Below threshold
    let res = alerts.evaluate(19.8, limitMps, true, t0);
    assert.deepEqual(res, { isOverLimit: false, justTriggered: false, shouldRemind: false });

    // Crosses above threshold
    res = alerts.evaluate(20.3, limitMps, true, t0 + 1000);
    assert.deepEqual(res, { isOverLimit: true, justTriggered: true, shouldRemind: false });

    // Dips inside hysteresis band (19.7 > 20.0 - 0.42 = 19.58) -> holds without re-triggering
    res = alerts.evaluate(19.7, limitMps, true, t0 + 2000);
    assert.deepEqual(res, { isOverLimit: true, justTriggered: false, shouldRemind: false });

    // 10s elapsed while still over limit -> fires reminder
    res = alerts.evaluate(20.5, limitMps, true, t0 + 11000);
    assert.deepEqual(res, { isOverLimit: true, justTriggered: false, shouldRemind: true });

    // Drops below hysteresis band -> clears
    res = alerts.evaluate(19.55, limitMps, true, t0 + 12000);
    assert.deepEqual(res, { isOverLimit: false, justTriggered: false, shouldRemind: false });

    // Re-trigger then disable -> immediately clears
    alerts.evaluate(25.0, limitMps, true, t0 + 13000);
    res = alerts.evaluate(25.0, limitMps, false, t0 + 14000);
    assert.equal(res.isOverLimit, false);
  });
});

describe('WakeLockManager', () => {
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

describe('Developer Simulator & 5-Tap Unlock', () => {
  it('unlocks Demo Mode on 5 taps within 3 seconds and ignores slow taps', () => {
    let unlockedCount = 0;
    const detector = createTapUnlockDetector({
      requiredTaps: 5,
      windowMs: 3000,
      onUnlock: () => {
        unlockedCount += 1;
      },
    });

    assert.equal(detector(100), false);
    assert.equal(detector(300), false);
    assert.equal(detector(600), false);
    assert.equal(detector(900), false);
    assert.equal(unlockedCount, 0);

    // 5th tap outside 3000ms window from earlier taps does not unlock
    assert.equal(detector(4500), false);

    // 4 more rapid taps within 3s of 4500ms unlocks
    assert.equal(detector(4800), false);
    assert.equal(detector(5100), false);
    assert.equal(detector(5400), false);
    assert.equal(detector(5700), true);
    assert.equal(unlockedCount, 1);
  });

  it('emits valid simulated positions across all scenarios via start/stop lifecycle', () => {
    const received = [];
    const sim = new TelemetrySimulator({
      onPosition: (pos) => received.push(pos),
    });

    sim.setThresholdMps(25.0);
    for (const scenario of ['city', 'threshold', 'highway', 'airplane', 'tunnel', 'manual']) {
      received.length = 0;
      sim.start(scenario);
      sim.stop();

      assert.equal(received.length, 1, `Expected initial position for scenario ${scenario}`);
      const pos = received[0];
      assert.equal(pos.isSimulated, true);
      assert.equal(pos.scenario, scenario);
      if (scenario === 'tunnel') {
        assert.equal(pos.coords.speed, null);
      } else if (scenario === 'airplane') {
        assert.ok(pos.coords.speed > 200, 'Expected airplane speed > 200 m/s');
        assert.ok(pos.coords.altitude > 10000, 'Expected airplane altitude > 10,000 m');
      } else {
        assert.equal(typeof pos.coords.speed, 'number');
      }
    }
  });
});

describe('DOM & PWA Platform Integrity', () => {
  const rootDir = path.resolve(import.meta.dirname, '..');
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');

  it('verifies every DOM ID referenced in js/app.js exists in index.html', () => {
    const appJs = fs.readFileSync(path.join(rootDir, 'js/app.js'), 'utf8');

    const idRegex = /\$\('([^']+)'\)/g;
    let match;
    while ((match = idRegex.exec(appJs)) !== null) {
      const id = match[1];
      assert.ok(
        html.includes(`id="${id}"`),
        `DOM ID "${id}" referenced in js/app.js is missing from index.html`
      );
    }
  });

  it('verifies iOS/PWA icon contracts and that all manifest & service worker assets exist on disk', () => {
    // iOS ignores SVG apple-touch-icon and renders transparent PNG pixels as black
    const touchIconMatch = html.match(/<link[^>]*rel="apple-touch-icon"[^>]*href="([^"]+)"/);
    assert.ok(touchIconMatch, 'apple-touch-icon link missing from index.html');
    const touchIconHref = touchIconMatch[1];
    assert.match(touchIconHref, /\.png$/);
    const png = fs.readFileSync(path.join(rootDir, touchIconHref));
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(png.toString('ascii', 12, 16), 'IHDR');
    assert.equal(png[25], 2, 'apple-touch-icon PNG must be opaque RGB (no alpha channel)');

    // Manifest icons must exist and keep "any" and "maskable" purposes separate
    const manifest = JSON.parse(
      fs.readFileSync(path.join(rootDir, 'manifest.webmanifest'), 'utf8')
    );
    assert.ok(manifest.icons.length > 0);
    const purposes = manifest.icons.map((icon) => icon.purpose ?? 'any');
    assert.ok(purposes.every((p) => p === 'any' || p === 'maskable'), `combined purpose: ${purposes}`);
    assert.ok(purposes.includes('any'));
    assert.ok(purposes.includes('maskable'));
    for (const icon of manifest.icons) {
      assert.ok(
        fs.existsSync(path.join(rootDir, icon.src)),
        `Missing manifest icon: ${icon.src}`
      );
    }

    // cache.addAll() is atomic: a single missing file makes the entire SW install fail
    const sw = fs.readFileSync(path.join(rootDir, 'sw.js'), 'utf8');
    const list = sw.match(/APP_SHELL_ASSETS = \[([\s\S]*?)\]/)[1];
    const assets = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    assert.ok(assets.length > 0);
    for (const asset of assets) {
      if (asset === './') continue;
      assert.ok(
        fs.existsSync(path.join(rootDir, asset)),
        `Missing app shell asset: ${asset}`
      );
    }
  });
});
