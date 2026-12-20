import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MotionEstimator,
  lowresDimensions,
  createLowresBuffer,
  downsampleLuma,
} from '../src/flow.js';
import {
  buildFlowField,
  renderCrossfade,
  renderTrail,
  renderFlow,
} from '../src/render.js';

test('downsampleLuma averages to a solid value with the expected dimensions', () => {
  const dims = lowresDimensions(640, 360);
  assert.equal(dims.width, 192);
  assert.equal(dims.height, 108);
  const low = createLowresBuffer(dims.width, dims.height);
  const white = new Uint8Array(640 * 360 * 3).fill(255);
  downsampleLuma(white, 640, 360, low);
  assert.equal(low.data[0], 255);
  assert.equal(low.data[1], 255);
  assert.equal(low.data[2], 255);
  assert.equal(low.data[3], 255);
  const black = new Uint8Array(640 * 360 * 3);
  downsampleLuma(black, 640, 360, low);
  assert.equal(low.data[0], 0);
});

test('motion estimator recovers a known horizontal shift', () => {
  const W = 192;
  const H = 108;
  const A = { width: W, height: H, data: new Uint8Array(W * H * 4) };
  const B = { width: W, height: H, data: new Uint8Array(W * H * 4) };
  const pattern = (x, y) => 40 + ((x * 13 + y * 7 + (x >> 2) * 50) % 180);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 4;
      const a = pattern(x, y);
      const b = pattern(x - 4, y);
      A.data[i] = A.data[i + 1] = A.data[i + 2] = a;
      B.data[i] = B.data[i + 1] = B.data[i + 2] = b;
      A.data[i + 3] = B.data[i + 3] = 255;
    }
  }
  const result = new MotionEstimator().estimate(A, B, W, H);
  assert.equal(result.gridW, 40);
  assert.ok(result.meanU > 0.005, `expected positive meanU, got ${result.meanU}`);
  const confidences = [];
  for (let i = 2; i < result.data.length; i += 3) confidences.push(result.data[i]);
  assert.ok(Math.max(...confidences) > 0.5);
  assert.ok(Math.min(...confidences) >= 0);
  assert.ok(Math.max(...confidences) <= 1);
});

test('buildFlowField converts UV units to pixel displacement', () => {
  // 2×2 grid with constant UV (0.5, -0.25) is nonsensical physically but
  // tests the sign/scale conversion deterministically.
  const flow = {
    gridW: 2,
    gridH: 2,
    data: new Float32Array(12).fill(0.1),
  };
  // Set u=0.5, v=-0.25, conf=0.75 in every cell.
  for (let i = 0; i < 4; i += 1) {
    flow.data[i * 3] = 0.5;
    flow.data[i * 3 + 1] = -0.25;
    flow.data[i * 3 + 2] = 0.75;
  }
  const field = buildFlowField(flow, 100, 50);
  assert.equal(Math.round(field[0]), 50); // dx = u * width
  assert.equal(Math.round(field[1]), 13); // dy(down) = -v * height = 12.5
  assert.ok(Math.abs(field[2] - 0.75) < 1e-6);
});

test('renderCrossfade interpolates and clamps endpoints', () => {
  const A = new Uint8Array([0, 100, 200]);
  const B = new Uint8Array([200, 100, 0]);
  const out = new Uint8Array(3);
  renderCrossfade(out, A, B, 0);
  assert.deepEqual(Array.from(out), [0, 100, 200]);
  renderCrossfade(out, A, B, 1);
  assert.deepEqual(Array.from(out), [200, 100, 0]);
  renderCrossfade(out, A, B, 0.5);
  assert.deepEqual(Array.from(out), [100, 100, 100]);
});

test('renderTrail with zero shutter and decay 1 equals frame A', () => {
  const P = new Uint8Array(6).fill(0);
  const A = new Uint8Array(6).fill(100);
  const B = new Uint8Array(6).fill(200);
  const out = new Uint8Array(6);
  renderTrail(out, P, A, B, 0, 0, 1);
  assert.deepEqual(Array.from(out), [100, 100, 100, 100, 100, 100]);
  renderTrail(out, P, A, B, 1, 0, 1);
  assert.deepEqual(Array.from(out), [200, 200, 200, 200, 200, 200]);
});

test('renderFlow falls back to crossfade for zero-confidence flow', () => {
  const W = 8;
  const H = 4;
  const n = W * H * 3;
  const A = new Uint8Array(n).fill(40);
  const B = new Uint8Array(n).fill(80);
  const field = new Float32Array(W * H * 3); // dx=dy=conf=0
  const out = new Uint8Array(n);
  renderFlow(out, A, B, field, W, H, 0.25, 0.25, 4);
  // plain = 0.75*40 + 0.25*80 = 50
  assert.equal(out[0], 50);
  assert.equal(out[n - 1], 50);
});

test('renderFlow respects row ranges exactly (worker split parity)', () => {
  const W = 64;
  const H = 32;
  const n = W * H * 3;
  const A = new Uint8Array(n);
  const B = new Uint8Array(n);
  for (let i = 0; i < n; i += 3) {
    A[i] = (i * 7) % 255;
    A[i + 1] = (i * 13) % 255;
    A[i + 2] = (i * 29) % 255;
    B[i] = (A[i] + 11) % 255;
    B[i + 1] = (A[i + 1] + 17) % 255;
    B[i + 2] = (A[i + 2] + 23) % 255;
  }
  const field = new Float32Array(W * H * 3);
  for (let p = 0; p < W * H; p += 1) {
    field[p * 3] = ((p % W) - W / 2) * 0.04;
    field[p * 3 + 1] = ((p / W) - H / 2) * 0.03;
    field[p * 3 + 2] = 0.8;
  }
  const full = new Uint8Array(n);
  const split = new Uint8Array(n);
  renderFlow(full, A, B, field, W, H, 0.5, 0.4, 4);
  for (let i = 0; i < 3; i += 1) {
    const start = Math.floor((i * H) / 3);
    const end = Math.floor(((i + 1) * H) / 3);
    renderFlow(split, A, B, field, W, H, 0.5, 0.4, 4, { rowStart: start, rowEnd: end });
  }
  assert.deepEqual(Array.from(full), Array.from(split));
});
