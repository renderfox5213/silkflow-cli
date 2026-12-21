import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveOutputDimensions, resolveOutputPath, processVideo } from '../src/pipeline.js';
import { collectInteractiveOptions } from '../src/interactive.js';
import { runCapture } from '../src/media.js';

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

test('interactive setup builds validated options from prompt answers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silkflow-interactive-'));
  const input = path.join(dir, 'clip.mp4');
  fs.writeFileSync(input, 'placeholder');
  const output = path.join(dir, 'out.mp4');
  const answers = [
    input, // input path
    '1', // mode: optical flow
    '20', // target fps
    'high', // quality
    'mp4', // format
    '160', // width
    '90', // height
    '8M', // video bitrate
    'keep', // audio
    '128k', // audio bitrate
    output, // output path
  ];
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
      hasAudio: true,
    }),
    write: (chunk) => text.push(chunk),
  });
  assert.equal(cursor, answers.length);
  assert.equal(options.input, input);
  assert.equal(options.mode, 'flow');
  assert.equal(options.targetFps, 20);
  assert.equal(options.quality, 'high');
  assert.equal(options.format, 'mp4');
  assert.equal(options.width, 160);
  assert.equal(options.height, 90);
  assert.equal(options.videoBitrate, 8_000_000);
  assert.equal(options.audioBitrate, 128_000);
  assert.equal(options.mute, false);
  assert.equal(options.output, output);
  assert.match(prompts[0], /Input video path/);
  assert.match(text.join(''), /Source: 320×180/);
  assert.match(text.join(''), /Resolution stays locked/);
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
