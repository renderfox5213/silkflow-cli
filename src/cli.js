/**
 * cli.js — command-line entry logic for silkflow.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, UsageError, HELP_TEXT } from './args.js';
import { processVideo, formatFps } from './pipeline.js';

const PKG = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const VERSION = PKG.version || '0.1.0';

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '?';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[i]}`;
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds)) return '0s';
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}m ${String(r).padStart(2, '0')}s`;
}

function formatBitrate(bps) {
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

function printInfo(info, err) {
  const media = info.source;
  const ratio = info.outFps / media.fps;
  const ratioText = ratio >= 1.0001 || ratio < 0.9999 ? ` (${ratio.toFixed(2)}×)` : '';
  const dims = `${info.width}×${info.height}`;
  const srcFrames = media.frameCount;
  err(`SilkFlow CLI ${VERSION}`);
  err(`Input:  ${media.input}`);
  err(
    `        ${dims} · ${formatFps(media.fps)} fps · ${srcFrames} frame${srcFrames === 1 ? '' : 's'} · ${media.duration.toFixed(2)} s${media.hasAudio && !info.includeAudio ? ' · audio muted' : media.hasAudio ? ' · audio' : ''}`,
  );
  err(`Output: ${info.output}`);
  if (info.mode === 'linear' && info.linearNative) {
    err(
      `Mode:   linear blend (native cadence ${formatFps(info.outFps)} fps) · blend ${info.blend.toFixed(2)} · ${info.qualityLabel} · ${formatBitrate(info.bitrate)} · ${info.format.toUpperCase()}`,
    );
  } else if (info.mode === 'linear') {
    err(
      `Mode:   linear blend → ${formatFps(info.outFps)} fps${ratioText} · ${info.qualityLabel} · ${formatBitrate(info.bitrate)} · ${info.format.toUpperCase()} · ${info.totalFrames} frames`,
    );
  } else {
    const modeText = info.mode === 'flow' ? 'optical flow' : 'shutter trail';
    const extra =
      info.mode === 'flow'
        ? ` · ${info.shutterAngle}° shutter · ${info.samples} samples`
        : ` · ${info.shutterAngle}° shutter · decay ${info.decay.toFixed(2)}`;
    err(
      `Mode:   ${modeText} → ${formatFps(info.outFps)} fps${ratioText}${extra} · ${info.qualityLabel} · ${formatBitrate(info.bitrate)} · ${info.format.toUpperCase()} · ${info.totalFrames} frames${info.jobs > 1 ? ` · ${info.jobs} threads` : ''}`,
    );
  }
}

/**
 * @param {string[]} argv
 * @returns {Promise<number>} process exit code
 */
export async function main(argv) {
  let options;
  try {
    options = parseArgs(argv, { version: VERSION });
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`silkflow: ${error.message}\n`);
      process.stderr.write('Run "silkflow --help" for usage.\n');
      return 2;
    }
    throw error;
  }

  if (options.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  if (options.version) {
    process.stdout.write(`silkflow ${VERSION}\n`);
    return 0;
  }

  const quiet = Boolean(options.quiet);
  const err = (line) => {
    if (!quiet) process.stderr.write(`${line}\n`);
  };

  let lastRender = 0;
  let lastDecile = -1;
  let wroteProgress = false;
  const isTTY = Boolean(process.stderr.isTTY);
  let totalForProgress = 1;

  const onProgress = ({ frame, total, elapsed }) => {
    if (quiet) return;
    totalForProgress = total;
    const now = Date.now();
    if (isTTY) {
      if (now - lastRender < 100 && frame < total) return;
      lastRender = now;
      const progress = total > 0 ? frame / total : 1;
      const pct = Math.min(100, Math.floor(progress * 100));
      const rate = elapsed > 0 ? frame / elapsed : 0;
      const eta = rate > 0 ? Math.max(0, (total - frame) / rate) : 0;
      const line = `Rendering ${frame}/${total} · ${pct}% · ${rate.toFixed(1)} fps · ETA ${formatTime(eta)}`;
      process.stderr.write(`\r${line}\x1b[K`);
      wroteProgress = true;
    } else {
      const decile = total > 0 ? Math.floor((frame / total) * 10) : 10;
      if (decile > lastDecile) {
        lastDecile = decile;
        const pct = Math.min(100, Math.floor((frame / total) * 100));
        process.stderr.write(`Rendering… ${pct}% (${frame}/${total} frames)\n`);
        wroteProgress = true;
      }
    }
  };

  try {
    const result = await processVideo({
      ...options,
      onInfo(info) {
        printInfo(info, err);
      },
      onProgress,
    });
    if (wroteProgress && isTTY) {
      process.stderr.write('\r\x1b[K');
    }
    if (!quiet) {
      process.stderr.write(
        `Done: ${result.framesWritten} frames at ${formatFps(result.outFps)} fps in ${formatTime(result.elapsed)} · ${formatBytes(result.outputSize)} → ${result.output}\n`,
      );
    }
    return 0;
  } catch (error) {
    if (wroteProgress && isTTY) process.stderr.write('\r\x1b[K');
    if (error && error.code === 'OUTPUT_EXISTS') {
      process.stderr.write(`silkflow: ${error.message}\n`);
      return 1;
    }
    if (error instanceof UsageError) {
      process.stderr.write(`silkflow: ${error.message}\n`);
      process.stderr.write('Run "silkflow --help" for usage.\n');
      return 2;
    }
    const message = error && error.message ? error.message : String(error);
    process.stderr.write(`silkflow: ${message}\n`);
    return 1;
  }
}
