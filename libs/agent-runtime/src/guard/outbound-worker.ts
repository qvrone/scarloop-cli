/**
 * GD-4 attempt 6: the scan worker's entry (see outbound-pool.ts). Runs the
 * synchronous scans on each job and posts the result back by job id. Loaded as a
 * worker only: on the main thread this module does nothing.
 */

import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { scanOutboundBody, scanOutboundFiles, type OutboundFile } from './outbound.js';

type Job =
  | { id: number; kind: 'files'; files: OutboundFile[] }
  | { id: number; kind: 'body'; body: string }
  | { id: number; kind: 'ping' };

if (!isMainThread && (workerData as { guardOutboundScan?: boolean } | null)?.guardOutboundScan === true) {
  parentPort?.on('message', (job: Job) => {
    // The startup self-check (outbound-pool.ts) asks for a pong, not a scan.
    if (job.kind === 'ping') {
      parentPort?.postMessage({ id: job.id, pong: true });
      return;
    }
    const scan = job.kind === 'files' ? scanOutboundFiles(job.files) : scanOutboundBody(job.body);
    parentPort?.postMessage({ id: job.id, scan });
  });
}
