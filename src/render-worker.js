/**
 * render-worker.js — worker-thread tile renderer for optical-flow frames.
 * Each worker owns a fixed horizontal band of rows and renders into a shared
 * output buffer using shared source frames and the shared flow field.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { renderFlow } from './render.js';

const { width, height, frameBufs, fieldBuf, outBuf, rowStart, rowEnd } = workerData;
const frames = frameBufs.map((buf) => new Uint8Array(buf));
const field = new Float32Array(fieldBuf);
const out = new Uint8Array(outBuf);

parentPort.on('message', (msg) => {
  if (!msg || msg.type !== 'render') return;
  try {
    const A = frames[msg.aIndex];
    const B = frames[msg.bIndex];
    renderFlow(out, A, B, field, width, height, msg.alpha, msg.shutter, msg.samples, {
      rowStart,
      rowEnd,
    });
    parentPort.postMessage({ type: 'done', id: msg.id });
  } catch (error) {
    parentPort.postMessage({
      type: 'error',
      id: msg.id,
      message: error && error.message ? error.message : String(error),
    });
  }
});
