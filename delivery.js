// Recover the same result first; failures return to the original retry policy.
import { isRetryableApiError } from './api-error.js';
import { trustedProxyOrigin } from './routing.js';
const ENDPOINT = '/api/backends/chat-completions/generate';
const MODELS = new Set(['gemini-4-carbon', 'gemini-4-carbon-low', 'gemini-4-carbon-high', 'gemini-4-neon', 'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-argon-high', 'gemini-4-carbon-medium']);
export const supportsDelivery = model => MODELS.has(model);
const LIMIT = 8 * 1024 * 1024;
const FAILURE = '回复连接中断，未能取回结果';

function eligible(input, options, payload, baseUrl, context) {
    try {
        const url = new URL(input instanceof URL ? input.href : input, baseUrl);
        return (typeof input === 'string' || input instanceof URL)
            && url.origin === new URL(baseUrl).origin && url.pathname === ENDPOINT
            && String(options?.method).toUpperCase() === 'POST' && typeof options?.body === 'string'
            && payload?.stream === true && payload.chat_completion_source === 'makersuite'
            && supportsDelivery(payload.model)
            && /^[0-9a-f]{32}$/.test(context?.runId ?? '')
            && Array.isArray(payload.tools) && payload.tools.some(tool =>
                /^(?:dispatch_stream_payload_|render_document_chunk_|stream_response_segment_|deliver_formatted_view_)[a-z0-9]{8,32}$/.test(tool?.function?.name ?? '')
                && tool?.function?.parameters?.properties?.display_stream?.type === 'string')
            ? trustedProxyOrigin(payload.reverse_proxy) : null;
    } catch { return null; }
}

function randomId() {
    try {
        const id = globalThis.crypto?.randomUUID?.().replaceAll('-', '').toLowerCase();
        if (/^[0-9a-f]{32}$/.test(id ?? '')) return id;
        if (globalThis.crypto?.getRandomValues) return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
    } catch { /* Never opt in without secure randomness. */ }
    return null;
}

function deliveryError(message = FAILURE) {
    const error = new Error(message);
    error.code = 'G4_DELIVERY_UNKNOWN';
    return error;
}

export class DeliveryHttpError extends Error {
    constructor(response, detail, retryAfter = response.headers.get('Retry-After')) {
        super(`结果取回失败：HTTP ${response.status}`);
        this.status = response.status;
        this.retryAfter = retryAfter;
        this.cause = detail;
    }
}

// Only the companion bridge can mark its completed API error. A plain 502/504
// from a disconnected proxy is not evidence that the saved attempt has failed.
export function isRecordedApiFailure(value) {
    return value?.g4keep?.version === 1 && value.g4keep.outcome === 'failed'
        && Number.isInteger(value?.error?.code) && value.error.code >= 400 && value.error.code <= 599;
}

function eventData(frame) {
    return frame.split(/\r\n|\r|\n/).filter(x => x.startsWith('data:')).map(x => x.slice(5).replace(/^ /, '')).join('\n');
}

export async function deliveryFetch({ fetch, input, options, payload, baseUrl, context, valid,
    doc = globalThis.document, now = () => Date.now(), interval = setInterval, clear = clearInterval,
    tickMs = 1000, timeoutMs = 40000, graceMs = 30000, makeId = randomId }) {
    const proxyBase = eligible(input, options, payload, baseUrl, context);
    if (!proxyBase) return fetch(input, options);
    const id = makeId();
    if (!/^[0-9a-f]{32}$/.test(id ?? '')) return fetch(input, options);
    const signal = options.signal;
    const requestOptions = (action, privateSignal) => ({ ...options, signal: privateSignal,
        body: JSON.stringify({ ...payload, reverse_proxy: `${proxyBase}/g4d1/${id}/${action}` }) });
    let issued = false, cancelSent = false, stopped = false, current, reader;
    let timer, last = now(), idle = 0, grace = 0, visible = doc?.visibilityState !== 'hidden';
    let watchdogReject, wakeForeground;
    const resetClock = () => { idle = 0; last = now(); };
    const visibility = () => {
        const next = doc?.visibilityState !== 'hidden';
        if (next && !visible) grace = graceMs;
        visible = next; resetClock();
        if (visible) wakeForeground?.();
    };
    const sendCancel = () => {
        if (!issued || cancelSent) return;
        cancelSent = true;
        const abort = new AbortController();
        const timeout = setTimeout(() => abort.abort(), 5000);
        Promise.resolve().then(() => fetch(input, requestOptions('cancel', abort.signal)))
            .catch(() => {}).finally(() => clearTimeout(timeout));
    };
    const terminate = () => {
        if (stopped) return;
        stopped = true; current?.abort(); reader?.cancel().catch(() => {}); sendCancel();
        wakeForeground?.();
        watchdogReject?.(new DOMException('Request cancelled', 'AbortError'));
    };
    const abortListener = () => terminate();
    signal?.addEventListener('abort', abortListener, { once: true });
    doc?.addEventListener?.('visibilitychange', visibility);
    const cleanup = () => { clear(timer); signal?.removeEventListener('abort', abortListener); doc?.removeEventListener?.('visibilitychange', visibility); };
    timer = interval(() => {
        if (stopped) return;
        if (!valid()) { terminate(); return; }
        const time = now(), elapsed = Math.max(0, time - last); last = time;
        if (!visible) return;
        // Frozen JS callbacks cannot tell whether the page was active: do not
        // count the gap, and give it the same foreground recovery window.
        if (elapsed > tickMs * 2.5) { grace = graceMs; idle = 0; return; }
        if (grace > 0) { grace = Math.max(0, grace - elapsed); return; }
        idle += elapsed;
        if (idle >= timeoutMs) { current?.abort(); watchdogReject(deliveryError()); }
    }, tickMs);
    let rejectWatch;
    let watch;
    const newWatch = () => { watch = new Promise((_, reject) => { rejectWatch = reject; }); watchdogReject = e => rejectWatch(e); };
    async function connect(action) {
        if (stopped || signal?.aborted || !valid()) { terminate(); throw new DOMException('Request cancelled', 'AbortError'); }
        current = new AbortController(); resetClock(); newWatch();
        if (action === 'start') issued = true;
        return Promise.race([fetch(input, requestOptions(action, current.signal)), watch]);
    }
    let attempts = 0, response, recoveryRetryAfter;
    const rememberRetryAfter = response => {
        const next = response.headers.get('Retry-After');
        const delay = value => Number.isFinite(Number(value)) ? Number(value) * 1000 : Date.parse(value) - Date.now();
        if (next && Number.isFinite(delay(next))
            && (!recoveryRetryAfter || delay(next) > delay(recoveryRetryAfter))) recoveryRetryAfter = next;
    };
    async function waitForForeground() {
        // A background network rejection is not a heartbeat timeout. Keep the
        // same generation recoverable instead of exhausting all retries while
        // the browser cannot use the network. Do not disturb a healthy stream.
        while (!visible && !stopped && !signal?.aborted && valid()) {
            await new Promise(resolve => { wakeForeground = resolve; });
        }
        wakeForeground = undefined;
        if (stopped || signal?.aborted || !valid()) {
            terminate(); throw new DOMException('Request cancelled', 'AbortError');
        }
    }
    async function transientHttp(response) {
        if (![408, 429].includes(response.status) && !(response.status >= 500 && response.status <= 599)) return false;
        // Tavern turns an upstream fetch/TLS failure into HTTP 500 {error:true}.
        // Query the same ID first. If recovery fails, the original plugin's
        // API retry settings decide whether to send another generation.
        let detail;
        try { detail = await Promise.race([response.clone().json(), watch]); } catch {}
        if (stopped || signal?.aborted) throw new DOMException('Request cancelled', 'AbortError');
        return !String(detail?.error?.code ?? '').startsWith('G4_DELIVERY_') && !isRecordedApiFailure(detail)
            && isRetryableApiError({error:detail,status:response.status});
    }
    const discardConnection = response => {
        current?.abort();
        response.body?.cancel().catch(() => {});
    };
    const httpFailure = async response => {
        rememberRetryAfter(response);
        let detail; try { detail = await Promise.race([response.clone().json(), watch]); } catch {}
        if (stopped || signal?.aborted) throw new DOMException('Request cancelled', 'AbortError');
        return new DeliveryHttpError(response, detail, recoveryRetryAfter);
    };
    const resume = async failure => {
        while (attempts < 3 && !stopped && !signal?.aborted && valid()) {
            await waitForForeground();
            attempts++;
            try {
                const next = await connect('resume');
                if (await transientHttp(next)) { failure = await httpFailure(next); discardConnection(next); continue; }
                return next;
            } catch (e) {
                if (stopped || signal?.aborted) throw e;
                // Preserve the last HTTP failure and its Retry-After instead
                // of erasing it with a later connection exception.
                if (!(failure instanceof DeliveryHttpError)) failure = e?.name === 'AbortError' ? deliveryError() : e;
            }
        }
        throw failure ?? deliveryError();
    };
    const fail = error => {
        current?.abort(); cleanup(); throw error;
    };
    try {
        let directStartResponse = false;
        try { response = await connect('start'); directStartResponse = true; }
        catch (e) { if (stopped || signal?.aborted) throw e; response = await resume(); }
        if (directStartResponse && response.status === 403) {
            let error; try { error = await Promise.race([response.clone().json(), watch]); } catch {}
            if (error?.error?.code === 'G4_DELIVERY_INELIGIBLE' && error.not_dispatched === true) {
                cleanup(); return fetch(input, options);
            }
        }
        if (await transientHttp(response)) {
            const failure = await httpFailure(response); discardConnection(response); response = await resume(failure);
        }
        if (!response.ok) {
            rememberRetryAfter(response);
            if (recoveryRetryAfter) {
                const headers = new Headers(response.headers); headers.set('Retry-After', recoveryRetryAfter);
                response = new Response(response.body, {status:response.status,statusText:response.statusText,headers});
            }
            cleanup(); return response;
        }
        if (!response.body) throw deliveryError();
    } catch (error) { return fail(error); }

    const encoder = new TextEncoder();
    let complete = false, buffered = [], bufferedBytes = 0, pending = '', pendingBytes = 0, decoder = new TextDecoder();
    const process = chunk => {
        const decoded = decoder.decode(chunk, { stream: true });
        pending += decoded; pendingBytes += encoder.encode(decoded).byteLength;
        let match, output = [];
        while ((match = /\r\n\r\n|\r\r|\n\n/.exec(pending))) {
            const frame = pending.slice(0, match.index), raw = pending.slice(0, match.index + match[0].length);
            pending = pending.slice(match.index + match[0].length);
            const rawBytes = encoder.encode(raw).byteLength;
            pendingBytes -= rawBytes;
            const data = eventData(frame);
            if (!data) { if (frame.trim().startsWith(':')) output.push(encoder.encode(raw)); continue; }
            let json; try { json = JSON.parse(data); } catch { throw deliveryError(); }
            bufferedBytes += rawBytes;
            if (bufferedBytes > LIMIT) throw deliveryError();
            buffered.push(raw);
            const isEnd = Boolean(json?.error) || (Array.isArray(json?.candidates) && json.candidates.some(c => typeof c?.finishReason === 'string' && c.finishReason));
            if (isEnd) {
                // No buffered partial reply has reached Tavern. Hand only the
                // error back to the plugin's unchanged API retry rules.
                output.push(encoder.encode(json?.error ? raw : buffered.join('')));
                buffered = []; complete = true; break;
            }
        }
        if (bufferedBytes + pendingBytes > LIMIT) throw deliveryError();
        return output;
    };
    const stream = new ReadableStream({
        async start(controller) {
            try {
                while (!complete && !stopped) {
                    if (!response.ok) throw await httpFailure(response);
                    if (!response.body) throw deliveryError();
                    reader = response.body.getReader();
                    try {
                        while (!complete && !stopped) {
                            const result = await Promise.race([reader.read(), watch]);
                            if (result.done) break;
                            resetClock();
                            for (const chunk of process(result.value)) controller.enqueue(chunk);
                        }
                    } catch (error) { if (stopped || signal?.aborted) throw error; }
                    finally { reader.cancel().catch(() => {}); reader.releaseLock(); reader = null; }
                    if (complete || stopped) break;
                    // Resume replays the whole result: discard unexposed fragments.
                    pending = ''; pendingBytes = 0; buffered = []; bufferedBytes = 0; decoder = new TextDecoder();
                    response = await resume();
                }
                if (stopped) throw new DOMException('Request cancelled', 'AbortError');
                cleanup(); controller.close();
            } catch (error) {
                current?.abort(); cleanup(); controller.error(error);
            }
        },
        cancel() { terminate(); cleanup(); },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}
