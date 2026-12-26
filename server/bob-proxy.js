const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { markets, displayTtl, listenForMarketUpdates } = require('./market-reads');

const PORT = Number(process.env.PORT || 40421);
const BOB_TARGET_URL = process.env.BOB_TARGET_URL;
const BOB_PROXY_PREFIX = '/api/bob';
const EVENT_VOLUMES_PATH = '/api/event-volumes';
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 10 * 1024 * 1024);
const EVENT_VOLUME_CACHE_MS = Number(process.env.EVENT_VOLUME_CACHE_MS || 10 * 60 * 1000);
const EVENT_VOLUME_ERROR_RETRY_MS = Number(process.env.EVENT_VOLUME_ERROR_RETRY_MS || 30 * 1000);
const EVENT_VOLUME_REFRESH_CONCURRENCY = Number(process.env.EVENT_VOLUME_REFRESH_CONCURRENCY || 1);
const PUBLIC_RPC_REQUESTS_PER_MINUTE = Number(process.env.PUBLIC_RPC_REQUESTS_PER_MINUTE || 30);
const PUBLIC_EVENT_VOLUME_REFRESH_LIMIT = Number(process.env.PUBLIC_EVENT_VOLUME_REFRESH_LIMIT || 6);
const SOURCE_CACHE_MS = Number(process.env.SOURCE_CACHE_MS || 3000);
const STATUS_CACHE_MS = Number(process.env.STATUS_CACHE_MS || 3000);
const BOB_STATUS_TIMEOUT_MS = Number(process.env.BOB_STATUS_TIMEOUT_MS || 2500);
const BOB_QUERY_SMART_CONTRACT_TIMEOUT_MS = Number(
  process.env.BOB_QUERY_SMART_CONTRACT_TIMEOUT_MS
  || process.env.BOB_QUERY_TIMEOUT_MS
  || 7000
);
const BOB_QUERY_HEALTH_CACHE_MS = Number(process.env.BOB_QUERY_HEALTH_CACHE_MS || 30000);
const PUBLIC_TICK_TOLERANCE = Number(process.env.PUBLIC_TICK_TOLERANCE || 15);
const SC_INDEX = 2;
const FUNC_GET_ORDERS = 3;
const WHOLE_SHARE_PRICE = 100000;
const PUBLIC_RPC_BASE_URL = 'https://rpc.qubic.org/live/v1';
const PUBLIC_TICK_URLS = [
  { url: 'https://rpc.qubic.org/live/v1/tick-info', parse: (data) => data?.tickInfo?.tick || data?.tick || data },
  { url: 'https://rpc.qubic.org/v1/tick-info', parse: (data) => data?.tickInfo?.tick || data?.tick || data },
  { url: 'https://api.qubic.li/public/currenttick', parse: (data) => data?.tick || data?.currentTick || data },
  { url: 'https://api.qubic.global/currenttick', parse: (data) => data?.tick || data?.currentTick || data },
];
const STATUS_RESPONSE_KEYS = [
  'currentProcessingEpoch',
  'currentFetchingTick',
  'currentFetchingLogTick',
  'currentVerifyLoggingTick',
  'currentIndexingTick',
  'initialTick',
];
const BUILD_DIR = path.join(__dirname, '..', 'build');
const INDEX_HTML = path.join(BUILD_DIR, 'index.html');
let handleQuotteryDbApi = null;
try {
  ({ handleQuotteryDbApi } = require('./quottery-db/api'));
} catch (error) {
  console.warn('[bob-proxy] Quottery DB API unavailable:', error.message);
}

const bobTargetUrls = String(BOB_TARGET_URL || '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);

if (bobTargetUrls.length === 0) {
  console.error('BOB_TARGET_URL is required. Example: BOB_TARGET_URL=http://bob-node-host or http://bob1,http://bob2');
  process.exit(1);
}

const bobTargets = bobTargetUrls.map((targetUrl, index) => {
  const url = new URL(targetUrl);
  return {
    index,
    url,
    label: url.toString().replace(/\/$/, ''),
    transport: url.protocol === 'https:' ? https : http,
  };
});

let sourceCache = { at: 0, source: 'bob', bobTargetIndex: 0, tickInfo: null };
let sourcePending = null;
let lastQueryAt = 0;
let statusCache = { at: 0, body: null, pending: null };
let queryHealthCache = {
  at: 0,
  healthyTargetIndexes: [],
  pending: null,
};
let publicRpcQueue = Promise.resolve();
let nextPublicRpcAt = 0;
const volumeCache = {
  lastUpdatedAt: 0,
  volumes: {},
  probabilities: {},
  updatedAtByEventId: {},
  failedAtByEventId: {},
  pendingByEventId: {},
};

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', process.env.CORS_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
}

function sendJson(res, statusCode, body) {
  if (res.startedAt) {
    const ms = Date.now() - res.startedAt;
    res.appendHeader('Server-Timing', `api;dur=${ms}`);
    if (ms >= 500 || process.env.QUOTTERY_PERF_LOG === '1') {
      console.log(`[perf] ${res.perfRoute} status=${statusCode} ms=${ms} cache=${res.getHeader('X-Market-Cache') || '-'} timing=${res.getHeader('Server-Timing')}`);
    }
  }
  setCorsHeaders(res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function getContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.txt': 'text/plain; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
  };

  return types[ext] || 'application/octet-stream';
}

function sendFile(res, filePath) {
  fs.createReadStream(filePath)
    .on('error', () => sendJson(res, 500, { error: 'Failed to read file' }))
    .pipe(res);
}

function serveStatic(req, res, requestUrl) {
  if (!fs.existsSync(INDEX_HTML)) {
    sendJson(res, 404, {
      error: 'Frontend build not found',
      details: 'Run yarn build before using this server for production.',
    });
    return;
  }

  const decodedPath = decodeURIComponent(requestUrl.pathname);
  const requestedPath = decodedPath === '/' ? '/index.html' : decodedPath;
  const filePath = path.normalize(path.join(BUILD_DIR, requestedPath));
  const relativePath = path.relative(BUILD_DIR, filePath);
  const isInsideBuild = relativePath && !relativePath.startsWith('..') && !path.isAbsolute(relativePath);

  if (isInsideBuild && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    res.writeHead(200, { 'Content-Type': getContentType(filePath) });
    sendFile(res, filePath);
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  sendFile(res, INDEX_HTML);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function pack4xUint64LE(a, b, c, d) {
  const buf = Buffer.alloc(32);
  buf.writeBigUInt64LE(BigInt(a), 0);
  buf.writeBigUInt64LE(BigInt(b), 8);
  buf.writeBigUInt64LE(BigInt(c), 16);
  buf.writeBigUInt64LE(BigInt(d), 24);
  return buf.toString('hex');
}

function readInt64LE(buffer, offset) {
  return Number(buffer.readBigInt64LE(offset));
}

function normalizeEventIds(idsParam) {
  return String(idsParam || '')
    .split(',')
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isInteger(value) && value >= 0)
    .filter((value, index, array) => array.indexOf(value) === index)
    .sort((a, b) => a - b);
}

function hasCachedEventVolume(eventId) {
  return (volumeCache.updatedAtByEventId[eventId] || 0) > 0;
}

function getBobTargetOrder(preferredIndex = null) {
  if (preferredIndex === null || preferredIndex === undefined) return bobTargets;

  const preferred = bobTargets.find((target) => target.index === preferredIndex);
  if (!preferred) return bobTargets;

  return [
    preferred,
    ...bobTargets.filter((target) => target.index !== preferredIndex),
  ];
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withPublicRpcLimit(task) {
  const minIntervalMs = Math.ceil(60000 / Math.max(1, PUBLIC_RPC_REQUESTS_PER_MINUTE));
  const run = publicRpcQueue.then(async () => {
    const waitMs = Math.max(0, nextPublicRpcAt - Date.now());
    if (waitMs > 0) {
      await delay(waitMs);
    }

    nextPublicRpcAt = Date.now() + minIntervalMs;
    return task();
  });

  publicRpcQueue = run.catch(() => {});
  return run;
}

function getJsonFromUrl(urlString, timeoutMs = Number(process.env.PUBLIC_RPC_TIMEOUT_MS || process.env.BOB_PROXY_TIMEOUT_MS || 30000)) {
  const targetUrl = new URL(urlString);
  const targetTransport = targetUrl.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const req = targetTransport.request({
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
      method: 'GET',
      path: `${targetUrl.pathname}${targetUrl.search}`,
      headers: {
        accept: 'application/json',
      },
      timeout: timeoutMs,
    }, (response) => {
      const chunks = [];

      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try {
          parsed = text ? JSON.parse(text) : {};
        } catch {
          reject(new Error(`Non-JSON response (${response.statusCode}): ${text.slice(0, 160)}`));
          return;
        }

        if (response.statusCode < 200 || response.statusCode >= 300 || parsed?.error) {
          reject(new Error(parsed?.error || parsed?.message || `HTTP ${response.statusCode}`));
          return;
        }

        resolve(parsed);
      });
    });

    req.on('timeout', () => req.destroy(new Error('GET request timeout')));
    req.on('error', reject);
    req.end();
  });
}

function postJsonToUrl(urlString, payload) {
  const targetUrl = new URL(urlString);
  const targetTransport = targetUrl.protocol === 'https:' ? https : http;
  const body = Buffer.from(JSON.stringify(payload));

  return new Promise((resolve, reject) => {
    const req = targetTransport.request({
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
      method: 'POST',
      path: `${targetUrl.pathname}${targetUrl.search}`,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'content-length': body.length,
      },
      timeout: Number(process.env.PUBLIC_RPC_TIMEOUT_MS || process.env.BOB_PROXY_TIMEOUT_MS || 30000),
    }, (response) => {
      const chunks = [];

      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try {
          parsed = text ? JSON.parse(text) : {};
        } catch {
          reject(new Error(`Non-JSON public RPC response (${response.statusCode}): ${text.slice(0, 160)}`));
          return;
        }

        if (response.statusCode < 200 || response.statusCode >= 300 || parsed?.error) {
          reject(new Error(parsed?.error || parsed?.message || `HTTP ${response.statusCode}`));
          return;
        }

        resolve(parsed);
      });
    });

    req.on('timeout', () => req.destroy(new Error('Public RPC timeout')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function bobPostJsonToTarget(target, pathname, payload, maxRetries = 10, timeoutMs = Number(process.env.BOB_PROXY_TIMEOUT_MS || 30000)) {
  const upstreamUrl = new URL(pathname, target.url);
  const body = Buffer.from(JSON.stringify(payload));

  return new Promise((resolve, reject) => {
    const attempt = (attemptIndex) => {
      const options = {
        protocol: upstreamUrl.protocol,
        hostname: upstreamUrl.hostname,
        port: upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80),
        method: 'POST',
        path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'content-length': body.length,
        },
        timeout: timeoutMs,
      };

      const upstreamReq = target.transport.request(options, (upstreamRes) => {
        const chunks = [];

        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch (error) {
            if (attemptIndex < maxRetries - 1 && upstreamRes.statusCode >= 200 && upstreamRes.statusCode < 300) {
              setTimeout(() => attempt(attemptIndex + 1), 250);
              return;
            }
            reject(new Error(`Non-JSON Bob response (${upstreamRes.statusCode}): ${text.slice(0, 160)}`));
            return;
          }

          if ((parsed?.error === 'pending' || parsed?.pending === true) && attemptIndex < maxRetries - 1) {
            setTimeout(() => attempt(attemptIndex + 1), 250);
            return;
          }

          if (upstreamRes.statusCode < 200 || upstreamRes.statusCode >= 300 || parsed?.error) {
            reject(new Error(parsed?.error || parsed?.message || `HTTP ${upstreamRes.statusCode}`));
            return;
          }

          resolve(parsed);
        });
      });

      upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('Bob upstream timeout')));
      upstreamReq.on('error', reject);
      upstreamReq.write(body);
      upstreamReq.end();
    };

    attempt(0);
  });
}

async function bobPostJson(pathname, payload, maxRetries = 10, preferredTargetIndex = null, timeoutMs = Number(process.env.BOB_PROXY_TIMEOUT_MS || 30000)) {
  const errors = [];

  for (const target of getBobTargetOrder(preferredTargetIndex)) {
    try {
      return await bobPostJsonToTarget(target, pathname, payload, maxRetries, timeoutMs);
    } catch (error) {
      errors.push(`${target.label}: ${error.message}`);
      console.warn(`[bob-proxy] Bob POST ${pathname} failed via ${target.label}:`, error.message);
    }
  }

  throw new Error(errors.length > 0 ? errors.join('; ') : 'All Bob targets failed');
}

async function querySmartContractViaPublicRpc(funcNumber, inputHex = '') {
  const inputSize = Math.floor((inputHex || '').length / 2);
  const payload = {
    contractIndex: SC_INDEX,
    inputType: funcNumber,
    inputSize,
    requestData: inputHex ? Buffer.from(inputHex, 'hex').toString('base64') : '',
  };

  return withPublicRpcLimit(async () => {
    const body = await postJsonToUrl(`${PUBLIC_RPC_BASE_URL}/querySmartContract`, payload);
    if (!body?.responseData) {
      throw new Error('Public RPC response does not include responseData');
    }
    return Buffer.from(body.responseData, 'base64');
  });
}

function extractBobProcessedTick(data) {
  const tick = Number(data?.lastProcessedTick ?? data?.currentFetchingTick ?? 0);
  return Number.isFinite(tick) && tick > 0 ? tick : 0;
}

async function getBobProcessedTick(target) {
  try {
    const data = await getJsonFromUrl(new URL('/status', target.url).toString(), BOB_STATUS_TIMEOUT_MS);
    return {
      target,
      tick: extractBobProcessedTick(data),
      error: null,
    };
  } catch (error) {
    return {
      target,
      tick: 0,
      error: error.message,
    };
  }
}

async function getBobStatus(target) {
  try {
    const data = await getJsonFromUrl(new URL('/status', target.url).toString(), BOB_STATUS_TIMEOUT_MS);
    return {
      target,
      data,
      tick: extractBobProcessedTick(data),
      error: null,
    };
  } catch (error) {
    return {
      target,
      data: null,
      tick: 0,
      error: error.message,
    };
  }
}

async function getPublicTick(timeoutMs) {
  for (const { url, parse } of PUBLIC_TICK_URLS) {
    try {
      const data = await getJsonFromUrl(url, timeoutMs);
      const tick = Number(parse(data));
      if (Number.isFinite(tick) && tick > 0) return { tick, source: url };
    } catch {
      // try next public source
    }
  }

  return { tick: 0, source: null };
}

async function handlePublicTick(req, res) {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }

  const tickInfo = await getPublicTick();
  if (!tickInfo.tick) {
    sendJson(res, 502, { error: 'Failed to load public tick-info' });
    return;
  }

  sendJson(res, 200, { tick: tickInfo.tick, source: 'public-rpc', updatedAt: Date.now() });
}

function pickStatusResponse(data) {
  return STATUS_RESPONSE_KEYS.reduce((acc, key) => {
    if (data && data[key] !== undefined) {
      acc[key] = data[key];
    }
    return acc;
  }, {});
}

async function getPreferredDataSource(display = false) {
  const now = Date.now();
  if (sourceCache.tickInfo && now - sourceCache.at < SOURCE_CACHE_MS) {
    return sourceCache;
  }
  if (!sourcePending) {
    sourcePending = refreshDataSource().finally(() => { sourcePending = null; });
  }
  if (display && sourceCache.tickInfo && now - sourceCache.at < SOURCE_CACHE_MS + 3000) {
    sourcePending.catch(() => {});
    return sourceCache;
  }
  return sourcePending;
}

async function refreshDataSource() {
  const [bobStatuses, publicTickInfo] = await Promise.all([
    Promise.all(bobTargets.map((target) => getBobProcessedTick(target))),
    getPublicTick(BOB_STATUS_TIMEOUT_MS),
  ]);
  const publicTick = publicTickInfo.tick || 0;
  const eligibleBobStatuses = bobStatuses
    .map((status) => ({
      ...status,
      lag: status.tick && publicTick ? publicTick - status.tick : 0,
    }))
    .filter((status) => status.tick > 0)
    .filter((status) => !publicTick || status.lag <= PUBLIC_TICK_TOLERANCE)
    .sort((a, b) => b.tick - a.tick);

  const bestBob = eligibleBobStatuses[0] || null;
  const bestObservedBob = [...bobStatuses].sort((a, b) => b.tick - a.tick)[0] || null;

  sourceCache = {
    at: Date.now(),
    source: bestBob ? 'bob' : 'public',
    bobTargetIndex: bestBob?.target.index ?? bestObservedBob?.target.index ?? 0,
    tickInfo: {
      bobTick: bestBob?.tick || bestObservedBob?.tick || 0,
      bobTarget: bestBob?.target.label || bestObservedBob?.target.label || null,
      bobStatuses: bobStatuses.map((status) => ({
        target: status.target.label,
        tick: status.tick,
        error: status.error,
      })),
      publicTick,
      publicSource: publicTickInfo.source,
      lag: bestBob?.lag ?? (
        bestObservedBob?.tick && publicTick ? publicTick - bestObservedBob.tick : 0
      ),
    },
  };
  return sourceCache;
}

function queryEligibleTargets(sourceInfo) {
  const publicTick = Number(sourceInfo.tickInfo?.publicTick || 0);
  const statusByTarget = new Map(
    (sourceInfo.tickInfo?.bobStatuses || []).map((status) => [status.target, status])
  );
  const preferredIndex = queryHealthCache.healthyTargetIndexes[0]
    ?? sourceInfo.bobTargetIndex;

  return getBobTargetOrder(preferredIndex).filter((target) => {
    const status = statusByTarget.get(target.label);
    const tick = Number(status?.tick || 0);
    return tick > 0 && (!publicTick || publicTick - tick <= PUBLIC_TICK_TOLERANCE);
  });
}

function parseBobQueryData(response) {
  const hex = typeof response?.data === 'string' ? response.data : '';
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    throw new Error('querySmartContract returned no valid data');
  }
  return Buffer.from(hex, 'hex');
}

async function probeQueryTarget(target) {
  const response = await bobPostJsonToTarget(
    target,
    '/querySmartContract',
    {
      nonce: Math.floor(Math.random() * 0xffffffff) + 1,
      scIndex: SC_INDEX,
      funcNumber: 1,
      data: '',
    },
    3,
    BOB_QUERY_SMART_CONTRACT_TIMEOUT_MS
  );
  const data = parseBobQueryData(response);
  if (data.length < 112) {
    throw new Error(`BasicInfo response is ${data.length} bytes, expected at least 112`);
  }
  return target;
}

async function getQueryCapableTargets(sourceInfo) {
  const eligibleTargets = queryEligibleTargets(sourceInfo);
  if (eligibleTargets.length === 0) return [];

  const now = Date.now();
  const cachedIndexes = new Set(queryHealthCache.healthyTargetIndexes);
  const cachedTargets = eligibleTargets.filter((target) => cachedIndexes.has(target.index));
  if (queryHealthCache.at > 0 && now - queryHealthCache.at < BOB_QUERY_HEALTH_CACHE_MS) {
    return cachedTargets;
  }

  if (!queryHealthCache.pending) {
    const probes = eligibleTargets.map(async (target) => {
      try {
        await probeQueryTarget(target);
        return { target, error: null };
      } catch (error) {
        return { target, error };
      }
    });
    const firstHealthy = Promise.any(
      probes.map((probe) => probe.then((result) => {
        if (result.error) throw result.error;
        return result.target;
      }))
    ).catch(() => null);
    const complete = Promise.all(probes).then((results) => {
      const healthyTargets = [];
      const errors = [];
      results.forEach((result) => {
        if (!result.error) {
          healthyTargets.push(result.target);
        } else {
          errors.push(`${result.target.label}: ${result.error?.message || result.error}`);
        }
      });

      queryHealthCache = {
        at: Date.now(),
        healthyTargetIndexes: healthyTargets.map((target) => target.index),
        pending: null,
      };

      if (healthyTargets.length === 0 && errors.length > 0) {
        console.warn(
          `[bob-proxy] No Bob node passed querySmartContract healthcheck; ` +
          `public RPC will be used: ${errors.join('; ')}`
        );
      }
      return healthyTargets;
    }).catch((error) => {
      queryHealthCache = {
        at: Date.now(),
        healthyTargetIndexes: [],
        pending: null,
      };
      console.warn(`[bob-proxy] Bob querySmartContract healthcheck failed: ${error.message}`);
      return [];
    });
    queryHealthCache.pending = { firstHealthy, complete };
  }

  if (cachedTargets.length > 0) {
    return cachedTargets;
  }

  const firstHealthy = await queryHealthCache.pending.firstHealthy;
  return firstHealthy ? [firstHealthy] : [];
}

async function getTransactionForDbVerification(txHash) {
  const sourceInfo = await getPreferredDataSource();
  if (sourceInfo.source !== 'bob') {
    return { source: 'public', transaction: null };
  }

  const publicTick = Number(sourceInfo.tickInfo?.publicTick || 0);
  const statusByTarget = new Map(
    (sourceInfo.tickInfo?.bobStatuses || []).map((status) => [status.target, status])
  );
  const eligibleTargets = getBobTargetOrder(sourceInfo.bobTargetIndex).filter((target) => {
    const status = statusByTarget.get(target.label);
    const tick = Number(status?.tick || 0);
    return tick > 0 && (!publicTick || publicTick - tick <= PUBLIC_TICK_TOLERANCE);
  });
  let successfulLookup = false;
  const errors = [];

  for (const target of eligibleTargets) {
    try {
      const transaction = await getJsonFromUrl(
        new URL(`/tx/${encodeURIComponent(txHash)}`, target.url).toString(),
        Number(process.env.BOB_PROXY_TIMEOUT_MS || 30000)
      );
      successfulLookup = true;
      if (transaction && transaction.found !== false && transaction.ok !== false && !transaction.error) {
        return { source: 'bob', transaction, target: target.label };
      }
    } catch (error) {
      errors.push(`${target.label}: ${error.message}`);
    }
  }

  if (successfulLookup) {
    return { source: 'bob', transaction: null };
  }

  if (errors.length > 0) {
    console.warn(`[bob-proxy] Bob transaction lookup unavailable; using public RPC: ${errors.join('; ')}`);
  }
  return { source: 'public', transaction: null };
}

async function executeQuerySmartContract(funcNumber, inputHex = '', display = false) {
  const start = Date.now();
  const sourceInfo = await getPreferredDataSource(display);
  const selectedAt = Date.now();

  if (sourceInfo.source === 'bob') {
    const queryTargets = await getQueryCapableTargets(sourceInfo);
    for (const target of queryTargets) {
      try {
        const response = await bobPostJsonToTarget(
          target,
          '/querySmartContract',
          {
            nonce: Math.floor(Math.random() * 0xffffffff) + 1,
            scIndex: SC_INDEX,
            funcNumber,
            data: inputHex,
          },
          10,
          BOB_QUERY_SMART_CONTRACT_TIMEOUT_MS
        );
        const data = parseBobQueryData(response);
        queryHealthCache.healthyTargetIndexes = [
          target.index,
          ...queryHealthCache.healthyTargetIndexes.filter((index) => index !== target.index),
        ];
        return { data, source: 'bob', selectMs: selectedAt - start, queryMs: Date.now() - selectedAt };
      } catch (error) {
        queryHealthCache.healthyTargetIndexes =
          queryHealthCache.healthyTargetIndexes.filter((index) => index !== target.index);
        console.warn(
          `[bob-proxy] Bob querySmartContract function ${funcNumber} failed via ` +
          `${target.label}: ${error.message}`
        );
      }
    }
  }

  console.warn(
    `[bob-proxy] Using public RPC for querySmartContract function ${funcNumber}`
  );
  return {
    data: await querySmartContractViaPublicRpc(funcNumber, inputHex),
    source: 'public-rpc',
    selectMs: selectedAt - start, queryMs: Date.now() - selectedAt,
  };
}

async function querySmartContract(funcNumber, inputHex = '') {
  const result = await executeQuerySmartContract(funcNumber, inputHex);
  return result.data;
}

async function fetchOrders(eventId, option, isBid) {
  const raw = await querySmartContract(
    FUNC_GET_ORDERS,
    pack4xUint64LE(eventId, option, isBid ? 1 : 0, 0)
  );
  const orders = [];

  for (let i = 0; i < 256; i += 1) {
    const base = i * 48;
    if (base + 48 > raw.length) break;

    const entity = raw.subarray(base, base + 32);
    if (entity.every((byte) => byte === 0)) break;

    const amount = readInt64LE(raw, base + 32);
    const price = readInt64LE(raw, base + 40);
    if (Number.isFinite(amount) && Number.isFinite(price) && amount > 0 && price > 0) {
      orders.push({ amount, price });
    }
  }

  return orders;
}

async function fetchEventOpenVolume(eventId) {
  const [bids0, asks0, bids1, asks1] = await Promise.all([
    fetchOrders(eventId, 0, true),
    fetchOrders(eventId, 0, false),
    fetchOrders(eventId, 1, true),
    fetchOrders(eventId, 1, false),
  ]);
  const sides = [bids0, asks0, bids1, asks1];
  const volume = sides
    .flat()
    .reduce((sum, order) => sum + (Number(order.amount || 0) * Number(order.price || 0)), 0);

  return {
    volume,
    probability: calculateOptionProbability({
      option0: { bids: bids0, asks: asks0 },
      option1: { bids: bids1, asks: asks1 },
    }, 0),
  };
}

function normalizeOrderPrice(entry, flipPrice = false) {
  const rawPrice = Number(entry?.price ?? 0);
  const amount = Number(entry?.amount ?? 0);
  if (!Number.isFinite(rawPrice) || !Number.isFinite(amount) || amount <= 0) return null;

  const price = flipPrice ? WHOLE_SHARE_PRICE - rawPrice : rawPrice;
  if (!Number.isFinite(price) || price <= 0 || price >= WHOLE_SHARE_PRICE) return null;
  return price;
}

function getUnifiedPrices(book, option, side) {
  const optionKey = option === 0 ? 'option0' : 'option1';
  const oppositeOptionKey = option === 0 ? 'option1' : 'option0';
  const isBidSide = side === 'bids';
  const directSource = isBidSide ? book?.[optionKey]?.bids : book?.[optionKey]?.asks;
  const flippedSource = isBidSide ? book?.[oppositeOptionKey]?.asks : book?.[oppositeOptionKey]?.bids;
  const prices = [];

  if (Array.isArray(directSource)) {
    for (const entry of directSource) {
      const price = normalizeOrderPrice(entry);
      if (price !== null) prices.push(price);
    }
  }

  if (Array.isArray(flippedSource)) {
    for (const entry of flippedSource) {
      const price = normalizeOrderPrice(entry, true);
      if (price !== null) prices.push(price);
    }
  }

  return prices;
}

function calculateOptionProbability(book, option = 0) {
  const bids = getUnifiedPrices(book, option, 'bids');
  const asks = getUnifiedPrices(book, option, 'asks');
  const bestBid = bids.length > 0 ? Math.max(...bids) : null;
  const bestAsk = asks.length > 0 ? Math.min(...asks) : null;

  let price = null;
  if (bestBid !== null && bestAsk !== null) {
    price = Math.round((bestBid + bestAsk) / 2);
  } else {
    price = bestBid ?? bestAsk;
  }

  if (price === null) return null;
  return {
    option,
    price,
    percent: (price / WHOLE_SHARE_PRICE) * 100,
  };
}

async function refreshEventVolume(eventId) {
  if (!volumeCache.pendingByEventId[eventId]) {
    volumeCache.pendingByEventId[eventId] = fetchEventOpenVolume(eventId)
      .then(({ volume, probability }) => {
        volumeCache.volumes[eventId] = volume;
        volumeCache.probabilities[eventId] = probability;
        volumeCache.updatedAtByEventId[eventId] = Date.now();
        delete volumeCache.failedAtByEventId[eventId];
        volumeCache.lastUpdatedAt = Math.max(volumeCache.lastUpdatedAt, volumeCache.updatedAtByEventId[eventId]);
        return { eventId, ok: true, volume, probability };
      })
      .catch((error) => {
        console.warn(`[event-volumes] Failed to fetch volume for event ${eventId}:`, error.message);
        volumeCache.failedAtByEventId[eventId] = Date.now();
        return {
          eventId,
          ok: false,
          error: error.message,
          volume: hasCachedEventVolume(eventId) ? volumeCache.volumes[eventId] : null,
        };
      })
      .finally(() => {
        delete volumeCache.pendingByEventId[eventId];
      });
  }

  return volumeCache.pendingByEventId[eventId];
}

async function refreshEventVolumes(eventIds) {
  const queue = [...eventIds];
  const results = [];
  const workerCount = Math.max(1, Math.min(EVENT_VOLUME_REFRESH_CONCURRENCY, queue.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (queue.length > 0) {
      const eventId = queue.shift();
      results.push(await refreshEventVolume(eventId));
    }
  });

  await Promise.all(workers);
  return results;
}

function pickEventVolumes(eventIds) {
  return eventIds.reduce((acc, eventId) => {
    acc[eventId] = volumeCache.volumes[eventId] || 0;
    return acc;
  }, {});
}

function pickEventProbabilities(eventIds) {
  return eventIds.reduce((acc, eventId) => {
    acc[eventId] = volumeCache.probabilities[eventId] || null;
    return acc;
  }, {});
}

async function handleEventVolumes(req, res, requestUrl) {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }

  const eventIds = normalizeEventIds(requestUrl.searchParams.get('ids'));
  if (eventIds.length === 0) {
    sendJson(res, 200, { volumes: {}, probabilities: {}, cached: true, lastUpdatedAt: volumeCache.lastUpdatedAt });
    return;
  }

  const now = Date.now();
  const staleEventIds = eventIds.filter((eventId) => {
    const updatedAt = volumeCache.updatedAtByEventId[eventId] || 0;
    if (updatedAt > 0) return now - updatedAt >= EVENT_VOLUME_CACHE_MS;

    // Never treat failed fresh attempts as usable cache before this event has
    // had at least one successful volume fetch.
    if (!hasCachedEventVolume(eventId)) return true;

    const failedAt = volumeCache.failedAtByEventId[eventId] || 0;
    return !failedAt || now - failedAt >= EVENT_VOLUME_ERROR_RETRY_MS;
  });

  if (staleEventIds.length === 0) {
    sendJson(res, 200, {
      volumes: pickEventVolumes(eventIds),
      probabilities: pickEventProbabilities(eventIds),
      cached: true,
      lastUpdatedAt: volumeCache.lastUpdatedAt,
      ttlMs: EVENT_VOLUME_CACHE_MS,
    });
    return;
  }

  try {
    const sourceInfo = await getPreferredDataSource();
    const source = sourceInfo.source;
    const refreshEventIds = source === 'public'
      ? staleEventIds.slice(0, Math.max(1, PUBLIC_EVENT_VOLUME_REFRESH_LIMIT))
      : staleEventIds;
    const deferredEventIds = staleEventIds.slice(refreshEventIds.length);
    const results = await refreshEventVolumes(refreshEventIds);
    const failedEvents = results
      .filter((result) => result && result.ok === false)
      .map((result) => ({ eventId: result.eventId, error: result.error }));
    const failedEventIds = failedEvents.map((result) => result.eventId);
    const missingEventIds = eventIds.filter((eventId) => !hasCachedEventVolume(eventId));

    if (missingEventIds.length === eventIds.length && deferredEventIds.length === 0) {
      sendJson(res, 502, {
        error: 'Failed to refresh event volumes',
        volumes: {},
        probabilities: {},
        cached: false,
        source,
        lastUpdatedAt: volumeCache.lastUpdatedAt,
        ttlMs: EVENT_VOLUME_CACHE_MS,
        failedEvents,
        failedEventIds,
        missingEventIds,
      });
      return;
    }

    sendJson(res, 200, {
      volumes: pickEventVolumes(eventIds),
      probabilities: pickEventProbabilities(eventIds),
      cached: false,
      source,
      lastUpdatedAt: volumeCache.lastUpdatedAt,
      ttlMs: EVENT_VOLUME_CACHE_MS,
      partial: missingEventIds.length > 0 || failedEventIds.length > 0 || deferredEventIds.length > 0,
      failedEvents,
      failedEventIds,
      missingEventIds,
      deferredEventIds,
    });
  } catch (error) {
    sendJson(res, 502, { error: 'Failed to refresh event volumes', details: error.message });
  }
}

async function handleBobStatus(req, res) {
  const now = Date.now();
  if (statusCache.body && now - statusCache.at < STATUS_CACHE_MS) {
    sendJson(res, 200, statusCache.body);
    return;
  }

  if (statusCache.pending) {
    try {
      const body = await statusCache.pending;
      sendJson(res, 200, body);
    } catch (error) {
      sendJson(res, 502, { error: 'All Bob status endpoints unavailable' });
    }
    return;
  }

  statusCache.pending = resolveBobStatusResponse()
    .then((body) => {
      statusCache = { at: Date.now(), body, pending: null };
      return body;
    })
    .catch((error) => {
      statusCache = { at: 0, body: null, pending: null };
      throw error;
    });

  try {
    const body = await statusCache.pending;
    sendJson(res, 200, body);
  } catch (error) {
    sendJson(res, 502, { error: 'All Bob status endpoints unavailable' });
  }
}

async function resolveBobStatusResponse() {
  const statuses = await Promise.all(bobTargets.map((target) => getBobStatus(target)));
  const successfulStatuses = statuses
    .filter((status) => status.data)
    .sort((a, b) => b.tick - a.tick);
  const bestStatus = successfulStatuses[0];

  if (!bestStatus) {
    throw new Error('All Bob status endpoints unavailable');
  }

  return pickStatusResponse(bestStatus.data);
}

function proxyRequestToBobTarget(target, req, body, upstreamPath, search, headers, timeoutMs = Number(process.env.BOB_PROXY_TIMEOUT_MS || 30000)) {
  const upstreamUrl = new URL(`${upstreamPath}${search}`, target.url);
  const requestHeaders = { ...headers };
  if (body.length > 0) {
    requestHeaders['content-length'] = body.length;
  } else {
    delete requestHeaders['content-length'];
  }

  return new Promise((resolve, reject) => {
    const upstreamReq = target.transport.request({
      protocol: upstreamUrl.protocol,
      hostname: upstreamUrl.hostname,
      port: upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
      headers: requestHeaders,
      timeout: timeoutMs,
    }, (upstreamRes) => {
      const chunks = [];
      upstreamRes.on('data', (chunk) => chunks.push(chunk));
      upstreamRes.on('end', () => {
        resolve({
          statusCode: upstreamRes.statusCode || 502,
          headers: upstreamRes.headers,
          body: Buffer.concat(chunks),
        });
      });
    });

    upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('Bob upstream timeout')));
    upstreamReq.on('error', reject);

    if (body.length > 0) {
      upstreamReq.write(body);
    }

    upstreamReq.end();
  });
}

function shouldTryNextBob(response) {
  if ([502, 503, 504].includes(Number(response?.statusCode))) return true;

  try {
    const body = JSON.parse(Buffer.from(response?.body || '').toString('utf8') || '{}');
    const message = String(body?.error || body?.message || '').toLowerCase();
    return message.includes('no connection') || message.includes('unavailable') || message.includes('timeout');
  } catch {
    return false;
  }
}

async function proxyToBob(req, res) {
  const requestUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const upstreamPath = requestUrl.pathname.slice(BOB_PROXY_PREFIX.length) || '/';

  if (req.method === 'GET' && upstreamPath === '/status') {
    await handleBobStatus(req, res);
    return;
  }

  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 413, { error: error.message });
  }

  const headers = {
    accept: req.headers.accept || 'application/json',
  };

  if (req.headers['content-type']) {
    headers['content-type'] = req.headers['content-type'];
  }

  const errors = [];
  const preferredIndex = sourceCache.source === 'bob' ? sourceCache.bobTargetIndex : null;
  const targetOrder = getBobTargetOrder(preferredIndex);
  const lastTargetIndex = targetOrder[targetOrder.length - 1]?.index;
  const isQuerySmartContract = req.method === 'POST' && upstreamPath === '/querySmartContract';
  if (isQuerySmartContract) {
    let payload;
    try {
      payload = JSON.parse(body.toString('utf8') || '{}');
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' });
      return;
    }

    const scIndex = Number(payload?.scIndex);
    const funcNumber = Number(payload?.funcNumber);
    const inputHex = String(payload?.data || '');
    if (
      scIndex === SC_INDEX
      && Number.isSafeInteger(funcNumber)
      && funcNumber >= 0
      && inputHex.length % 2 === 0
      && /^[0-9a-f]*$/i.test(inputHex)
    ) {
      try {
        lastQueryAt = Date.now();
        res.perfRoute = 'query:' + funcNumber;
        const ttl = payload.displayOnly === true && displayTtl(funcNumber, inputHex);
        const result = ttl
          ? await markets.get(`sc:${funcNumber}:${inputHex.toLowerCase()}`, ttl,
            () => executeQuerySmartContract(funcNumber, inputHex, true), res)
          : await executeQuerySmartContract(funcNumber, inputHex);
        if (res.getHeader('X-Market-Cache') !== 'hit') {
          res.setHeader('Server-Timing', `selection;dur=${result.selectMs}, ${result.source};dur=${result.queryMs}`);
        }
        sendJson(res, 200, {
          data: result.data.toString('hex'),
          querySource: result.source,
        });
      } catch (error) {
        sendJson(res, 502, {
          error: 'All Bob and public RPC querySmartContract endpoints failed',
        });
      }
      return;
    }
  }

  const timeoutMs = isQuerySmartContract
    ? BOB_QUERY_SMART_CONTRACT_TIMEOUT_MS
    : Number(process.env.BOB_PROXY_TIMEOUT_MS || 30000);

  for (const target of targetOrder) {
    try {
      const response = await proxyRequestToBobTarget(
        target,
        req,
        body,
        upstreamPath,
        requestUrl.search,
        headers,
        timeoutMs
      );

      if (shouldTryNextBob(response) && target.index !== lastTargetIndex) {
        errors.push(`${target.label}: HTTP ${response.statusCode}`);
        continue;
      }

      setCorsHeaders(res);
      res.writeHead(response.statusCode, response.headers);
      res.end(response.body);
      return;
    } catch (error) {
      errors.push(`${target.label}: ${error.message}`);
    }
  }

  sendJson(res, 502, {
    error: 'All Bob upstreams unavailable',
  });
}

const server = http.createServer(async (req, res) => {
  const requestUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (requestUrl.pathname.startsWith('/api/')) {
    res.startedAt = Date.now();
    res.perfRoute = requestUrl.pathname.split('/').slice(1, 4).join('/');
  }

  if (req.method === 'OPTIONS') {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (requestUrl.pathname === '/api/health') {
    sendJson(res, 200, {
      ok: true,
      upstreamConfigured: true,
    });
    return;
  }

  if (requestUrl.pathname === EVENT_VOLUMES_PATH) {
    await handleEventVolumes(req, res, requestUrl);
    return;
  }

  if (requestUrl.pathname === '/api/public-tick') {
    await handlePublicTick(req, res);
    return;
  }

  if (handleQuotteryDbApi && await handleQuotteryDbApi(
    req,
    res,
    requestUrl,
    sendJson,
    {
      getTransactionByHash: getTransactionForDbVerification,
      querySmartContract,
    }
  )) {
    return;
  }

  const isBobProxyPath = requestUrl.pathname === BOB_PROXY_PREFIX
    || requestUrl.pathname.startsWith(`${BOB_PROXY_PREFIX}/`);

  if (!isBobProxyPath) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(req, res, requestUrl);
    } else {
      sendJson(res, 404, { error: 'Not found' });
    }
    return;
  }

  if (!['GET', 'POST'].includes(req.method || '')) {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }

  await proxyToBob(req, res);
});

module.exports = server;
if (require.main === module) server.listen(PORT, () => {
  const db = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (db && handleQuotteryDbApi) listenForMarketUpdates(db);
  // Keep selection warm during traffic, not overnight on an idle server.
  setInterval(async () => {
    if (Date.now() - lastQueryAt > 60000) return;
    try {
      const source = await getPreferredDataSource();
      if (source.source === 'bob') await getQueryCapableTargets(source);
    } catch {
      // Requests retain the existing on-demand selection and public fallback.
    }
  }, Math.max(1000, SOURCE_CACHE_MS)).unref();
  console.log(`Bob proxy listening on port ${PORT}`);
  console.log(`Forwarding ${BOB_PROXY_PREFIX}/* to configured Bob upstream`);
});
