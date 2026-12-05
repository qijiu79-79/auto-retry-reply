export function trustedProxyOrigin(reverseProxy) {
    return typeof reverseProxy === 'string' && /^https:\/\/api\.doggego\.(?:top|online)\/?$/.test(reverseProxy)
        ? reverseProxy.replace(/\/$/, '') : null;
}

// Only the explicitly configured Argon proxy is eligible for per-attempt routing.
export function routedOptions(payload, options, context) {
    const proxyBase = trustedProxyOrigin(payload?.reverse_proxy);
    if (payload?.chat_completion_source !== 'makersuite' || payload?.model !== 'gemini-4-argon'
        || !proxyBase
        || !/^[0-9a-f]{32}$/.test(context?.runId ?? '')
        || !Number.isInteger(context?.attempt) || context.attempt < 0 || context.attempt > 20) return options;
    return { ...options, body: JSON.stringify({ ...payload,
        reverse_proxy: `${proxyBase}/g4r1/${context.runId}/${context.attempt}` }) };
}
