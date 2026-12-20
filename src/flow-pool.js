/**
 * flow-pool.js — row-parallel worker pool for CPU optical-flow rendering.
 */

import os from 'node:os';
import { Worker } from 'node:worker_threads';

/**
 * Resolve the number of render threads. `requested` of 0/undefined means auto.
 * @param {number|undefined} requested
 * @param {number} height
 */
export function resolveJobs(requested, height) {
  let count;
  if (Number.isFinite(requested) && requested > 0) {
    count = Math.floor(requested);
  } else {
    const cpuCount =
      typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length || 1;
    count = Math.max(1, Math.min(8, cpuCount));
  }
  return Math.max(1, Math.min(count, 16, Math.max(1, height)));
}

export class FlowWorkerPool {
  /**
   * @param {object} opts
   * @param {number} opts.width
   * @param {number} opts.height
   * @param {SharedArrayBuffer[]} opts.frameBufs three rotating frame buffers
   * @param {SharedArrayBuffer} opts.fieldBuf flow field buffer (Float32)
   * @param {SharedArrayBuffer} opts.outBuf output frame buffer
   * @param {number} opts.jobs
   */
  constructor({ width, height, frameBufs, fieldBuf, outBuf, jobs }) {
    this.width = width;
    this.height = height;
    this.frameBufs = frameBufs;
    this.fieldBuf = fieldBuf;
    this.outBuf = outBuf;
    this.jobs = jobs;
    this.workers = [];
    this._pending = new Map();
    this._nextId = 0;
    this._closed = false;
    this._failure = null;

    for (let i = 0; i < jobs; i += 1) {
      const rowStart = Math.floor((i * height) / jobs);
      const rowEnd = Math.floor(((i + 1) * height) / jobs);
      if (rowEnd <= rowStart) continue;
      const worker = new Worker(new URL('./render-worker.js', import.meta.url), {
        workerData: {
          width,
          height,
          frameBufs,
          fieldBuf,
          outBuf,
          rowStart,
          rowEnd,
        },
      });
      worker.on('message', (msg) => this._onMessage(msg));
      worker.on('error', (error) => this._failAll(error));
      worker.on('exit', (code) => {
        if (!this._closed && code !== 0) {
          this._failAll(new Error(`Render worker exited with code ${code}.`));
        }
      });
      this.workers.push(worker);
    }
    if (this.workers.length === 0) {
      throw new Error('Could not start render worker threads.');
    }
  }

  _onMessage(msg) {
    if (!msg || typeof msg.id !== 'number') return;
    const entry = this._pending.get(msg.id);
    if (!entry) return;
    if (msg.type === 'error') {
      this._pending.delete(msg.id);
      entry.reject(new Error(msg.message || 'Render worker failed.'));
      return;
    }
    if (msg.type === 'done') {
      entry.remaining -= 1;
      if (entry.remaining <= 0) {
        this._pending.delete(msg.id);
        entry.resolve();
      }
    }
  }

  _failAll(error) {
    if (!this._failure) this._failure = error;
    for (const entry of this._pending.values()) entry.reject(error);
    this._pending.clear();
  }

  /**
   * Render one output frame into the shared output buffer.
   * @param {{aIndex:number,bIndex:number,alpha:number,shutter:number,samples:number}} params
   */
  render(params) {
    if (this._failure) return Promise.reject(this._failure);
    if (this._closed) return Promise.reject(new Error('Render pool is closed.'));
    const id = (this._nextId += 1);
    return new Promise((resolve, reject) => {
      this._pending.set(id, { remaining: this.workers.length, resolve, reject });
      const message = {
        type: 'render',
        id,
        aIndex: params.aIndex,
        bIndex: params.bIndex,
        alpha: params.alpha,
        shutter: params.shutter,
        samples: params.samples,
      };
      for (const worker of this.workers) worker.postMessage(message);
    });
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    for (const entry of this._pending.values()) {
      entry.reject(new Error('Render pool closed.'));
    }
    this._pending.clear();
    await Promise.all(
      this.workers.map(async (worker) => {
        try {
          await worker.terminate();
        } catch {
          /* ignore */
        }
      }),
    );
    this.workers = [];
  }
}
