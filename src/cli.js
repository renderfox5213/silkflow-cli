/**
 * cli.js — command-line entry logic for silkflow.
 */

import fs from 'node:fs';
import readline from 'node:readline';
import { parseArgs, UsageError, HELP_TEXT } from './args.js';
import { processVideo, formatFps } from './pipeline.js';
import { collectInteractiveOptions } from './interactive.js';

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

/** Stopwatch / ETA clock: "0:42", "12:07", or "1:02:09". */
function formatClock(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  return `${m}:${String(sec).padStart(2, '0')}`;
}

function formatBitrate(bps) {
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

/**
 * Line-oriented prompt queue that works both on an interactive TTY and with
 * piped answers (where all lines may arrive before the first prompt is read).
 *
 * Readline owns the prompt in a TTY so typed characters are echoed and line
 * editing works normally. In a pipe we echo each answer ourselves so the
 * transcript still reads like a conversation.
 * @param {NodeJS.ReadableStream} [input]
 * @param {NodeJS.WritableStream} [output]
 */
function createPrompter(input = process.stdin, output = process.stdout) {
  const terminal = Boolean(input.isTTY);
  const rl = readline.createInterface({ input, output, terminal });
  const lines = [];
  const waiters = [];
  let closed = false;

  const abort = () => {
    const error = new Error('Interactive input closed.');
    error.code = 'ABORT_ERR';
    error.name = 'AbortError';
    return error;
  };

  const echo = (line) => {
    if (!terminal) output.write(`${line}\n`);
  };

  rl.on('line', (line) => {
    const waiter = waiters.shift();
    if (waiter) {
      echo(line);
      waiter.resolve(line);
    } else {
      lines.push(line);
    }
  });
  rl.on('close', () => {
    closed = true;
    while (waiters.length) waiters.shift().reject(abort());
  });
  rl.on('SIGINT', () => {
    rl.close();
  });

  return {
    ask(prompt) {
      if (terminal) {
        rl.setPrompt(prompt);
        rl.prompt();
      } else {
        output.write(prompt);
      }
      if (lines.length) {
        const line = lines.shift();
        echo(line);
        return Promise.resolve(line);
      }
      if (closed) return Promise.reject(abort());
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    },
    close() {
      try {
        rl.close();
      } catch {
        /* ignore */
      }
    },
  };
}

function printInfo(info, err) {
  const media = info.source;
  const ratio = info.outFps / media.fps;
  const ratioText = ratio >= 1.0001 || ratio < 0.9999 ? ` (${ratio.toFixed(2)}×)` : '';
  const sourceDims = `${media.width}×${media.height}`;
  const outDims = `${info.width}×${info.height}`;
  const dims = sourceDims === outDims ? sourceDims : `${sourceDims} → ${outDims}`;
  const srcFrames = media.frameCount;
  const audioTag = info.includeAudio
    ? ` · audio ${formatBitrate(info.audioBitrate)}`
    : media.hasAudio
      ? ' · audio muted'
      : '';
  err(`SilkFlow CLI ${VERSION}`);
  err(`Input:  ${media.input}`);
  err(
    `        ${dims} · ${formatFps(media.fps)} fps · ${srcFrames} frame${srcFrames === 1 ? '' : 's'} · ${media.duration.toFixed(2)} s${audioTag}`,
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

  if (options.interactive) {
    const prompter = createPrompter();
    try {
      const interactiveOptions = await collectInteractiveOptions({
        ask: (prompt) => prompter.ask(prompt),
        meta: { version: VERSION },
        write: (text) => process.stdout.write(text),
        inputDefault: options.input || null,
        color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR,
      });
      options = interactiveOptions;
    } catch (error) {
      if (error instanceof UsageError) {
        process.stderr.write(`silkflow: ${error.message}\n`);
        return 2;
      }
      if (error && (error.code === 'ABORT_ERR' || error.name === 'AbortError')) {
        const message = error.friendly ? error.message : 'interactive setup cancelled.';
        process.stderr.write(`\nsilkflow: ${message}\n`);
        return 1;
      }
      throw error;
    } finally {
      prompter.close();
    }
    process.stdout.write('\n');
  }

  const quiet = Boolean(options.quiet);
  const err = (line) => {
    if (!quiet) process.stderr.write(`${line}\n`);
  };

  let lastRender = 0;
  let lastDecile = -1;
  let wroteProgress = false;
  const isTTY = Boolean(process.stderr.isTTY);
  const etaSamples = [];
  let smoothedRate = 0;

  // Rolling-window ETA: recent frame throughput over ~5 s, lightly smoothed,
  // falling back to the whole-run average early on.
  const updateEta = (frame, total, elapsed) => {
    if (!(total > 0) || frame >= total) return 0;
    if (!(elapsed > 0)) return null;
    const last = etaSamples[etaSamples.length - 1];
    const step = Math.max(1, total * 0.005);
    if (!last || elapsed - last.t >= 0.2 || frame - last.frame >= step) {
      etaSamples.push({ t: elapsed, frame });
    }
    const cutoff = elapsed - 5;
    while (etaSamples.length > 2 && etaSamples[0].t < cutoff) etaSamples.shift();
    let rate = 0;
    if (etaSamples.length >= 2) {
      const first = etaSamples[0];
      const latest = etaSamples[etaSamples.length - 1];
      const dt = latest.t - first.t;
      const df = latest.frame - first.frame;
      if (dt > 0.05 && df > 0) rate = df / dt;
    }
    if (!(rate > 0)) return null;
    smoothedRate = smoothedRate > 0 ? smoothedRate * 0.62 + rate * 0.38 : rate;
    if (smoothedRate > 0) return Math.max(0, (total - frame) / smoothedRate);
    return null;
  };

  const onProgress = ({ frame, total, elapsed }) => {
    if (quiet) return;
    const now = Date.now();
    const progress = total > 0 ? frame / total : 1;
    const pct = Math.min(100, Math.floor(progress * 100));
    const rate = elapsed > 0 ? frame / elapsed : 0;
    const eta = updateEta(frame, total, elapsed);
    const etaText = eta === null ? '—' : formatClock(eta);
    if (isTTY) {
      if (now - lastRender < 100 && frame < total) return;
      lastRender = now;
      const line = `Rendering ${frame}/${total} · ${pct}% · ⏱ ${formatClock(elapsed)} · ${rate.toFixed(1)} fps · ETA ${etaText}`;
      process.stderr.write(`\r${line}\x1b[K`);
      wroteProgress = true;
    } else {
      const decile = total > 0 ? Math.floor((frame / total) * 10) : 10;
      if (decile > lastDecile) {
        lastDecile = decile;
        process.stderr.write(
          `Rendering… ${pct}% (${frame}/${total} frames) · ⏱ ${formatClock(elapsed)} · ETA ${etaText}\n`,
        );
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
        `Done: ${result.framesWritten} frames at ${formatFps(result.outFps)} fps in ${formatClock(result.elapsed)} · ${formatBytes(result.outputSize)} → ${result.output}\n`,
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
