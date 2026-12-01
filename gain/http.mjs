import { GainController } from './controller.mjs';
import { openInput } from './platform.mjs';

const actions = new Set(['/gain/start', '/gain/sample', '/gain/stop']);

function json(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(data));
}

async function readRequest(request) {
  let bytes = '';
  request.setEncoding('utf8');
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk;
    if (bytes.length > 2048) throw new Error('Request too large.');
  }
  const data = JSON.parse(bytes);
  if (typeof data?.token !== 'string' || !/^[a-f\d-]{36}$/i.test(data.token)) throw new Error('Invalid gain session.');
  return data;
}

export function createGainRoutes(origin) {
  const controller = new GainController(openInput);
  return {
    matches: route => actions.has(route),
    close: () => controller.close(),
    async handle(route, request, response) {
      if (request.method !== 'POST' || request.headers.origin !== origin || request.headers['content-type'] !== 'application/json') {
        json(response, 403, { error: 'Gain control requires a request from the local Timegrapher app.' });
        return;
      }

      let data;
      try {
        data = await readRequest(request);
        if (route === '/gain/start' && (typeof data.label !== 'string' || !data.label.trim() || data.label.length > 320
          || !['default', 'communications', 'explicit'].includes(data.role))) throw new Error();
        if (route === '/gain/sample' && (!Number.isFinite(data.peak) || data.peak < 0 || data.peak > 2
          || typeof data.watchLike !== 'boolean')) throw new Error();
      } catch {
        json(response, 400, { error: 'Invalid microphone gain request.' });
        return;
      }

      try {
        if (route === '/gain/start') json(response, 200, await controller.start(data.token, data.label, data.role));
        else if (route === '/gain/sample') json(response, 200, await controller.sample(data.token, data.peak, data.watchLike));
        else {
          await controller.stop(data.token);
          json(response, 200, { stopped: true });
        }
      } catch (error) {
        console.error(`Microphone gain: ${error.message}`);
        const message = error.message.length <= 180 ? error.message : 'The system could not adjust the selected microphone.';
        json(response, 409, { error: message });
      }
    },
  };
}
