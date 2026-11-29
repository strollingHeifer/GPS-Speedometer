/**
 * @fileoverview Regression tests for issues found during code review:
 *  - Watchdog decay must start at the 4s staleness boundary (no abrupt drop on first stale tick).
 *  - Switching between simulated and live fixes must not inject "teleport" distance/speed.
 *  - WakeLockManager must not leak a sentinel when release() races a pending request().
 * Run with: node --test tests/
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  TelemetryEngine,
  computeCompassHeading,
  computeShortestRotationAngle,
} from '../js/telemetry-engine.js';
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

  // ~10 m/s due north at the equator: 1 s step ≈ 0.00009° latitude
  const fixAt = (engine, t, lat) =>
    engine.processPosition(
      { coords: { latitude: lat, longitude: 0, accuracy: 4, speed: 10 }, timestamp: t },
      t
    );

  it('excludes paused time from elapsed time', () => {
    const engine = new TelemetryEngine();
    const t0 = 1000000;

    fixAt(engine, t0, 0);
    fixAt(engine, t0 + 5000, 0.00045);
    assert.equal(engine.getSnapshot(t0 + 5000).elapsedMs, 5000);

    // Pause at 6s: the clock freezes while paused.
    engine.pause(t0 + 6000);
    assert.equal(engine.getSnapshot(t0 + 6000).elapsedMs, 6000);
    assert.equal(engine.getSnapshot(t0 + 66000).elapsedMs, 6000);

    // Resume 60s later: counting continues from 6s, not from the first fix.
    fixAt(engine, t0 + 66000, 0.0009);
    assert.equal(engine.getSnapshot(t0 + 66000).elapsedMs, 6000);
    assert.equal(engine.getSnapshot(t0 + 70000).elapsedMs, 10000);

    // Multiple pauses accumulate correctly.
    engine.pause(t0 + 71000);
    fixAt(engine, t0 + 81000, 0.00099);
    assert.equal(engine.getSnapshot(t0 + 83000).elapsedMs, 13000);

    // Reset clears the accumulated time.
    engine.reset(t0 + 90000);
    assert.equal(engine.getSnapshot(t0 + 95000).elapsedMs, 0);
  });

  it('excludes a short pause from average speed and distance', () => {
    const engine = new TelemetryEngine();
    const t0 = 1000000;

    for (let i = 0; i <= 5; i++) {
      fixAt(engine, t0 + i * 1000, i * 0.00009);
    }
    const beforePause = engine.getSnapshot(t0 + 5000);
    assert.ok(Math.abs(beforePause.avgSpeedMps - 10) < 0.2);

    // 10s pause (below the 15s background-gap threshold) while the device moves ~100 m.
    engine.pause(t0 + 5000);
    const resumed = fixAt(engine, t0 + 15000, 15 * 0.00009);
    assert.equal(resumed.totalDistanceMeters, beforePause.totalDistanceMeters);
    assert.ok(Math.abs(resumed.avgSpeedMps - beforePause.avgSpeedMps) < 1e-9);

    // Tracking continues normally after the resume fix.
    const next = fixAt(engine, t0 + 16000, 16 * 0.00009);
    assert.ok(next.totalDistanceMeters > resumed.totalDistanceMeters);
    assert.ok(Math.abs(next.avgSpeedMps - 10) < 0.2);
  });
});

describe('Review regressions: compass heading', () => {
  it('uses iOS webkitCompassHeading and ignores unavailable (-1) readings', () => {
    assert.equal(computeCompassHeading({ webkitCompassHeading: 42 }), 42);
    assert.equal(computeCompassHeading({ webkitCompassHeading: -1 }), null);
    // webkitCompassHeading takes priority over alpha
    assert.equal(computeCompassHeading({ webkitCompassHeading: 10, alpha: 200, absolute: true }), 10);
  });

  it('uses absolute alpha only and ignores relative orientation', () => {
    assert.equal(computeCompassHeading({ alpha: 90, absolute: true }), 270);
    assert.equal(computeCompassHeading({ alpha: 0, absolute: true }), 0);
    assert.equal(computeCompassHeading({ alpha: 90, absolute: false }), null);
    assert.equal(computeCompassHeading({ alpha: null, absolute: true }), null);
    assert.equal(computeCompassHeading(null), null);
  });

  it('adds the screen rotation so the heading follows the top of the screen', () => {
    // Device top points north; rotated to landscape (angle 90) the screen top points east.
    assert.equal(computeCompassHeading({ webkitCompassHeading: 0 }, 90), 90);
    assert.equal(computeCompassHeading({ alpha: 0, absolute: true }, 270), 270);
    assert.equal(computeCompassHeading({ webkitCompassHeading: 300 }, 90), 30);
    // Legacy iOS window.orientation reports -90 for landscape-right
    assert.equal(computeCompassHeading({ webkitCompassHeading: 45 }, -90), 315);
    assert.equal(computeCompassHeading({ webkitCompassHeading: 45 }, 180), 225);
    // Non-finite angles are treated as portrait
    assert.equal(computeCompassHeading({ webkitCompassHeading: 45 }, NaN), 45);
  });

  it('unwraps dial rotation across the 0°/360° boundary along the shortest path', () => {
    // Initial angle starts in [0, 360)
    assert.equal(computeShortestRotationAngle(null, 359), 359);
    // 359° -> 1° turns +2° clockwise (to 361°), not -358° counter-clockwise
    assert.equal(computeShortestRotationAngle(359, 1), 361);
    // 1° -> 359° (from 361°) turns -2° counter-clockwise (back to 359°)
    assert.equal(computeShortestRotationAngle(361, 359), 359);
    // 0° -> 359° turns -1° counter-clockwise
    assert.equal(computeShortestRotationAngle(0, 359), -1);
    // -1° -> 0° turns +1° clockwise
    assert.equal(computeShortestRotationAngle(-1, 0), 0);
    // Multiple full turns remain unwrapped and reset to nearest 360° multiple on No Heading (0°)
    assert.equal(computeShortestRotationAngle(719, 1), 721);
    assert.equal(computeShortestRotationAngle(721, 0), 720);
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

describe('Review regressions: iOS home-screen icon & offline cache', () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');

  it('links an opaque 180x180 PNG as apple-touch-icon (iOS ignores SVG)', () => {
    const match = html.match(/<link[^>]*rel="apple-touch-icon"[^>]*href="([^"]+)"/);
    assert.ok(match, 'apple-touch-icon link missing');
    const href = match[1];
    assert.match(href, /\.png$/);

    const png = fs.readFileSync(path.join(rootDir, href));
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(png.toString('ascii', 12, 16), 'IHDR');
    assert.equal(png.readUInt32BE(16), 180, 'width');
    assert.equal(png.readUInt32BE(20), 180, 'height');
    // Colour type 2 = truecolour without alpha; iOS renders transparent pixels as black
    assert.equal(png[25], 2, 'PNG must not have an alpha channel');
  });

  it('uses separate manifest icons for "any" and "maskable" purposes', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.webmanifest'), 'utf8'));
    const purposes = manifest.icons.map((icon) => icon.purpose ?? 'any');
    // A single image cannot be designed for both: "any" is drawn as-is, "maskable" gets cropped
    assert.ok(purposes.every((p) => p === 'any' || p === 'maskable'), `combined purpose: ${purposes}`);
    assert.ok(purposes.includes('any'));
    const maskable = manifest.icons.filter((icon) => icon.purpose === 'maskable');
    assert.equal(maskable.length, 1);

    // Maskable icon must be full-bleed: an unrounded background rect covering the whole canvas
    const svg = fs.readFileSync(path.join(rootDir, maskable[0].src), 'utf8');
    const bg = svg.match(/<rect width="512" height="512"[^>]*\/>/);
    assert.ok(bg, 'maskable icon needs a full-canvas background');
    assert.doesNotMatch(bg[0], /rx=/);
  });

  it('only lists existing files in the service worker app shell', () => {
    // cache.addAll() is atomic: a single missing file makes the whole install fail
    const sw = fs.readFileSync(path.join(rootDir, 'sw.js'), 'utf8');
    const list = sw.match(/APP_SHELL_ASSETS = \[([\s\S]*?)\]/)[1];
    const assets = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    assert.ok(assets.includes('./assets/apple-touch-icon.png'));
    for (const asset of assets) {
      if (asset === './') continue;
      assert.ok(fs.existsSync(path.join(rootDir, asset)), `Missing app shell asset: ${asset}`);
    }
  });
});
