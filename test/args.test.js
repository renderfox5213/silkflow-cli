import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, parseBitrate, UsageError } from '../src/args.js';

const meta = { version: '0.1.0' };

test('parses the canonical optical-flow command shape', () => {
  const opts = parseArgs(['clip.mp4', 'optical flow', '60', 'high'], meta);
  assert.equal(opts.input, 'clip.mp4');
  assert.equal(opts.mode, 'flow');
  assert.equal(opts.targetFps, 60);
  assert.equal(opts.quality, 'high');
  assert.equal(opts.format, 'mp4');
  assert.equal(opts.overwrite, false);
});

test('accepts unquoted multi-word modes and quality aliases', () => {
  assert.equal(parseArgs(['a.mp4', 'optical', 'flow', '120', 'best'], meta).mode, 'flow');
  const trail = parseArgs(['a.mp4', 'shutter', 'trail', '60', 'medium'], meta);
  assert.equal(trail.mode, 'trail');
  assert.equal(trail.quality, 'high');
  const linear = parseArgs(['a.mp4', 'linear', 'blend', 'standard'], meta);
  assert.equal(linear.mode, 'linear');
  assert.equal(linear.quality, 'compact');
});

test('linear blend does not take a positional target fps', () => {
  const native = parseArgs(['clip.mp4', 'linear blend', 'master'], meta);
  assert.equal(native.mode, 'linear');
  assert.equal(native.quality, 'master');
  assert.equal(native.targetFps, null);
  assert.equal(native.fps, null);

  const placeholder = parseArgs(['clip.mp4', 'linear', 'blend', '-', 'compact'], meta);
  assert.equal(placeholder.mode, 'linear');
  assert.equal(placeholder.quality, 'compact');

  assert.throws(() => parseArgs(['clip.mp4', 'linear blend', '60', 'high'], meta), UsageError);
  assert.throws(() => parseArgs(['clip.mp4', 'linear blend', 'high', '--fps', '0'], meta), UsageError);
});

test('linear --fps resampling is linear-only', () => {
  const resampled = parseArgs(['clip.mp4', 'linear blend', 'high', '--fps', '60'], meta);
  assert.equal(resampled.mode, 'linear');
  assert.equal(resampled.fps, 60);
  assert.throws(() => parseArgs(['clip.mp4', 'flow', '60', 'high', '--fps', '60'], meta), UsageError);
});

test('rejects missing or invalid positional arguments', () => {
  assert.throws(() => parseArgs([], meta), UsageError);
  assert.throws(() => parseArgs(['a.mp4'], meta), UsageError);
  assert.throws(() => parseArgs(['a.mp4', 'nope', '60', 'high'], meta), UsageError);
  assert.throws(() => parseArgs(['a.mp4', 'flow', 'high'], meta), UsageError);
  assert.throws(() => parseArgs(['a.mp4', 'flow', '0', 'high'], meta), UsageError);
  assert.throws(() => parseArgs(['a.mp4', 'flow', '60', 'potato'], meta), UsageError);
  assert.throws(() => parseArgs(['a.mp4', 'trail', '60', 'high', '--unknown'], meta), UsageError);
});

test('parses options, short flags and format inference', () => {
  const opts = parseArgs(
    [
      'clip.mp4',
      'shutter trail',
      '60',
      'high',
      '-o',
      'out.webm',
      '-y',
      '-q',
      '--samples',
      '12',
      '--shutter-angle=200',
      '--decay',
      '0.7',
      '--jobs',
      '3',
      '--mute',
    ],
    meta,
  );
  assert.equal(opts.output, 'out.webm');
  assert.equal(opts.format, 'webm');
  assert.equal(opts.overwrite, true);
  assert.equal(opts.quiet, true);
  assert.equal(opts.samples, 12);
  assert.equal(opts.shutterAngle, 200);
  assert.equal(opts.decay, 0.7);
  assert.equal(opts.jobs, 3);
  assert.equal(opts.mute, true);

  assert.throws(() => parseArgs(['a.mp4', 'flow', '60', 'high', '-o', 'x.webm', '--format', 'mp4'], meta), UsageError);
  assert.throws(() => parseArgs(['a.mp4', 'flow', '60', 'high', '-o', 'x.mkv'], meta), UsageError);
});

test('parses resolution and bitrate options with unit suffixes', () => {
  const opts = parseArgs(
    [
      'clip.mp4',
      'flow',
      '60',
      'high',
      '--width',
      '1280',
      '--height=720',
      '--video-bitrate',
      '8M',
      '--audio-bitrate=192k',
    ],
    meta,
  );
  assert.equal(opts.width, 1280);
  assert.equal(opts.height, 720);
  assert.equal(opts.videoBitrate, 8_000_000);
  assert.equal(opts.audioBitrate, 192_000);

  const alias = parseArgs(['clip.mp4', 'flow', '60', 'high', '--bitrate', '6000'], meta);
  assert.equal(alias.videoBitrate, 6_000_000);
  assert.equal(parseBitrate('1.5M', '--video-bitrate'), 1_500_000);
  assert.equal(parseBitrate('128kbps', '--audio-bitrate'), 128_000);
  assert.equal(parseBitrate('64000bps', '--audio-bitrate'), 64_000);

  assert.throws(() => parseArgs(['a.mp4', 'flow', '60', 'high', '--width', '1'], meta), UsageError);
  assert.throws(() => parseArgs(['a.mp4', 'flow', '60', 'high', '--height', '720.5'], meta), UsageError);
  assert.throws(() => parseArgs(['a.mp4', 'flow', '60', 'high', '--video-bitrate', '8x'], meta), UsageError);
  assert.throws(() => parseArgs(['a.mp4', 'flow', '60', 'high', '--audio-bitrate', '1'], meta), UsageError);
  assert.throws(() => parseArgs(['a.mp4', 'flow', '60', 'high', '--audio-bitrate', '600k'], meta), UsageError);
  assert.throws(() => parseArgs(['a.mp4', 'flow', '60', 'high', '--audio-bitrate', '12k'], meta), UsageError);
  assert.equal(parseArgs(['a.mp4', 'flow', '60', 'high', '--audio-bitrate', '16k'], meta).audioBitrate, 16_000);
  assert.equal(parseArgs(['a.mp4', 'flow', '60', 'high', '--audio-bitrate', '512k'], meta).audioBitrate, 512_000);
});

test('parses interactive mode with an optional input path', () => {
  const bare = parseArgs(['--interactive'], meta);
  assert.equal(bare.interactive, true);
  assert.equal(bare.input, null);
  const withInput = parseArgs(['-i', 'clip.mp4'], meta);
  assert.equal(withInput.interactive, true);
  assert.equal(withInput.input, 'clip.mp4');
  assert.throws(() => parseArgs(['--interactive', 'a.mp4', 'b.mp4'], meta), UsageError);
});

test('help and version short-circuit parsing', () => {
  assert.equal(parseArgs(['--help'], meta).help, true);
  assert.equal(parseArgs(['-h'], meta).help, true);
  assert.equal(parseArgs(['--version'], meta).version, true);
  assert.ok(parseArgs(['--help'], meta).versionText);
});
