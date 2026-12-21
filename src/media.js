/**
 * media.js — ffmpeg/ffprobe plumbing: probing, raw frame decoding, encoding.
 *
 * Frames travel as RGB24 rawvideo over pipes. This keeps the package free of
 * native npm dependencies: ffmpeg is the only external requirement.
 */

import { spawn } from 'node:child_process';

const MAX_STDERR = 64 * 1024;

/** @param {string} value */
function parseRate(value) {
  if (!value) return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const str = String(value).trim();
  if (str.includes('/')) {
    const [num, den] = str.split('/').map(Number);
    if (Number.isFinite(num) && Number.isFinite(den) && den !== 0) return num / den;
    return 0;
  }
  const n = Number(str);
  return Number.isFinite(n) ? n : 0;
}

/** @param {'ffmpeg'|'ffprobe'} name */
function binary(name) {
  const envKey = name === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH';
  return process.env[envKey] || name;
}

/**
 * Run a short command to completion and capture stdout/stderr.
 * @param {string} command
 * @param {string[]} args
 * @returns {Promise<{stdout: string, stderr: string, code: number|null}>}
 */
export function runCapture(command, args, { maxStdout = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (stdout.length < maxStdout) stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-MAX_STDERR);
    });
    child.on('error', (error) => {
      if (error.code === 'ENOENT') {
        reject(
          new Error(
            `Could not find "${command}". Install ffmpeg (which provides ffmpeg and ffprobe) and make sure it is on your PATH.`,
          ),
        );
      } else {
        reject(error);
      }
    });
    child.on('close', (code, signal) => {
      resolve({ stdout, stderr, code: code === null ? -1 : code, signal });
    });
  });
}

/**
 * Probe a media file and return the display-oriented video properties.
 * @param {string} input
 */
export async function probeMedia(input) {
  const args = [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    '-select_streams',
    'v:0',
    input,
  ];
  const { stdout, stderr, code } = await runCapture(binary('ffprobe'), args);
  if (code !== 0) {
    const detail = stderr.trim() || `ffprobe exited with code ${code}`;
    throw new Error(`Could not read "${input}": ${detail}`);
  }
  let data;
  try {
    data = JSON.parse(stdout || '{}');
  } catch {
    throw new Error(`Could not parse ffprobe output for "${input}".`);
  }
  const stream = Array.isArray(data.streams) ? data.streams[0] : null;
  if (!stream || !stream.width || !stream.height) {
    throw new Error(`No video stream was found in "${input}".`);
  }

  let width = Number(stream.width);
  let height = Number(stream.height);
  let fps = parseRate(stream.avg_frame_rate) || parseRate(stream.r_frame_rate);
  if (!Number.isFinite(fps) || fps <= 0) {
    fps = 30;
  }
  // keep sane precision for NTSC rates (29.97002997 etc.)
  fps = Math.round(fps * 1e6) / 1e6;

  let rotation = Number(stream.tags?.rotate);
  if (!Number.isFinite(rotation) && Array.isArray(stream.side_data_list)) {
    const rotEntry = stream.side_data_list.find((entry) => Number.isFinite(Number(entry.rotation)));
    if (rotEntry) rotation = Number(rotEntry.rotation);
  }
  if (!Number.isFinite(rotation)) rotation = 0;
  rotation = ((Math.round(rotation) % 360) + 360) % 360;
  if (rotation === 90 || rotation === 270) {
    // Display orientation: ffmpeg auto-rotates decoded raw frames by default.
    [width, height] = [height, width];
  }

  const formatDuration = Number(data.format?.duration);
  const streamDuration = Number(stream.duration);
  let duration = Number.isFinite(streamDuration) && streamDuration > 0 ? streamDuration : formatDuration;
  if (!Number.isFinite(duration) || duration <= 0) duration = 0;

  let frameCount = Number(stream.nb_frames);
  if (!Number.isFinite(frameCount) || frameCount <= 0) {
    frameCount = duration > 0 ? Math.max(1, Math.round(duration * fps)) : 1;
  } else {
    frameCount = Math.round(frameCount);
  }
  if (duration <= 0) duration = frameCount / fps;

  let hasAudio = false;
  try {
    const audioArgs = ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', input];
    const audioRes = await runCapture(binary('ffprobe'), audioArgs);
    hasAudio = audioRes.code === 0 && audioRes.stdout.trim().length > 0;
  } catch {
    hasAudio = false;
  }

  return {
    input,
    width,
    height,
    fps,
    duration,
    frameCount,
    hasAudio,
    codec: stream.codec_name || 'unknown',
    rotation,
  };
}

/**
 * Streaming raw RGB24 frame reader for an ffmpeg decode process.
 * Call next(target) to fill a caller-owned Buffer of frameBytes length.
 */
export class FrameReader {
  /**
   * @param {string} input
   * @param {{width:number,height:number,fps:number,frameCount:number,sourceWidth?:number,sourceHeight?:number}} media
   */
  constructor(input, media) {
    this.width = media.width;
    this.height = media.height;
    this.frameBytes = media.width * media.height * 3;
    this.inputLabel = input;
    this._chunk = null;
    this._offset = 0;
    this._ended = false;
    this._stderr = '';
    this._spawnError = null;

    const needsScale =
      Number.isFinite(media.sourceWidth) &&
      Number.isFinite(media.sourceHeight) &&
      (media.sourceWidth !== media.width || media.sourceHeight !== media.height);
    const args = [
      '-v',
      'error',
      '-nostdin',
      '-i',
      input,
      '-map',
      '0:v:0',
      '-an',
      '-sn',
      '-dn',
      ...(needsScale
        ? ['-vf', `scale=${media.width}:${media.height}:flags=lanczos`]
        : []),
      '-fps_mode',
      'passthrough',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      'pipe:1',
    ];
    this.child = spawn(binary('ffmpeg'), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this._it = this.child.stdout[Symbol.asyncIterator]();
    this.child.stdout.on('error', () => {});
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this._stderr = (this._stderr + chunk).slice(-MAX_STDERR);
    });
    this.child.on('error', (error) => {
      this._spawnError = error;
    });
    this._exited = new Promise((resolve) => {
      this.child.on('close', (code, signal) => resolve({ code, signal }));
    });
    // Prevent an unhandled rejection if nobody awaits close() on error paths.
    this._exited.catch(() => {});
  }

  /**
   * Read the next frame into `target`.
   * @param {Uint8Array} target Buffer of at least frameBytes
   * @returns {Promise<boolean>} false on end of stream
   */
  async next(target) {
    const frameBytes = this.frameBytes;
    let filled = 0;
    while (filled < frameBytes) {
      if (this._spawnError) {
        if (this._spawnError.code === 'ENOENT') {
          throw new Error(
            'Could not find "ffmpeg". Install ffmpeg and make sure it is on your PATH.',
          );
        }
        throw this._spawnError;
      }
      if (this._chunk && this._offset < this._chunk.length) {
        const available = this._chunk.length - this._offset;
        const take = Math.min(available, frameBytes - filled);
        this._chunk.copy(target, filled, this._offset, this._offset + take);
        this._offset += take;
        filled += take;
        continue;
      }
      if (this._ended) {
        if (filled === 0) return false;
        // Truncated final frame: treat as end of stream, not corruption.
        return null;
      }
      let result;
      try {
        result = await this._it.next();
      } catch (error) {
        if (this._spawnError) throw this._spawnError;
        throw new Error(`ffmpeg decode failed: ${error.message}`);
      }
      if (result.done) {
        this._ended = true;
        const exit = await this._exited;
        if (this._spawnError) {
          if (this._spawnError.code === 'ENOENT') {
            throw new Error('Could not find "ffmpeg". Install ffmpeg and make sure it is on your PATH.');
          }
          throw this._spawnError;
        }
        if (filled === 0 && exit.code !== 0 && exit.code !== null) {
          throw new Error(
            `ffmpeg could not decode "${this.inputLabel || 'the input video'}": ${this._stderr.trim() || `exit code ${exit.code}`}`,
          );
        }
        if (filled === 0) return false;
        return null;
      }
      this._chunk = Buffer.isBuffer(result.value) ? result.value : Buffer.from(result.value);
      this._offset = 0;
    }
    return true;
  }

  /** Stop decoding and release resources. */
  async close() {
    try {
      this.child.stdout.destroy();
    } catch {
      /* ignore */
    }
    try {
      this.child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    await this._exited;
  }

  get stderr() {
    return this._stderr;
  }
}

export const QUALITY_PRESETS = {
  compact: { factor: 0.05, x264Preset: 'veryfast', vp9CpuUsed: 3, label: 'Compact' },
  high: { factor: 0.09, x264Preset: 'fast', vp9CpuUsed: 2, label: 'High' },
  master: { factor: 0.16, x264Preset: 'medium', vp9CpuUsed: 1, label: 'Master' },
};

/**
 * @param {'mp4'|'webm'} format
 * @param {{factor:number,x264Preset:string,vp9CpuUsed:number}} preset
 * @param {number} width
 * @param {number} height
 * @param {number} fps
 */
export function computeBitrate(format, preset, width, height, fps) {
  const raw = width * height * fps * preset.factor;
  const clamped = Math.min(80_000_000, Math.max(1_000_000, raw));
  return Math.round(clamped);
}

/**
 * Rawvideo → container encoder process.
 */
export class FrameEncoder {
  /**
   * @param {object} opts
   * @param {string} opts.input source file (for audio passthrough)
   * @param {string} opts.output final output path
   * @param {string} opts.tempOutput path being written (same extension)
   * @param {'mp4'|'webm'} opts.format
   * @param {number} opts.width
   * @param {number} opts.height
   * @param {number} opts.fps
   * @param {number} opts.bitrate
   * @param {number} [opts.audioBitrate]
   * @param {object} opts.preset
   * @param {boolean} opts.includeAudio
   */
  constructor(opts) {
    this.output = opts.output;
    this.tempOutput = opts.tempOutput;
    this._stderr = '';
    this._stdinError = null;

    const { input, format, width, height, fps, bitrate, preset, includeAudio } = opts;
    const defaultAudioBitrate = format === 'webm' ? 160_000 : 192_000;
    const audioBitrate = Math.round(opts.audioBitrate || defaultAudioBitrate);
    const audioBitrateArg = `${Math.max(8, Math.round(audioBitrate / 1000))}k`;
    const args = [
      '-y',
      '-v',
      'error',
      '-hide_banner',
      '-nostdin',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-s',
      `${width}x${height}`,
      '-r',
      String(fps),
      '-i',
      'pipe:0',
    ];
    if (includeAudio) {
      args.push('-i', input, '-map', '0:v:0', '-map', '1:a:0?');
    } else {
      args.push('-map', '0:v:0');
    }
    // Raw video from stdin has no known duration. Without padding, -shortest
    // stops at a shorter audio track and closes the pipe while frames remain.
    // apad makes the video pipe EOF the shortest stream instead.
    //
    // Re-encoded audio must also get a clean, constant timestamp clock. Some
    // inputs (for example web/mobile exports) carry jittered audio packet PTS;
    // ffmpeg otherwise passes that jitter through to the AAC/Opus encoder,
    // producing an MP4 with non-uniform AAC frame durations that strict
    // players refuse to play. aresample=async=1:first_pts=0 rebuilds a regular
    // clock from the decoded samples before padding.
    const audioFilter = includeAudio
      ? ['-af', 'aresample=async=1:first_pts=0,apad']
      : [];
    const keyEvery = Math.max(1, Math.round(fps * 2));
    const scaleFilter =
      'scale=w=trunc(iw/2)*2:h=trunc(ih/2)*2:out_color_matrix=bt709:out_range=tv,format=yuv420p';
    if (format === 'webm') {
      args.push(
        '-vf',
        scaleFilter,
        '-c:v',
        'libvpx-vp9',
        '-b:v',
        String(bitrate),
        '-deadline',
        'good',
        '-cpu-used',
        String(preset.vp9CpuUsed),
        '-row-mt',
        '1',
        '-g',
        String(keyEvery),
        '-colorspace',
        'bt709',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
      );
      if (includeAudio) args.push(...audioFilter, '-c:a', 'libopus', '-b:a', audioBitrateArg, '-shortest');
      args.push('-f', 'webm', this.tempOutput);
    } else {
      args.push(
        '-vf',
        scaleFilter,
        '-c:v',
        'libx264',
        '-preset',
        preset.x264Preset,
        '-b:v',
        String(bitrate),
        '-maxrate',
        String(Math.round(bitrate * 1.5)),
        '-bufsize',
        String(Math.round(bitrate * 2)),
        '-g',
        String(keyEvery),
        '-colorspace',
        'bt709',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
      );
      if (includeAudio) args.push(...audioFilter, '-c:a', 'aac', '-b:a', audioBitrateArg, '-shortest');
      args.push('-movflags', '+faststart', '-f', 'mp4', this.tempOutput);
    }

    this.args = args;
    this.child = spawn(binary('ffmpeg'), args, { stdio: ['pipe', 'ignore', 'pipe'] });
    this._stderr = '';
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this._stderr = (this._stderr + chunk).slice(-MAX_STDERR);
    });
    this.child.stdin.on('error', (error) => {
      this._stdinError = error;
    });
    this._spawnError = null;
    this.child.on('error', (error) => {
      this._spawnError = error;
    });
    this._exited = new Promise((resolve) => {
      this.child.on('close', (code, signal) => resolve({ code, signal }));
    });
    this._exited.catch(() => {});
  }

  _throwIfBroken() {
    if (this._spawnError) {
      if (this._spawnError.code === 'ENOENT') {
        throw new Error('Could not find "ffmpeg". Install ffmpeg and make sure it is on your PATH.');
      }
      throw this._spawnError;
    }
    if (this._stdinError && this._stdinError.code !== 'EPIPE') throw this._stdinError;
  }

  /**
   * Write one RGB24 frame and wait until the pipe has flushed it. Waiting for
   * the write callback gives both backpressure and lets the caller reuse its
   * frame buffer safely on the next render.
   * @param {Uint8Array} frame
   */
  async writeFrame(frame) {
    this._throwIfBroken();
    const stdin = this.child.stdin;
    if (stdin.destroyed) {
      const exit = await this._exited;
      throw new Error(
        `ffmpeg encoder stopped unexpectedly: ${this._stderr.trim() || `exit code ${exit.code}`}`,
      );
    }
    await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        stdin.off('error', onError);
        stdin.off('close', onClose);
      };
      const onError = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error && error.code === 'EPIPE') resolve();
        else reject(error);
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      stdin.once('error', onError);
      stdin.once('close', onClose);
      try {
        stdin.write(frame, (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (error && error.code !== 'EPIPE') reject(error);
          else resolve();
        });
      } catch (error) {
        onError(error);
      }
    });
    this._throwIfBroken();
  }

  /** Close stdin and wait for the encoder to finish. */
  async finish() {
    this._throwIfBroken();
    try {
      this.child.stdin.end();
    } catch {
      /* ignore */
    }
    const exit = await this._exited;
    if (this._spawnError || exit.code !== 0) {
      await this.abort();
      this._throwIfBroken();
      throw new Error(
        `ffmpeg export failed: ${this._stderr.trim() || `exit code ${exit.code}`}`,
      );
    }
    return { code: exit.code };
  }

  /** Terminate the encoder (used on error/abort). */
  async abort() {
    try {
      this.child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    await this._exited;
  }

  get stderr() {
    return this._stderr;
  }
}
