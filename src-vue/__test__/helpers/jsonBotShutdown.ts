// Reproduce the deployed JSON bot's two independent signal handlers.
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { JsonStore } from '../../../bot/src/JsonStore.ts';

const state = new JsonStore(process.argv[2], 'bot-state', () => ({ lastProcessedBlockNumber: 103 }));
await state.mutate(() => {});

const http = createServer();
const sockets = new WebSocketServer({ server: http });
const stopping = new Promise<void>(resolve => process.once('SIGTERM', resolve));
void state.mutate(async snapshot => {
  await stopping;
  await delay(50);
  snapshot.lastProcessedBlockNumber++;
});
process.once('SIGTERM', async () => {
  await state.close();
  console.log('STORAGE SHUTDOWN COMPLETE');
  process.exit(0);
});
process.once('SIGTERM', () => {
  sockets.close();
  http.close(() => process.exit(0));
});
http.listen(0, '127.0.0.1', () => {
  const address = http.address();
  if (address && typeof address === 'object') process.send!(address.port);
});
