const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const { once } = require('node:events');
const { EventEmitter } = require('node:events');
const { MarketReads, markets, displayTtl } = require('../market-reads');

test('only public reading functions and expected input sizes are cacheable', () => {
  for (const fn of [1, 6, 7, 8, 999]) assert.equal(displayTtl(fn, '00'.repeat(32)), 0);
  assert.equal(displayTtl(4, '1234'), 0);
  assert.equal(displayTtl(3, '00'.repeat(32)), 1000);
  assert.equal(displayTtl(5, '00'.repeat(512)), 30000);
});

test('failure, expiry, capacity and invalidation during refresh', async () => {
  const cache = new MarketReads(2);
  await assert.rejects(cache.get('x', 5000, () => { throw Error('offline'); }));
  assert.equal(await cache.get('x', 0, () => 1), 1);
  assert.equal(await cache.get('x', 5000, () => 2), 2);
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  const old = cache.get('y', 5000, () => delayed);
  cache.clear();
  await cache.get('y', 5000, () => 3);
  release(2);
  await old;
  assert.equal(await cache.get('y', 5000, () => 4), 3);
  for (const key of ['a','b','c']) await cache.get(key, 5000, () => key);
  assert.equal(cache.entries.size, 2);
});

test('local HTTP load: simultaneous readers share upstream work; fresh and account reads bypass cache', async t => {
  const counters = { tick: 0, status: 0, reads: 0 };
  const bob = http.createServer(async (req, res) => {
    if (req.url === '/tick-info') {
      counters.tick++;
      res.end(JSON.stringify({tickInfo: {tick: 100}}));
    } else if (req.url === '/status') {
      counters.status++;
      res.end(JSON.stringify({lastProcessedTick: 99}));
    } else {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const { funcNumber } = JSON.parse(raw);
      if (funcNumber !== 1) counters.reads++;
      const data = Buffer.alloc(funcNumber === 1 ? 112 : 32, 1).toString('hex');
      setTimeout(() => res.end(JSON.stringify({ data })), 100);
    }
  });
  bob.listen(0, '127.0.0.1');
  await once(bob, 'listening');
  t.after(() => bob.close());
  process.env.BOB_TARGET_URL = 'http://127.0.0.1:' + bob.address().port;
  process.env.DATABASE_URL = process.env.POSTGRES_URL = '';
  process.env.SOURCE_CACHE_MS = '60000';
  t.mock.method(https, 'request', (opts, callback) => http.request({
    hostname: '127.0.0.1', port: bob.address().port, path: '/tick-info',
  }, callback));
  const proxy = require('../bob-proxy');
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  const read = async (displayOnly, funcNumber = 4) => {
    const response = await fetch('http://127.0.0.1:' + proxy.address().port + '/api/bob/querySmartContract', {
      method: 'POST',
      body: JSON.stringify({scIndex: 2, funcNumber, data: funcNumber === 4 ? '' : '00'.repeat(32), displayOnly}),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('server-timing'), /api;dur=/);
    assert.deepEqual(Object.keys(await response.json()).sort(), ['data','querySource']);
    return response.headers.get('x-market-cache');
  };
  for (const users of [10, 50, 100]) {
    markets.clear();
    counters.reads = 0;
    const start = Date.now();
    const responses = await Promise.all(Array.from({ length: users }, () => read(true)));
    assert.equal(responses.filter(value => value === 'miss').length, 1);
    assert.equal(counters.reads, 1);
    t.diagnostic(`readers=${users} upstream=${counters.reads} totalMs=${Date.now()-start}`);
    assert.equal(await read(true), 'hit');
  }
  assert.equal(counters.tick, 1);
  assert.equal(counters.status, 1);
  const bypass = await Promise.all([read(false), read(false), read(true, 6), read(true, 6)]);
  assert.deepEqual(bypass, [null,null,null,null]);
  assert.equal(counters.reads, 5);
});

test('hour rollover hides expired entries even on a hit; notification refreshes the new BTC market', async t => {
  const db = require('../quottery-db/db');
  const pg = require('pg');
  let now = Date.parse('2026-12-24T18:59:59Z');
  const end = now + 1000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(db, 'getDatabaseUrl', () => 'mock');
  let queries = 0;
  t.mock.method(db, 'query', async sql => {
    assert.match(sql, /m\.token = 'BTC' AND m\.timeframe = '1H'/);
    assert.match(sql, /m\.state = 'active'/);
    queries++;
    const close = queries === 1 ? end : end + 3600000;
    return { rows: [{
      event_id: String(queries), token: 'BTC', timeframe: '1H', currency_2: 'USDT',
      period_start: new Date(close - 3600000), end_at: new Date(close),
      opening_numerator: '50000', opening_denominator: '1',
    }] };
  });
  const listener = new EventEmitter();
  listener.connect = async () => {};
  listener.query = async sql => assert.equal(sql, 'LISTEN quottery_market_changed');
  t.mock.method(pg, 'Client', function () { return listener; });
  require('../market-reads').listenForMarketUpdates('mock');
  await new Promise(resolve => setImmediate(resolve));
  delete require.cache[require.resolve('../quottery-db/api')];
  const { handleQuotteryDbApi } = require('../quottery-db/api');
  const read = async () => {
    let response;
    await handleQuotteryDbApi({method:'GET'}, {setHeader() {}},
      new URL('http://localhost/api/quottery/events?series=btc-1h'),
      (_, code, data) => { assert.equal(code, 200); response = data.events; });
    return response;
  };
  assert.equal((await read())[0].event_id, '1');
  now = end;
  assert.deepEqual(await read(), []);
  assert.equal(queries, 1);
  listener.emit('notification', {channel:'quottery_market_changed'});
  const [next] = await read();
  assert.equal(next.event_id, '2');
  assert.equal(next.priceToBeat.numerator, '50000');
  assert.equal(queries, 2);
});
