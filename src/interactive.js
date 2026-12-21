/**
 * interactive.js — question-driven setup for `silkflow --interactive`.
 *
 * Prompts for the same values the positional / flag CLI accepts, shows the
 * probed source metadata, previews the aspect-locked resolution, and builds a
 * regular parsed options object through `parseArgs` so validation and
 * defaults stay identical to the command-line path.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, parseBitrate, UsageError } from './args.js';
import { probeMedia } from './media.js';
import { formatFps, resolveOutputDimensions, resolveOutputPath } from './pipeline.js';

const MODE_ANSWERS = {
  '1': 'flow',
  flow: 'flow',
  optical: 'flow',
  'optical flow': 'flow',
  opticalflow: 'flow',
  '2': 'trail',
  trail: 'trail',
  shutter: 'trail',
  'shutter trail': 'trail',
  shuttertrail: 'trail',
  '3': 'linear',
  linear: 'linear',
  blend: 'linear',
  crossfade: 'linear',
  'linear blend': 'linear',
  linearblend: 'linear',
};

const QUALITY_ANSWERS = {
  compact: 'compact',
  standard: 'compact',
  low: 'compact',
  small: 'compact',
  high: 'high',
  medium: 'high',
  normal: 'high',
  balanced: 'high',
  master: 'master',
  best: 'master',
  max: 'master',
  ultra: 'master',
  highest: 'master',
};

const MODE_CLI = {
  flow: 'optical flow',
  trail: 'shutter trail',
  linear: 'linear blend',
};

function normalizeKey(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ');
}

async function askAnswer(ask, prompt, defaultValue = '') {
  const hasDefault = defaultValue !== '' && defaultValue !== null && defaultValue !== undefined;
  const raw = await ask(`${prompt}${hasDefault ? ` [${defaultValue}]` : ''}: `);
  const value = raw === null || raw === undefined ? '' : String(raw).trim();
  if (value === '') return hasDefault ? String(defaultValue) : '';
  return value;
}

function parseInteger(value, label, min = 2, max = 16384) {
  if (!/^\d+$/.test(value)) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function parseNumberAnswer(value, label) {
  const text = String(value).trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function suggestedTargetFps(srcFps) {
  const doubled = Math.round(srcFps * 2 * 1000) / 1000;
  return doubled > 0 ? doubled : 60;
}

/**
 * Collect interactive answers.
 *
 * @param {object} options
 * @param {(prompt:string) => Promise<string>} options.ask
 * @param {{version:string}} options.meta
 * @param {(input:string) => Promise<object>} [options.probe]
 * @param {(text:string) => void} [options.write]
 * @param {string|null} [options.inputDefault]
 * @returns {Promise<object>} parsed CLI options
 */
export async function collectInteractiveOptions({
  ask,
  meta,
  probe = probeMedia,
  write = () => {},
  inputDefault = null,
} = {}) {
  if (typeof ask !== 'function') throw new Error('Interactive mode needs an ask() function.');

  write('SilkFlow interactive setup\n');
  write('Answer the prompts below; press Enter to accept a default.\n\n');

  let input = inputDefault ? String(inputDefault).trim() : '';
  /** @type {object} */
  let media;
  while (true) {
    const candidate = await askAnswer(ask, 'Input video path', input);
    if (!candidate) {
      write('Please enter a path to a video file.\n');
      continue;
    }
    const resolved = path.resolve(candidate);
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) throw new Error('path is not a file');
      media = await probe(resolved);
      input = candidate;
      break;
    } catch (error) {
      write(`Could not read "${candidate}": ${error && error.message ? error.message : error}\n`);
      input = inputDefault ? String(inputDefault).trim() : '';
    }
  }

  const audioInfo = media.hasAudio ? ' · audio' : '';
  write(
    `Source: ${media.width}×${media.height} · ${formatFps(media.fps)} fps · ${media.duration.toFixed(2)} s${audioInfo}\n\n`,
  );

  // ── Mode ────────────────────────────────────────────────────────────────
  write('Mode:\n');
  write('  1) Optical flow — interpolated motion blur\n');
  write('  2) Shutter trail — trailing exposure\n');
  write('  3) Linear blend — frame crossfade\n');
  let mode = null;
  while (!mode) {
    const answer = normalizeKey(await askAnswer(ask, 'Choose mode', '1'));
    mode = MODE_ANSWERS[answer] || null;
    if (!mode) write('Choose 1, 2, 3, or a mode name (optical flow / shutter trail / linear blend).\n');
  }

  // ── Target / resample FPS ───────────────────────────────────────────────
  let targetFps = null;
  let linearFps = null;
  if (mode === 'linear') {
    while (true) {
      const answer = await askAnswer(ask, 'Resample FPS for linear blend (blank = native cadence)', '');
      if (!answer) break;
      const value = parseNumberAnswer(answer);
      if (!Number.isFinite(value) || value < 1) {
        write('Enter a positive number, or leave blank to keep native cadence.\n');
        continue;
      }
      if (value > media.fps * 16 + 0.01) {
        write(`FPS must be at most ${formatFps(media.fps * 16)} (16× the source).\n`);
        continue;
      }
      linearFps = value;
      break;
    }
  } else {
    const defaultFps = suggestedTargetFps(media.fps);
    while (true) {
      const answer = await askAnswer(
        ask,
        `Target output FPS (source ${formatFps(media.fps)} fps, max ${formatFps(media.fps * 16)})`,
        formatFps(defaultFps),
      );
      const value = parseNumberAnswer(answer);
      if (!Number.isFinite(value) || value < 1) {
        write('Enter a target FPS of at least 1.\n');
        continue;
      }
      if (value > media.fps * 16 + 0.01) {
        write(`Target FPS must be at most ${formatFps(media.fps * 16)} (16× the source).\n`);
        continue;
      }
      targetFps = value;
      break;
    }
  }

  // ── Quality ─────────────────────────────────────────────────────────────
  let quality = null;
  while (!quality) {
    const answer = normalizeKey(await askAnswer(ask, 'Quality (compact / high / master)', 'high'));
    quality = QUALITY_ANSWERS[answer] || null;
    if (!quality) write('Choose compact, high, or master.\n');
  }

  // ── Format ──────────────────────────────────────────────────────────────
  let format = null;
  while (!format) {
    const answer = normalizeKey(await askAnswer(ask, 'Output format (mp4 / webm)', 'mp4'));
    if (answer === 'mp4' || answer === 'm4v') format = 'mp4';
    else if (answer === 'webm') format = 'webm';
    else write('Choose mp4 or webm.\n');
  }

  // ── Resolution (aspect locked) ──────────────────────────────────────────
  const baseDims = resolveOutputDimensions(media.width, media.height);
  let outputDims = baseDims;
  write(`\nResolution stays locked to the ${media.width}:${media.height} aspect ratio and even dimensions.\n`);
  while (true) {
    const widthAnswer = await askAnswer(ask, 'Output width in pixels', String(baseDims.width));
    const width = parseInteger(widthAnswer, '--width');
    if (!width) {
      write('Enter a whole number of pixels between 2 and 16384.\n');
      continue;
    }
    const suggested = resolveOutputDimensions(media.width, media.height, width, null);
    const heightAnswer = await askAnswer(ask, 'Output height in pixels', String(suggested.height));
    const height = parseInteger(heightAnswer, '--height');
    if (!height) {
      write('Enter a whole number of pixels between 2 and 16384.\n');
      continue;
    }
    try {
      outputDims = resolveOutputDimensions(media.width, media.height, width, height);
      break;
    } catch (error) {
      write(`${error.message}\n`);
    }
  }

  // ── Video bitrate ───────────────────────────────────────────────────────
  let videoBitrateArg = null;
  while (true) {
    const answer = await askAnswer(ask, 'Video bitrate (kbps, or e.g. 8M; blank = auto from quality)', '');
    if (!answer) break;
    try {
      parseBitrate(answer, '--video-bitrate');
      videoBitrateArg = answer;
      break;
    } catch (error) {
      write(`${error.message}\n`);
    }
  }

  // ── Audio ───────────────────────────────────────────────────────────────
  let mute = false;
  let audioBitrateArg = null;
  if (media.hasAudio) {
    while (true) {
      const answer = normalizeKey(await askAnswer(ask, 'Keep source audio? (keep / mute)', 'keep'));
      if (answer === 'keep' || answer === 'yes' || answer === 'y') {
        mute = false;
        break;
      }
      if (answer === 'mute' || answer === 'no' || answer === 'n') {
        mute = true;
        break;
      }
      write('Choose keep or mute.\n');
    }
    if (!mute) {
      const defaultAudio = format === 'webm' ? '160k' : '192k';
      while (true) {
        const answer = await askAnswer(
          ask,
          `Audio bitrate (kbps or e.g. 128k; default ${defaultAudio})`,
          '',
        );
        if (!answer) break;
        try {
          const bps = parseBitrate(answer, '--audio-bitrate');
          if (bps < 16_000 || bps > 512_000) {
            throw new UsageError('--audio-bitrate must be between 16 kbps and 512 kbps.');
          }
          audioBitrateArg = answer;
          break;
        } catch (error) {
          write(`${error.message}\n`);
        }
      }
    }
  } else {
    write('\nNo audio stream detected — output will be video-only.\n');
  }

  // ── Output path + overwrite confirmation ────────────────────────────────
  const buildArgv = (outputArg) => {
    const argv = [input];
    if (mode === 'linear') {
      argv.push('linear blend', quality);
      if (Number.isFinite(linearFps)) argv.push('--fps', String(linearFps));
    } else {
      argv.push(MODE_CLI[mode], formatFps(targetFps), quality);
    }
    argv.push('--format', format);
    if (outputDims.width !== baseDims.width || outputDims.height !== baseDims.height) {
      argv.push('--width', String(outputDims.width), '--height', String(outputDims.height));
    }
    if (videoBitrateArg) argv.push('--video-bitrate', videoBitrateArg);
    if (mute) argv.push('--mute');
    if (audioBitrateArg) argv.push('--audio-bitrate', audioBitrateArg);
    if (outputArg) argv.push('-o', outputArg);
    return argv;
  };

  while (true) {
    const outputAnswer = await askAnswer(ask, '\nOutput path (blank = automatic next to input)', '');
    let options;
    try {
      options = parseArgs(buildArgv(outputAnswer || null), meta);
    } catch (error) {
      if (error instanceof UsageError) {
        write(`${error.message}\n`);
        continue;
      }
      throw error;
    }
    const outFps = options.targetFps ?? options.fps ?? media.fps;
    const outputPath = resolveOutputPath({
      inputPath: path.resolve(options.input),
      mode: options.mode,
      outFps,
      linearNative: options.mode === 'linear' && options.fps === null,
      format: options.format,
      output: options.output,
    });
    if (!fs.existsSync(outputPath)) {
      options.interactive = false;
      return options;
    }
    const overwrite = normalizeKey(
      await askAnswer(ask, `Output already exists: ${outputPath}\nOverwrite? (y/N)`, 'n'),
    );
    if (overwrite === 'y' || overwrite === 'yes') {
      options.overwrite = true;
      options.interactive = false;
      return options;
    }
    write('Choose another output path.\n');
  }
}
