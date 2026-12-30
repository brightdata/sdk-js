import { describe, expect, test } from 'vitest';
import type { Dispatcher } from 'undici';
import {
    apiReason,
    authFailureMessage,
    describeToken,
    isPlaceholderToken,
    maskToken,
    tokenHints,
} from '../src/utils/auth';
import { API_TOKENS_URL } from '../src/utils/constants';
import { assertResponse, throwInvalidStatus } from '../src/core/transport';
import {
    APIError,
    AuthenticationError,
    ValidationError,
} from '../src/utils/errors';

// A realistic-looking token (36 chars, UUID-shaped) and the plain-text bodies
// Bright Data actually returns for a bad token (observed against
// api.brightdata.com with fake tokens: 401, text/html).
const UUID_TOKEN = '1a2b3c4d-1111-4222-8333-9e8f7a6b5c4d';
const INVALID = 'Invalid credentials';
const UNSUPPORTED = 'Auth method is not supported';

describe('maskToken', () => {
    test('shows the CLI shape (first 4 + **** + last 4) and the length', () => {
        expect(maskToken(UUID_TOKEN)).toBe('1a2b****5c4d, 36 chars');
    });

    test('hides short values entirely', () => {
        expect(maskToken('your_token')).toBe('****');
        expect(maskToken('a'.repeat(15))).toBe('****');
        expect(maskToken('a'.repeat(16))).toBe('aaaa****aaaa, 16 chars');
    });

    test('is plain ASCII', () => {
        expect(maskToken(UUID_TOKEN)).toMatch(/^[\x20-\x7e]+$/);
    });
});

describe('isPlaceholderToken', () => {
    test.each([
        'your_token',
        'YOUR_TOKEN',
        'YOUR_API_TOKEN',
        'your_api_token',
        'your-api-token',
        'your-api-key',
        'your-key',
        'Your Token',
        '[your_api_token]',
        '<your_api_token>',
    ])('recognises %s', (value) => {
        expect(isPlaceholderToken(value)).toBe(true);
    });

    test.each([
        UUID_TOKEN,
        'test_token_1234567890abcdef',
        'test-key-1234567890',
        'your_token_1234567890',
    ])('leaves %s alone', (value) => {
        expect(isPlaceholderToken(value)).toBe(false);
    });
});

describe('tokenHints', () => {
    test('a proxy or zone username', () => {
        expect(tokenHints('brd-customer-hl_12345-zone-web')).toEqual([
            'it looks like a proxy or zone username, not an API token',
        ]);
    });

    test('a full proxy credential gets one wrong-kind hint, not two', () => {
        expect(tokenHints('brd-customer-hl_12345-zone-web:abc123')).toEqual([
            'it looks like a proxy or zone username, not an API token',
        ]);
    });

    test('a username:password pair', () => {
        expect(tokenHints('someuser:somepassword123')).toEqual([
            'it looks like a username:password pair, not an API token',
        ]);
    });

    test('inner whitespace', () => {
        expect(tokenHints('1a2b3c4d 1111 4222')).toEqual([
            'it contains spaces or line breaks',
        ]);
    });

    test('32 hex characters with no dashes', () => {
        const stripped = UUID_TOKEN.replace(/-/g, '');
        expect(stripped).toHaveLength(32);
        expect(tokenHints(stripped)).toEqual([
            'it is 32 hex characters with no dashes; check that no dashes were lost when copying it',
        ]);
    });

    test.each([UUID_TOKEN, 'test_token_1234567890abcdef', 'a'.repeat(64)])(
        'no hint for %s',
        (value) => {
            expect(tokenHints(value)).toEqual([]);
        },
    );
});

describe('describeToken', () => {
    test('names the origin and the masked token', () => {
        expect(describeToken('BRIGHTDATA_API_TOKEN', UUID_TOKEN)).toBe(
            'from BRIGHTDATA_API_TOKEN (1a2b****5c4d, 36 chars)',
        );
    });

    test('appends hints', () => {
        const note = describeToken(
            'the apiKey option',
            'brd-customer-hl_12345-zone-web',
        );
        expect(note).toBe(
            'from the apiKey option (brd-****-web, 30 chars); it looks like a proxy or zone username, not an API token',
        );
    });

    test('never contains the full token', () => {
        expect(describeToken('BRIGHTDATA_API_KEY', UUID_TOKEN)).not.toContain(
            UUID_TOKEN,
        );
    });
});

describe('apiReason', () => {
    test('plain text, as Bright Data sends it', () => {
        expect(apiReason(INVALID)).toBe(INVALID);
        expect(apiReason(`  ${UNSUPPORTED}\n`)).toBe(UNSUPPORTED);
    });

    test('JSON error or message fields', () => {
        expect(apiReason('{"error":"customer is not active"}')).toBe(
            'customer is not active',
        );
        expect(apiReason('{"message":"token revoked"}')).toBe('token revoked');
    });

    test('JSON without a string field falls back to the raw text', () => {
        expect(apiReason('{"error":{"code":7}}')).toBe('{"error":{"code":7}}');
    });

    test('collapses whitespace and caps the length', () => {
        const long = `${'word '.repeat(100)}\n\nend`;
        const reason = apiReason(long);
        expect(reason).not.toMatch(/\n/);
        expect(reason.length).toBeLessThanOrEqual(203);
        expect(reason.endsWith('...')).toBe(true);
    });

    test('empty body', () => {
        expect(apiReason('')).toBe('');
    });
});

describe('authFailureMessage', () => {
    const note = describeToken('BRIGHTDATA_API_TOKEN', UUID_TOKEN);

    test('401 names the token, quotes the reason, links the tokens page', () => {
        expect(authFailureMessage(401, INVALID, note)).toBe(
            'invalid API key: Bright Data rejected the token from BRIGHTDATA_API_TOKEN ' +
                `(1a2b****5c4d, 36 chars) (HTTP 401: ${INVALID}). ` +
                `Check your API tokens at ${API_TOKENS_URL}`,
        );
    });

    test('401 without a note', () => {
        expect(authFailureMessage(401, INVALID)).toBe(
            `invalid API key: Bright Data rejected the API token (HTTP 401: ${INVALID}). ` +
                `Check your API tokens at ${API_TOKENS_URL}`,
        );
    });

    test('403 keeps its own wording and does not claim the token was accepted', () => {
        const message = authFailureMessage(
            403,
            '{"error":"customer is not active"}',
            note,
        );
        expect(message).toBe(
            'insufficient permissions: Bright Data refused this request ' +
                '(HTTP 403: customer is not active). ' +
                'The SDK used the token from BRIGHTDATA_API_TOKEN (1a2b****5c4d, 36 chars).',
        );
        expect(message).not.toMatch(/accepted/);
    });

    test('an empty body still gives the status', () => {
        expect(authFailureMessage(403, '')).toBe(
            'insufficient permissions: Bright Data refused this request (HTTP 403).',
        );
    });
});

describe('throwInvalidStatus / assertResponse', () => {
    const fakeResponse = (statusCode: number, text: string) =>
        ({
            statusCode,
            body: { text: async () => text },
        }) as unknown as Dispatcher.ResponseData;

    test('401 and 403 stay AuthenticationError with the new wording', () => {
        expect(() => throwInvalidStatus(401, INVALID, 'from X (****)')).toThrow(
            new AuthenticationError(
                authFailureMessage(401, INVALID, 'from X (****)'),
            ),
        );
        expect(() => throwInvalidStatus(403, 'nope')).toThrow(
            AuthenticationError,
        );
    });

    test('400 and 500 are unchanged', () => {
        expect(() => throwInvalidStatus(400, 'bad')).toThrow(
            new ValidationError('bad request: bad'),
        );
        expect(() => throwInvalidStatus(500, 'boom')).toThrow(APIError);
    });

    test('a response that did not come from a client has no token note', async () => {
        const err = await assertResponse(fakeResponse(401, INVALID)).catch(
            (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(AuthenticationError);
        expect((err as Error).message).toContain('the API token (HTTP 401');
    });
});
