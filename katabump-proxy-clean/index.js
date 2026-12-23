/**
 * KataBump Fixed-Origin Reverse Proxy
 * Node.js 18+
 *
 * Configuration is loaded from ./env.json.
 * This is intentionally a fixed-origin proxy, not an open proxy.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const httpProxy = require('http-proxy');

const ROOT_DIR = __dirname;
const CONFIG_PATH = path.join(ROOT_DIR, 'env.json');
const DEFAULT_PORT = 20092;
const HEALTH_PATH = '/__proxy_health';
const STARTED_AT = Date.now();

function log(level, message, details) {
  const timestamp = new Date().toISOString();
  const suffix = details ? ` ${JSON.stringify(details)}` : '';
  const line = `[${timestamp}] [${level}] ${message}${suffix}`;
  if (level === 'ERROR') console.error(line);
  else console.log(line);
}

function loadConfig() {
  let raw;

  try {
    raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch (error) {
    throw new Error(`Cannot read ${CONFIG_PATH}: ${error.message}`);
  }

  let config;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    throw new Error(`env.json is not valid JSON: ${error.message}`);
  }

  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('env.json must contain a JSON object.');
  }

  if (typeof config.target_url !== 'string' || !config.target_url.trim()) {
    throw new Error('Set "target_url" in env.json to the full origin URL.');
  }

  let target;
  try {
    target = new URL(config.target_url.trim());
  } catch {
    throw new Error('"target_url" must be a valid absolute URL.');
  }

  if (!['http:', 'https:'].includes(target.protocol)) {
    throw new Error('"target_url" must use http:// or https://.');
  }
  if (target.username || target.password) {
    throw new Error('Do not put credentials in target_url.');
  }
  if (target.search || target.hash) {
    throw new Error('"target_url" must not contain a query string or fragment.');
  }

  const port = Number(process.env.PORT || config.port || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('The configured port must be an integer from 1 to 65535.');
  }

  const timeoutMs = Number(config.timeout_ms ?? 30000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000) {
    throw new Error('"timeout_ms" must be between 1000 and 300000.');
  }

  const wsEnabled = config.websocket !== false;

  return {
    target,
    port,
    timeoutMs,
    wsEnabled,
    healthPath: typeof config.health_path === 'string' && config.health_path.startsWith('/')
      ? config.health_path
      : HEALTH_PATH
  };
}

function createApplication(config, options = {}) {
  const proxy = httpProxy.createProxyServer({
    target: config.target.origin,
    changeOrigin: true,
    xfwd: true,
    ws: config.wsEnabled,
    secure: true,
    proxyTimeout: config.timeoutMs,
    timeout: config.timeoutMs,
    autoRewrite: true,
    protocolRewrite: 'https',
    cookieDomainRewrite: ''
  });

  proxy.on('proxyReq', (proxyReq, req) => {
    const incomingHost = req.headers.host || '';
    proxyReq.setHeader('x-forwarded-host', incomingHost);
    proxyReq.setHeader('x-forwarded-proto', req.socket.encrypted ? 'https' : 'http');
    proxyReq.setHeader('x-forwarded-port', String(config.port));
  });

  proxy.on('proxyRes', (proxyRes) => {
    // Rewrite same-origin absolute redirects to relative paths so the browser
    // remains on the public proxy hostname. External redirects are untouched.
    const location = proxyRes.headers.location;
    if (!location) return;

    try {
      const redirected = new URL(location, config.target);
      if (redirected.origin === config.target.origin) {
        proxyRes.headers.location =
          `${redirected.pathname}${redirected.search}${redirected.hash}`;
      }
    } catch {
      // Leave malformed or non-URL Location headers unchanged.
    }
  });

  proxy.on('error', (error, req, resOrSocket) => {
    log('ERROR', 'Upstream proxy error', {
      message: error.message,
      method: req && req.method,
      path: req && req.url
    });

    // HTTP response errors.
    if (resOrSocket && typeof resOrSocket.writeHead === 'function') {
      if (resOrSocket.headersSent) {
        resOrSocket.destroy(error);
      } else {
        resOrSocket.writeHead(502, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
          'connection': 'close'
        });
        resOrSocket.end('502 Bad Gateway: the upstream server could not be reached.');
      }
      return;
    }

    // WebSocket/socket errors.
    if (resOrSocket && typeof resOrSocket.destroy === 'function') {
      resOrSocket.destroy();
    }
  });

  const server = http.createServer((req, res) => {
    if (req.url === config.healthPath) {
      const body = JSON.stringify({
        status: 'ok',
        service: 'katabump-fixed-origin-proxy',
        uptime_seconds: Math.floor((Date.now() - STARTED_AT) / 1000),
        upstream: config.target.origin
      });

      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store'
      });
      res.end(body);
      return;
    }

    proxy.web(req, res, { target: config.target.origin });
  });

  server.on('upgrade', (req, socket, head) => {
    if (!config.wsEnabled) {
      socket.write('HTTP/1.1 501 Not Implemented\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    proxy.ws(req, socket, head, { target: config.target.origin });
  });

  server.on('clientError', (error, socket) => {
    log('WARN', 'Malformed client request', { message: error.message });
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    }
  });

  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = config.timeoutMs;

  return {
    server,
    proxy,
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve(server.address());
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(config.port, '0.0.0.0');
      });
    },
    close() {
      return new Promise((resolve) => {
        proxy.close();
        if (!server.listening) return resolve();
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
    }
  };
}

async function main() {
  let config;

  try {
    config = loadConfig();
  } catch (error) {
    log('FATAL', error.message);
    process.exitCode = 1;
    return;
  }

  const app = createApplication(config);

  try {
    const address = await app.listen();
    log('INFO', 'Reverse proxy is online', {
      address: address.address,
      port: address.port,
      upstream: config.target.origin,
      websocket: config.wsEnabled,
      timeout_ms: config.timeoutMs,
      health_check: config.healthPath
    });
  } catch (error) {
    log('FATAL', 'Could not start HTTP listener', { message: error.message });
    process.exitCode = 1;
    return;
  }

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('INFO', 'Graceful shutdown requested', { signal });

    const forceExit = setTimeout(() => {
      log('ERROR', 'Shutdown timeout reached; forcing exit.');
      process.exit(1);
    }, 10000);
    forceExit.unref();

    await app.close();
    clearTimeout(forceExit);
    log('INFO', 'Proxy stopped cleanly');
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
  main();
}

module.exports = { loadConfig, createApplication };
