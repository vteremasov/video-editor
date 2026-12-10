# VEd — Non-Blocking Browser-Based Multi-Track Video Editor

> **One-shot project.** This entire editor was built in a single AI session by
> **Qwen4 running locally on an NVIDIA RTX 4080 Super** — every phase designed,
> implemented, debugged, and verified end-to-end (headless-Chrome E2E included)
> without hand-written code.

**Live demo:** <https://vteremasov.github.io/video-editor/> — published from `main`
via GitHub Actions (`.github/workflows/deploy.yml`). One-time repo setup required:
**Settings → Pages → Source: GitHub Actions**.

> ⚠️ The SharedArrayBuffer control plane needs a **cross-origin-isolated** document.
> Vite dev/preview send the COOP/COEP headers themselves; GitHub Pages cannot send
> custom headers, so a small same-origin service worker (`public/coi-sw.js`) injects
> them on navigation — the page reloads once on first visit. `src/main.ts` fails with
> an explicit status message if isolation is still missing.

High-performance multi-track video/audio editor targeting **Desktop Chrome (latest)**.
Core constraint: **zero main-thread blocking** — all file I/O, demuxing, decoding,
compositing, shader execution, audio mixing, and exporting run off the main thread.

## Status: all five phases implemented & verified

| Phase | Scope | Verification |
|-------|-------|--------------|
| 1 | Thread scaffolding: Vite + COOP/COEP, SharedArrayBuffer control plane, Render/Demux workers, OffscreenCanvas transfer | E2E: `crossOriginIsolated`, stall watchdog, FPS telemetry |
| 2 | Streaming MP4 demuxer & keyframe indexer (chunked `File.slice()`, mp4box.js metadata, own stbl parser) | `npm run test:mp4` (202 assertions), `npm run test:index` (real files + ffprobe cross-check + bytes-read proof) |
| 3 | WebCodecs `VideoDecoder` pool, GOP seeking, Latest-Wins scrubbing, backpressure | E2E: playback advances, burst-seek settles on newest target, frames visible on canvas |
| 4 | WebGL2 multi-track compositor, per-clip transform/crop, ping-pong FBO effect chain (grading / vignette+CA / blur), output viewport crop, timeline UI | E2E: pixel analysis of rendered canvas, timeline DOM checks; visual screenshot |
| 5 | AudioWorklet ring-buffer playback + mixer, A/V sync clock, offline export → `FileSystemWritableFileStream` | `npm run test:mixer` (9 assertions), E2E export → ffprobe-validated MP4 (video+audio streams, correct duration) |

## Run

```sh
npm install
npm run dev        # http://localhost:5173 — COOP/COEP headers included
npm run build      # strict typecheck + production bundle
npm run preview    # serves dist/ with the same isolation headers

npm run test:mp4   # synthetic MP4 parser unit tests (Node)
npm run test:index # streaming indexer vs real files (Node, needs ffmpeg-generated mp4s as args)
npm run test:mixer # AudioWorklet mixer unit tests (Node, shimmed globals)
npm run test:e2e   # headless-Chrome end-to-end smoke test (needs `npm run preview` running)
```

E2E needs a fixture: `public/media/test-vp9-opus.mp4` is checked in (VP9+Opus MP4,
4s). On machines with proprietary codecs you can also open H.264/AAC files — the
pipeline adapts (see Codec adaptation below).

## Import formats and workspace

- **MP4 / M4V / M4A and MOV:** progressive ISO-BMFF / QuickTime containers, with video/audio codecs supported by the browser's WebCodecs implementation. MOV is a container, so support does not imply every camera codec (for example ProRes). Basic edit-list timing (one media segment with optional leading gap), B-frame composition timestamps and rotation metadata are supported. Fragmented files, speed/dwell edits and multi-segment edit lists are rejected with conversion guidance.
- **WebM:** VP8/VP9 video and Opus audio, indexed in the demux worker using metadata-only packet scans with bounded input caching. Encoded packets are read on demand. Imported WebM participates in the same editing, project recovery and MP4 export workflow. Alpha-channel WebM is rejected with a clear message.
- **WebP:** imported as a five-second still-image clip. Trim either edge, extend its duration, and use the same transform, crop, opacity and effects controls as video. Animated WebP uses its actual frame timing and duration in preview and export.
- Import with the picker or drop files into the workspace. Imports append to the sequence by default; choose Overlay for new tracks at time zero. Multi-file drops preserve file order. The media library selects existing clips and can re-add a source after its clips are deleted. The sample project is available from the empty preview.
- Use **Fit** to fit the project to the timeline, **Space** to play/pause, **S** to split, and **Delete** to delete the selected clip. Tab to a clip and press Enter to select it with the keyboard.
- **Undo/redo:** toolbar buttons, Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z (or Ctrl/Cmd+Y). Up to 100 edits are retained; slider gestures form a single undo step. History resets when opening/restoring a project.
- **Canvas transforms:** click active video/image content to select the topmost clip. Drag to move, use corner handles for proportional resizing around the opposite corner, and use the round handle to rotate (Shift snaps to 15°). Reset transform restores the source’s default placement/orientation. The inspector stays synchronized and each drag is one undo step.
- **Linked audio/video:** imported A/V moves, trims, splits and deletes together. Use Unlink A/V for independent edits; Duplicate copies the linked group. Overlapping video clips have independent decoders in preview and export.
- **Projects:** Save project downloads a portable `.ved` file containing the edit graph and original media. Open project restores it without relinking. Autosave stores the latest project in IndexedDB on a worker; after reloading, choose Restore project or Start fresh. Browser storage limits/eviction apply, so use Save project for durable backups. An autosave failure is shown in the save-status indicator.
- **Export:** choose source resolution, 1080p, 720p or 480p (short-edge size, aspect preserved) and 24/25/30/50/60 fps. Preview pauses; export uses independent decoders/textures and an immutable graph/mixer snapshot. Cancel export aborts the writable file; the previous contents are retained. The progress button reopens the dialog if closed.

Additional regression checks (run the preview server first for browser tests):

```sh
npm run test:store    # linked edits, history, append, source removal and trim boundaries
npm run test:project  # portable archive/media round-trip and corruption rejection
npm run test:mov      # MOV timing, B-frames and rotation
npm run test:workflows # recovery, save/open, animation, overlaps, export settings/cancel
npm run test:webm     # WebM metadata and random sample reads
npm run test:orientation # quadrant checks in preview/export, effects, crops and rotation
npm run test:canvas   # WebM audio/playback/export and pointer-based canvas transforms
npm run test:fragmented # fragmented MP4/MOV/M4A metadata and random reads
npm run test:fragmented-browser # import, playback, seek and decoded video/audio export
npm run test:pages    # build first; starts its own header-free static server under /video-editor/
npm run test:formats  # real MOV/WebP import, exported pixels, drag, mute, compact layout
```

The generated fixtures cover AAC/H.264 MOV, rotated MOV, B-frame MOV, unsupported ProRes, fragmented MP4, static/animated WebP, and a red/blue video for independent-overlap tests. Browser tests use local Chrome and ffmpeg.

## Threading architecture (spec §2)

```
┌──────────────────────────── Main Thread (UI only) ────────────────────────────┐
│ timeline UI · inspector sliders · crop handles · transport                    │
│ canvas.transferControlToOffscreen() at boot — never renders anything          │
│ Atomics writes: seek targets, play/pause; reads: playhead/FPS/stall counters  │
│ rAF loop: SAB → DOM mirror (change-gated) + >50ms stall watchdog              │
│ owns AudioContext + mixer-state writes; publishes audio-derived clock         │
└──────┬───────────────────────────────────────────────────────────┬────────────┘
       │ postMessage (slow path: file handles, graph snapshots,    │ SharedArrayBuffer ×2
       │ export commands/results)                                  │ (control + audio rings)
┌──────▼─────────────────────┐   ┌─────────────────────────────────▼───────────┐
│ Demux & I/O Worker         │   │ Render & Decode Worker                     │
│ chunked 4MB header scan,   │   │ own rAF loop; polls SAB via Atomics        │
│ mdat jump-overs, moov parse│◄──►│ VideoDecoder/AudioDecoder pools (WebCodecs)│
│ mp4box.js metadata,        │   │ WebGL2 compositor + ping-pong FBO effects  │
│ byte-range sample server   │   │ offline export loop (mediabunny mux)       │
│ (LRU-cached, 64MB budget)  │   │ audio PCM producer → ring slots            │
└────────────────────────────┘   └─────────────────────────────────────────────┘
                                            AudioWorklet thread: ved-mixer pulls
                                            rings, resamples, mixes, outputs stereo
```

Render ↔ Demux talk over a direct `MessageChannel` (sample bytes never touch the
main thread). Batch responses are routed by `reqId`, so realtime decoders and the
offline exporter can request overlapping ranges without cross-talk.

## SharedArrayBuffer control plane (`src/shared/sab.ts`)

One 64KB SAB allocated once by the main thread, shared by reference. Int32 region
(Atomics-compatible) + Float64 data region ordered by integer sequence counters.

| Field | Direction | Meaning |
|-------|-----------|---------|
| `C_STATE` | Main → all | Idle/Loading/Ready/Playing/Paused |
| `C_SEEK_SEQ` + `D_TARGET_TS` | Main → Worker | Latest-Wins seek handshake |
| `C_TRANSPORT_SEQ` | Main ↔ Worker | play/pause/rate change notification |
| `D_PLAYHEAD` | Worker → UI | clock master (render loop advances it) |
| `D_DURATION` / `D_RATE` | Main → Worker | timeline geometry |
| `C_AUDIO_ACTIVE` + `D_AUDIO_CLOCK` | Main → Worker | audio-derived sync clock |
| `C_*_BEAT`, `D_*_FPS`, `C_STALL_FRAMES` | both | liveness, FPS HUD, stall watchdog |

**Audio SAB** (`src/shared/audio-sab.ts`): 8 ring slots (2s @96kHz stereo each) +
per-track mixer state. Single-producer/single-consumer ring protocol: the render
worker writes `wptr`, the AudioWorklet owns `rptr`; seeks bump a per-slot
`generation` so the consumer flushes instantly.

## Feature notes

- **Latest-Wins scrubbing**: UI stores the newest seek target + bumps a seq counter;
  the worker adopts only that value per tick and calls `VideoDecoder.reset()` →
  jump to nearest keyframe ≤ target. Intermediate seeks collapse for free.
- **Backpressure**: decode queue capped (96 samples / 12MB), ring soft-limit pauses
  audio feeding, mediabunny `await add(...)` throttles export encoding.
- **Effects** (per clip, ordered): Color Grading (brightness/contrast/saturation/
  grayscale), Vignette + Chromatic Aberration (radius/softness/RGB shift), Box Blur
  (separable H+V passes through the ping-pong chain). Parameter metadata is shared
  between GL uniform setters and the inspector UI (`src/render/effects.ts`).
- **Export**: frame-by-frame offline render into a dedicated OffscreenCanvas +
  WebGL2 context, H.264/VP9 video + AAC/Opus audio via mediabunny, muxed MP4
  (fastStart) streamed through `FileSystemWritableFileStream`. Progress is reported
  over postMessage; the main thread only updates a status string.
- **Codec adaptation**: `VideoEncoder.isConfigSupported` picks avc1 when available,
  else vp9; audio aac→opus. Decoding uses whatever the source carries (mp4box codec
  strings); machines without proprietary codecs still play VP9/Opus sources.

## Verification highlights (measured in this repo's E2E)

- UI 60 fps / Render worker 60 fps during playback and scrub bursts; **zero new
  main-thread stalls** (>50ms frame gaps) across a 30-seek burst.
- Indexing a 26MB moov-at-end file reads **4.05MB (15%)** — mdat is jumped, never read.
- Export of the 4s timeline produces an ffprobe-valid MP4: `h264,video | opus,audio | 4.03s`.

## Known limitations (documented trade-offs)

- Audio mix supports 8 concurrent ring slots (clip-level); more overlapping audio
  clips are dropped with a console note.
- Headless/CI Chrome without an audio sink never runs the AudioWorklet, so rings
  fill to capacity and playback is silent there — on real desktops audio flows.
- Fragmented MP4/MOV/M4A use on-demand packet reads; complex edit lists remain unsupported. Codec availability remains browser/platform-dependent; ProRes is not decoded by this WebCodecs pipeline.
- Export mixes audio fully offline in 2s blocks; memory is bounded but very long
  timelines keep one master mix block per iteration (freed each block).

## Directory layout

```
├── index.html                  # UI shell: topbar / stage+inspector / timeline / transport
├── vite.config.ts              # COOP/COEP headers, ES-module workers
├── public/media/               # E2E fixture (VP9+Opus MP4)
├── scripts/
│   ├── test-mp4-parse.ts       # synthetic moov parser unit tests
│   ├── test-demux-index.ts     # streaming indexer vs real files
│   ├── test-mixer.ts           # AudioWorklet mixer unit tests
│   └── e2e-smoke.mjs           # headless-Chrome end-to-end smoke test
└── src/
    ├── main.ts                 # Main thread: UI only, SAB writes, watchdog loop
    ├── style.css
    ├── shared/
    │   ├── sab.ts              # control-plane layout + SabControl (Atomics)
    │   ├── audio-sab.ts        # ring-buffer layout + helpers
    │   ├── protocol.ts         # slow-path postMessage unions
    │   ├── editor-state.ts     # tracks/clips/effects model + graph snapshot
    │   ├── source-info.ts      # indexed-source metadata types
    │   ├── mp4-parse.ts        # pure stbl index parser + seek helpers
    │   ├── mp4-index.ts        # streaming header indexer (File-slice based)
    │   └── worker-env.ts       # minimal worker global-scope typing
    ├── audio/
    │   └── mixer.worklet.js    # ved-mixer AudioWorklet (self-contained JS)
    ├── render/
    │   ├── glutil.ts           # programs, textures, FBOs, mat3 math
    │   ├── effects.ts          # 3 built-in shaders + param metadata
    │   ├── compositor.ts       # multi-track scene renderer + crop
    │   ├── decoder.ts          # per-source VideoDecoder + frame cache
    │   ├── audiodecoder.ts     # per-clip AudioDecoder → ring producer
    │   └── exporter.ts         # offline render + mediabunny mux pipeline
    ├── ui/
    │   ├── store.ts            # EditorStore (source of truth + mutations)
    │   ├── timeline.ts         # ruler/lanes/clip drag-trim-split/playhead/zoom
    │   ├── inspector.ts        # per-clip transform/crop/effect sliders
    │   ├── cropOverlay.ts      # draggable output-crop handles
    │   └── filePicker.ts       # showOpenFilePicker wrapper + fallback
    └── workers/
        ├── render.worker.ts    # SAB loop, decoder scheduling, compositor, export
        └── demux.worker.ts     # indexer shell + byte-range sample server
```

GitHub Pages startup waits for the isolation service worker before loading the editor. The worker applies COOP/COEP to HTML and worker scripts. The deployment workflow tests the built site under a repository subpath without server-provided isolation headers before publishing.
