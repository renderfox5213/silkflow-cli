import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveOutputDimensions, resolveOutputPath, processVideo } from '../src/pipeline.js';
import { collectInteractiveOptions } from '../src/interactive.js';
import { runCapture, FrameEncoder, QUALITY_PRESETS } from '../src/media.js';

test('resolveOutputDimensions preserves aspect ratio and rounds to even pixels', () => {
  assert.deepEqual(resolveOutputDimensions(1920, 1080, 1280), { width: 1280, height: 720 });
  assert.deepEqual(resolveOutputDimensions(1920, 1080, null, 720), { width: 1280, height: 720 });
  assert.deepEqual(resolveOutputDimensions(1920, 1080), { width: 1920, height: 1080 });
  // Odd source dimensions are rounded up/down to even values.
  const odd = resolveOutputDimensions(321, 181);
  assert.equal(odd.width % 2, 0);
  assert.equal(odd.height % 2, 0);
  // Mismatched explicit sides are rejected with guidance.
  assert.throws(() => resolveOutputDimensions(1920, 1080, 1280, 1080), /preserve the source aspect ratio/);
  assert.deepEqual(resolveOutputDimensions(1920, 1080, 1282, 720), { width: 1282, height: 720 });
});

test('resolveOutputPath builds automatic names and honours explicit paths', () => {
  const dir = path.join(os.tmpdir(), 'silkflow-paths');
  const auto = resolveOutputPath({
    inputPath: path.join(dir, 'clip.mp4'),
    mode: 'flow',
    outFps: 60,
    linearNative: false,
    format: 'webm',
    output: null,
  });
  assert.equal(auto, path.join(dir, 'clip-silkflow-60fps-optical-flow.webm'));

  const native = resolveOutputPath({
    inputPath: path.join(dir, 'clip.mp4'),
    mode: 'linear',
    outFps: 30,
    linearNative: true,
    format: 'mp4',
    output: null,
  });
  assert.equal(native, path.join(dir, 'clip-silkflow-linear-blend.mp4'));

  const explicit = resolveOutputPath({
    inputPath: path.join(dir, 'clip.mp4'),
    mode: 'trail',
    outFps: 120,
    linearNative: false,
    format: 'mp4',
    output: 'out/custom.mp4',
  });
  assert.equal(explicit, path.resolve('out/custom.mp4'));
});

async function runInteractive({ answers, input, output, hasAudio = true }) {
  let cursor = 0;
  const prompts = [];
  const text = [];
  const options = await collectInteractiveOptions({
    ask: async (prompt) => {
      prompts.push(prompt);
      assert.ok(cursor < answers.length, `unexpected prompt ${prompt}`);
      return answers[cursor++];
    },
    meta: { version: '1.1.0' },
    probe: async () => ({
      input,
      width: 320,
      height: 180,
      fps: 10,
      duration: 2,
      frameCount: 20,
      hasAudio,
    }),
    write: (chunk) => text.push(chunk),
  });
  return { options, prompts, text: text.join(''), cursor };
}

test('interactive setup collects flow options including motion and thread settings', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silkflow-interactive-'));
  const input = path.join(dir, 'clip.mp4');
  fs.writeFileSync(input, 'placeholder');
  const output = path.join(dir, 'out.mp4');
  const answers = [
    input, // input path
    '1', // mode: optical flow
    '20', // target fps
    '270', // shutter angle
    '12', // samples
    '2', // render threads
    'high', // quality
    'mp4', // format
    '160', // width
    '90', // height
    '8M', // video bitrate
    'keep', // audio
    '128k', // audio bitrate
    output, // output path
    'y', // start render
  ];
  const { options, prompts, text, cursor } = await runInteractive({ answers, input, output });
  assert.equal(cursor, answers.length);
  assert.equal(options.input, input);
  assert.equal(options.mode, 'flow');
  assert.equal(options.targetFps, 20);
  assert.equal(options.shutterAngle, 270);
  assert.equal(options.samples, 12);
  assert.equal(options.jobs, 2);
  assert.equal(options.quality, 'high');
  assert.equal(options.format, 'mp4');
  assert.equal(options.width, 160);
  assert.equal(options.height, 90);
  assert.equal(options.videoBitrate, 8_000_000);
  assert.equal(options.audioBitrate, 128_000);
  assert.equal(options.mute, false);
  assert.equal(options.output, output);
  assert.match(prompts[0], /Input video path/);
  assert.match(text, /Step 1\/7/);
  assert.match(text, /320×180/);
  assert.match(text, /Output size 160×90/);
  assert.match(text, /Optical flow · 270° shutter · 12 samples · 2 threads/);
  assert.ok(prompts.some((p) => /Start render\?/.test(p)));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('interactive setup supports native linear blend and muted audio', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silkflow-interactive-'));
  const input = path.join(dir, 'clip.mp4');
  fs.writeFileSync(input, 'placeholder');
  const output = path.join(dir, 'out.webm');
  const answers = [
    input, // input path
    '3', // mode: linear blend
    '', // native cadence
    '0.7', // blend amount
    'master', // quality
    'webm', // format
    '', // default width
    '', // default height
    '', // automatic video bitrate
    'mute', // audio
    output, // output path
    'y', // start render
  ];
  const { options, text, cursor } = await runInteractive({ answers, input, output });
  assert.equal(cursor, answers.length);
  assert.equal(options.mode, 'linear');
  assert.equal(options.fps, null);
  assert.equal(options.blend, 0.7);
  assert.equal(options.quality, 'master');
  assert.equal(options.format, 'webm');
  assert.equal(options.videoBitrate, null);
  assert.equal(options.mute, true);
  assert.equal(options.audioBitrate, null);
  assert.equal(options.output, output);
  assert.match(text, /Linear blend · native cadence · blend 0.7/);
  assert.match(text, /muted/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('interactive setup collects trail shutter, decay and default audio bitrate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silkflow-interactive-'));
  const input = path.join(dir, 'clip.mp4');
  fs.writeFileSync(input, 'placeholder');
  const output = path.join(dir, 'out.webm');
  const answers = [
    input, // input path
    '2', // mode: shutter trail
    '20', // target fps
    '90', // shutter angle
    '0.4', // decay
    'compact', // quality
    'webm', // format
    '160', // width
    '', // suggested height
    '', // automatic video bitrate
    'keep', // audio
    '', // default audio bitrate (160k for WebM)
    output, // output path
    'y', // start render
  ];
  const { options, text, cursor } = await runInteractive({ answers, input, output });
  assert.equal(cursor, answers.length);
  assert.equal(options.mode, 'trail');
  assert.equal(options.targetFps, 20);
  assert.equal(options.shutterAngle, 90);
  assert.equal(options.decay, 0.4);
  assert.equal(options.format, 'webm');
  assert.equal(options.width, 160);
  assert.equal(options.height, 90);
  assert.equal(options.audioBitrate, 160_000);
  assert.equal(options.mute, false);
  assert.match(text, /Shutter trail · 90° shutter · decay 0.4/);
  assert.match(text, /Opus 160 kbps/);
  fs.rmSync(dir, { recursive: true, force: true });
});

const hasFfmpeg = (() => {
  try {
    return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
      spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
})();

test('audio encoding normalizes irregular source timestamps before padding', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silkflow-encoder-'));
  const encoder = new FrameEncoder({
    input: path.join(dir, 'in.mp4'),
    output: path.join(dir, 'out.mp4'),
    tempOutput: path.join(dir, '.out.tmp.mp4'),
    format: 'mp4',
    width: 64,
    height: 36,
    fps: 10,
    bitrate: 500_000,
    audioBitrate: 128_000,
    preset: QUALITY_PRESETS.high,
    includeAudio: true,
  });
  try {
    const filterIndex = encoder.args.indexOf('-af');
    assert.ok(filterIndex >= 0, 'expected an audio filter');
    assert.equal(encoder.args[filterIndex + 1], 'aresample=async=1:first_pts=0,apad');
  } finally {
    await encoder.abort();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('renders with aspect-preserving scaling and a custom audio bitrate', { skip: !hasFfmpeg }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silkflow-render-'));
  const input = path.join(dir, 'in.mp4');
  const output = path.join(dir, 'out.mp4');
  try {
    const gen = spawnSync('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=10:duration=1',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '10',
      '-c:a', 'aac', '-b:a', '96k', '-shortest', input,
    ], { encoding: 'utf8' });
    assert.equal(gen.status, 0, gen.stderr);
    const result = await processVideo({
      input,
      output,
      mode: 'linear',
      targetFps: null,
      quality: 'high',
      format: 'mp4',
      overwrite: true,
      fps: null,
      width: 64,
      height: null,
      videoBitrate: 500_000,
      audioBitrate: 64_000,
      mute: false,
      jobs: 1,
    });
    assert.equal(result.width, 64);
    assert.equal(result.height, 36);
    assert.equal(result.audioBitrate, 64_000);
    assert.equal(result.includeAudio, true);
    assert.ok(result.framesWritten >= 9);
    const probe = await runCapture('ffprobe', [
      '-v', 'error', '-print_format', 'json', '-show_streams', output,
    ]);
    assert.equal(probe.code, 0, probe.stderr);
    const streams = JSON.parse(probe.stdout).streams;
    const video = streams.find((s) => s.codec_type === 'video');
    const audio = streams.find((s) => s.codec_type === 'audio');
    assert.equal(video.width, 64);
    assert.equal(video.height, 36);
    assert.ok(audio, 'expected an audio stream');
    assert.equal(audio.codec_name, 'aac');
    assert.equal(Number(audio.channels), 1);
    assert.ok(Number(audio.bit_rate) > 0 && Number(audio.bit_rate) <= 100_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
