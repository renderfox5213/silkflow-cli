/**
 * render.js — CPU frame synthesis mirroring SilkFlow's GLSL shader.
 *
 * All frames are RGB24 buffers in top-down row order.
 *
 *   • linear blend  — plain crossfade between two frames at relative time α.
 *   • shutter trail — trailing exposure over the past source interval(s),
 *                     using frames P (previous), A (current), B (next).
 *   • optical flow  — centred exposure window; each sample is warped along
 *                     the A→B motion field, blended toward a plain crossfade
 *                     wherever the flow estimator is not confident (so sharp
 *                     text and edges are never bent by a bad vector).
 */

const TAU = Math.PI * 2;

/** Bilinear RGB24 sample at pixel-center coordinates, clamped to edges. */
function sampleRGB(src, w, h, x, y, out) {
  if (x < 0) x = 0;
  else {
    const mx = w - 1;
    if (x > mx) x = mx;
  }
  if (y < 0) y = 0;
  else {
    const my = h - 1;
    if (y > my) y = my;
  }
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const x1 = x0 < w - 1 ? x0 + 1 : x0;
  const y1 = y0 < h - 1 ? y0 + 1 : y0;
  const i00 = (y0 * w + x0) * 3;
  const i10 = (y0 * w + x1) * 3;
  const i01 = (y1 * w + x0) * 3;
  const i11 = (y1 * w + x1) * 3;
  const w00 = (1 - fx) * (1 - fy);
  const w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy;
  const w11 = fx * fy;
  out[0] = src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11;
  out[1] = src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11;
  out[2] = src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11;
}

/**
 * Expand the low-resolution motion grid into a per-pixel flow field in pixel
 * units: dx (positive right) and dy (positive down), plus confidence.
 *
 * @param {{gridW:number,gridH:number,data:Float32Array}} flow
 * @param {number} width
 * @param {number} height
 * @returns {Float32Array} length width*height*3
 */
export function buildFlowField(flow, width, height, target = null) {
  const { gridW: gw, gridH: gh, data } = flow;
  const dxScale = width;
  const dyScale = -height; // UV v points up; pixel rows run down
  const field = target && target.length === width * height * 3 ? target : new Float32Array(width * height * 3);

  // Horizontal sampling tables depend only on x, so compute them once.
  const x0s = new Int32Array(width);
  const x1s = new Int32Array(width);
  const fxs = new Float32Array(width);
  for (let x = 0; x < width; x += 1) {
    const gx = ((x + 0.5) / width) * gw - 0.5;
    const gx0 = Math.floor(gx);
    let x0 = gx0;
    let x1 = gx0 + 1;
    if (x0 < 0) x0 = 0;
    else if (x0 > gw - 1) x0 = gw - 1;
    if (x1 < 0) x1 = 0;
    else if (x1 > gw - 1) x1 = gw - 1;
    x0s[x] = x0 * 3;
    x1s[x] = x1 * 3;
    fxs[x] = gx - gx0;
  }

  for (let y = 0; y < height; y += 1) {
    const gy = ((y + 0.5) / height) * gh - 0.5;
    const gy0 = Math.floor(gy);
    let y0 = gy0;
    let y1 = gy0 + 1;
    if (y0 < 0) y0 = 0;
    else if (y0 > gh - 1) y0 = gh - 1;
    if (y1 < 0) y1 = 0;
    else if (y1 > gh - 1) y1 = gh - 1;
    const fy = gy - gy0;
    const ify = 1 - fy;
    const row0 = y0 * gw * 3;
    const row1 = y1 * gw * 3;
    const outRow = y * width * 3;
    for (let x = 0; x < width; x += 1) {
      const fx = fxs[x];
      const ifx = 1 - fx;
      const p00 = row0 + x0s[x];
      const p10 = row0 + x1s[x];
      const p01 = row1 + x0s[x];
      const p11 = row1 + x1s[x];
      const o = outRow + x * 3;
      const u0 = data[p00] * ifx + data[p10] * fx;
      const u1 = data[p01] * ifx + data[p11] * fx;
      field[o] = (u0 * ify + u1 * fy) * dxScale;
      const v0 = data[p00 + 1] * ifx + data[p10 + 1] * fx;
      const v1 = data[p01 + 1] * ifx + data[p11 + 1] * fx;
      field[o + 1] = (v0 * ify + v1 * fy) * dyScale;
      const c0 = data[p00 + 2] * ifx + data[p10 + 2] * fx;
      const c1 = data[p01 + 2] * ifx + data[p11 + 2] * fx;
      field[o + 2] = c0 * ify + c1 * fy;
    }
  }
  return field;
}

/**
 * Linear crossfade: out = (1 − t)·A + t·B.
 * @param {Uint8Array} out
 * @param {Uint8Array} A
 * @param {Uint8Array} B
 * @param {number} t
 */
export function renderCrossfade(out, A, B, t) {
  const k = t <= 0 ? 0 : t >= 1 ? 1 : t;
  const ak = 255 * (1 - k);
  const bk = 255 * k;
  const n = out.length;
  for (let i = 0; i < n; i += 1) {
    // (1-k)·A + k·B using integer-friendly scaling
    out[i] = (A[i] * ak + B[i] * bk + 127.5) / 255;
  }
}

/**
 * Trailing shutter blend over P (previous), A (current) and B (next).
 * Coeffients are folded per frame because the trail samples are not warped,
 * so the per-pixel work is a single three-way linear blend.
 *
 * @param {Uint8Array} out
 * @param {Uint8Array} P
 * @param {Uint8Array} A
 * @param {Uint8Array} B
 * @param {number} alpha relative time inside A→B, 0..1
 * @param {number} shutter exposure length in source-frame intervals
 * @param {number} decay per-source-frame weight decay, (0, 1]
 * @param {number} [samples=12]
 */
export function renderTrail(out, P, A, B, alpha, shutter, decay, samples = 12) {
  const safeAlpha = Math.min(1, Math.max(0, alpha));
  const safeShutter = Math.min(1.25, Math.max(0, shutter));
  const safeDecay = Math.min(1, Math.max(0.001, decay));
  let cp = 0;
  let ca = 0;
  let cb = 0;
  let wsum = 0;
  for (let i = 0; i < samples; i += 1) {
    const j = (i + 0.5) / samples;
    const lag = j * safeShutter;
    const tau = safeAlpha - lag;
    const w = Math.pow(safeDecay, lag);
    if (tau < 0) {
      const t = Math.min(1, Math.max(0, tau + 1));
      cp += w * (1 - t);
      ca += w * t;
    } else {
      const t = tau > 1 ? 1 : tau;
      ca += w * (1 - t);
      cb += w * t;
    }
    wsum += w;
  }
  cp /= wsum;
  ca /= wsum;
  cb /= wsum;
  const n = out.length;
  for (let i = 0; i < n; i += 1) {
    const v = cp * P[i] + ca * A[i] + cb * B[i];
    out[i] = v <= 0 ? 0 : v >= 255 ? 255 : v;
  }
}

/** Deterministic 64×64 jitter table so long exposures do not band. */
const JITTER_SIZE = 64;
const JITTER_MASK = JITTER_SIZE - 1;
const JITTER = (() => {
  const table = new Float32Array(JITTER_SIZE * JITTER_SIZE);
  for (let y = 0; y < JITTER_SIZE; y += 1) {
    for (let x = 0; x < JITTER_SIZE; x += 1) {
      let h = (Math.imul(x + 1, 374761393) + Math.imul(y + 1, 668265263)) | 0;
      h = Math.imul(h ^ (h >>> 13), 1274126177);
      h ^= h >>> 16;
      table[(y << 6) | x] = (h >>> 0) / 4294967296;
    }
  }
  return table;
})();

/**
 * Optical-flow frame: centred exposure window with per-cell confidence
 * fallback to a clean crossfade.
 *
 * The hot loop is deliberately flat and allocation-free: bilinear sampling is
 * inlined for both source frames, samples whose A/B weight is zero are
 * skipped, and static or untrusted pixels take a cheap crossfade path.
 *
 * @param {Uint8Array} out
 * @param {Uint8Array} A  source frame at interval start
 * @param {Uint8Array} B  source frame at interval end
 * @param {Float32Array} field  per-pixel flow field from buildFlowField()
 * @param {number} width
 * @param {number} height
 * @param {number} alpha relative time inside A→B, 0..1
 * @param {number} shutter exposure length in source-frame intervals
 * @param {number} [samples=8]
 * @param {{rowStart?:number,rowEnd?:number}} [options] row range for worker splits
 */
export function renderFlow(out, A, B, field, width, height, alpha, shutter, samples = 8, options = {}) {
  const safeAlpha = Math.min(1, Math.max(0, alpha));
  const safeShutter = Math.min(1.25, Math.max(0.000001, shutter));
  const invSamples = 1 / samples;
  const tAvg = Math.min(1, Math.max(0, safeAlpha));
  const aPlain = 1 - tAvg;
  const bPlain = tAvg;
  const rowStart = Math.max(0, Math.min(height, options.rowStart ?? 0));
  const rowEnd = Math.max(rowStart, Math.min(height, options.rowEnd ?? height));
  const maxX = width - 1;
  const maxY = height - 1;

  const tau0 = new Float32Array(samples);
  const tauStep = new Float32Array(samples);
  for (let i = 0; i < samples; i += 1) {
    tau0[i] = safeAlpha + ((i + 0.5) / samples - 0.5) * safeShutter;
    tauStep[i] = safeShutter / samples;
  }

  for (let y = rowStart; y < rowEnd; y += 1) {
    const jitterRow = (y & JITTER_MASK) << 6;
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const outIdx = (row + x) * 3;
      const flowIdx = outIdx;
      const dx = field[flowIdx];
      const dy = field[flowIdx + 1];
      let conf = field[flowIdx + 2];
      if (conf < 0) conf = 0;
      else if (conf > 1) conf = 1;

      const ar = A[outIdx];
      const ag = A[outIdx + 1];
      const ab = A[outIdx + 2];
      const br = B[outIdx];
      const bg = B[outIdx + 1];
      const bb = B[outIdx + 2];
      const pr = ar * aPlain + br * bPlain;
      const pg = ag * aPlain + bg * bPlain;
      const pb = ab * aPlain + bb * bPlain;

      if (conf <= 0.001 || Math.abs(dx) + Math.abs(dy) < 0.001) {
        out[outIdx] = pr;
        out[outIdx + 1] = pg;
        out[outIdx + 2] = pb;
        continue;
      }

      const jitter = JITTER[jitterRow | (x & JITTER_MASK)];
      let wr = 0;
      let wg = 0;
      let wb = 0;
      for (let i = 0; i < samples; i += 1) {
        const tau = tau0[i] + jitter * tauStep[i];
        const t = tau <= 0 ? 0 : tau >= 1 ? 1 : tau;
        const wa = 1 - t;
        if (wa > 0) {
          // Sample A at (x − dx·τ, y − dy·τ), bilinearly.
          const ax = x - dx * tau;
          const ay = y - dy * tau;
          const cax = ax < 0 ? 0 : ax > maxX ? maxX : ax;
          const cay = ay < 0 ? 0 : ay > maxY ? maxY : ay;
          const x0 = cax | 0;
          const y0 = cay | 0;
          const fx = cax - x0;
          const fy = cay - y0;
          const x1 = x0 < maxX ? x0 + 1 : x0;
          const y1 = y0 < maxY ? y0 + 1 : y0;
          const i00 = (y0 * width + x0) * 3;
          const i10 = (y0 * width + x1) * 3;
          const i01 = (y1 * width + x0) * 3;
          const i11 = (y1 * width + x1) * 3;
          const ifx = 1 - fx;
          const ify = 1 - fy;
          const r = (A[i00] * ifx + A[i10] * fx) * ify + (A[i01] * ifx + A[i11] * fx) * fy;
          const g = (A[i00 + 1] * ifx + A[i10 + 1] * fx) * ify + (A[i01 + 1] * ifx + A[i11 + 1] * fx) * fy;
          const b = (A[i00 + 2] * ifx + A[i10 + 2] * fx) * ify + (A[i01 + 2] * ifx + A[i11 + 2] * fx) * fy;
          wr += r * wa;
          wg += g * wa;
          wb += b * wa;
        }
        if (t > 0) {
          // Sample B at (x + dx·(1−τ), y + dy·(1−τ)), bilinearly.
          const beta = 1 - tau;
          const bx = x + dx * beta;
          const by = y + dy * beta;
          const cbx = bx < 0 ? 0 : bx > maxX ? maxX : bx;
          const cby = by < 0 ? 0 : by > maxY ? maxY : by;
          const x0 = cbx | 0;
          const y0 = cby | 0;
          const fx = cbx - x0;
          const fy = cby - y0;
          const x1 = x0 < maxX ? x0 + 1 : x0;
          const y1 = y0 < maxY ? y0 + 1 : y0;
          const i00 = (y0 * width + x0) * 3;
          const i10 = (y0 * width + x1) * 3;
          const i01 = (y1 * width + x0) * 3;
          const i11 = (y1 * width + x1) * 3;
          const ifx = 1 - fx;
          const ify = 1 - fy;
          const r = (B[i00] * ifx + B[i10] * fx) * ify + (B[i01] * ifx + B[i11] * fx) * fy;
          const g = (B[i00 + 1] * ifx + B[i10 + 1] * fx) * ify + (B[i01 + 1] * ifx + B[i11 + 1] * fx) * fy;
          const b = (B[i00 + 2] * ifx + B[i10 + 2] * fx) * ify + (B[i01 + 2] * ifx + B[i11 + 2] * fx) * fy;
          wr += r * t;
          wg += g * t;
          wb += b * t;
        }
      }
      wr *= invSamples;
      wg *= invSamples;
      wb *= invSamples;

      const ic = 1 - conf;
      const r = pr * ic + wr * conf;
      const g = pg * ic + wg * conf;
      const b = pb * ic + wb * conf;
      out[outIdx] = r <= 0 ? 0 : r >= 255 ? 255 : r;
      out[outIdx + 1] = g <= 0 ? 0 : g >= 255 ? 255 : g;
      out[outIdx + 2] = b <= 0 ? 0 : b >= 255 ? 255 : b;
    }
  }
}
