/**
 * pipeline.js — streaming decode → render → encode pipeline.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  FrameReader,
  FrameEncoder,
  probeMedia,
  QUALITY_PRESETS,
  computeBitrate,
} from './media.js';
import { FlowWorkerPool, resolveJobs } from './flow-pool.js';
import {
  MotionEstimator,
  shutterFramesFromAngle,
  lowresDimensions,
  createLowresBuffer,
  downsampleLuma,
} from './flow.js';
import {
  buildFlowField,
  renderCrossfade,
  renderTrail,
  renderFlow,
} from './render.js';

const MODE_SLUG = {
  flow: 'optical-flow',
  trail: 'shutter-trail',
  linear: 'linear-blend',
};

const MODE_LABEL = {
  flow: 'Optical flow',
  trail: 'Shutter trail',
  linear: 'Linear blend',
};

/** @param {number} fps */
export function formatFps(fps) {
  const rounded = Math.round(fps * 1000) / 1000;
  return String(rounded);
}

/** @param {number} value */
function evenDimension(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 2;
  return Math.max(2, Math.round(n / 2) * 2);
}

/**
 * Resolve requested output dimensions while preserving the source aspect
 * ratio and rounding both sides to even pixels for yuv420p output.
 * When both sides are supplied they must match the source aspect ratio; pass
 * only one to auto-derive the other.
 *
 * @param {number} sourceWidth
 * @param {number} sourceHeight
 * @param {number|null} [requestedWidth]
 * @param {number|null} [requestedHeight]
 * @returns {{width:number,height:number}}
 */
export function resolveOutputDimensions(sourceWidth, sourceHeight, requestedWidth = null, requestedHeight = null) {
  const srcW = Math.max(1, Number(sourceWidth) || 1);
  const srcH = Math.max(1, Number(sourceHeight) || 1);
  const hasW = Number.isFinite(requestedWidth) && requestedWidth > 0;
  const hasH = Number.isFinite(requestedHeight) && requestedHeight > 0;
  let width;
  let height;

  if (hasW && hasH) {
    width = evenDimension(requestedWidth);
    height = evenDimension(requestedHeight);
    const sourceRatio = srcW / srcH;
    const outputRatio = width / height;
    if (Math.abs(outputRatio - sourceRatio) / sourceRatio > 0.02) {
      throw new Error(
        `--width and --height must preserve the source aspect ratio (${srcW}:${srcH}); ` +
          'specify only one to auto-scale the other side.',
      );
    }
  } else if (hasW) {
    width = evenDimension(requestedWidth);
    height = evenDimension((width * srcH) / srcW);
  } else if (hasH) {
    height = evenDimension(requestedHeight);
    width = evenDimension((height * srcW) / srcH);
  } else {
    width = evenDimension(srcW);
    height = evenDimension(srcH);
  }
  return { width: Math.max(2, width), height: Math.max(2, height) };
}

/**
 * Resolve the final output path from an explicit --output or the automatic
 * `<name>-silkflow-<fps>fps-<mode>.<ext>` name.
 */
export function resolveOutputPath({ inputPath, mode, outFps, linearNative, format, output }) {
  const fpsTag = linearNative && mode === 'linear' ? '' : `${formatFps(outFps)}fps-`;
  const ext = format;
  const inputDir = path.dirname(inputPath);
  const baseName = path.basename(inputPath, path.extname(inputPath));
  const defaultOutput = path.join(inputDir, `${baseName}-silkflow-${fpsTag}${MODE_SLUG[mode]}.${ext}`);
  return path.resolve(output || defaultOutput);
}

function validateRange(value, min, max, name) {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}.`);
  }
}

/**
 * Process a video through the chosen mode.
 *
 * @param {object} options
 * @param {string} options.input
 * @param {'flow'|'trail'|'linear'} options.mode
 * @param {number|null} [options.targetFps]
 * @param {'compact'|'high'|'master'} [options.quality]
 * @param {'mp4'|'webm'} [options.format]
 * @param {string|null} [options.output]
 * @param {boolean} [options.overwrite]
 * @param {number} [options.shutterAngle]
 * @param {number} [options.decay]
 * @param {number} [options.samples]
 * @param {number} [options.blend]
 * @param {number|null} [options.fps]      optional resample fps for linear blend
 * @param {number|null} [options.width]    requested output width (aspect-locked)
 * @param {number|null} [options.height]   requested output height (aspect-locked)
 * @param {number|null} [options.videoBitrate]  override video bitrate in bits/s
 * @param {number|null} [options.audioBitrate]  audio bitrate in bits/s
 * @param {boolean} [options.mute]
 * @param {(info: object) => void} [options.onInfo]
 * @param {(progress: {frame:number,total:number,elapsed:number}) => void} [options.onProgress]
 */
export async function processVideo(options) {
  const startedAt = Date.now();
  const inputPath = path.resolve(options.input);
  let stat;
  try {
    stat = fs.statSync(inputPath);
  } catch {
    throw new Error(`Input file not found: ${inputPath}`);
  }
  if (!stat.isFile()) throw new Error(`Input path is not a file: ${inputPath}`);

  const mode = options.mode;
  if (!MODE_SLUG[mode]) throw new Error(`Unknown mode: ${mode}`);
  const quality = QUALITY_PRESETS[options.quality] ? options.quality : 'high';
  const preset = QUALITY_PRESETS[quality];
  const format = options.format === 'webm' ? 'webm' : 'mp4';

  const media = await probeMedia(inputPath);
  const srcFps = media.fps;
  const sourceWidth = media.width;
  const sourceHeight = media.height;
  const { width, height } = resolveOutputDimensions(
    sourceWidth,
    sourceHeight,
    options.width ?? null,
    options.height ?? null,
  );
  const frameCount = media.frameCount;

  const shutterAngle = Number.isFinite(options.shutterAngle) ? options.shutterAngle : 180;
  validateRange(shutterAngle, 0, 360, 'Shutter angle');
  const decay = Number.isFinite(options.decay) ? options.decay : 0.55;
  validateRange(decay, 0.001, 1, 'Decay');
  const samples = Math.round(Number.isFinite(options.samples) ? options.samples : 8);
  validateRange(samples, 1, 64, 'Samples');
  const blend = Number.isFinite(options.blend) ? options.blend : 0.5;
  validateRange(blend, 0, 1, 'Blend');

  let outFps;
  let totalFrames;
  let linearNative = false;
  if (mode === 'linear') {
    if (options.fps !== null && options.fps !== undefined) {
      outFps = Number(options.fps);
      if (!Number.isFinite(outFps) || outFps < 1) {
        throw new Error('Output FPS for linear blend must be at least 1.');
      }
      if (outFps > srcFps * 16 + 0.01) {
        throw new Error(`Requested ${formatFps(outFps)} fps exceeds the 16× source cap (${formatFps(srcFps * 16)} fps).`);
      }
      totalFrames = Math.floor(((frameCount - 1) * outFps) / srcFps + 1e-6) + 1;
    } else {
      linearNative = true;
      outFps = srcFps;
      totalFrames = Math.max(1, frameCount);
    }
  } else {
    outFps = Number(options.targetFps);
    if (!Number.isFinite(outFps) || outFps < 1) {
      throw new Error('Target FPS must be at least 1.');
    }
    if (outFps > srcFps * 16 + 0.01) {
      throw new Error(
        `Target FPS ${formatFps(outFps)} exceeds the 16× source cap (max ${formatFps(srcFps * 16)} fps for this ${formatFps(srcFps)} fps clip).`,
      );
    }
    totalFrames = Math.floor(((frameCount - 1) * outFps) / srcFps + 1e-6) + 1;
  }

  const ext = format;
  const outputPath = resolveOutputPath({
    inputPath,
    mode,
    outFps,
    linearNative,
    format,
    output: options.output,
  });

  if (outputPath === inputPath) {
    throw new Error('Output path must be different from the input path.');
  }
  if (fs.existsSync(outputPath)) {
    if (!options.overwrite) {
      const error = new Error(`Output already exists: ${outputPath}\nUse --overwrite (-y) or choose another path with --output (-o).`);
      error.code = 'OUTPUT_EXISTS';
      throw error;
    }
  }
  const outDir = path.dirname(outputPath);
  fs.mkdirSync(outDir, { recursive: true });

  const hasVideoBitrateOverride = Number.isFinite(options.videoBitrate) && options.videoBitrate > 0;
  const bitrate = hasVideoBitrateOverride
    ? Math.round(options.videoBitrate)
    : computeBitrate(format, preset, width, height, outFps);
  const audioBitrate = Number.isFinite(options.audioBitrate) && options.audioBitrate > 0
    ? Math.round(options.audioBitrate)
    : format === 'webm'
      ? 160_000
      : 192_000;
  const includeAudio = media.hasAudio && !options.mute;
  const shutter = shutterFramesFromAngle(shutterAngle, srcFps, outFps);

  const tempName = `.${path.basename(outputPath, path.extname(outputPath))}.tmp-${process.pid}${path.extname(outputPath) || `.${ext}`}`;
  const tempOutput = path.join(outDir, tempName);
  const jobs = mode === 'flow' ? resolveJobs(options.jobs, height) : 1;
  const usePool = mode === 'flow' && jobs > 1;

  const info = {
    input: inputPath,
    output: outputPath,
    mode,
    modeLabel: MODE_LABEL[mode],
    source: media,
    outFps,
    targetFps: mode === 'flow' || mode === 'trail' ? outFps : options.fps ?? null,
    totalFrames,
    width,
    height,
    sourceWidth,
    sourceHeight,
    quality,
    qualityLabel: preset.label,
    format,
    bitrate,
    videoBitrateOverridden: hasVideoBitrateOverride,
    audioBitrate,
    includeAudio,
    shutterAngle,
    shutter,
    decay,
    samples,
    blend,
    linearNative,
    jobs,
  };
  options.onInfo?.(info);

  const frameBytes = width * height * 3;
  const reader = new FrameReader(inputPath, {
    ...media,
    width,
    height,
    sourceWidth,
    sourceHeight,
  });
  // Expose input label for decode error messages.
  reader.inputLabel = inputPath;
  const encoder = new FrameEncoder({
    input: inputPath,
    output: outputPath,
    tempOutput,
    format,
    width,
    height,
    fps: outFps,
    bitrate,
    audioBitrate,
    preset,
    includeAudio,
  });

  const estimator = new MotionEstimator();
  if (mode === 'flow') estimator.reset();

  let bufP;
  let bufA;
  let bufFree;
  let outFrame;
  let flowField = null;
  let slotMap = null;
  let pool = null;
  if (usePool) {
    const allocShared = () => Buffer.from(new SharedArrayBuffer(frameBytes));
    bufP = allocShared();
    bufA = allocShared();
    bufFree = allocShared();
    outFrame = allocShared();
    flowField = new Float32Array(new SharedArrayBuffer(width * height * 3 * 4));
    slotMap = new Map([
      [bufP, 0],
      [bufA, 1],
      [bufFree, 2],
    ]);
  } else {
    bufP = Buffer.allocUnsafe(frameBytes);
    bufA = Buffer.allocUnsafe(frameBytes);
    bufFree = Buffer.allocUnsafe(frameBytes);
    outFrame = Buffer.allocUnsafe(frameBytes);
    if (mode === 'flow') flowField = new Float32Array(width * height * 3);
  }
  let lowA = null;
  let lowB = null;
  let lowW = 0;
  let lowH = 0;
  if (mode === 'flow') {
    const dims = lowresDimensions(width, height);
    lowW = dims.width;
    lowH = dims.height;
    lowA = createLowresBuffer(lowW, lowH);
    lowB = createLowresBuffer(lowW, lowH);
  }

  let emitted = 0;
  const report = () => {
    options.onProgress?.({
      frame: emitted,
      total: totalFrames,
      elapsed: (Date.now() - startedAt) / 1000,
    });
  };

  const writeAndCount = async (frame) => {
    await encoder.writeFrame(frame);
    emitted += 1;
    report();
  };

  let succeeded = false;
  try {
    if (usePool) {
      pool = new FlowWorkerPool({
        width,
        height,
        frameBufs: [bufP.buffer, bufA.buffer, bufFree.buffer],
        fieldBuf: flowField.buffer,
        outBuf: outFrame.buffer,
        jobs,
      });
    }
    if (linearNative) {
      // Temporal blend at native cadence: out[i] = (1−b)·frame[i−1] + b·frame[i].
      let have = await reader.next(bufP);
      if (!have) throw new Error('The input did not contain any decodable video frames.');
      await writeAndCount(bufP);
      let prev = bufP;
      let free = bufA;
      for (let i = 1; i < totalFrames; i += 1) {
        if (emitted >= totalFrames) break;
        have = await reader.next(free);
        if (!have) {
          // Decoder ended early; hold the last frame to fill the expected count.
          while (emitted < totalFrames) await writeAndCount(prev);
          break;
        }
        renderCrossfade(outFrame, prev, free, blend);
        await writeAndCount(outFrame);
        const oldPrev = prev;
        prev = free;
        free = oldPrev;
        if (have === null) {
          while (emitted < totalFrames) await writeAndCount(prev);
          break;
        }
      }
    } else {
      // Intervals A→B: read initial frame into P and A.
      const first = await reader.next(bufA);
      if (!first) throw new Error('The input did not contain any decodable video frames.');
      bufP.set(bufA);
      if (mode === 'flow') downsampleLuma(bufA, width, height, lowA);

      const intervals = Math.max(0, frameCount - 1);
      let n = 0;

      const emitAt = async (p, k, P, A, B, held) => {
        if (held) {
          // End of stream: hold the last frame instead of inventing motion.
          renderCrossfade(outFrame, A, A, 0);
        } else if (mode === 'flow') {
          const alpha = p - k <= 0 ? 0 : p - k >= 1 ? 1 : p - k;
          if (pool) {
            await pool.render({
              aIndex: slotMap.get(A),
              bIndex: slotMap.get(B),
              alpha,
              shutter,
              samples,
            });
          } else {
            renderFlow(outFrame, A, B, flowField, width, height, alpha, shutter, samples);
          }
        } else if (mode === 'trail') {
          const alpha = p - k <= 0 ? 0 : p - k >= 1 ? 1 : p - k;
          renderTrail(outFrame, P, A, B, alpha, shutter, decay, 12);
        } else {
          const alpha = p - k <= 0 ? 0 : p - k >= 1 ? 1 : p - k;
          renderCrossfade(outFrame, A, B, alpha);
        }
        await writeAndCount(outFrame);
      };

      if (frameCount <= 1) {
        while (n < totalFrames) {
          await emitAt(0, 0, bufP, bufA, bufA, true);
          n += 1;
        }
      }

      for (let k = 0; k < intervals && n < totalFrames; k += 1) {
        const read = await reader.next(bufFree);
        const got = read === true;
        const B = got ? bufFree : bufA;

        if (got && mode === 'flow') {
          downsampleLuma(bufFree, width, height, lowB);
          const flow = estimator.estimate(lowA, lowB, lowW, lowH);
          buildFlowField(flow, width, height, flowField);
        }

        const isLast = k === intervals - 1 || !got;
        while (n < totalFrames) {
          const p = (n * srcFps) / outFps;
          const limit = k + 1;
          if (!(p < limit - 1e-9 || (isLast && p <= limit + 1e-6))) break;
          await emitAt(p, k, bufP, bufA, B, !got);
          n += 1;
        }

        if (!got) break;
        if (mode === 'flow') {
          const oldLowA = lowA;
          lowA = lowB;
          lowB = oldLowA;
        }
        // Rotate ring: P ← A, A ← new frame, free ← old P.
        const oldP = bufP;
        bufP = bufA;
        bufA = bufFree;
        bufFree = oldP;
      }

      // Emit any remaining outputs (e.g. early EOF).
      while (n < totalFrames) {
        await emitAt(0, 0, bufP, bufA, bufA, true);
        n += 1;
      }
    }

    if (emitted === 0) throw new Error('No output frames were rendered.');
    if (pool) {
      await pool.close();
      pool = null;
    }
    await encoder.finish();

    if (fs.existsSync(outputPath) && options.overwrite) fs.rmSync(outputPath, { force: true });
    fs.renameSync(tempOutput, outputPath);
    succeeded = true;
  } catch (error) {
    if (pool) {
      try {
        await pool.close();
      } catch {
        /* ignore */
      }
      pool = null;
    }
    try {
      await encoder.abort();
    } catch {
      /* ignore */
    }
    try {
      await reader.close();
    } catch {
      /* ignore */
    }
    try {
      if (fs.existsSync(tempOutput)) fs.rmSync(tempOutput, { force: true });
    } catch {
      /* ignore */
    }
    throw error;
  }

  // Clean up the decoder (it may still be waiting for more frames to be read).
  try {
    await reader.close();
  } catch {
    /* ignore */
  }

  if (!succeeded) throw new Error('Export did not complete.');
  const elapsed = (Date.now() - startedAt) / 1000;
  return {
    ...info,
    framesWritten: emitted,
    elapsed,
    outputSize: fs.statSync(outputPath).size,
  };
}
