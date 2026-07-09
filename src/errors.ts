/**
 * Structured, LLM-friendly error shape returned by every tool instead of throwing raw
 * errors. This lets the calling agent explain the problem to the user in plain language.
 */
export interface ToolError {
    error: true;
    kind: 'auth' | 'rate_limit' | 'forbidden' | 'not_found' | 'server_error' | 'invalid_request' | 'unknown';
    message: string;
    detail?: string;
}

/** Turn any caught error (Axios or otherwise) into a structured ToolError. */
export function toToolError(err: unknown): ToolError {
    const message = err instanceof Error ? err.message : String(err);

    // The @pricempire/api client throws plain Errors with messages derived from HTTP status,
    // and axios errors carry a `response.status` when not already normalized.
    const status = (err as { response?: { status?: number } })?.response?.status;

    if (status === 401 || /invalid api key/i.test(message)) {
        return {
            error: true,
            kind: 'auth',
            message:
                'Authentication failed: the Pricempire API key is missing or invalid. ' +
                'Check PRICEMPIRE_API_KEY in your .env file.',
            detail: message,
        };
    }

    if (status === 403 || /forbidden|requires.*plan|enterprise|paid/i.test(message)) {
        return {
            error: true,
            kind: 'forbidden',
            message:
                'Access denied: this endpoint may require a higher Pricempire plan ' +
                '(e.g. v4 paid tier) than your API key has access to.',
            detail: message,
        };
    }

    if (status === 429 || /rate limit/i.test(message)) {
        return {
            error: true,
            kind: 'rate_limit',
            message: 'Rate limited by Pricempire. Wait a bit and try again.',
            detail: message,
        };
    }

    if (status === 404) {
        return {
            error: true,
            kind: 'not_found',
            message: 'The requested resource was not found (e.g. unknown Steam ID or item).',
            detail: message,
        };
    }

    if (status !== undefined && status >= 500) {
        return {
            error: true,
            kind: 'server_error',
            message: 'Pricempire API returned a server error. Try again later.',
            detail: message,
        };
    }

    if (/steam id is required|source is required|invalid currency/i.test(message)) {
        return {
            error: true,
            kind: 'invalid_request',
            message,
        };
    }

    return {
        error: true,
        kind: 'unknown',
        message: 'Unexpected error while calling the Pricempire API.',
        detail: message,
    };
}
