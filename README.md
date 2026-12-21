# SilkFlow CLI

A Node.js command-line version of [SilkFlow](https://github.com/renderfox5213/silkflow): optical-flow motion blur, shutter trails, and linear frame blending for video.

It uses the same motion-estimation approach as the browser engine — low-resolution luma block matching, seeded coarse-to-fine search, sub-pixel refinement, edge-aware smoothing, and per-cell confidence with a clean crossfade fallback so uncertain vectors never bend text or sharp edges — running on the CPU between `ffmpeg` decode and encode pipes.

- **Zero npm dependencies.** Only Node.js, `ffmpeg`, and `ffprobe` are required.
- **Streaming.** Frames move as RGB24 rawvideo over pipes; nothing is buffered as a full clip in memory.
- **Three modes.** Optical flow, shutter trail, and linear blend share the browser app's timing and quality rules.
- **Audio-aware.** Source audio is preserved by default, paced to the rendered video length, encoded at a selectable bitrate, and can be dropped with `--mute`.
- **Resolution and bitrate control.** Request a width or height and the other side is derived to preserve the source aspect ratio with even output dimensions. Override the automatic video bitrate and audio bitrate per render.
- **Interactive setup.** Run `silkflow --interactive` to answer a few prompts instead of typing a long command; it shows the probed source, previews the aspect-locked resolution and validates every answer before rendering.
- **Live stopwatch and rolling ETA.** Progress lines show elapsed time and an ETA based on recent frame throughput.
- **Fast optical flow.** Rendering is split across worker threads with shared frame, flow-field, and output buffers.

## Install

Install with:

```bash
npm install -g https://github.com/renderfox5213/silkflow-cli
```

Then run `silkflow` from any directory.

From a local checkout you can also use:

```bash
npm link
# or install globally from the folder
npm install -g .

# run without installing
node bin/silkflow.js --help
```

## Requirements

- Node.js 18 or newer
- `ffmpeg` and `ffprobe` on `PATH`
  - Override the binaries with `FFMPEG_PATH` / `FFPROBE_PATH` if needed.
- An ffmpeg build with `libx264`, `aac`, `libvpx-vp9`, and `libopus` for MP4/WebM output.

Check that everything is available:

```bash
silkflow --version
ffmpeg -version
ffprobe -version
```

## Quick start

```bash
# Optical-flow motion blur at 60 fps, High quality
silkflow clip.mp4 "optical flow" 60 high
```

The command writes `clip-silkflow-60fps-optical-flow.mp4` next to the input file.

## Usage

```text
silkflow <path-to-video> <mode> <target fps> <video quality> [options]
silkflow <path-to-video> "linear blend" <video quality> [options]
silkflow --interactive [video]
```

- **`mode`** — `optical flow`, `shutter trail`, or `linear blend` (aliases: `flow`, `trail`, `blend`, `crossfade`). Quotes around two-word modes are optional.
- **`target fps`** — output frame rate for **optical flow** and **shutter trail** only. It is required for those modes and capped at 16× the source frame rate.
- **`video quality`** — `compact`, `high`, or `master`. See [Quality presets](#quality-presets).
- **`linear blend`** does not take a target fps; it blends temporally at the source cadence. Use `--fps <n>` if you want linear crossfade resampling instead. A `-` placeholder is accepted for the target fps slot, e.g. `silkflow clip.mp4 linear blend - high`.

### Modes

| Mode | What it does | Target fps |
| --- | --- | --- |
| `optical flow` | Motion-compensated interpolation with a centred shutter exposure. Each sample is warped along the estimated motion field; low-confidence cells fall back toward crossfade to protect text and edges. | Required |
| `shutter trail` | Trailing exposure blend over previous/current/next frames with exponential decay. | Required |
| `linear blend` | At native cadence: `out = (1−b)·prev + b·frame` (default `b = 0.5`). With `--fps <n>`: linear crossfade interpolation to `n` fps. | Not available (use `--fps`) |

### Quality presets

| Name | Aliases | Target bitrate | Encoder preset |
| --- | --- | --- | --- |
| `compact` | `standard`, `low`, `small` | `0.05 × width × height × fps`, clamped to 1–80 Mbps | x264 `veryfast` / VP9 `cpu-used 3` |
| `high` | `medium`, `normal`, `balanced` | `0.09 × width × height × fps`, clamped to 1–80 Mbps | x264 `fast` / VP9 `cpu-used 2` |
| `master` | `best`, `max`, `ultra`, `highest` | `0.16 × width × height × fps`, clamped to 1–80 Mbps | x264 `medium` / VP9 `cpu-used 1` |

Higher presets also use slower encoder settings for better compression.

### Resolution and bitrates

- **Resolution:** pass `--width <px>` or `--height <px>` to scale the output while preserving the source aspect ratio. The other side is derived automatically and both dimensions are rounded to even pixels for `yuv420p`. Pass both only when they match the source aspect ratio (within 2%); otherwise pass just one and let SilkFlow derive the other.
- **Video bitrate:** the quality preset chooses an automatic bitrate from output width, height and fps. Override it with `--video-bitrate <rate>` (alias `--bitrate`). Plain numbers are kbps; suffixes accept `k`/`kbps`, `M`/`Mbps`, or `bps` — e.g. `8000`, `6000k`, `8M`.
- **Audio bitrate:** defaults to `192k` for MP4 AAC and `160k` for WebM Opus. Override with `--audio-bitrate <rate>` in the same format (16–512 kbps).

```bash
# Scale to 1280px wide with a 6 Mbps video bitrate and 128 kbps audio
silkflow clip.mp4 flow 60 high --width 1280 --video-bitrate 6M --audio-bitrate 128k
```

### Interactive mode

`silkflow --interactive` (or `-i`) is a guided setup that covers every render option: input path, mode, target/resample fps, mode-specific motion settings (shutter angle, samples, render threads, trail decay, or blend amount), quality preset, format, aspect-locked resolution, video/audio bitrates, audio keep/mute and output path. You can pass the input video up front:

```bash
silkflow --interactive clip.mp4
```

The setup is grouped into numbered steps with short explanations, colour on interactive terminals, and live validation — press Enter to accept any shown `[default]`. The source dimensions, fps, duration and audio presence are probed first, the matching output height is suggested from the width you enter, existing outputs require confirmation before overwrite, and a final review table summarizes the render before you confirm. In a terminal your typed input is echoed and line editing works normally; piped answers are echoed to the transcript. Ctrl+C or closing input cancels cleanly without writing files. The resulting render uses the exact same parser, validation and pipeline as the positional command.

## Output and audio

By default the output is written next to the input as:

```text
<name>-silkflow-<fps>fps-<mode>.mp4
```

For example `clip-silkflow-60fps-optical-flow.mp4`. Native-cadence linear blend omits the fps segment: `clip-silkflow-linear-blend.mp4`.

- **MP4:** H.264 video + AAC audio, BT.709 colour tags, `+faststart`.
- **WebM:** VP9 video + Opus audio.
- **Audio:** If the input has an audio track it is preserved by default, encoded at the chosen audio bitrate (MP4 AAC default 192 kbps, WebM Opus default 160 kbps), padded with silence when shorter than the video or trimmed to the rendered video length when longer. Source audio timestamps are normalized before encoding, so clips with jittered audio packet timing (common in web/mobile exports) still produce clean, constant-frame-duration AAC/Opus tracks that play in strict players as well as VLC. Use `--mute` (or `--no-audio`) to export video only.
- **Safe writes:** Frames are encoded to a hidden temporary file and renamed to the final path only after ffmpeg succeeds. Existing outputs are never overwritten unless `-y` / `--overwrite` is passed.
- **Rotation and even dimensions:** Input rotation metadata is honoured, and odd-sized video is rounded to even dimensions for `yuv420p` output.
- **Progress:** Interactive terminals show a live line with frame count, percentage, elapsed stopwatch, fps and rolling-window ETA. Redirected stderr gets a line per decile with the same stopwatch and ETA fields.

## Options

| Option | Description |
| --- | --- |
| `-o, --output <path>` | Output file path (`.mp4` / `.webm` also infer the format). |
| `-f, --format <mp4\|webm>` | Output container. Default `mp4`, or inferred from `--output`. |
| `--mp4` / `--webm` | Format shortcuts. |
| `-y, --overwrite` | Overwrite an existing output. |
| `--shutter-angle <deg>` | Shutter angle in degrees for optical flow and shutter trail (0–360, default `180`). |
| `--decay <0..1>` | Per-source-frame decay for shutter trail (default `0.55`). |
| `--samples <n>` | Shutter samples per frame for optical flow (1–64, default `8`). |
| `--blend <0..1>` | Blend factor for native-cadence linear blend (default `0.5`). |
| `--fps <n>` | Resample fps for linear blend only. |
| `--width <px>` | Output width; height is derived automatically to preserve the source aspect ratio. |
| `--height <px>` | Output height; width is derived automatically to preserve the source aspect ratio. |
| `--video-bitrate <rate>`, `--bitrate <rate>` | Override the video bitrate. Plain numbers are kbps; suffixes like `8M`, `6000k` and `bps` are accepted. |
| `--audio-bitrate <rate>` | Audio bitrate (16–512 kbps; default `192k` AAC / `160k` Opus). |
| `-j, --jobs <n>` | Worker threads for optical-flow rendering. `0`/omitted = auto (CPU count, capped at 8); `1` renders on the main thread. |
| `--mute`, `--no-audio` | Drop the input audio track. |
| `--interactive`, `-i` | Ask for the options step by step. Accepts an optional input video path. |
| `-q, --quiet` | Suppress status and progress output. |
| `-h, --help` | Show help. |
| `-V, --version` | Print version. |

## Examples

```bash
# Optical-flow motion blur at 60 fps, High quality (MP4 next to the input)
silkflow clip.mp4 "optical flow" 60 high

# Shutter trail at 120 fps, Master quality, WebM, muted
silkflow clip.mp4 shutter trail 120 master --format webm --mute

# Native-cadence linear temporal blend (two-word mode without quotes also works)
silkflow clip.mp4 linear blend high --blend 0.5 -o clip-blend.mp4

# Linear crossfade resampling to 60 fps
silkflow clip.mp4 linear blend high --fps 60 -o clip-60fps.mp4

# Tune the optical-flow shutter and worker count
silkflow clip.mp4 flow 60 high --shutter-angle 180 --samples 12 --jobs 4

# Use the short quality aliases
silkflow clip.mp4 flow 60 best --webm -o clip-flow.webm

# Overwrite an existing output
silkflow clip.mp4 flow 60 high -o out.mp4 --overwrite

# Scale to 720p tall, choose video/audio bitrates, and keep audio in WebM
silkflow clip.mp4 flow 60 high --height 720 --video-bitrate 8M --audio-bitrate 160k --format webm

# Ask for the options interactively
silkflow --interactive clip.mp4
```

## Performance notes

Optical flow is the expensive mode because every output pixel takes multiple bilinear warps. It scales with resolution, output fps, `--samples`, and CPU cores. For long or high-resolution clips:

- Keep `--jobs` at the default (uses CPU cores) or set it to your physical core count.
- Use `--samples 4` for faster drafts.
- `shutter trail` and `linear blend` are much cheaper and run on the main thread only.
- The 16× source-fps cap matches the browser app and avoids accidental massive outputs.
- Keep enough free disk space for the hidden temporary output, which is roughly the size of the final video before the rename.

## How it works

1. `ffprobe` reads dimensions, frame rate, frame count, rotation, and audio presence.
2. Resolution options are resolved to aspect-preserving, even output dimensions, and video/audio bitrates are chosen. `ffmpeg` decodes the source to RGB24 raw frames over a pipe, scaling to the requested output dimensions when needed.
3. A streaming ring of three source frames (`P`, `A`, `B`) feeds the renderer:
   - **Optical flow:** each interval `A → B` is downsampled to a 192-pixel-wide luma plane. A 40×~23 grid of motion vectors is estimated with SAD block matching, temporal/neighbour seeds, coarse-to-fine hill climbing, parabolic sub-pixel refinement, flat-block rejection, and edge-aware 3×3 smoothing. Each cell carries a confidence value. For every output frame the exposure window is centred around `α`; samples are bilinearly warped along the flow and mixed with a plain crossfade by confidence. Static cells and low-confidence cells skip the expensive warp path.
   - **Shutter trail:** trail samples are folded into three per-frame coefficients for `P`, `A`, and `B`, so rendering is a single linear blend per pixel.
   - **Linear blend:** direct channel lerp.
4. Rendered RGB24 frames are piped to `ffmpeg`, which encodes video and muxes audio from the source in one pass. Output is written to a hidden temp file and renamed on success.
5. Optical-flow frames can be split into horizontal bands across worker threads (`--jobs`) sharing source, field, and output buffers.

Shutter angle maps to exposure exactly as in the browser: `shutter = clamp((angle / 360) × sourceFps / outputFps, 0, 1)` source-frame intervals. Trail weights use `decay ^ lag`.

Output frame count follows the browser cadence rule: `floor((sourceFrames − 1) × outputFps / sourceFps) + 1`.

## Troubleshooting

- **`Could not find "ffmpeg"`** — install ffmpeg and ffprobe, or point `FFMPEG_PATH` / `FFPROBE_PATH` at them.
- **`Output already exists`** — choose another path with `-o`, or pass `-y` / `--overwrite`.
- **`exceeds the 16× source cap`** — lower the target fps; the limit matches the browser app.
- **`Target FPS is not available for "linear blend"`** — omit the positional fps, or use `--fps <n>` to resample linear blend.
- **`--width and --height must preserve the source aspect ratio`** — pass only `--width` or only `--height` and SilkFlow derives the other side automatically.
- **Interactive setup cancelled** — stdin closed before every required prompt was answered. Rerun with a terminal or provide all answers when piping input.

## Development

```bash
npm test
node bin/silkflow.js --help
```

The CLI package lives in its own folder and does not modify the browser app in [SilkFlow](https://github.com/renderfox5213/silkflow).

## Related

- **Browser app:** [github.com/renderfox5213/silkflow](https://github.com/renderfox5213/silkflow) — a local, WebCodecs-powered studio with live WebGL2 preview, split compare, and frame-accurate MP4/WebM export.

## License

MIT
