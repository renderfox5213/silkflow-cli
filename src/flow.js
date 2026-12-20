/**
 * flow.js — CPU optical-flow estimator ported from SilkFlow's browser engine.
 *
 * The estimator is resolution-independent: it works on a low-resolution luma
 * copy of consecutive frames (LOWRES_WIDTH × proportional height) and returns
 * a ~40×~23 grid of motion vectors in UV units plus a per-cell confidence.
 * Flat blocks are zeroed; smoothing is edge-aware so motion boundaries around
 * text and objects do not smear together.
 */

export const LOWRES_WIDTH = 192;
const FLOW_GRID_WIDTH = 40;

/** Camera-style shutter mapping: 180° → half of one output frame. */
export function shutterFramesFromAngle(angleDegrees, sourceFps, outputFps) {
  const ratio = outputFps > 0 ? sourceFps / outputFps : 1;
  return Math.min(1, Math.max(0, (angleDegrees / 360) * ratio));
}

export class MotionEstimator {
  constructor() {
    this.prevDx = null;
    this.prevDy = null;
    this._lumaA = null;
    this._lumaB = null;
    this._dxs = null;
    this._dys = null;
    this._conf = null;
    this._cellLuma = null;
  }

  /** Forget temporal priors (call when a new clip or export starts). */
  reset() {
    if (this.prevDx) this.prevDx.fill(0);
    if (this.prevDy) this.prevDy.fill(0);
  }

  /**
   * @param {ImageData} imageA low-resolution RGBA frame A
   * @param {ImageData} imageB low-resolution RGBA frame B
   * @param {number} width
   * @param {number} height
   * @returns {{gridW: number, gridH: number, data: Float32Array, width: number, height: number, meanU: number, meanV: number}}
   */
  estimate(imageA, imageB, width, height) {
    const w = width;
    const h = height;
    const pixels = w * h;
    const rawA = imageA.data;
    const rawB = imageB.data;

    const R = 2; // block radius → 5×5 samples
    const S = 9; // search radius in low-resolution pixels
    const PAD = S + R + 1;
    const stride = w + 2 * PAD;
    const ph = h + 2 * PAD;
    const padSize = stride * ph;
    let padA = this._padA;
    let padB = this._padB;
    if (!padA || padA.length !== padSize) {
      padA = this._padA = new Float32Array(padSize);
      padB = this._padB = new Float32Array(padSize);
    }
    // Build edge-replicated padded luma planes once so the inner SAD loop has
    // no bounds checks and reads contiguous rows.
    for (let py = 0; py < ph; py += 1) {
      let sy = py - PAD;
      if (sy < 0) sy = 0;
      else if (sy >= h) sy = h - 1;
      const row = py * stride;
      for (let px = 0; px < stride; px += 1) {
        let sx = px - PAD;
        if (sx < 0) sx = 0;
        else if (sx >= w) sx = w - 1;
        const p = (sy * w + sx) * 4;
        padA[row + px] = 0.2126 * rawA[p] + 0.7152 * rawA[p + 1] + 0.0722 * rawA[p + 2];
        padB[row + px] = 0.2126 * rawB[p] + 0.7152 * rawB[p + 1] + 0.0722 * rawB[p + 2];
      }
    }

    const gw = FLOW_GRID_WIDTH;
    const gh = Math.min(48, Math.max(12, Math.round((gw * h) / w)));
    const cells = gw * gh;

    if (!this.prevDx || this.prevDx.length !== cells) {
      this.prevDx = new Float32Array(cells);
      this.prevDy = new Float32Array(cells);
      this._dxs = new Float32Array(cells);
      this._dys = new Float32Array(cells);
      this._conf = new Float32Array(cells);
      this._cellLuma = new Float32Array(cells);
    }
    const prevDx = this.prevDx;
    const prevDy = this.prevDy;
    const dxs = this._dxs;
    const dys = this._dys;
    const confs = this._conf;
    const cellLuma = this._cellLuma;

    const LAMBDA = 0.06;
    const MU = 0.05;
    const blockCount = (2 * R + 1) * (2 * R + 1);

    // Cost of matching the 5×5 block at (cx, cy) displaced by (dx, dy).
    const blockCost = (cx, cy, dx, dy, priorX, priorY) => {
      const base = (cy + PAD) * stride + (cx + PAD);
      const offset = dy * stride + dx;
      let sad = 0;
      for (let ay = -R; ay <= R; ay += 1) {
        const ra = base + ay * stride;
        const rb = ra + offset;
        for (let ax = -R; ax <= R; ax += 1) {
          const diff = padA[ra + ax] - padB[rb + ax];
          sad += diff < 0 ? -diff : diff;
        }
      }
      return (
        sad +
        LAMBDA * (dx * dx + dy * dy) +
        MU * ((dx - priorX) * (dx - priorX) + (dy - priorY) * (dy - priorY))
      );
    };
    const sadOnly = (cx, cy, dx, dy) => {
      const base = (cy + PAD) * stride + (cx + PAD);
      const offset = dy * stride + dx;
      let sad = 0;
      for (let ay = -R; ay <= R; ay += 1) {
        const ra = base + ay * stride;
        const rb = ra + offset;
        for (let ax = -R; ax <= R; ax += 1) {
          const diff = padA[ra + ax] - padB[rb + ax];
          sad += diff < 0 ? -diff : diff;
        }
      }
      return sad;
    };

    for (let gy = 0; gy < gh; gy += 1) {
      const cy = Math.min(h - 1 - R, Math.max(R, Math.round(((gy + 0.5) * h) / gh - 0.5)));
      for (let gx = 0; gx < gw; gx += 1) {
        const idx = gy * gw + gx;
        const cx = Math.min(w - 1 - R, Math.max(R, Math.round(((gx + 0.5) * w) / gw - 0.5)));

        // Flat blocks have undefined motion; leave them zeroed with no confidence.
        let sum = 0;
        let sumSq = 0;
        const vbase = (cy + PAD) * stride + (cx + PAD);
        for (let ay = -R; ay <= R; ay += 1) {
          const row = vbase + ay * stride;
          for (let ax = -R; ax <= R; ax += 1) {
            const value = padA[row + ax];
            sum += value;
            sumSq += value * value;
          }
        }
        const mean = sum / blockCount;
        const variance = sumSq / blockCount - mean * mean;
        cellLuma[idx] = mean;
        if (variance < 18) {
          dxs[idx] = 0;
          dys[idx] = 0;
          confs[idx] = 0;
          prevDx[idx] = 0;
          prevDy[idx] = 0;
          continue;
        }

        const priorX = prevDx[idx];
        const priorY = prevDy[idx];
        let bestDx = 0;
        let bestDy = 0;
        let bestCost = Infinity;

        // Candidate seeds: temporal prior, zero, left and top neighbours.
        const trySeed = (sx, sy) => {
          const dx = Math.max(-S, Math.min(S, Math.round(sx)));
          const dy = Math.max(-S, Math.min(S, Math.round(sy)));
          const cost = blockCost(cx, cy, dx, dy, priorX, priorY);
          if (cost < bestCost) {
            bestCost = cost;
            bestDx = dx;
            bestDy = dy;
          }
        };
        trySeed(priorX, priorY);
        trySeed(0, 0);
        if (gx > 0) trySeed(dxs[idx - 1], dys[idx - 1]);
        if (gy > 0) trySeed(dxs[idx - gw], dys[idx - gw]);

        // Coarse-to-fine local search (8-neighbour hill climb).
        for (let step = 4; step >= 1; step >>= 1) {
          let improved = true;
          let rounds = 0;
          while (improved && rounds < 2) {
            improved = false;
            rounds += 1;
            for (let oy = -1; oy <= 1; oy += 1) {
              for (let ox = -1; ox <= 1; ox += 1) {
                if (ox === 0 && oy === 0) continue;
                const dx = bestDx + ox * step;
                const dy = bestDy + oy * step;
                if (dx < -S || dx > S || dy < -S || dy > S) continue;
                const cost = blockCost(cx, cy, dx, dy, priorX, priorY);
                if (cost < bestCost - 1e-4) {
                  bestCost = cost;
                  bestDx = dx;
                  bestDy = dy;
                  improved = true;
                }
              }
            }
          }
        }

        // Parabolic sub-pixel refinement.
        let subX = 0;
        let subY = 0;
        const c0 = bestCost;
        if (bestDx > -S && bestDx < S) {
          const cm = blockCost(cx, cy, bestDx - 1, bestDy, priorX, priorY);
          const cp = blockCost(cx, cy, bestDx + 1, bestDy, priorX, priorY);
          const denom = cm - 2 * c0 + cp;
          if (denom > 1e-4) subX = Math.max(-0.5, Math.min(0.5, (0.5 * (cm - cp)) / denom));
        }
        if (bestDy > -S && bestDy < S) {
          const cm = blockCost(cx, cy, bestDx, bestDy - 1, priorX, priorY);
          const cp = blockCost(cx, cy, bestDx, bestDy + 1, priorX, priorY);
          const denom = cm - 2 * c0 + cp;
          if (denom > 1e-4) subY = Math.max(-0.5, Math.min(0.5, (0.5 * (cm - cp)) / denom));
        }

        const bestSad = sadOnly(cx, cy, bestDx, bestDy);
        const normErr = bestSad / (blockCount * 255);
        let conf = 1 - normErr * 3.2;
        if (conf < 0) conf = 0;
        else if (conf > 1) conf = 1;
        conf *= Math.min(1, variance / 80);

        dxs[idx] = bestDx + subX;
        dys[idx] = bestDy + subY;
        confs[idx] = conf;
        prevDx[idx] = bestDx;
        prevDy[idx] = bestDy;
      }
    }

    // Edge-aware 3×3 smoothing: preserve motion boundaries around text/objects.
    const data = new Float32Array(cells * 3);
    let meanU = 0;
    let meanV = 0;
    for (let gy = 0; gy < gh; gy += 1) {
      for (let gx = 0; gx < gw; gx += 1) {
        const idx = gy * gw + gx;
        const baseLuma = cellLuma[idx];
        let sumX = 0;
        let sumY = 0;
        let sumC = 0;
        let total = 0;
        for (let oy = -1; oy <= 1; oy += 1) {
          const ny = Math.min(gh - 1, Math.max(0, gy + oy));
          for (let ox = -1; ox <= 1; ox += 1) {
            const nx = Math.min(gw - 1, Math.max(0, gx + ox));
            const k = ny * gw + nx;
            const dl = cellLuma[k] - baseLuma;
            const edgeW = 1 / (1 + dl * dl * 0.0025);
            const binom = (ox === 0 ? 2 : 1) * (oy === 0 ? 2 : 1);
            const wgt = binom * edgeW * (0.15 + 0.85 * confs[k]);
            sumX += dxs[k] * wgt;
            sumY += dys[k] * wgt;
            sumC += confs[k] * wgt;
            total += wgt;
          }
        }
        const u = sumX / total / w;
        const v = -(sumY / total) / h; // canvas y is down, texture v is up
        const out = idx * 3;
        data[out] = u;
        data[out + 1] = v;
        data[out + 2] = total > 0 ? Math.min(1, sumC / total) : 0;
        meanU += u;
        meanV += v;
      }
    }

    return {
      gridW: gw,
      gridH: gh,
      data,
      width: w,
      height: h,
      meanU: meanU / cells,
      meanV: meanV / cells,
    };
  }
}

/** Dimensions of the low-resolution analysis frame for a given aspect ratio. */
export function lowresDimensions(width, height) {
  const aspect = width > 0 && height > 0 ? width / height : 16 / 9;
  return {
    width: LOWRES_WIDTH,
    height: Math.min(256, Math.max(48, Math.round(LOWRES_WIDTH / aspect))),
  };
}

/** Allocate a reusable low-resolution RGBA buffer (RGB = luma, A = 255). */
export function createLowresBuffer(width, height) {
  return { width, height, data: new Uint8Array(width * height * 4) };
}

/**
 * Box-downsample an RGB24 frame to a low-resolution luma buffer suitable for
 * MotionEstimator.estimate(). RGB channels all carry the same luma value so
 * the estimator's own luma conversion returns the averaged luma.
 *
 * @param {Uint8Array} src  RGB24 source pixels (top-down)
 * @param {number} srcW
 * @param {number} srcH
 * @param {{width:number,height:number,data:Uint8Array}} out
 */
export function downsampleLuma(src, srcW, srcH, out) {
  const lowW = out.width;
  const lowH = out.height;
  const data = out.data;
  // Precompute source x spans once; they are reused for every output row.
  const x0s = new Int32Array(lowW);
  const x1s = new Int32Array(lowW);
  for (let lx = 0; lx < lowW; lx += 1) {
    const x0 = Math.floor((lx * srcW) / lowW);
    x0s[lx] = x0;
    x1s[lx] = Math.max(x0 + 1, Math.floor(((lx + 1) * srcW) / lowW));
  }
  let o = 0;
  for (let ly = 0; ly < lowH; ly += 1) {
    const y0 = Math.floor((ly * srcH) / lowH);
    const y1 = Math.max(y0 + 1, Math.floor(((ly + 1) * srcH) / lowH));
    for (let lx = 0; lx < lowW; lx += 1) {
      const x0 = x0s[lx];
      const x1 = x1s[lx];
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        let p = (y * srcW + x0) * 3;
        for (let x = x0; x < x1; x += 1, p += 3) {
          // Integer approximation of Rec. 709 luma (weights sum to 256).
          sum += src[p] * 54 + src[p + 1] * 183 + src[p + 2] * 19;
          count += 1;
        }
      }
      const v = count > 0 ? Math.round(sum / (count * 256)) : 0;
      data[o] = v;
      data[o + 1] = v;
      data[o + 2] = v;
      data[o + 3] = 255;
      o += 4;
    }
  }
  return out;
}
