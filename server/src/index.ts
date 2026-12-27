import http from 'http';
import { loadConfig } from './config.js';
import { createWorker } from './sfu/worker.js';
import { createSignalingServer } from './signaling/server.js';
import { roomState } from './room/state.js';
import { createRequestHandler } from './http/rooms.js';

async function main() {
  const config = loadConfig();

  // Restore persisted rooms
  roomState.loadState();

  await createWorker();
  console.log('mediasoup worker started');

  const server = http.createServer(createRequestHandler(config.allowedOrigins));

  const wss = createSignalingServer({ server, allowedOrigins: config.allowedOrigins, appOrigins: config.appOrigins });

  server.listen(config.port, () => {
    console.log(`Server listening on port ${config.port}`);
  });

  const shutDown = () => {
    console.log('Shutting down gracefully...');
    roomState.flushSync();
    wss.close(() => {
      server.close(() => {
        process.exit(0);
      });
    });
    setTimeout(() => {
      console.error('Forced shutdown');
      process.exit(1);
    }, 10000);
  };
  process.on('SIGINT', shutDown);
  process.on('SIGTERM', shutDown);
}

main().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
