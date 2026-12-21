/**
 * interactive.js — question-driven setup for `silkflow --interactive`.
 *
 * Prompts for the same values the positional / flag CLI accepts, shows the
 * probed source metadata, previews the aspect-locked resolution, lets you
 * tune the mode-specific motion settings, and reviews the final render before
 * starting. Every answer is passed through `parseArgs` so validation and
 * defaults stay identical to the command-line path.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, parseBitrate, UsageError } from './args.js';
import { computeBitrate, probeMedia, QUALITY_PRESETS } from './media.js';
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

const MODE_LABEL = {
  flow: 'Optical flow',
  trail: 'Shutter trail',
  linear: 'Linear blend',
};

function normalizeKey(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function parseInteger(value, min, max) {
  if (!/^\d+$/.test(String(value).trim())) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function parseNumberAnswer(value) {
  const text = String(value).trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function cleanPath(value) {
  let text = String(value ?? '').trim();
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1);
  }
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    text = path.join(os.homedir(), text.slice(1));
  }
  return text;
}

function formatRate(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return 'auto';
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

function suggestedTargetFps(srcFps) {
  const doubled = Math.round(srcFps * 2 * 1000) / 1000;
  return doubled > 0 ? doubled : 60;
}

/** @param {boolean} color */
function makeUi(color) {
  const wrap = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : String(text));
  return {
    bold: (text) => wrap('1', text),
    dim: (text) => wrap('2', text),
    cyan: (text) => wrap('36', text),
    green: (text) => wrap('32', text),
    yellow: (text) => wrap('33', text),
  };
}

async function askAnswer(ask, prompt, defaultValue = '') {
  const hasDefault = defaultValue !== '' && defaultValue !== null && defaultValue !== undefined;
  const raw = await ask(`${prompt}${hasDefault ? ` [${defaultValue}]` : ''}: `);
  const value = raw === null || raw === undefined ? '' : String(raw).trim();
  if (value === '') return hasDefault ? String(defaultValue) : '';
  return value;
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
 * @param {boolean} [options.color]
 * @returns {Promise<object>} parsed CLI options
 */
export async function collectInteractiveOptions({
  ask,
  meta,
  probe = probeMedia,
  write = () => {},
  inputDefault = null,
  color = false,
} = {}) {
  if (typeof ask !== 'function') throw new Error('Interactive mode needs an ask() function.');

  const ui = makeUi(color);
  const prompt = (label) => ui.cyan(label);
  const note = (text) => write(`  ${ui.dim(text)}\n`);
  const warn = (text) => write(`  ${ui.yellow(text)}\n`);
  const success = (text) => write(`  ${ui.green('✓')} ${text}\n`);
  const askText = (label, defaultValue = '') => askAnswer(ask, prompt(label), defaultValue);

  let step = 0;
  const section = (title) => {
    step += 1;
    write(`\n${ui.cyan(ui.bold(`Step ${step}/7 · ${title}`))}\n`);
  };

  write(`${ui.bold(ui.cyan('SilkFlow interactive setup'))}${meta?.version ? ui.dim(`  v${meta.version}`) : ''}\n`);
  write(`${ui.dim('A guided way to set up a render — no long command line required.')}\n`);
  write(`${ui.dim('Press Enter to accept any [default]. Answers are validated as you go; Ctrl+C cancels.')}\n`);

  const askRange = async (label, defaultValue, min, max) => {
    while (true) {
      const answer = await askText(label, defaultValue);
      const value = parseNumberAnswer(answer);
      if (!Number.isFinite(value) || value < min || value > max) {
        warn(`Enter a number between ${min} and ${max}.`);
        continue;
      }
      return value;
    }
  };

  const askInt = async (label, defaultValue, min, max) => {
    while (true) {
      const answer = await askText(label, defaultValue);
      const value = parseInteger(answer, min, max);
      if (value === null) {
        warn(`Enter a whole number between ${min} and ${max}.`);
        continue;
      }
      return value;
    }
  };

  const askJobs = async () => {
    while (true) {
      const answer = normalizeKey(await askText('Render threads (0 = auto)', '0'));
      if (answer === 'auto' || answer === '0') return 0;
      const value = parseInteger(answer, 1, 64);
      if (value === null) {
        warn('Enter 0 for auto, or a whole number between 1 and 64.');
        continue;
      }
      return value;
    }
  };

  // ── Step 1: source ───────────────────────────────────────────────────────
  section('Choose a clip');
  note('Paste a path, or drag a video file into this terminal. Quotes and ~ are fine.');

  let input = inputDefault ? cleanPath(inputDefault) : '';
  /** @type {object} */
  let media;
  while (true) {
    const candidate = cleanPath(await askText('Input video path', input));
    if (!candidate) {
      warn('Please enter a path to a video file.');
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
      warn(`Could not read "${candidate}": ${error && error.message ? error.message : error}`);
      input = inputDefault ? cleanPath(inputDefault) : '';
    }
  }

  const frameCount =
    Number.isFinite(media.frameCount) && media.frameCount > 0
      ? media.frameCount
      : Math.max(1, Math.round(media.duration * media.fps));
  const audioTag = media.hasAudio ? ui.green(' · audio') : ui.dim(' · no audio');
  write(
    `  ${ui.green('✓')} ${ui.bold(path.basename(input))} ${ui.dim('·')} ${media.width}×${media.height} ${ui.dim('·')} ` +
      `${formatFps(media.fps)} fps ${ui.dim('·')} ${media.duration.toFixed(2)} s ${ui.dim('·')} ` +
      `${frameCount.toLocaleString('en-US')} frame${frameCount === 1 ? '' : 's'}${audioTag}\n`,
  );

  // ── Step 2: mode and timing ──────────────────────────────────────────────
  section('Mode & timing');
  write('  What should SilkFlow do?\n');
  write(`    ${ui.cyan('1')}  Optical flow   ${ui.dim('— smooth interpolated motion with shutter blur')}\n`);
  write(`    ${ui.cyan('2')}  Shutter trail  ${ui.dim('— trailing exposure / echo effect')}\n`);
  write(`    ${ui.cyan('3')}  Linear blend   ${ui.dim('— simple frame crossfade')}\n\n`);

  let mode = null;
  while (!mode) {
    const answer = normalizeKey(await askText('Choose a mode', '1'));
    mode = MODE_ANSWERS[answer] || null;
    if (!mode) warn('Choose 1, 2, 3, or a mode name (optical flow / shutter trail / linear blend).');
  }

  const maxFps = media.fps * 16;
  let targetFps = null;
  let linearFps = null;
  if (mode === 'linear') {
    note(`Leave blank for native cadence (${formatFps(media.fps)} fps), or resample up to ${formatFps(maxFps)} fps.`);
    while (true) {
      const answer = await askText(`Resample FPS (blank = native ${formatFps(media.fps)} fps)`);
      if (!answer) break;
      const value = parseNumberAnswer(answer);
      if (!Number.isFinite(value) || value < 1) {
        warn('Enter a positive number, or leave blank to keep native cadence.');
        continue;
      }
      if (value > maxFps + 0.01) {
        warn(`FPS must be at most ${formatFps(maxFps)} (16× the source).`);
        continue;
      }
      linearFps = value;
      break;
    }
  } else {
    const defaultFps = suggestedTargetFps(media.fps);
    note(
      `Source is ${formatFps(media.fps)} fps. Try ${formatFps(defaultFps)} fps (2×), or go up to ${formatFps(maxFps)} fps.`,
    );
    while (true) {
      const answer = await askText('Target output FPS', formatFps(defaultFps));
      const value = parseNumberAnswer(answer);
      if (!Number.isFinite(value) || value < 1) {
        warn('Enter a target FPS of at least 1.');
        continue;
      }
      if (value > maxFps + 0.01) {
        warn(`Target FPS must be at most ${formatFps(maxFps)} (16× the source).`);
        continue;
      }
      targetFps = value;
      break;
    }
  }

  // ── Step 3: motion settings and quality ──────────────────────────────────
  section('Motion & quality');
  let shutterAngle = 180;
  let samples = 8;
  let decay = 0.55;
  let blend = 0.5;
  let jobs = 0;

  if (mode === 'flow') {
    note('Optical flow estimates motion between frames and blurs along it; uncertain areas stay crisp.');
    note('180° is a natural cinematic shutter · 0° = no blur · 360° = one full frame.');
    shutterAngle = await askRange('Shutter angle in degrees (0–360)', '180', 0, 360);
    note('More shutter samples give smoother blur but take longer (1–64).');
    samples = await askInt('Shutter samples per frame (1–64)', '8', 1, 64);
    note('Render threads: 0 = auto, 1 = main thread, up to 64.');
    jobs = await askJobs();
  } else if (mode === 'trail') {
    note('Shutter trail leaves fading echoes behind movement.');
    note('180° is a natural cinematic shutter · 0° = no trail · 360° = one full frame.');
    shutterAngle = await askRange('Shutter angle in degrees (0–360)', '180', 0, 360);
    note('Lower decay fades older frames faster; 1 keeps an even box trail.');
    decay = await askRange('Decay (0.001–1)', '0.55', 0.001, 1);
  } else if (linearFps === null) {
    note('Linear blend crossfades each frame with the previous one at native cadence.');
    note('0 shows the previous frame · 1 shows the current frame · 0.5 is an even blend.');
    blend = await askRange('Blend amount (0–1)', '0.5', 0, 1);
  } else {
    note(`Linear blend will resample to ${formatFps(linearFps)} fps using even crossfades.`);
  }

  write('\n');
  note('Quality preset: compact = smaller/faster · high = balanced · master = best detail/slowest.');
  let quality = null;
  while (!quality) {
    const answer = normalizeKey(await askText('Quality preset (compact / high / master)', 'high'));
    quality = QUALITY_ANSWERS[answer] || null;
    if (!quality) warn('Choose compact, high, or master.');
  }

  // ── Step 4: format, resolution, bitrates ─────────────────────────────────
  section('Format, resolution & bitrate');
  note('MP4 uses H.264 + AAC (widely compatible); WebM uses VP9 + Opus (open format).');
  let format = null;
  while (!format) {
    const answer = normalizeKey(await askText('Output format (mp4 / webm)', 'mp4'));
    if (answer === 'mp4' || answer === 'm4v') format = 'mp4';
    else if (answer === 'webm') format = 'webm';
    else warn('Choose mp4 or webm.');
  }

  const baseDims = resolveOutputDimensions(media.width, media.height);
  let outputDims = baseDims;
  write('\n');
  note(`Resolution stays locked to the ${media.width}:${media.height} aspect ratio with even pixels.`);
  note('Enter a width; the matching height is suggested and can be accepted with Enter.');
  while (true) {
    const width = await askInt('Output width in pixels', String(baseDims.width), 2, 16384);
    const suggested = resolveOutputDimensions(media.width, media.height, width, null);
    const height = await askInt('Output height in pixels', String(suggested.height), 2, 16384);
    try {
      outputDims = resolveOutputDimensions(media.width, media.height, width, height);
      break;
    } catch (error) {
      warn(error.message);
    }
  }
  success(`Output size ${outputDims.width}×${outputDims.height}`);

  write('\n');
  note('Leave blank to let the quality preset choose a bitrate, or enter e.g. 8M, 6000k, or 8000 (kbps).');
  let videoBitrateArg = null;
  while (true) {
    const answer = await askText('Video bitrate (blank = auto)');
    if (!answer) break;
    try {
      parseBitrate(answer, '--video-bitrate');
      videoBitrateArg = answer;
      break;
    } catch (error) {
      warn(error.message);
    }
  }

  // ── Step 5: audio ────────────────────────────────────────────────────────
  section('Audio');
  let mute = false;
  let audioBitrateArg = null;
  if (media.hasAudio) {
    note('The source audio is kept by default and trimmed or silence-padded to the video length.');
    while (true) {
      const answer = normalizeKey(await askText('Audio (keep / mute)', 'keep'));
      if (answer === 'keep' || answer === 'yes' || answer === 'y') {
        mute = false;
        break;
      }
      if (answer === 'mute' || answer === 'no' || answer === 'n') {
        mute = true;
        break;
      }
      warn('Choose keep or mute.');
    }
    if (!mute) {
      const defaultAudio = format === 'webm' ? '160k' : '192k';
      note(`128k–256k is plenty for most clips; the default is ${defaultAudio}.`);
      while (true) {
        const answer = await askText('Audio bitrate', defaultAudio);
        try {
          const bps = parseBitrate(answer, '--audio-bitrate');
          if (bps < 16_000 || bps > 512_000) {
            throw new UsageError('--audio-bitrate must be between 16 kbps and 512 kbps.');
          }
          audioBitrateArg = answer;
          break;
        } catch (error) {
          warn(error.message);
        }
      }
    }
  } else {
    note('No audio stream detected — the output will be video-only.');
  }

  // ── Step 6: output path ──────────────────────────────────────────────────
  section('Output file');
  const previewOutFps = mode === 'linear' ? (linearFps ?? media.fps) : targetFps;
  const automaticPath = resolveOutputPath({
    inputPath: path.resolve(input),
    mode,
    outFps: previewOutFps,
    linearNative: mode === 'linear' && linearFps === null,
    format,
    output: null,
  });
  note('Leave blank to save next to the clip:');
  write(`  ${ui.dim(automaticPath)}\n\n`);

  const buildArgv = (outputArg) => {
    const argv = [input];
    if (mode === 'linear') {
      argv.push('linear blend', quality);
      if (Number.isFinite(linearFps)) argv.push('--fps', String(linearFps));
      if (linearFps === null) argv.push('--blend', String(blend));
    } else {
      argv.push(MODE_CLI[mode], formatFps(targetFps), quality);
      argv.push('--shutter-angle', String(shutterAngle));
      if (mode === 'flow') {
        argv.push('--samples', String(samples));
        if (jobs !== 0) argv.push('--jobs', String(jobs));
      } else {
        argv.push('--decay', String(decay));
      }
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

  let options;
  let outputPath;
  while (true) {
    const outputAnswer = cleanPath(await askText('Output path (blank = automatic)'));
    try {
      options = parseArgs(buildArgv(outputAnswer || null), meta);
    } catch (error) {
      if (error instanceof UsageError) {
        warn(error.message);
        continue;
      }
      throw error;
    }
    outputPath = resolveOutputPath({
      inputPath: path.resolve(options.input),
      mode: options.mode,
      outFps: options.targetFps ?? options.fps ?? media.fps,
      linearNative: options.mode === 'linear' && options.fps === null,
      format: options.format,
      output: options.output,
    });
    if (!fs.existsSync(outputPath)) break;
    warn(`${outputPath} already exists.`);
    const overwrite = normalizeKey(await askText('Overwrite? (y/N)', 'n'));
    if (overwrite === 'y' || overwrite === 'yes') {
      options.overwrite = true;
      break;
    }
    note('Choose another output path.');
  }
  options.interactive = false;

  // ── Step 7: review and start ─────────────────────────────────────────────
  section('Review & render');
  const outFps = options.targetFps ?? options.fps ?? media.fps;
  const totalFrames =
    options.mode === 'linear' && options.fps === null
      ? frameCount
      : Math.floor(((frameCount - 1) * outFps) / media.fps + 1e-6) + 1;
  const videoBps =
    Number.isFinite(options.videoBitrate) && options.videoBitrate > 0
      ? options.videoBitrate
      : computeBitrate(options.format, QUALITY_PRESETS[options.quality], outputDims.width, outputDims.height, outFps);
  const audioBps =
    Number.isFinite(options.audioBitrate) && options.audioBitrate > 0
      ? options.audioBitrate
      : options.format === 'webm'
        ? 160_000
        : 192_000;

  let modeSummary;
  if (options.mode === 'flow') {
    const threads = options.jobs > 0 ? `${options.jobs} thread${options.jobs === 1 ? '' : 's'}` : 'auto threads';
    modeSummary = `Optical flow · ${options.shutterAngle}° shutter · ${options.samples} samples · ${threads}`;
  } else if (options.mode === 'trail') {
    modeSummary = `Shutter trail · ${options.shutterAngle}° shutter · decay ${options.decay}`;
  } else if (options.fps === null) {
    modeSummary = `Linear blend · native cadence · blend ${options.blend}`;
  } else {
    modeSummary = `Linear blend · ${formatFps(outFps)} fps resample`;
  }

  const audioSummary = !media.hasAudio
    ? 'no audio stream (video-only)'
    : options.mute
      ? 'muted'
      : `${options.format === 'webm' ? 'Opus' : 'AAC'} ${formatRate(audioBps)}`;

  const rows = [
    ['Input', `${media.width}×${media.height} · ${formatFps(media.fps)} fps · ${media.duration.toFixed(2)} s`],
    [
      'Output',
      `${outputDims.width}×${outputDims.height} · ${formatFps(outFps)} fps · ` +
        `${totalFrames.toLocaleString('en-US')} frames · ${options.format.toUpperCase()} · ${QUALITY_PRESETS[options.quality].label}`,
    ],
    ['Mode', modeSummary],
    ['Video', `${formatRate(videoBps)}${options.videoBitrate ? '' : ' (auto)'}`],
    ['Audio', audioSummary],
    ['File', outputPath],
  ];
  write('\n');
  for (const [label, value] of rows) {
    write(`  ${ui.dim(label.padEnd(8))}${value}\n`);
  }
  write('\n');

  while (true) {
    const answer = normalizeKey(await askText('Start render? (Y/n)', 'y'));
    if (answer === 'y' || answer === 'yes') break;
    if (answer === 'n' || answer === 'no') {
      const error = new Error('render cancelled — no files were written.');
      error.code = 'ABORT_ERR';
      error.name = 'AbortError';
      error.friendly = true;
      throw error;
    }
    warn('Answer y to start or n to cancel.');
  }

  write('\n');
  return options;
}
