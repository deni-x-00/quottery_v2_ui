// Only public, display-only data belongs here. Never infer cacheability from
// a wallet, the HTTP method, or an arbitrary client-supplied cache key.
function displayTtl(func, hex) {
  if (func === 4 && !hex.length) return 5000;
  if (func === 5 && hex.length === 1024) return 30000;
  if (func === 2 && hex.length === 16) return 1500;
  if (func === 3 && hex.length === 64) return 1000;
  return 0;
}

class MarketReads {
  constructor(limit = 128) {
    this.entries = new Map();
    this.limit = limit;
  }

  clear() {
    this.entries.clear();
  }

  get(key, ttl, load, res) {
    const previous = this.entries.get(key);
    if (previous && previous.until > Date.now()) {
      res?.setHeader('X-Market-Cache', previous.until === Infinity ? 'joined' : 'hit');
      return previous.promise;
    }
    res?.setHeader('X-Market-Cache', 'miss');
    this.entries.delete(key);
    if (this.entries.size >= this.limit) this.entries.delete(this.entries.keys().next().value);
    const entry = { until: Infinity };
    entry.promise = Promise.resolve().then(load).then(value => {
      entry.until = Date.now() + ttl;
      return value;
    }, error => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      throw error;
    });
    this.entries.set(key, entry);
    return entry.promise;
  }
}

const markets = new MarketReads();

// LISTEN requires a dedicated session. TTL remains the fallback if the
// connection drops, the DB is separate or the old automation is still running.
function listenForMarketUpdates(connectionString) {
  const { Client } = require('pg');
  const connect = async () => {
    const client = new Client({ connectionString, connectionTimeoutMillis: 5000, keepAlive: true });
    let closed = false;
    const retry = () => {
      if (closed) return;
      closed = true;
      console.warn('[markets] LISTEN unavailable; using TTL and retrying in 30s');
      client.end().catch(() => {});
      setTimeout(connect, 30000).unref();
    };
    client.on('error', retry);
    client.on('end', retry);
    client.on('notification', () => markets.clear());
    try {
      await client.connect();
      await client.query('LISTEN quottery_market_changed');
      markets.clear();
    } catch {
      retry();
    }
  };
  void connect();
}

module.exports = { markets, MarketReads, displayTtl, listenForMarketUpdates };
