/**
 * Local mock OpenAI-compatible upstream server for automated testing.
 *
 * Serves path-prefixed channels on a single port:
 * - `/ok/chat/completions`, `/ok/models` -> 200 (echoes last user message; supports `stream: true` SSE)
 * - `/ok2/chat/completions`, `/ok2/models` -> 200 (secondary healthy channel for routing tests)
 * - `/ratelimited/chat/completions`, `/ratelimited/models` -> 429 always
 * - `/broken/chat/completions`, `/broken/models` -> 500 always
 * - `/slow/chat/completions`, `/slow/models` -> 200 after `slowDelayMs` (default 500ms)
 * - `/authfail/chat/completions`, `/authfail/models` -> 401 always
 * - `/badrequest/chat/completions` -> 400 always
 * - `GET /_hits/:id` -> JSON `{ id, hits }` hit counter per channel prefix
 * - `POST /_reset` -> clears all hit counters
 *
 * @module test/mock-upstreams
 */

import { createServer } from 'node:http';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

/**
 * Start the mock upstream HTTP server.
 *
 * @param {object} [options]
 * @param {number} [options.port=0] Port to bind (`0` picks an ephemeral port).
 * @param {string} [options.host='127.0.0.1'] Host to bind.
 * @param {number} [options.slowDelayMs=500] Delay in ms for the `/slow/*` endpoints.
 * @returns {Promise<{server: import('node:http').Server, port: number, baseUrl: string, hits: Map<string, number>, resetHits: () => void, close: () => Promise<void>}>}
 */
export async function startMockUpstreams({ port = 0, host = '127.0.0.1', slowDelayMs = 500 } = {}) {
  const hits = new Map();
  const activeTimers = new Set();

  const bump = (id) => {
    hits.set(id, (hits.get(id) ?? 0) + 1);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: { message: err.message } });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && pathname.startsWith('/_hits/')) {
      const id = decodeURIComponent(pathname.slice('/_hits/'.length));
      return sendJson(res, 200, { id, hits: hits.get(id) ?? 0 });
    }

    if (method === 'POST' && pathname === '/_reset') {
      hits.clear();
      return sendJson(res, 200, { ok: true });
    }

    const segments = pathname.split('/').filter(Boolean);
    if (segments.length < 2) {
      return sendJson(res, 404, { error: { message: `Unknown mock route: ${pathname}` } });
    }

    const prefix = segments[0];
    const rest = `/${segments.slice(1).join('/')}`;
    bump(prefix);

    if (rest === '/chat/completions' && method === 'POST'
      && ['sse-slow', 'sse-truncated', 'sse-malformed', 'sse-ratelimited'].includes(prefix)) {
      await drain(req);
      if (prefix === 'sse-ratelimited') return sendJson(res, 429, { error: { message: 'rate limited' } });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta, finish_reason = null) => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
      };
      if (prefix === 'sse-slow') {
        for (const content of ['one', 'two', 'three']) {
          if (!await sleepCancellable(40, req, res, activeTimers)) return;
          send({ content });
        }
      } else {
        send({ content: 'one' });
        if (prefix === 'sse-truncated') return res.end();
        res.write('data: {not-json\n\n');
      }
      send({}, 'stop');
      return res.end('data: [DONE]\n\n');
    }

    if (prefix === 'ratelimited') {
      await drain(req);
      return sendJson(res, 429, { error: { message: 'free tier exhausted' } });
    }

    if (prefix === 'broken') {
      await drain(req);
      return sendJson(res, 500, { error: { message: 'internal upstream failure' } });
    }

    if (prefix === 'authfail') {
      await drain(req);
      return sendJson(res, 401, { error: { message: 'invalid api key' } });
    }

    if (prefix === 'badrequest') {
      await drain(req);
      return sendJson(res, 400, { error: { message: 'invalid parameters' } });
    }

    if (prefix === 'slow') {
      const body = method === 'POST' ? await readJson(req) : null;
      const completed = await sleepCancellable(slowDelayMs, req, res, activeTimers);
      if (!completed || res.destroyed) return;
      if (rest === '/models' && method === 'GET') {
        return sendModels(res, prefix);
      }
      if (rest === '/chat/completions' && method === 'POST') {
        return sendCompletion(res, prefix, body);
      }
      return sendJson(res, 404, { error: { message: `Unknown route ${pathname}` } });
    }

    if (prefix === 'ok' || prefix === 'ok2') {
      if (rest === '/models' && method === 'GET') {
        return sendModels(res, prefix);
      }
      if (rest === '/chat/completions' && method === 'POST') {
        const body = await readJson(req);
        if (body?.stream === true) {
          return sendStreamCompletion(res, prefix, body);
        }
        return sendCompletion(res, prefix, body);
      }
    }

    await drain(req);
    return sendJson(res, 404, { error: { message: `Unknown mock endpoint: ${method} ${pathname}` } });
  }

  server.listen(port, host);
  await once(server, 'listening');
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const baseUrl = `http://${host}:${actualPort}`;

  const close = () => new Promise((resolve, reject) => {
    for (const t of activeTimers) clearTimeout(t);
    activeTimers.clear();
    if (typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
    }
    server.close((err) => (err ? reject(err) : resolve()));
  });

  return {
    server,
    port: actualPort,
    baseUrl,
    hits,
    resetHits: () => hits.clear(),
    close,
  };
}

function sendModels(res, prefix) {
  sendJson(res, 200, {
    object: 'list',
    data: [
      { id: `${prefix}-model`, object: 'model', created: 1700000000, owned_by: prefix },
    ],
  });
}

function sendCompletion(res, prefix, body) {
  const echo = lastUserText(body);
  sendJson(res, 200, {
    id: `chatcmpl-${prefix}-1`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: body?.model ?? `${prefix}-model`,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: echo },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 },
  });
}

function sendStreamCompletion(res, prefix, body) {
  const echo = lastUserText(body);
  const model = body?.model ?? `${prefix}-model`;
  const id = `chatcmpl-${prefix}-stream`;

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });

  const parts = echo.length > 1 ? [echo.slice(0, Math.ceil(echo.length / 2)), echo.slice(Math.ceil(echo.length / 2))] : [echo];
  for (const part of parts) {
    const chunk = {
      id,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: part }, finish_reason: null }],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  const doneChunk = {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  };
  res.write(`data: ${JSON.stringify(doneChunk)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function lastUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === 'user') {
      if (typeof m.content === 'string') return m.content;
      if (Array.isArray(m.content)) {
        return m.content.filter((p) => p?.type === 'text').map((p) => p.text).join('');
      }
    }
  }
  return 'ok';
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function drain(req) {
  for await (const _chunk of req) {
    // Discard body so keep-alive connections remain clean
  }
}

function sleepCancellable(ms, req, res, activeTimers) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeTimers.delete(timer);
      req.off('aborted', onAbort);
      res.off('close', onAbort);
      resolve(ok);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), ms);
    activeTimers.add(timer);
    req.once('aborted', onAbort);
    res.once('close', onAbort);
  });
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded || res.destroyed) return;
  const text = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.MOCK_PORT ?? 8799);
  startMockUpstreams({ port }).then(({ baseUrl }) => {
    process.stdout.write(`Mock upstreams listening on ${baseUrl}\n`);
  });
}
