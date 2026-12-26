/* global BigInt */
import { QubicHelper } from '@qubic-lib/qubic-ts-library/dist/qubicHelper';

const SC_INDEX = 2; // Quottery contract index
const QX_CONTRACT_INDEX = 1;
const QX_FUNC_FEES = 1;
const QSWAP_CONTRACT_INDEX = 13;
const QSWAP_GET_ASSET_INPUT_TYPE = 2;

// View function numbers (REGISTER_USER_FUNCTION)
const FUNC_BASIC_INFO = 1;
const FUNC_GET_EVENT_INFO = 2;
const FUNC_GET_ORDERS = 3;
const FUNC_GET_ACTIVE = 4;
const FUNC_GET_EVENT_BATCH = 5;
const FUNC_GET_POSITION = 6;
const FUNC_GET_APPROVED = 7;
const FUNC_GET_TOP_PROPOSALS = 8;
export const QTRYGOV_ASSET_NAME = 'QTRYGOV';
export const QTRYGOV_ISSUER = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACNKL';
const QTRYGOV_MANAGE_SC_INDEX = 2;
export const GARTH_ASSET_NAME = 'GARTH';
export const GARTH_ISSUER = 'PHOENIXCLQOBHDZCHJOCKCPZVTKALQBMXYOEDBUHSDCJRMTUCUBPLSUFNBIE';
export const QUOTTERY_CONTRACT_INDEX = 2;
const QUBIC_LATEST_STATS_URL = 'https://rpc.qubic.org/v1/latest-stats';
const QUBIC_STATIC_SMART_CONTRACTS_URL = 'https://static.qubic.org/v1/general/data/smart_contracts.json';
export const PUBLIC_TICK_TOLERANCE = 15;
const PUBLIC_TICK_TIMEOUT_MS = 3000;
const PUBLIC_TICK_URLS = [
    { url: 'https://rpc.qubic.org/live/v1/tick-info', parse: (d) => d?.tickInfo?.tick || d?.tick || d },
    { url: 'https://rpc.qubic.org/v1/tick-info', parse: (d) => d?.tickInfo?.tick || d?.tick || d },
    { url: 'https://api.qubic.li/public/currenttick', parse: (d) => d?.tick || d?.currentTick || d },
    { url: 'https://api.qubic.global/currenttick', parse: (d) => d?.tick || d?.currentTick || d },
];
const PUBLIC_BROADCAST_URLS = [
    'https://rpc.qubic.org/live/v1/broadcast-transaction',
    'https://rpc.qubic.org/v1/broadcast-transaction',
];
const PUBLIC_RPC_BASE_URLS = [
    'https://rpc.qubic.org/live/v1',
    'https://rpc.qubic.org/v1',
];
const PUBLIC_EVENT_LOG_URLS = [
    'https://rpc.qubic.org/query/v1/getEventLogs',
];
const SOURCE_CACHE_MS = 3000;
const NETWORK_TICK_CACHE_MS = 1000;
let sourceCache = { bobUrl: '', at: 0, source: 'bob', tickInfo: null };
let networkTickCache = { bobUrl: '', at: 0, value: null, promise: null };

async function fetchWithTimeout(url, options = {}, timeoutMs = PUBLIC_TICK_TIMEOUT_MS) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timeout);
    }
}

async function bobPost(bobUrl, path, payload, maxRetries = 10) {
    const url = `${bobUrl}${path}`;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
        try {
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });

            if (res.status === 202) {
                // pending — retry
                await new Promise((r) => setTimeout(r, 300));
                continue;
            }

            const text = await res.text();
            let body;
            try {
                body = JSON.parse(text);
            } catch {
                // Non-JSON response — treat as pending if status is OK, otherwise error
                if (res.ok) {
                    await new Promise((r) => setTimeout(r, 300));
                    continue;
                }
                return { error: `Non-JSON response (${res.status}): ${text.slice(0, 200)}` };
            }

            if (body.error === 'pending') {
                await new Promise((r) => setTimeout(r, 200));
                continue;
            }

            if (body.pending === true) {
                await new Promise((r) => setTimeout(r, 200));
                continue;
            }

            if (res.ok && !body.error) {
                return body;
            }

            return body;
        } catch (e) {
            if (attempt === maxRetries - 1) {
                console.warn(`[bobPost] ${path} failed after ${maxRetries} attempts:`, e.message);
                throw e;
            }
            await new Promise((r) => setTimeout(r, 500));
            continue;
        }
    }

    throw new Error('Max retries reached for pending query');
}

async function querySc(bobUrl, funcNumber, inputHex = '', contractIndex = SC_INDEX, displayOnly = false) {
    // The site proxy already selects a healthy query node or public RPC.
    // Direct/custom nodes and transaction checks keep the original path.
    const viaProxy = displayOnly && /\/api\/bob\/?$/i.test(bobUrl);
    const source = viaProxy ? 'bob' : await getPreferredDataSource(bobUrl);

    if (source === 'public') {
        try {
            return await queryScViaPublicRpc(funcNumber, inputHex, contractIndex);
        } catch (e) {
            console.warn(`[querySc] Public RPC failed for function ${funcNumber}, falling back to Bob:`, e.message);
        }
    }

    try {
        const data = await queryScViaBob(bobUrl, funcNumber, inputHex, contractIndex, viaProxy);
        if (data.length > 0) {
            return data;
        }
        throw new Error('Bob returned an empty querySmartContract response');
    } catch (e) {
        console.warn(
            `[querySc] Bob failed for function ${funcNumber}, falling back to public RPC:`,
            e.message
        );
        return queryScViaPublicRpc(funcNumber, inputHex, contractIndex);
    }
}

async function queryScViaBob(bobUrl, funcNumber, inputHex = '', contractIndex = SC_INDEX, displayOnly = false) {
    const nonce = Math.floor(Math.random() * 0xffffffff) + 1;
    const payload = {
        nonce,
        scIndex: contractIndex,
        funcNumber,
        data: inputHex,
        ...(displayOnly && { displayOnly }),
    };
    const resp = await bobPost(bobUrl, '/querySmartContract', payload, displayOnly ? 1 : 10);
    if (resp?.data) {
        return hexToBytes(resp.data);
    }
    console.warn('[querySc] Empty or error response:', resp);
    return new Uint8Array(0);
}

export async function broadcastTransaction(bobUrl, signedHex) {
    const source = await getPreferredDataSource(bobUrl);

    if (source === 'public') {
        const rpcRes = await broadcastTransactionViaPublicRpc(signedHex);
        if (!rpcRes?.error) {
            return {
                ...rpcRes,
                broadcastSource: 'public-rpc',
            };
        }
        console.warn('[broadcastTransaction] Public RPC broadcast failed, trying Bob:', rpcRes.error);
    }

    let bobError = null;
    try {
        const res = await bobPost(bobUrl, '/broadcastTransaction', { data: signedHex });

        console.debug('[broadcastTransaction] Bob response:', JSON.stringify(res));

        if (!res?.error) {
            const txHash = extractTxHash(res);

            return {
                ...res,
                txHash,
                broadcastSource: 'bob',
            };
        }

        bobError = res?.error || 'Bob broadcast failed';
    } catch (e) {
        bobError = e?.message || 'Bob broadcast failed';
        console.warn('[broadcastTransaction] Bob broadcast failed, trying public RPC:', e);
    }

    const rpcRes = await broadcastTransactionViaPublicRpc(signedHex);
    if (rpcRes?.error) {
        return {
            error: `Bob broadcast failed: ${bobError}. Public RPC failed: ${rpcRes.error}`,
            bobError,
            publicRpcError: rpcRes.error,
        };
    }

    return {
        ...rpcRes,
        bobError,
        broadcastSource: 'public-rpc',
    };
}

export async function getLatestTick(bobUrl) {
    try {
        const res = await fetch(`${bobUrl}/status`);
        const data = await res.json();

        // Pick the highest tick from all known fields.
        const candidates = [
            data?.lastSeenNetworkTick,
            data?.latestTick,
            data?.lastProcessedTick,
            data?.currentTick,
            data?.tick,
            data?.lastTick,
            data?.currentFetchingTick,
        ].map(Number).filter(n => n > 0);

        return candidates.length > 0 ? Math.max(...candidates) : 0;
    } catch {
        return 0;
    }
}

export async function getBobProcessedTick(bobUrl) {
    try {
        const res = await fetch(`${bobUrl}/status`);
        const data = await res.json();

        // For state reads we need Bob's local processed tick, not a public/network
        // tick that Bob has only observed. Otherwise SC/balance queries can read
        // before Bob has applied the transaction tick.
        const candidates = [
            data?.lastProcessedTick,
            data?.latestTick,
            data?.currentTick,
            data?.tick,
            data?.lastTick,
            data?.currentFetchingTick,
        ].map(Number).filter(n => n > 0);

        return candidates.length > 0 ? Math.max(...candidates) : 0;
    } catch {
        return 0;
    }
}

export async function getPublicTick() {
    for (const { url, parse } of PUBLIC_TICK_URLS) {
        try {
            const res = await fetchWithTimeout(url);
            if (!res.ok) continue;

            const data = await res.json();
            const tick = Number(parse(data));
            if (Number.isFinite(tick) && tick > 0) {
                return { tick, source: url };
            }
        } catch {
            // try next public source
        }
    }

    return { tick: null, source: null };
}

export async function getNetworkTick(bobUrl) {
    const now = Date.now();
    if (
        networkTickCache.bobUrl === bobUrl &&
        networkTickCache.value &&
        now - networkTickCache.at < NETWORK_TICK_CACHE_MS
    ) {
        return networkTickCache.value;
    }

    if (networkTickCache.bobUrl === bobUrl && networkTickCache.promise) {
        return networkTickCache.promise;
    }

    const promise = fetchNetworkTick(bobUrl)
        .then((value) => {
            networkTickCache = { bobUrl, at: Date.now(), value, promise: null };
            return value;
        })
        .catch((error) => {
            if (networkTickCache.promise === promise) {
                networkTickCache = { bobUrl: '', at: 0, value: null, promise: null };
            }
            throw error;
        });

    networkTickCache = { bobUrl, at: now, value: networkTickCache.value, promise };
    return promise;
}

async function fetchNetworkTick(bobUrl) {
    const [bobTick, publicInfo] = await Promise.all([
        getBobProcessedTick(bobUrl),
        getPublicTick(),
    ]);

    const publicTick = publicInfo.tick;
    const publicSource = publicInfo.source;
    const lag = bobTick && publicTick ? publicTick - bobTick : 0;
    const isBobLagging = Boolean(bobTick && publicTick && lag > PUBLIC_TICK_TOLERANCE);

    if (isBobLagging || (!bobTick && publicTick)) {
        return {
            tick: publicTick,
            source: 'public',
            bobTick,
            publicTick,
            publicSource,
            lag,
            isBobLagging,
        };
    }

    return {
        tick: bobTick || publicTick || 0,
        source: bobTick ? 'bob' : 'public',
        bobTick,
        publicTick,
        publicSource,
        lag,
        isBobLagging: false,
    };
}

async function getPreferredDataSource(bobUrl) {
    const now = Date.now();
    if (
        sourceCache.bobUrl === bobUrl &&
        sourceCache.tickInfo &&
        now - sourceCache.at < SOURCE_CACHE_MS
    ) {
        return sourceCache.source;
    }

    const tickInfo = await getNetworkTick(bobUrl);
    const source = tickInfo.source === 'public' ? 'public' : 'bob';
    sourceCache = { bobUrl, at: now, source, tickInfo };
    return source;
}

export async function getEntityBalance(bobUrl, identity) {
    if (!identity) return null;

    const source = await getPreferredDataSource(bobUrl);
    if (source === 'public') {
        try {
            return await getEntityBalanceViaPublicRpc(identity);
        } catch (e) {
            console.warn('[getEntityBalance] Public RPC failed, falling back to Bob:', e.message);
        }
    }

    try {
        const res = await fetch(`${bobUrl}/balance/${identity}`);
        const data = await res.json();
        return Number(data?.balance ?? data?.amount ?? data?.Balance ?? 0);
    } catch (e) {
        console.warn('[getEntityBalance] Could not fetch QU balance:', e.message);
        return null;
    }
}

export async function getTxByHash(bobUrl, txHash, scheduledTick = null, sourceIdentity = null) {
    const source = await getPreferredDataSource(bobUrl);
    if (source === 'public') {
        try {
            return await getTxByHashViaPublicRpc(txHash, scheduledTick, sourceIdentity);
        } catch (e) {
            console.warn('[getTxByHash] Public RPC failed, falling back to Bob:', e.message);
        }
    }

    try {
        const res = await fetch(`${bobUrl}/tx/${txHash}`);
        if (!res.ok) return null;
        const data = await res.json();
        if (data?.found === false) return null;
        if (data?.error) return null;
        if (data?.ok === false) return null;
        return data;
    } catch {
        return null;
    }
}

async function fetchBobJson(url) {
    const res = await fetch(url);
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
    }
    return res.json();
}

export async function getTxExecutionLogsFromBob(bobUrl, txHash) {
    if (!bobUrl || !txHash) return null;

    const tx = await fetchBobJson(`${bobUrl}/tx/${txHash}`);
    if (!tx || tx?.found === false || tx?.error || tx?.ok === false) {
        return null;
    }

    if (tx.executed !== true) {
        return {
            tx,
            tick: tx.tick ?? tx.tickNumber,
            logs: [],
        };
    }

    const tick = tx.tick ?? tx.tickNumber;
    if (tick === null || tick === undefined) {
        throw new Error('Bob /tx response does not include tick');
    }

    let epoch = tx.epoch;
    if (epoch === null || epoch === undefined) {
        const tickData = await fetchBobJson(`${bobUrl}/tick/${tick}`);
        epoch = tickData?.tickdata?.epoch ?? tickData?.tickData?.epoch ?? tickData?.epoch;
    }

    if (epoch === null || epoch === undefined) {
        throw new Error('Could not resolve transaction epoch');
    }

    const logFrom = tx.logIdFrom ?? tx.log_id_from ?? tx.logFrom;
    const logTo = tx.logIdTo ?? tx.log_id_to ?? tx.logTo;
    if (logFrom === null || logFrom === undefined || logTo === null || logTo === undefined) {
        throw new Error('Bob /tx response does not include log id range');
    }

    const logs = await fetchBobJson(`${bobUrl}/log/${epoch}/${logFrom}/${logTo}`);

    return {
        tx,
        tick,
        epoch,
        logFrom,
        logTo,
        logs,
    };
}

export async function getTxExecutionLogsFromPublicRpc(txHash) {
    if (!txHash) return null;

    const payload = {
        filters: {
            transactionHash: txHash,
        },
        pagination: {
            offset: 0,
            size: 50,
        },
    };

    for (const url of PUBLIC_EVENT_LOG_URLS) {
        try {
            const res = await fetchWithTimeout(url, {
                method: 'POST',
                headers: {
                    accept: 'application/json',
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(payload),
            }, 10000);
            const body = await res.json();

            if (!res.ok || body?.error || body?.ok === false) {
                const message = body?.error || body?.message || `HTTP ${res.status}`;
                console.warn(`[getTxExecutionLogsFromPublicRpc] ${url} failed:`, message);
                continue;
            }

            const logs = Array.isArray(body?.eventLogs) ? body.eventLogs : [];
            const firstLog = logs[0];
            const total = Number(body?.hits?.total ?? logs.length);
            if (logs.length === 0 && total <= 0) {
                return {
                    tx: null,
                    logs: [],
                    raw: body,
                    validForTick: body?.validForTick,
                };
            }

            return {
                tx: {
                    hash: txHash,
                    txHash,
                    transactionHash: txHash,
                    executed: true,
                    found: true,
                },
                tick: firstLog?.tickNumber,
                epoch: firstLog?.epoch,
                logs,
                raw: body,
                validForTick: body?.validForTick,
            };
        } catch (e) {
            console.warn(`[getTxExecutionLogsFromPublicRpc] ${url} failed:`, e?.message || e);
        }
    }

    throw new Error('All public RPC event log endpoints failed');
}

function hexToBytes(hex) {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < hex.length; i += 2) {
        bytes[i / 2] = parseInt(hex.substr(i, 2), 16);
    }
    return bytes;
}

function bytesToHex(bytes) {
    return Array.from(bytes)
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
}

function packUint64LE(val) {
    const buf = new ArrayBuffer(8);
    const view = new DataView(buf);
    view.setBigUint64(0, BigInt(val), true);
    return new Uint8Array(buf);
}

function pack4xUint64LE(a, b, c, d) {
    const buf = new ArrayBuffer(32);
    const view = new DataView(buf);
    view.setBigUint64(0, BigInt(a), true);
    view.setBigUint64(8, BigInt(b), true);
    view.setBigUint64(16, BigInt(c), true);
    view.setBigUint64(24, BigInt(d), true);
    return new Uint8Array(buf);
}

function readUint64LE(bytes, offset) {
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    return Number(view.getBigUint64(offset, true));
}

function bytesToBase64(bytes) {
    let binary = '';
    const chunkSize = 0x8000;

    for (let i = 0; i < bytes.length; i += chunkSize) {
        const chunk = bytes.subarray(i, i + chunkSize);
        binary += String.fromCharCode.apply(null, chunk);
    }

    return btoa(binary);
}

function base64ToBytes(base64) {
    const binary = atob(base64 || '');
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

function hexToBase64(hex) {
    return bytesToBase64(hexToBytes(hex));
}

function extractTxHash(res) {
    return res?.transactionHash || res?.txHash || res?.hash || res?.id
        || res?.txId || res?.transaction_hash || res?.transactionId || null;
}

async function broadcastTransactionViaPublicRpc(signedHex) {
    const encodedTransaction = hexToBase64(signedHex);

    for (const url of PUBLIC_BROADCAST_URLS) {
        try {
            const res = await fetchWithTimeout(url, {
                method: 'POST',
                headers: {
                    accept: 'application/json',
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ encodedTransaction }),
            }, 10000);

            const text = await res.text();
            let body = {};
            try {
                body = text ? JSON.parse(text) : {};
            } catch {
                body = { raw: text };
            }

            if (!res.ok || body?.error) {
                const message = body?.error || body?.message || body?.raw || `HTTP ${res.status}`;
                console.warn(`[broadcastTransactionViaPublicRpc] ${url} failed:`, message);
                continue;
            }

            return {
                ...body,
                txHash: extractTxHash(body),
                rpcUrl: url,
            };
        } catch (e) {
            console.warn(`[broadcastTransactionViaPublicRpc] ${url} failed:`, e?.message || e);
        }
    }

    return { error: 'All public RPC broadcast endpoints failed' };
}

async function queryScViaPublicRpc(funcNumber, inputHex = '', contractIndex = SC_INDEX) {
    const requestData = inputHex ? hexToBase64(inputHex) : '';
    const inputSize = Math.floor((inputHex || '').length / 2);
    const payload = {
        contractIndex,
        inputType: funcNumber,
        inputSize,
        requestData,
    };

    for (const baseUrl of PUBLIC_RPC_BASE_URLS) {
        try {
            const res = await fetchWithTimeout(`${baseUrl}/querySmartContract`, {
                method: 'POST',
                headers: {
                    accept: 'application/json',
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(payload),
            }, 10000);

            const body = await res.json();
            if (!res.ok || body?.error || !body?.responseData) {
                const message = body?.error || body?.message || `HTTP ${res.status}`;
                console.warn(`[queryScViaPublicRpc] ${baseUrl} failed:`, message);
                continue;
            }

            return base64ToBytes(body.responseData);
        } catch (e) {
            console.warn(`[queryScViaPublicRpc] ${baseUrl} failed:`, e?.message || e);
        }
    }

    throw new Error('All public RPC querySmartContract endpoints failed');
}

function assetNameToBytes(assetName) {
    const bytes = new Uint8Array(8);
    const encoded = new TextEncoder().encode(String(assetName || '').trim().toUpperCase());
    if (encoded.length > 8) throw new Error('Asset name must be at most 8 bytes');
    bytes.set(encoded);
    return bytes;
}

function packQswapAssetPayload(assetIssuerIdentity, assetName) {
    const issuerBytes = identityToPubkey(assetIssuerIdentity);
    const assetBytes = assetNameToBytes(assetName);
    const payload = new Uint8Array(40);
    payload.set(issuerBytes, 0);
    payload.set(assetBytes, 32);
    return payload;
}

export async function getQubicUsdPrice() {
    const res = await fetchWithTimeout(QUBIC_LATEST_STATS_URL, {}, 10000);
    const body = await res.json();
    if (!res.ok || body?.error) {
        throw new Error(body?.error || body?.message || `HTTP ${res.status}`);
    }
    const price = Number(body?.data?.price ?? body?.price ?? 0);
    if (!Number.isFinite(price) || price <= 0) throw new Error('QUBIC price not found');
    return price;
}

export async function getGarthQubicPrice() {
    const payload = packQswapAssetPayload(GARTH_ISSUER, GARTH_ASSET_NAME);
    const raw = await queryScViaPublicRpc(
        QSWAP_GET_ASSET_INPUT_TYPE,
        bytesToHex(payload),
        QSWAP_CONTRACT_INDEX
    );

    if (!raw || raw.length < 24) throw new Error(`QSWAP response too short: ${raw?.length || 0}`);
    const view = new DataView(raw.buffer, raw.byteOffset);
    const reservedQuAmount = view.getBigUint64(8, true);
    const reservedAssetAmount = view.getBigUint64(16, true);
    if (reservedAssetAmount === 0n) throw new Error('QSWAP reserved asset amount is zero');

    return Number(reservedQuAmount) / Number(reservedAssetAmount);
}

export async function getMarketPrices() {
    const [qubicUsd, garthQubic] = await Promise.all([
        getQubicUsdPrice(),
        getGarthQubicPrice(),
    ]);

    return {
        qubicUsd,
        garthQubic,
        garthUsd: qubicUsd * garthQubic,
        updatedAt: Date.now(),
    };
}

async function getEntityBalanceViaPublicRpc(identity) {
    for (const baseUrl of PUBLIC_RPC_BASE_URLS) {
        try {
            const res = await fetchWithTimeout(`${baseUrl}/balances/${identity}`, {}, 10000);
            const body = await res.json();
            if (!res.ok || body?.error) {
                const message = body?.error || body?.message || `HTTP ${res.status}`;
                console.warn(`[getEntityBalanceViaPublicRpc] ${baseUrl} failed:`, message);
                continue;
            }

            const balance = Number(
                body?.balance?.balance
                ?? body?.balance
                ?? body?.amount
                ?? body?.balances?.[0]?.balance
                ?? body?.balances?.[0]?.amount
                ?? 0
            );
            return Number.isFinite(balance) && balance >= 0 ? balance : 0;
        } catch (e) {
            console.warn(`[getEntityBalanceViaPublicRpc] ${baseUrl} failed:`, e?.message || e);
        }
    }

    throw new Error('All public RPC balance endpoints failed');
}

function isInvalidPublicTxIdResponse(body) {
    return Number(body?.code) === 3 && String(body?.message || '').includes('invalid id format');
}

function normalizePublicTxHash(hash) {
    return String(hash || '').trim().toLowerCase();
}

function extractPublicTxHash(tx) {
    return tx?.hash || tx?.txHash || tx?.transactionHash || tx?.transactionId || tx?.id || null;
}

function extractPublicTickTransactions(body) {
    if (Array.isArray(body)) return body;
    if (Array.isArray(body?.transactions)) return body.transactions;
    if (Array.isArray(body?.transactionsForTick)) return body.transactionsForTick;
    if (Array.isArray(body?.data)) return body.data;
    if (Array.isArray(body?.items)) return body.items;
    return [];
}

async function getTxForTickViaPublicRpc(baseUrl, txHash, scheduledTick, sourceIdentity) {
    if (!scheduledTick || !sourceIdentity) return null;

    const res = await fetchWithTimeout(`${baseUrl}/getTransactionsForTick`, {
        method: 'POST',
        headers: {
            accept: 'application/json',
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            tickNumber: Number(scheduledTick),
            filters: {
                source: sourceIdentity,
            },
        }),
    }, 10000);
    const body = await res.json();

    if (!res.ok || body?.error || body?.ok === false) {
        const message = body?.error || body?.message || `HTTP ${res.status}`;
        console.warn(`[getTxForTickViaPublicRpc] ${baseUrl} failed:`, message);
        return null;
    }

    const expectedHash = normalizePublicTxHash(txHash);
    const transactions = extractPublicTickTransactions(body);
    return transactions.find((tx) => normalizePublicTxHash(extractPublicTxHash(tx)) === expectedHash) || null;
}

async function getTxByHashViaPublicRpc(txHash, scheduledTick = null, sourceIdentity = null) {
    if (!txHash) return null;

    for (const baseUrl of PUBLIC_RPC_BASE_URLS) {
        try {
            const res = await fetchWithTimeout(`${baseUrl}/getTransactionByHash`, {
                method: 'POST',
                headers: {
                    accept: 'application/json',
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ hash: txHash }),
            }, 10000);
            const body = await res.json();

            if (isInvalidPublicTxIdResponse(body)) {
                const txFromTick = await getTxForTickViaPublicRpc(baseUrl, txHash, scheduledTick, sourceIdentity);
                if (txFromTick) return txFromTick;
                continue;
            }
            if (res.status === 404 || body?.found === false) continue;
            if (!res.ok || body?.error || body?.ok === false) {
                const message = body?.error || body?.message || `HTTP ${res.status}`;
                console.warn(`[getTxByHashViaPublicRpc] ${baseUrl} failed:`, message);
                continue;
            }

            if (body?.hash || body?.transactionId || body?.moneyFlew !== undefined) {
                return body;
            }
        } catch (e) {
            console.warn(`[getTxByHashViaPublicRpc] ${baseUrl} failed:`, e?.message || e);
        }
    }

    for (const baseUrl of PUBLIC_RPC_BASE_URLS) {
        try {
            const txFromTick = await getTxForTickViaPublicRpc(baseUrl, txHash, scheduledTick, sourceIdentity);
            if (txFromTick) return txFromTick;
        } catch (e) {
            console.warn(`[getTxForTickViaPublicRpc] ${baseUrl} failed:`, e?.message || e);
        }
    }

    return null;
}

export async function getQtryGovBalance(bobUrl, identity) {
    if (!identity) return null;

    try {
        return await getAssetBalance(
            bobUrl,
            identity,
            QTRYGOV_ISSUER,
            QTRYGOV_ASSET_NAME,
            QTRYGOV_MANAGE_SC_INDEX
        );
    } catch (e) {
        console.warn('[getQtryGovBalance] Could not fetch QTRYGOV balance:', e.message);
        return null;
    }
}

export async function getAssetBalance(bobUrl, identity, issuer, assetName, managingContractIndex = 2) {
    if (!identity || !issuer || !assetName) return null;

    const source = await getPreferredDataSource(bobUrl);
    if (source === 'public') {
        try {
            return await getAssetBalanceViaPublicRpc(identity, issuer, assetName, managingContractIndex);
        } catch (e) {
            console.warn('[getAssetBalance] Public RPC failed, falling back to Bob:', e.message);
        }
    }

    try {
        const res = await fetch(
            `${bobUrl}/asset/${identity}/${issuer}/${assetName.toUpperCase()}/${managingContractIndex}`
        );
        if (!res.ok) return null;

        const data = await res.json();
        const balance = extractManagedAssetBalance(data);

        if (!Number.isFinite(balance) || balance < 0) {
            return 0;
        }

        return balance;
    } catch (e) {
        console.warn('[getAssetBalance] Could not fetch asset balance:', e.message);
        return null;
    }
}

export async function getOwnedAssets(bobUrl, identity) {
    if (!identity) return [];

    const source = await getPreferredDataSource(bobUrl);
    if (source === 'public') {
        try {
            return await getOwnedAssetsViaPublicRpc(identity);
        } catch (e) {
            console.warn('[getOwnedAssets] Public RPC failed:', e.message);
        }
    }

    return [];
}

async function getAssetBalanceViaPublicRpc(identity, issuer, assetName, managingContractIndex = 2) {
    const params = new URLSearchParams({
        issuerIdentity: issuer,
        assetName: assetName.toUpperCase(),
        ownerIdentity: identity,
        ownershipManagingContract: String(managingContractIndex),
    });

    for (const baseUrl of PUBLIC_RPC_BASE_URLS) {
        try {
            const res = await fetchWithTimeout(`${baseUrl}/assets/ownerships?${params.toString()}`, {}, 10000);
            const body = await res.json();
            if (!res.ok || body?.error) {
                const message = body?.error || body?.message || `HTTP ${res.status}`;
                console.warn(`[getAssetBalanceViaPublicRpc] ${baseUrl} failed:`, message);
                continue;
            }

            const assets = [
                ...(Array.isArray(body?.assets) ? body.assets : []),
                ...(Array.isArray(body?.ownerships) ? body.ownerships : []),
                ...(Array.isArray(body?.assetOwnerships) ? body.assetOwnerships : []),
                ...(Array.isArray(body?.data) ? body.data : []),
            ];
            if (assets.length === 0) assets.push(body);
            const total = assets.reduce((sum, asset) => {
                const data = asset?.data || asset || {};
                const responseManagingContract = data?.managingContractIndex ?? data?.ownershipManagingContract;
                if (
                    responseManagingContract !== undefined &&
                    Number(responseManagingContract) !== Number(managingContractIndex)
                ) {
                    return sum;
                }

                return sum + Number(
                    data?.numberOfUnits
                    ?? data?.numberOfShares
                    ?? data?.shares
                    ?? data?.amount
                    ?? data?.balance
                    ?? 0
                );
            }, 0);

            return Number.isFinite(total) && total >= 0 ? total : 0;
        } catch (e) {
            console.warn(`[getAssetBalanceViaPublicRpc] ${baseUrl} failed:`, e?.message || e);
        }
    }

    throw new Error('All public RPC asset ownership endpoints failed');
}

async function getOwnedAssetsViaPublicRpc(identity) {
    for (const baseUrl of PUBLIC_RPC_BASE_URLS) {
        try {
            const res = await fetchWithTimeout(`${baseUrl}/assets/${identity}/owned`, {}, 10000);
            const body = await res.json();
            if (!res.ok || body?.error) {
                const message = body?.error || body?.message || `HTTP ${res.status}`;
                console.warn(`[getOwnedAssetsViaPublicRpc] ${baseUrl} failed:`, message);
                continue;
            }

            return Array.isArray(body?.ownedAssets) ? body.ownedAssets : [];
        } catch (e) {
            console.warn(`[getOwnedAssetsViaPublicRpc] ${baseUrl} failed:`, e?.message || e);
        }
    }

    throw new Error('All public RPC owned asset endpoints failed');
}

function toFiniteNonNegativeNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
}

function extractManagedAssetBalance(data) {
    const managementBalance = toFiniteNonNegativeNumber(
        data?.managementBalance
        ?? data?.managedBalance
        ?? data?.managedAmount
    );

    if (managementBalance !== null) return managementBalance;

    const ownershipBalance = toFiniteNonNegativeNumber(
        data?.ownershipBalance
        ?? data?.ownedAmount
        ?? data?.ownershipAmount
    );
    const possessionBalance = toFiniteNonNegativeNumber(
        data?.possessionBalance
        ?? data?.possessedAmount
        ?? data?.possessionAmount
    );

    if (ownershipBalance !== null && possessionBalance !== null) {
        return Math.min(ownershipBalance, possessionBalance);
    }

    return ownershipBalance ?? possessionBalance ?? toFiniteNonNegativeNumber(data?.amount) ?? 0;
}

export async function getStaticSmartContracts() {
    try {
        const res = await fetch(QUBIC_STATIC_SMART_CONTRACTS_URL);
        if (!res.ok) return [];

        const data = await res.json();
        return Array.isArray(data?.smart_contracts) ? data.smart_contracts : [];
    } catch (e) {
        console.warn('[getStaticSmartContracts] Could not fetch smart contracts:', e.message);
        return [];
    }
}

export async function getQxTransferFee(bobUrl) {
    const raw = await querySc(bobUrl, QX_FUNC_FEES, '', QX_CONTRACT_INDEX);
    if (raw.length < 12) {
        throw new Error(`QX Fees response too short: ${raw.length} bytes`);
    }
    return readUint32LE(raw, 4);
}

function readBigUint64LE(bytes, offset) {
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    return view.getBigUint64(offset, true);
}

function readInt64LE(bytes, offset) {
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    return Number(view.getBigInt64(offset, true));
}

function readInt32LE(bytes, offset) {
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    return view.getInt32(offset, true);
}

function readUint32LE(bytes, offset) {
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    return view.getUint32(offset, true);
}

function readUint16LE(bytes, offset) {
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    return view.getUint16(offset, true);
}

export function identityToPubkey(identity) {
    const id = identity.toUpperCase().trim();
    if (id.length < 56) {
        throw new Error(`Identity too short: ${id.length} chars (need >= 56)`);
    }
    const chars = id.slice(0, 56);
    const u64s = [];

    for (let g = 0; g < 4; g++) {
        let val = BigInt(0);
        for (let i = 13; i >= 0; i--) {
            const c = chars.charCodeAt(g * 14 + i) - 65; // 'A' = 65
            if (c < 0 || c > 25) {
                throw new Error(`Invalid identity char: ${chars[g * 14 + i]}`);
            }
            val = val * 26n + BigInt(c);
        }
        u64s.push(val);
    }

    const buf = new ArrayBuffer(32);
    const view = new DataView(buf);
    for (let i = 0; i < 4; i++) {
        view.setBigUint64(i * 8, u64s[i], true);
    }
    return new Uint8Array(buf);
}

export function pubkeyToIdentity(pubkey) {
    const view = new DataView(pubkey.buffer, pubkey.byteOffset);
    const chars = [];

    for (let g = 0; g < 4; g++) {
        let val = view.getBigUint64(g * 8, true);
        for (let i = 0; i < 14; i++) {
            chars.push(String.fromCharCode(65 + Number(val % 26n)));
            val = val / 26n;
        }
    }

    return chars.join('');
}

export async function pubkeyToFullIdentity(pubkey) {
    try {
        return await new QubicHelper().getIdentity(pubkey);
    } catch (e) {
        console.warn('[pubkeyToFullIdentity] Falling back to 56-character identity:', e?.message || e);
        return pubkeyToIdentity(pubkey);
    }
}

function decodeDatetime(val) {
    if (val === 0 || val === 0n) return '0000-00-00 00:00:00';
    const bigVal = BigInt(val);
    const yearN = Number((bigVal >> 46n) & 0xFFFFn);
    const month = Number((bigVal >> 42n) & 0xFn);
    const day = Number((bigVal >> 37n) & 0x1Fn);
    const hour = Number((bigVal >> 32n) & 0x1Fn);
    const minute = Number((bigVal >> 26n) & 0x3Fn);
    const second = Number((bigVal >> 20n) & 0x3Fn);
    return `${String(yearN).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;
}

function readDatetime(bytes, offset) {
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    const val = view.getBigUint64(offset, true);
    return decodeDatetime(val);
}

function decodeText(raw) {
    let end = raw.length;
    while (end > 0 && raw[end - 1] === 0) end--;
    return new TextDecoder('ascii').decode(raw.slice(0, end)).trim();
}

export async function getBasicInfo(bobUrl) {
    const raw = await querySc(bobUrl, FUNC_BASIC_INFO, '');
    if (raw.length < 112) {
        console.warn(`BasicInfo response too short: ${raw.length} bytes`);
        return null;
    }

    return {
        operationFee: readUint64LE(raw, 0),
        shareholderFee: readUint64LE(raw, 8),
        burnFee: readUint64LE(raw, 16),
        nIssuedEvent: readUint64LE(raw, 24),
        shareholdersRevenue: readUint64LE(raw, 32),
        operationRevenue: readUint64LE(raw, 40),
        burnedAmount: readUint64LE(raw, 48),
        feePerDay: readUint64LE(raw, 56),
        antiSpamAmount: readUint64LE(raw, 64),
        depositAmountForDispute: readUint64LE(raw, 72),
        gameOperator: await pubkeyToFullIdentity(raw.slice(80, 112)),
    };
}

export async function getEventInfo(bobUrl, eventId, displayOnly = false) {
    const inputHex = bytesToHex(packUint64LE(eventId));
    const raw = await querySc(bobUrl, FUNC_GET_EVENT_INFO, inputHex, SC_INDEX, displayOnly);
    if (raw.length < 336) {
        console.warn(`GetEventInfo response too short: ${raw.length} bytes`);
        return null;
    }

    const eid = readUint64LE(raw, 0);
    const openDate = readDatetime(raw, 8);
    const endDate = readDatetime(raw, 16);

    // QtryEventInfo layout (280 bytes):
    // [0:8] eid, [8:16] openDate, [16:24] endDate
    // [24:152] description + tag, [152:216] option0, [216:280] option1
    const descBytes = raw.slice(24, 150);       // 126 bytes (text only, excluding tag)
    const tag = readUint16LE(raw, 150);         // tag at desc[126:128] = offset 24+126
    const opt0Bytes = raw.slice(152, 216);      // 64 bytes
    const opt1Bytes = raw.slice(216, 280);      // 64 bytes

    // After QtryEventInfo (offset 280)
    const resultByGO = readInt32LE(raw, 280);
    const publishTickTime = readUint32LE(raw, 284);
    const isFinalized = resultByGO !== -1 && publishTickTime === 0xffffffff;

    // DepositInfo at offset 288
    const disputerPubkey = raw.slice(288, 320);
    const disputeAmount = readInt64LE(raw, 320);

    const computorsVote0 = readUint32LE(raw, 328);
    const computorsVote1 = readUint32LE(raw, 332);

    const isZeroPubkey = disputerPubkey.every((b) => b === 0);
    const disputerId = isZeroPubkey ? '' : pubkeyToIdentity(disputerPubkey);

    return {
        eid,
        eventId: eid,
        openDate,
        endDate,
        desc: decodeText(descBytes),
        tag,
        option0Desc: decodeText(opt0Bytes),
        option1Desc: decodeText(opt1Bytes),
        resultByGO,
        publishTickTime,
        isFinalized,
        disputerId,
        disputeAmount,
        computorsVote0,
        computorsVote1,
    };
}

export async function getActiveEvents(bobUrl, displayOnly = false) {
    const raw = await querySc(bobUrl, FUNC_GET_ACTIVE, '', SC_INDEX, displayOnly);
    if (raw.length < 8) {
        console.warn(`GetActiveEvent response too short: ${raw.length} bytes`);
        return { count: 0, activeIds: [] };
    }

    const SENTINEL = BigInt('0xFFFFFFFFFFFFFFFF');
    const maxSlots = Math.min(4096, Math.floor(raw.length / 8));
    const view = new DataView(raw.buffer, raw.byteOffset);
    const ids = [];

    for (let i = 0; i < maxSlots; i++) {
        const val = view.getBigUint64(i * 8, true);
        if (val === SENTINEL) continue; // unused slot
        ids.push(Number(val));
    }

    return { count: ids.length, activeIds: ids };
}


export async function getEventInfoBatch(bobUrl, eventIds, displayOnly = false) {
    // Pad to 64 entries
    const padded = new Array(64).fill(0);
    for (let i = 0; i < Math.min(eventIds.length, 64); i++) {
        padded[i] = eventIds[i];
    }

    const buf = new ArrayBuffer(512);
    const view = new DataView(buf);
    for (let i = 0; i < 64; i++) {
        view.setBigUint64(i * 8, BigInt(padded[i]), true);
    }
    const inputHex = bytesToHex(new Uint8Array(buf));
    const raw = await querySc(bobUrl, FUNC_GET_EVENT_BATCH, inputHex, SC_INDEX, displayOnly);

    const events = [];
    const ENTRY_SIZE = 280;

    for (let i = 0; i < Math.min(eventIds.length, 64); i++) {
        const base = i * ENTRY_SIZE;
        if (base + ENTRY_SIZE > raw.length) break;

        const eid = readUint64LE(raw, base);
        // Check if this slot has data by looking at openDate (non-zero means populated)
        const view = new DataView(raw.buffer, raw.byteOffset);
        const openDateRaw = view.getBigUint64(base + 8, true);
        if (openDateRaw === 0n && eid !== eventIds[i]) continue; // truly empty slot

        const openDate = decodeDatetime(openDateRaw);
        const endDate = readDatetime(raw, base + 16);
        // Within desc[32]: first 30 bytes = text, last 2 bytes = tag (uint16 LE)
        const descBytes = raw.slice(base + 24, base + 150);      // 126 bytes (text, excluding tag)
        const tag = readUint16LE(raw, base + 150);                // tag at desc[126:128]
        const opt0Bytes = raw.slice(base + 152, base + 216);     // 64 bytes
        const opt1Bytes = raw.slice(base + 216, base + 280);     // 64 bytes

        events.push({
            eid,
            eventId: eid,
            openDate,
            endDate,
            desc: decodeText(descBytes),
            tag,
            option0Desc: decodeText(opt0Bytes),
            option1Desc: decodeText(opt1Bytes),
        });
    }

    return events;
}

export async function getOrders(bobUrl, eventId, option, isBid, offset = 0, displayOnly = false) {
    const inputHex = bytesToHex(
        pack4xUint64LE(eventId, option, isBid ? 1 : 0, offset)
    );
    const raw = await querySc(bobUrl, FUNC_GET_ORDERS, inputHex, SC_INDEX, displayOnly);

    const orders = [];
    for (let i = 0; i < 256; i++) {
        const base = i * 48;
        if (base + 48 > raw.length) break;

        const entity = raw.slice(base, base + 32);
        if (entity.every((b) => b === 0)) break; // null entity = end

        const amount = readInt64LE(raw, base + 32);
        const price = readInt64LE(raw, base + 40);

        orders.push({
            entity: pubkeyToIdentity(entity),
            amount,
            price,
        });
    }

    return orders;
}

export async function getUserPositions(bobUrl, identity) {
    const pubkey = identityToPubkey(identity);
    const inputHex = bytesToHex(pubkey);
    const raw = await querySc(bobUrl, FUNC_GET_POSITION, inputHex);

    if (raw.length < 8) {
        return { count: 0, positions: [] };
    }

    const count = readInt64LE(raw, 0);
    const positions = [];

    for (let i = 0; i < Math.min(count, 1024); i++) {
        const base = 8 + i * 16;
        if (base + 16 > raw.length) break;

        const eo = readBigUint64LE(raw, base);
        const amount = readInt64LE(raw, base + 8);

        const option = Number((eo >> 63n) & 1n);
        const eventId = Number(eo & 0x7FFFFFFFFFFFFFFFn);

        positions.push({ eventId, option, amount });
    }

    return { count, positions };
}


export async function getApprovedAmount(bobUrl, identity) {
    const pubkey = identityToPubkey(identity);
    const inputHex = bytesToHex(pubkey);
    const raw = await querySc(bobUrl, FUNC_GET_APPROVED, inputHex);

    if (raw.length < 8) return 0;
    return readUint64LE(raw, 0);
}

export async function fetchAllActiveEvents(bobUrl, displayOnly = false, knownIds = null) {
    const { activeIds } = await getActiveEvents(bobUrl, displayOnly);
    if (knownIds && activeIds.length === knownIds.length &&
        activeIds.every((id, i) => id === knownIds[i])) return null;
    if (!activeIds || activeIds.length === 0) return [];

    const allEvents = [];

    // Bound parallel reads; preserve the contract's original order.
    const parallel = displayOnly ? 3 : 1;
    for (let i = 0; i < activeIds.length; i += 64 * parallel) {
        const batches = [];
        for (let j = i; j < Math.min(activeIds.length, i + 64 * parallel); j += 64) {
            batches.push(getEventInfoBatch(bobUrl, activeIds.slice(j, j + 64), displayOnly));
        }
        allEvents.push(...(await Promise.all(batches)).flat());
    }

    return allEvents;
}

export async function fetchFullOrderbook(bobUrl, eventId) {
    const [bids0, asks0, bids1, asks1] = await Promise.all([
        getOrders(bobUrl, eventId, 0, true, 0, true),
        getOrders(bobUrl, eventId, 0, false, 0, true),
        getOrders(bobUrl, eventId, 1, true, 0, true),
        getOrders(bobUrl, eventId, 1, false, 0, true),
    ]);

    return {
        option0: { bids: bids0, asks: asks0 },
        option1: { bids: bids1, asks: asks1 },
    };
}

export async function fetchUserBalanceAndPositions(bobUrl, identity) {
    const [approved, posResult] = await Promise.all([
        getApprovedAmount(bobUrl, identity),
        getUserPositions(bobUrl, identity),
    ]);

    return {
        balance: approved,
        positions: posResult.positions,
    };
}

export async function getUserOrdersFromBob(bobUrl, identity, tickRange = 20) {
    try {
        const currentTick = await getLatestTick(bobUrl);
        if (!currentTick) return null;

        const fromTick = Math.max(0, currentTick - tickRange);
        const toTick = currentTick;

        // Search for bid and ask logs for this user
        const logTypes = [
            { type: 100013, side: 'buy', label: 'Buy' },   // QUOTTERY_ADD_BID
            { type: 100014, side: 'sell', label: 'Sell' },  // QUOTTERY_ADD_ASK
        ];

        const orders = [];

        for (const { type: logType, side, label } of logTypes) {
            try {
                const res = await fetch(`${bobUrl}/findLog`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        fromTick,
                        toTick,
                        scIndex: SC_INDEX,
                        logType,
                        topic1: identity,
                        topic2: '',
                        topic3: '',
                    }),
                });

                if (!res.ok) continue;
                const data = await res.json();
                if (!data || data.error) continue;

                // data may be an array of log entries
                const logs = Array.isArray(data) ? data : (data.logs || data.results || []);

                for (const log of logs) {
                    const tick = log.tick || log.tickNumber || 0;
                    const eventId = log.eid ?? log.eventId ?? log.data?.eid;
                    const option = log.option ?? log.data?.option;
                    const amount = log.amount ?? log.data?.amount;
                    const price = log.price0 ?? log.price ?? log.data?.price0 ?? log.data?.price;

                    orders.push({
                        order_id: `${tick}-${logType}-${orders.length}`,
                        tick,
                        market_id: eventId,
                        event_desc: `Event #${eventId}`,
                        option,
                        side,
                        price,
                        qty: Math.abs(amount || 0),
                        isBid: side === 'buy',
                        action: label,
                        status: 'placed',
                    });
                }
            } catch (e) {
                console.warn(`[getUserOrdersFromBob] findLog failed for logType ${logType}:`, e.message);
            }
        }

        if (orders.length > 0) {
            orders.sort((a, b) => (b.tick || 0) - (a.tick || 0));
            return orders;
        }

        return null; // signal to fall back to order book scan
    } catch (e) {
        console.warn('[getUserOrdersFromBob] unavailable:', e.message);
        return null;
    }
}

async function decodeGovParams(bytes, offset = 0) {
    const opIdBytes = bytes.slice(offset + 40, offset + 72);
    const hasOperator = opIdBytes.length === 32 && !opIdBytes.every((b) => b === 0);

    return {
        shareholderFee: readUint64LE(bytes, offset),
        burnFee: readUint64LE(bytes, offset + 8),
        operationFee: readUint64LE(bytes, offset + 16),
        feePerDay: readInt64LE(bytes, offset + 24),
        depositAmountForDispute: readInt64LE(bytes, offset + 32),
        operationId: hasOperator ? await pubkeyToFullIdentity(opIdBytes) : '',
    };
}

export async function getTopProposals(bobUrl) {
    try {
        const raw = await querySc(bobUrl, FUNC_GET_TOP_PROPOSALS, '');
        if (!raw || raw.length < 80) return { proposals: [], uniqueCount: 0 };

        const ENTRY_SIZE = 80; // QtryGOV(72) + totalVotes(sint64)
        const MAX_TOP = 4;
        const proposals = [];

        for (let i = 0; i < MAX_TOP; i++) {
            const base = i * ENTRY_SIZE;
            if (base + ENTRY_SIZE > raw.length) break;

            const totalVotes = readInt64LE(raw, base + 72);
            const govParams = await decodeGovParams(raw, base);
            const isEmpty = totalVotes <= 0 && !govParams.operationId;
            if (isEmpty) continue;

            proposals.push({
                rank: proposals.length + 1,
                totalVotes,
                govParams,
            });
        }

        const uniqueCountOffset = MAX_TOP * ENTRY_SIZE;
        const uniqueCount = raw.length >= uniqueCountOffset + 4
            ? readInt32LE(raw, uniqueCountOffset)
            : proposals.length;

        return { proposals, uniqueCount };
    } catch (e) {
        console.warn('[getTopProposals] error:', e);
        return { proposals: [], uniqueCount: 0 };
    }
}
