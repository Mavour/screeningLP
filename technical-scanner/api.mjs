import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { loadEnvFile } from 'node:process';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { settings } from './store.mjs';

if (process.env.SCANNER_ENV_FILE) loadEnvFile(process.env.SCANNER_ENV_FILE);
const digest = value => createHash('sha256').update(value).digest();

export function scannerApi(config, token) {
  if (!token || token.length < 32 || /\s/.test(token)) throw new Error('Set SCANNER_API_TOKEN to at least 32 non-whitespace characters');
  const required = digest('Bearer ' + token);
  const prefix = '/internal/technical-scanner/v1';
  const pending = new Map();
  let sequence = 0;
  let reader;
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff', ...headers });
    res.end(JSON.stringify(body));
  };
  function startReader() {
    const { jupiterKey, rpcWs, rpcHttp, dexKey, ...readerConfig } = config;
    const thread = new Worker(new URL('./read-api.mjs', import.meta.url), { workerData: readerConfig });
    reader = thread;
    thread.on('message', ({ id, status = 200, body }) => {
      const request = pending.get(id);
      if (request) send(request.res, status, body);
    });
    thread.on('error', () => { /* The exit handler releases in-flight requests. */ });
    thread.on('exit', () => {
      if (reader !== thread) return;
      reader = undefined;
      for (const request of pending.values()) unavailable(request.res);
    });
  }
  function unavailable(res) {
    send(res, 503, { apiVersion: 'v1', error: 'scanner_store_unavailable' }, { 'retry-after': '2' });
  }
  const server = createServer({ requestTimeout: 5000, headersTimeout: 4000 }, async (req, res) => {
    if (!timingSafeEqual(required, digest(req.headers.authorization ?? ''))) {
      return send(res, 401, { apiVersion: 'v1', error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
    }
    if (req.url.length > 4096) return send(res, 414, { apiVersion: 'v1', error: 'uri_too_long' });
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); }
    catch { return send(res, 400, { apiVersion: 'v1', error: 'invalid_url' }); }
    if (!url.pathname.startsWith(prefix + '/')) return send(res, 404, { apiVersion: 'v1', error: 'not_found' });
    const path = url.pathname.slice(prefix.length);
    const user = req.headers['x-fintrack-user'];
    if (user !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(user)) {
      return send(res, 400, { apiVersion: 'v1', error: 'invalid_user_context' });
    }
    const mutable = /^\/lp-center\/(dlmm|limit-order)\/(config|presets\/[a-z0-9-]+)$/.test(path);
    const put = (path === '/profile' || mutable) && req.method === 'PUT';
    const remove = mutable && req.method === 'DELETE';
    if (req.method !== 'GET' && !put && !remove) return send(res, 405, { apiVersion: 'v1', error: 'method_not_allowed' },
      { allow: mutable ? 'GET, PUT, DELETE' : path === '/profile' ? 'GET, PUT' : 'GET' });
    if ((put || remove) && !user) return send(res, 400, { apiVersion: 'v1', error: 'invalid_user_context' });
    let body;
    if (put) {
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
        return send(res, 415, { apiVersion: 'v1', error: 'invalid_content_type' });
      }
      const chunks = [];
      let size = 0;
      try {
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > 8192) return send(res, 413, { apiVersion: 'v1', error: 'profile_too_large' }, { connection: 'close' });
          chunks.push(chunk);
        }
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        if (!res.destroyed) send(res, 400, { apiVersion: 'v1', error: 'invalid_json' });
        return;
      }
    }
    if (pending.size >= 32) return unavailable(res);
    if (!reader) startReader();
    const id = ++sequence;
    const onDemandChart = /^\/lp-center\/(dlmm|limit-order)\/pools\/[^/]+\/chart$/.test(path);
    const timer = setTimeout(() => unavailable(res), onDemandChart ? 6500 : 1800);
    pending.set(id, { res });
    res.on('close', () => { clearTimeout(timer); pending.delete(id); });
    reader.postMessage({ id, path, search: url.search, user, body, method: req.method });
  });
  server.on('close', () => {
    const thread = reader;
    reader = undefined;
    void thread?.terminate();
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = settings();
  scannerApi(config, process.env.SCANNER_API_TOKEN).listen(config.port, '127.0.0.1',
    () => console.log(`Technical Scanner API listening on 127.0.0.1:${config.port}`));
}
