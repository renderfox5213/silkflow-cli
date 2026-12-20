# SilkFlow CLI

A Node.js command-line version of [SilkFlow](https://github.com/renderfox5213/silkflow): optical-flow motion blur, shutter trails, and linear frame blending for video.

It uses the same motion-estimation approach as the browser engine — low-resolution luma block matching, seeded coarse-to-fine search, sub-pixel refinement, edge-aware smoothing, and per-cell confidence with a clean crossfade fallback so uncertain vectors never bend text or sharp edges — running on the CPU between `ffmpeg` decode and encode pipes.

## Requirements

- Node.js 18 or newer
- `ffmpeg` and `ffprobe` on `PATH`
  - Override the binaries with `FFMPEG_PATH` / `FFPROBE_PATH` if needed.
- An ffmpeg build with `libx264`, `aac`, `libvpx-vp9`, and `libopus` for MP4/WebM output.

There are no npm dependencies.

## Install

From this folder:

```bash
npm link
# or install globally from the folder
npm install -g .
```

Then run `silkflow`. You can also run it without installing:

```bash
node bin/silkflow.js --help
```

## Usage

```text
silkflow <path-to-video> <mode> <target fps> <video quality> [options]
silkflow <path-to-video> "linear blend" <video quality> [options]
```

- **`mode`** — `optical flow`, `shutter trail`, or `linear blend` (aliases: `flow`, `trail`, `blend`). Quotes around two-word modes are optional.
- **`target fps`** — output frame rate for **optical flow** and **shutter trail** only. It is required for those modes and capped at 16× the source frame rate.
- **`linear blend`** does not take a target fps; it blends temporally at the source cadence. Use `--fps <n>` if you want linear crossfade resampling instead. A `-` placeholder is accepted for the target fps slot, e.g. `silkflow clip.mp4 linear blend - high`.

### Modes

| Mode | What it does | Target fps |
| --- | --- | --- |
| `optical flow` | Motion-compensated interpolation with a centred shutter exposure. Each sample is warped along the estimated motion field; low-confidence cells fall back toward crossfade to protect text and edges. | Required |
| `shutter trail` | Trailing exposure blend over previous/current/next frames with exponential decay. | Required |
| `linear blend` | At native cadence: `out = (1−b)·prev + b·frame` (default `b = 0.5`). With `--fps <n>`: linear crossfade interpolation to `n` fps. | Not available (use `--fps`) |

### Quality

| Name | Aliases | Target bitrate factor |
| --- | --- | --- |
| `compact` | `standard`, `low`, `small` | `0.05 × width × height × fps` |
| `high` (default bitrate mapping) | `medium`, `normal`, `balanced` | `0.09 × width × height × fps` |
| `master` | `best`, `max`, `ultra`, `highest` | `0.16 × width × height × fps` |

Bitrate is clamped to 1–80 Mbps. Higher quality presets also use slower encoder presets.

## Examples

```bash
# Optical-flow motion blur at 60 fps, High quality (MP4 next to the input)
silkflow clip.mp4 "optical flow" 60 high

# Shutter trail at 120 fps, Master quality, WebM, muted
silkflow clip.mp4 shutter trail 120 master --format webm --mute

# Native-cadence linear temporal blend
silkflow clip.mp4 "linear blend" high --blend 0.5 -o clip-blend.mp4

# Linear crossfade resampling to 60 fps
silkflow clip.mp4 linear blend high --fps 60 -o clip-60fps.mp4

# Tune the optical-flow shutter
silkflow clip.mp4 flow 60 high --shutter-angle 180 --samples 12 --jobs 4

# Overwrite an existing output
silkflow clip.mp4 flow 60 high -o out.mp4 --overwrite
```

## Output

By default the output is written next to the input as:

```text
<name>-silkflow-<fps>fps-<mode>.mp4
```

For example `clip-silkflow-60fps-optical-flow.mp4`. Native-cadence linear blend omits the fps segment: `clip-silkflow-linear-blend.mp4`.

MP4 uses H.264 + AAC, WebM uses VP9 + Opus. If the input has an audio track it is kept by default (re-encoded), or omitted with `--mute`. Existing output files are not overwritten unless `-y` / `--overwrite` is passed.

## Options

| Option | Description |
| --- | --- |
| `-o, --output <path>` | Output file path (`.mp4` / `.webm` also infer the format). |
| `-f, --format <mp4\|webm>` | Output container. Default `mp4`, or inferred from `--output`. |
| `-y, --overwrite` | Overwrite an existing output. |
| `--shutter-angle <deg>` | Shutter angle in degrees for optical flow and shutter trail (0–360, default `180`). |
| `--decay <0..1>` | Per-source-frame decay for shutter trail (default `0.55`). |
| `--samples <n>` | Shutter samples per frame for optical flow (1–64, default `8`). |
| `--blend <0..1>` | Blend factor for native-cadence linear blend (default `0.5`). |
| `--fps <n>` | Resample fps for linear blend only. |
| `-j, --jobs <n>` | Worker threads for optical-flow rendering. `0`/omitted = auto (CPU count, capped at 8); `1` renders on the main thread. |
| `--mute` | Drop the input audio track. |
| `-q, --quiet` | Suppress status and progress output. |
| `-h, --help` | Show help. |
| `-V, --version` | Print version. |

## How it works

1. `ffprobe` reads dimensions, frame rate, frame count, and audio presence.
2. `ffmpeg` decodes the source to RGB24 raw frames over a pipe.
3. A streaming ring of three source frames (`P`, `A`, `B`) feeds the renderer:
   - **Optical flow:** each interval `A → B` is downsampled to a 192-pixel-wide luma plane. A 40×~23 grid of motion vectors is estimated with SAD block matching, temporal/neighbour seeds, coarse-to-fine hill climbing, parabolic sub-pixel refinement, flat-block rejection, and edge-aware 3×3 smoothing. Each cell carries a confidence value. For every output frame the exposure window is centred around `α`; samples are bilinearly warped along the flow and mixed with a plain crossfade by confidence. Static cells and low-confidence cells skip the expensive warp path.
   - **Shutter trail:** trail samples are folded into three per-frame coefficients for `P`, `A`, and `B`, so rendering is a single linear blend per pixel.
   - **Linear blend:** direct channel lerp.
4. Rendered RGB24 frames are piped to `ffmpeg`, which encodes video and muxes audio from the source in one pass. Output is written to a hidden temp file and renamed on success.
5. Optical-flow frames can be split into horizontal bands across worker threads (`--jobs`) sharing source, field, and output buffers.

Shutter angle maps to exposure exactly as in the browser: `shutter = clamp((angle / 360) × sourceFps / outputFps, 0, 1)` source-frame intervals. Trail weights use `decay ^ lag`.

Output frame count follows the browser cadence rule: `floor((sourceFrames − 1) × outputFps / sourceFps) + 1`.

## Performance notes

Optical flow is the expensive mode because every output pixel takes multiple bilinear warps. It scales with resolution, output fps, `--samples`, and CPU cores. For long or high-resolution clips:

- Keep `--jobs` at the default (uses CPU cores) or set it to your physical core count.
- Use `--samples 4` for faster drafts.
- `shutter trail` and `linear blend` are much cheaper and run on the main thread only.
- The 16× source-fps cap matches the browser app and avoids accidental massive outputs.

## Development

```bash
npm test
node bin/silkflow.js --help
```

The CLI package lives in its own folder and does not modify the browser app in `../SilkFlow`.

## License

MIT
