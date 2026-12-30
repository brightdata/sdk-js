import { API_TOKENS_URL, USER_AGENT } from './constants.js';
import type { AuthSource } from './cli-credentials.js';

export const getAuthHeaders = (apiKey: string, authSource?: AuthSource) => ({
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    'User-Agent': authSource
        ? `${USER_AGENT} (auth=${authSource})`
        : USER_AGENT,
});

/**
 * Where the client's API token came from, as shown to people. Kept separate
 * from `AuthSource`, which is User-Agent telemetry and must not change.
 */
export type TokenOrigin =
    | 'the apiKey option'
    | 'BRIGHTDATA_API_TOKEN'
    | 'BRIGHTDATA_API_KEY'
    | 'the Bright Data CLI login';

/**
 * The CLI's mask shape (first 4 + `****` + last 4, ASCII only) plus the length,
 * so an edit in the middle of a token (such as removed dashes) still shows.
 * Characters are revealed only when at least half the token stays hidden,
 * which is why the threshold is 16 rather than the CLI's 8.
 */
export const maskToken = (token: string): string =>
    token.length >= 16
        ? `${token.slice(0, 4)}****${token.slice(-4)}, ${token.length} chars`
        : '****';

// Placeholder values from our own docs and the reported incident (README
// `your_api_token`, JSDoc `your-api-token` / `your-key`, incident `your_token`,
// task `YOUR_API_TOKEN`). Compared case-insensitively, ignoring separators.
// Exact matches only: no real token can equal one of these.
const PLACEHOLDERS = new Set([
    'yourtoken',
    'yourapitoken',
    'yourapikey',
    'yourkey',
]);

export const isPlaceholderToken = (token: string): boolean =>
    PLACEHOLDERS.has(token.toLowerCase().replace(/[\s_\-[\]<>]/g, ''));

/**
 * Hints for text that looks like a known mistake. They are only ever shown
 * inside an error after Bright Data has rejected the token, so a token that
 * works never triggers them.
 */
export function tokenHints(token: string): string[] {
    const hints: string[] = [];
    if (/^brd-customer-/i.test(token)) {
        hints.push('it looks like a proxy or zone username, not an API token');
    } else if (token.includes(':')) {
        hints.push('it looks like a username:password pair, not an API token');
    }
    if (/\s/.test(token)) {
        hints.push('it contains spaces or line breaks');
    }
    if (/^[0-9a-f]{32}$/i.test(token)) {
        hints.push(
            'it is 32 hex characters with no dashes; check that no dashes were lost when copying it',
        );
    }
    return hints;
}

/**
 * "from <origin> (<masked>)", plus any hints. Computed once per client and
 * attached to its responses, so 401/403 errors can say which token was sent.
 */
export function describeToken(origin: TokenOrigin, token: string): string {
    const hints = tokenHints(token);
    const base = `from ${origin} (${maskToken(token)})`;
    return hints.length ? `${base}; ${hints.join('; ')}` : base;
}

const REASON_LIMIT = 200;

/**
 * The API's own reason, on one line and capped. Bright Data answers a bad
 * token with plain text ("Invalid credentials"); JSON bodies with a string
 * `error` or `message` field are also understood.
 */
export function apiReason(text: string): string {
    let reason = text;
    const trimmed = text.trim();
    if (trimmed.startsWith('{')) {
        try {
            const json = JSON.parse(trimmed) as Record<string, unknown>;
            const field = json?.error ?? json?.message;
            if (typeof field === 'string') reason = field;
        } catch {
            // Not JSON after all: use the raw text.
        }
    }
    const line = reason.replace(/\s+/g, ' ').trim();
    return line.length > REASON_LIMIT
        ? `${line.slice(0, REASON_LIMIT)}...`
        : line;
}

/** The single home of the 401/403 wording. `tokenNote` comes from `describeToken`. */
export function authFailureMessage(
    status: number,
    text: string,
    tokenNote?: string,
): string {
    const reason = apiReason(text);
    const http = reason ? `HTTP ${status}: ${reason}` : `HTTP ${status}`;
    if (status === 401) {
        const token = tokenNote ? `the token ${tokenNote}` : 'the API token';
        return (
            `invalid API key: Bright Data rejected ${token} (${http}). ` +
            `Check your API tokens at ${API_TOKENS_URL}`
        );
    }
    const used = tokenNote ? ` The SDK used the token ${tokenNote}.` : '';
    return `insufficient permissions: Bright Data refused this request (${http}).${used}`;
}
