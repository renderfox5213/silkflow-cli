/**
 * args.js — strict CLI argument parsing for SilkFlow CLI.
 */

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.code = 'USAGE';
  }
}

const MODE_ALIASES = {
  'optical flow': 'flow',
  'opticalflow': 'flow',
  'flow': 'flow',
  'shutter trail': 'trail',
  'shuttertrail': 'trail',
  'trail': 'trail',
  'shutter': 'trail',
  'linear blend': 'linear',
  'linearblend': 'linear',
  'linear': 'linear',
  'blend': 'linear',
  'crossfade': 'linear',
};

const QUALITY_ALIASES = {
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

function key(value) {
  return String(value)
    .trim()
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function parseNumber(raw, label) {
  const text = String(raw).trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    throw new UsageError(`${label} must be a number (got "${raw}").`);
  }
  const value = Number(text);
  if (!Number.isFinite(value)) throw new UsageError(`${label} must be a finite number (got "${raw}").`);
  return value;
}

function requireValue(argv, index, option) {
  if (index + 1 >= argv.length) throw new UsageError(`Option ${option} requires a value.`);
  return argv[index + 1];
}

/**
 * Parse a bitrate option. Plain numbers are kilobits per second; optional
 * suffixes accept `k`/`kbps`, `m`/`mbps`, or raw `bps`.
 * @param {string} raw
 * @param {string} label
 * @returns {number} bits per second
 */
export function parseBitrate(raw, label) {
  const text = String(raw).trim().toLowerCase();
  const match = text.match(/^(\d+(?:\.\d*)?|\.\d+)\s*(kbps|mbps|gbps|bps|kb|mb|gb|k|m|g)?$/);
  if (!match) {
    throw new UsageError(`${label} must be a bitrate like 8000 (kbps), 8M, or 192k.`);
  }
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) {
    throw new UsageError(`${label} must be a positive bitrate.`);
  }
  const suffix = match[2] || '';
  let bps;
  if (suffix === 'm' || suffix === 'mb' || suffix === 'mbps') bps = value * 1_000_000;
  else if (suffix === 'g' || suffix === 'gb' || suffix === 'gbps') bps = value * 1_000_000_000;
  else if (suffix === 'bps') bps = value;
  else bps = value * 1000;
  bps = Math.round(bps);
  if (bps < 16_000 || bps > 200_000_000) {
    throw new UsageError(`${label} must be between 16 kbps and 200 Mbps (got "${raw}").`);
  }
  return bps;
}

function parseDimension(raw, label) {
  const value = parseNumber(raw, label);
  if (!Number.isInteger(value) || value < 2 || value > 16384) {
    throw new UsageError(`${label} must be a whole number of pixels between 2 and 16384 (got "${raw}").`);
  }
  return value;
}

export const HELP_TEXT = `SilkFlow CLI — frame blending & optical-flow motion blur

Usage:
  silkflow <video> <mode> <target fps> <quality> [options]
  silkflow <video> "linear blend" <quality> [options]
  silkflow --interactive [video]

Positional arguments:
  <video>        Path to the input video file
  <mode>         optical flow | shutter trail | linear blend
                 (aliases: flow, trail, blend; quotes are optional)
  <target fps>   Output frame rate — required for optical flow and shutter trail,
                 not available for linear blend (up to 16× the source fps)
  <quality>      compact | high | master
                 (aliases: standard/low, medium, best/max)

Modes:
  optical flow    Motion-compensated interpolation with directed shutter blur.
                  Low-confidence cells fall back to crossfade to protect text
                  and sharp edges from bad warps.
  shutter trail   Trailing shutter exposure with exponential decay.
  linear blend    Frame blend at native cadence. Add --fps <n> to instead
                  resample with linear crossfades.

Options:
  -o, --output <path>       Output file path (default: next to input as
                            <name>-silkflow-<fps>fps-<mode>.<ext>)
  -f, --format <mp4|webm>   Output container (default: mp4, or inferred from
                            the --output extension)
  -y, --overwrite           Overwrite the output if it already exists
      --shutter-angle <deg> Shutter angle for optical flow / shutter trail (0–360, default 180)
      --decay <0..1>        Per-source-frame trail decay for shutter trail (default 0.55)
      --samples <n>         Shutter samples per frame for optical flow (1–64, default 8)
      --blend <0..1>        Temporal blend factor for native-cadence linear blend (default 0.5)
      --fps <n>             Optional resample fps for linear blend only
      --width <px>          Output width; height is derived to preserve the source aspect ratio
      --height <px>         Output height; width is derived to preserve the source aspect ratio
      --video-bitrate <rate> Override the video bitrate (kbps by default, or e.g. 8M / 6000k)
      --audio-bitrate <rate> Audio bitrate (kbps by default; MP4 AAC default 192k, WebM Opus 160k)
  -j, --jobs <n>            Render threads for optical flow (default: CPU count, max 8; 1 = main thread)
      --mute                Do not include the input audio track
  -i, --interactive         Ask for options step by step instead of passing a long command
  -q, --quiet               Suppress progress output
  -h, --help                Show this help
  -V, --version             Print the version

Requirements:
  ffmpeg and ffprobe must be installed and available on PATH
  (override with FFMPEG_PATH / FFPROBE_PATH).

Examples:
  silkflow clip.mp4 "optical flow" 60 high
  silkflow clip.mp4 shutter trail 120 master -o clip-blur.mp4
  silkflow clip.mp4 "linear blend" high --blend 0.5
  silkflow clip.mp4 optical flow 60 high --format webm --samples 12
  silkflow clip.mp4 flow 120 high --width 1280 --video-bitrate 8M --audio-bitrate 192k
  silkflow --interactive
`;

function normalizeModeToken(raw) {
  const k = key(raw);
  return MODE_ALIASES[k] ? { mode: MODE_ALIASES[k], consumed: 1 } : null;
}

/**
 * Parse argv (without node/script).
 * @param {string[]} argv
 * @param {{version:string}} meta
 */
export function parseArgs(argv, { version }) {
  const options = {
    help: false,
    version: false,
    output: null,
    format: null,
    overwrite: false,
    quiet: false,
    shutterAngle: 180,
    decay: 0.55,
    samples: 8,
    blend: 0.5,
    fps: null,
    width: null,
    height: null,
    videoBitrate: null,
    audioBitrate: null,
    jobs: 0,
    mute: false,
    interactive: false,
  };
  /** @type {string[]} */
  const positional = [];

  let i = 0;
  let optionsEnded = false;
  while (i < argv.length) {
    let arg = argv[i];
    if (!optionsEnded && arg === '--') {
      optionsEnded = true;
      i += 1;
      continue;
    }
    if (!optionsEnded && arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      let name = arg;
      let inlineValue = null;
      if (eq !== -1) {
        name = arg.slice(0, eq);
        inlineValue = arg.slice(eq + 1);
      }
      const valueOf = (label) => {
        if (inlineValue !== null) return inlineValue;
        const v = requireValue(argv, i, label);
        i += 1;
        return v;
      };
      switch (name) {
        case '--help':
          options.help = true;
          break;
        case '--version':
          options.version = true;
          break;
        case '--overwrite':
          options.overwrite = true;
          break;
        case '--quiet':
          options.quiet = true;
          break;
        case '--interactive':
          options.interactive = true;
          break;
        case '--mute':
        case '--no-audio':
          options.mute = true;
          break;
        case '--width':
          options.width = parseDimension(valueOf('--width'), '--width');
          break;
        case '--height':
          options.height = parseDimension(valueOf('--height'), '--height');
          break;
        case '--video-bitrate':
        case '--bitrate':
          options.videoBitrate = parseBitrate(valueOf('--video-bitrate'), '--video-bitrate');
          break;
        case '--audio-bitrate':
          options.audioBitrate = parseBitrate(valueOf('--audio-bitrate'), '--audio-bitrate');
          break;
        case '--output':
          options.output = valueOf('--output');
          break;
        case '--format': {
          const fmt = valueOf('--format').toLowerCase();
          if (fmt !== 'mp4' && fmt !== 'webm') {
            throw new UsageError(`Invalid --format "${fmt}". Choose mp4 or webm.`);
          }
          options.format = fmt;
          break;
        }
        case '--mp4':
          options.format = 'mp4';
          break;
        case '--webm':
          options.format = 'webm';
          break;
        case '--shutter-angle':
          options.shutterAngle = parseNumber(valueOf('--shutter-angle'), '--shutter-angle');
          break;
        case '--decay':
          options.decay = parseNumber(valueOf('--decay'), '--decay');
          break;
        case '--samples': {
          const raw = valueOf('--samples');
          const n = parseNumber(raw, '--samples');
          if (!Number.isInteger(n)) throw new UsageError('--samples must be an integer.');
          options.samples = n;
          break;
        }
        case '--blend':
          options.blend = parseNumber(valueOf('--blend'), '--blend');
          break;
        case '--fps':
          options.fps = parseNumber(valueOf('--fps'), '--fps');
          break;
        case '--jobs': {
          const n = parseNumber(valueOf('--jobs'), '--jobs');
          if (!Number.isInteger(n)) throw new UsageError('--jobs must be an integer.');
          options.jobs = n;
          break;
        }
        default:
          throw new UsageError(`Unknown option: ${name}`);
      }
      i += 1;
      continue;
    }
    if (!optionsEnded && arg.startsWith('-') && arg !== '-') {
      // Short options; allow attached value only via next argument.
      const short = arg;
      switch (short) {
        case '-h':
          options.help = true;
          break;
        case '-V':
          options.version = true;
          break;
        case '-y':
          options.overwrite = true;
          break;
        case '-q':
          options.quiet = true;
          break;
        case '-i':
          options.interactive = true;
          break;
        case '-o':
          options.output = requireValue(argv, i, '-o');
          i += 1;
          break;
        case '-j': {
          const n = parseNumber(requireValue(argv, i, '-j'), '-j');
          if (!Number.isInteger(n)) throw new UsageError('-j must be an integer.');
          options.jobs = n;
          i += 1;
          break;
        }
        case '-f': {
          const fmt = requireValue(argv, i, '-f').toLowerCase();
          if (fmt !== 'mp4' && fmt !== 'webm') {
            throw new UsageError(`Invalid -f "${fmt}". Choose mp4 or webm.`);
          }
          options.format = fmt;
          i += 1;
          break;
        }
        default:
          throw new UsageError(`Unknown option: ${short}`);
      }
      i += 1;
      continue;
    }
    positional.push(arg);
    i += 1;
  }

  if (options.help || options.version) {
    return { ...options, help: options.help, version: options.version, versionText: version };
  }
  if (options.interactive) {
    if (positional.length > 1) {
      throw new UsageError('--interactive accepts at most one input video path.');
    }
    return {
      ...options,
      interactive: true,
      input: positional[0] || null,
      mode: null,
      targetFps: null,
      quality: null,
      versionText: version,
    };
  }
  if (positional.length === 0) {
    throw new UsageError('Missing arguments. Run "silkflow --help" for usage.');
  }
  const input = positional.shift();

  if (positional.length === 0) {
    throw new UsageError('Missing mode. Valid modes: "optical flow", "shutter trail", "linear blend".');
  }
  let mode;
  // Prefer a two-word phrase first so unquoted `linear blend` / `shutter trail`
  // are not mistaken for the one-word aliases `linear` / `shutter`.
  let twoWordMode = null;
  if (positional.length >= 2) {
    const two = key(`${positional[0]} ${positional[1]}`);
    if (MODE_ALIASES[two]) twoWordMode = MODE_ALIASES[two];
  }
  if (twoWordMode) {
    mode = twoWordMode;
    positional.shift();
    positional.shift();
  } else {
    const firstMode = normalizeModeToken(positional[0]);
    if (firstMode) {
      mode = firstMode.mode;
      positional.shift();
    } else {
      throw new UsageError(
        `Unknown mode "${positional[0]}". Valid modes: "optical flow", "shutter trail", "linear blend".`,
      );
    }
  }

  let targetFps = null;
  let qualityRaw;
  if (mode === 'linear') {
    if (options.fps !== null) {
      // --fps resamples linear blend; no positional target fps is consumed.
    }
    if (positional.length === 1) {
      qualityRaw = positional[0];
    } else if (positional.length === 2) {
      const placeholder = positional[0].trim().toLowerCase();
      if (['-', 'none', 'na', 'n/a', 'native', 'off', '0'].includes(placeholder)) {
        qualityRaw = positional[1];
      } else {
        const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(positional[0].trim());
        if (numeric) {
          throw new UsageError(
            'Target FPS is not available for "linear blend". Use: silkflow <video> "linear blend" <quality> ' +
              '(or pass --fps <n> to resample linear blend).',
          );
        }
        throw new UsageError(
          `Unexpected argument "${positional[0]}" for linear blend. Use: silkflow <video> "linear blend" <quality>.`,
        );
      }
    } else if (positional.length === 0) {
      throw new UsageError(
        'Missing video quality for linear blend. Use: silkflow <video> "linear blend" <quality>.',
      );
    } else {
      throw new UsageError(
        'Too many arguments for linear blend. Use: silkflow <video> "linear blend" <quality> [options].',
      );
    }
  } else {
    if (positional.length === 1) {
      throw new UsageError(
        `Missing target FPS for "${mode === 'flow' ? 'optical flow' : 'shutter trail'}". ` +
          `Use: silkflow <video> "${mode === 'flow' ? 'optical flow' : 'shutter trail'}" <target fps> <quality>.`,
      );
    }
    if (positional.length < 2) {
      throw new UsageError('Missing target FPS and video quality.');
    }
    if (positional.length > 2) {
      throw new UsageError(
        `Too many positional arguments (got "${positional.slice(2).join(' ')}"). ` +
          'Quote modes that contain spaces, e.g. "optical flow".',
      );
    }
    targetFps = parseNumber(positional[0], 'Target FPS');
    if (targetFps < 1) throw new UsageError('Target FPS must be at least 1.');
    qualityRaw = positional[1];
  }

  const quality = QUALITY_ALIASES[key(qualityRaw)];
  if (!quality) {
    throw new UsageError(`Unknown video quality "${qualityRaw}". Choose compact, high, or master.`);
  }

  if (options.fps !== null) {
    if (mode !== 'linear') {
      throw new UsageError(
        '--fps is only for resampling "linear blend". For optical flow and shutter trail, pass target fps as the positional argument.',
      );
    }
    if (!Number.isFinite(options.fps) || options.fps < 1) {
      throw new UsageError('--fps must be at least 1.');
    }
  }
  if (!Number.isFinite(options.shutterAngle) || options.shutterAngle < 0 || options.shutterAngle > 360) {
    throw new UsageError('--shutter-angle must be between 0 and 360 degrees.');
  }
  if (!Number.isFinite(options.decay) || options.decay <= 0 || options.decay > 1) {
    throw new UsageError('--decay must be greater than 0 and at most 1.');
  }
  if (!Number.isInteger(options.samples) || options.samples < 1 || options.samples > 64) {
    throw new UsageError('--samples must be an integer between 1 and 64.');
  }
  if (!Number.isFinite(options.blend) || options.blend < 0 || options.blend > 1) {
    throw new UsageError('--blend must be between 0 and 1.');
  }
  if (!Number.isInteger(options.jobs) || options.jobs < 0 || options.jobs > 64) {
    throw new UsageError('--jobs must be an integer between 0 (auto) and 64.');
  }
  if (options.audioBitrate !== null && (options.audioBitrate < 16_000 || options.audioBitrate > 512_000)) {
    throw new UsageError('--audio-bitrate must be between 16 kbps and 512 kbps.');
  }

  // Infer format from the output extension when --format was not given.
  const knownExts = ['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi'];
  let ext = '';
  if (options.output) {
    const base = options.output.split(/[\\/]/).pop() || '';
    const dot = base.lastIndexOf('.');
    if (dot > 0) ext = base.slice(dot).toLowerCase();
  }
  let format = options.format;
  if (!format) {
    if (ext === '.webm') format = 'webm';
    else if (ext && knownExts.includes(ext) && ext !== '.mp4' && ext !== '.m4v') {
      throw new UsageError(`Unsupported output extension ${ext}. Use .mp4 or .webm.`);
    } else format = 'mp4';
  } else if (ext && knownExts.includes(ext)) {
    const matches = format === 'webm' ? ext === '.webm' : ext === '.mp4' || ext === '.m4v';
    if (!matches) {
      throw new UsageError(`Output extension ${ext} does not match format ${format}.`);
    }
  }
  options.format = format;

  return {
    ...options,
    input,
    mode,
    targetFps,
    quality,
    versionText: version,
  };
}
