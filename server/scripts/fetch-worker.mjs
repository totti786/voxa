// Puts the mediasoup worker at MEDIASOUP_WORKER_BIN while the image is built.
//
// mediasoup normally picks its ready-made worker by the kernel of the machine
// doing the build, and the newest one needs a newer C library than this image
// has. The kernel 6 worker runs here and on every later kernel.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const target = process.env.MEDIASOUP_WORKER_BIN;
if (!target) throw new Error('MEDIASOUP_WORKER_BIN is not set');

const { version } = JSON.parse(readFileSync('node_modules/mediasoup/package.json', 'utf-8'));
const file = `mediasoup-worker-${version}-linux-${process.arch}-kernel6.tgz`;
const url = `https://github.com/versatica/mediasoup/releases/download/${version}/${file}`;

const response = await fetch(url);
if (!response.ok) throw new Error(`${url} answered ${response.status}`);

const directory = path.dirname(target);
const archive = path.join(directory, file);
mkdirSync(directory, { recursive: true });
writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
execFileSync('tar', ['-xzf', archive, '-C', directory]);
rmSync(archive);

// Fail the build, not the deploy, if the worker cannot start.
const mediasoup = await import('mediasoup');
const worker = await mediasoup.createWorker();
await worker.createRouter({
  mediaCodecs: [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 }],
});
worker.close();
console.log(`mediasoup worker ${version} is ready`);
