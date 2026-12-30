import type { Dispatcher } from 'undici';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { BrowserService } from '../src/api/browser/service';
import { bdclient } from '../src/client';
import { Transport } from '../src/core/transport';
import { API_ENDPOINT } from '../src/utils/constants';
import {
    APIError,
    AuthenticationError,
    ValidationError,
    ZoneError,
} from '../src/utils/errors';

describe('BrowserService.getConnectUrl', () => {
    const service = new BrowserService({
        username: 'brd-customer-hl_1234-zone-browser1',
        password: 'mypassword',
    });

    test('returns wss URL with credentials', () => {
        const url = service.getConnectUrl();
        expect(url).toBe(
            'wss://brd-customer-hl_1234-zone-browser1:mypassword@brd.superproxy.io:9222',
        );
    });

    test('appends country to username', () => {
        const url = service.getConnectUrl({ country: 'us' });
        expect(url).toBe(
            'wss://brd-customer-hl_1234-zone-browser1-country-us:mypassword@brd.superproxy.io:9222',
        );
    });

    test('lowercases country code', () => {
        const url = service.getConnectUrl({ country: 'GB' });
        expect(url).toContain('-country-gb:');
    });

    test('uses default host and port', () => {
        const url = service.getConnectUrl();
        expect(url).toContain('@brd.superproxy.io:9222');
    });

    test('uses custom host and port', () => {
        const custom = new BrowserService({
            username: 'user',
            password: 'pass',
            host: 'custom.proxy.io',
            port: 8080,
        });
        const url = custom.getConnectUrl();
        expect(url).toBe('wss://user:pass@custom.proxy.io:8080');
    });

    test('validates country code length', () => {
        expect(() => service.getConnectUrl({ country: 'usa' })).toThrow(
            ValidationError,
        );
        expect(() => service.getConnectUrl({ country: 'u' })).toThrow(
            ValidationError,
        );
    });

    test('works without options', () => {
        const url = service.getConnectUrl();
        expect(url).toMatch(/^wss:\/\/.+:.+@.+:\d+$/);
    });

    test('URL-encodes special characters in password', () => {
        const special = new BrowserService({
            username: 'user',
            password: 'p@ss:word/123',
        });
        const url = special.getConnectUrl();
        expect(url).toBe(
            'wss://user:p%40ss%3Aword%2F123@brd.superproxy.io:9222',
        );
        expect(url).not.toContain('p@ss');
    });

    test('URL-encodes special characters in username', () => {
        const special = new BrowserService({
            username: 'user@domain',
            password: 'pass',
        });
        const url = special.getConnectUrl();
        expect(url).toContain('user%40domain:');
    });
});

describe('BrowserService.getConnectUrl without credentials', () => {
    test('throws ValidationError that points to resolveConnectUrl', () => {
        const service = new BrowserService({});
        expect(() => service.getConnectUrl()).toThrow(ValidationError);
        expect(() => service.getConnectUrl()).toThrow(/resolveConnectUrl/);
    });

    test('a username alone is not enough', () => {
        const service = new BrowserService({ username: 'user' });
        expect(() => service.getConnectUrl()).toThrow(ValidationError);
    });
});

const STATUS = API_ENDPOINT.ACCOUNT_STATUS;
const PASSWORDS = API_ENDPOINT.ZONE_PASSWORDS;
const ZONES = API_ENDPOINT.ZONE_LIST;

type Query = Record<string, unknown> | undefined;
type Handler = (
    url: string,
    query: Query,
) => Dispatcher.ResponseData | Promise<Dispatcher.ResponseData>;

function reply(statusCode: number, body: unknown) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return {
        statusCode,
        headers: {},
        body: { text: () => Promise.resolve(text) },
    } as unknown as Dispatcher.ResponseData;
}

const healthy: Handler = (url, query) => {
    if (url === STATUS) return reply(200, { customer: 'hl_abc123' });
    if (url === PASSWORDS)
        return reply(200, { passwords: [`pw_${query?.zone}`] });
    throw new Error(`unexpected request: ${url}`);
};

function makeService(handler: Handler = healthy, extra = {}) {
    const request = vi.fn((url: string, opts: { query?: Query } = {}) =>
        Promise.resolve(handler(url, opts.query)),
    );
    const service = new BrowserService({
        transport: { request } as unknown as Transport,
        ...extra,
    });
    return { service, request };
}

const urls = (request: ReturnType<typeof vi.fn>) =>
    request.mock.calls.map((call) => call[0] as string);

describe('BrowserService.resolveConnectUrl', () => {
    test('builds the CDP URL from the customer id and zone password', async () => {
        const { service } = makeService();
        const url = await service.resolveConnectUrl({ zone: 'my_browser' });
        expect(url).toBe(
            'wss://brd-customer-hl_abc123-zone-my_browser:pw_my_browser@brd.superproxy.io:9222',
        );
    });

    test('appends a lowercased country', async () => {
        const { service } = makeService();
        const url = await service.resolveConnectUrl({
            zone: 'my_browser',
            country: 'US',
        });
        expect(url).toBe(
            'wss://brd-customer-hl_abc123-zone-my_browser-country-us:pw_my_browser@brd.superproxy.io:9222',
        );
    });

    test('honours a custom host and port', async () => {
        const { service } = makeService(healthy, {
            host: 'custom.proxy.io',
            port: 8080,
        });
        const url = await service.resolveConnectUrl({ zone: 'my_browser' });
        expect(url).toMatch(/@custom\.proxy\.io:8080$/);
    });

    test('builds the same URL as getConnectUrl for the same credentials', async () => {
        const password = 'p@ss/w#rd%41';
        const { service } = makeService((url) =>
            url === STATUS
                ? reply(200, { customer: 'hl_abc123' })
                : reply(200, { passwords: [password] }),
        );
        const explicit = new BrowserService({
            username: 'brd-customer-hl_abc123-zone-my_browser',
            password,
        });
        expect(
            await service.resolveConnectUrl({
                zone: 'my_browser',
                country: 'de',
            }),
        ).toBe(explicit.getConnectUrl({ country: 'de' }));
    });

    test('reads the account status, then the zone password for that zone', async () => {
        const { service, request } = makeService();
        await service.resolveConnectUrl({ zone: 'my_browser' });
        expect(request).toHaveBeenCalledTimes(2);
        expect(request.mock.calls[0][0]).toBe(STATUS);
        expect(request.mock.calls[1][0]).toBe(PASSWORDS);
        expect(request.mock.calls[1][1]).toEqual({
            query: { zone: 'my_browser' },
        });
    });

    test('caches results: a repeat call makes no request, a new zone only its password lookup', async () => {
        const { service, request } = makeService();
        await service.resolveConnectUrl({ zone: 'zone_a' });
        await service.resolveConnectUrl({ zone: 'zone_a', country: 'us' });
        expect(request).toHaveBeenCalledTimes(2);
        await service.resolveConnectUrl({ zone: 'zone_b' });
        expect(urls(request)).toEqual([STATUS, PASSWORDS, PASSWORDS]);
    });

    test('concurrent first calls share one lookup of each kind', async () => {
        const { service, request } = makeService();
        const results = await Promise.all([
            service.resolveConnectUrl({ zone: 'my_browser' }),
            service.resolveConnectUrl({ zone: 'my_browser', country: 'us' }),
            service.resolveConnectUrl({ zone: 'my_browser' }),
        ]);
        expect(results).toHaveLength(3);
        expect(urls(request)).toEqual([STATUS, PASSWORDS]);
    });

    test('a failed lookup is not cached', async () => {
        let statusCalls = 0;
        let passwordCalls = 0;
        const { service, request } = makeService((url, query) => {
            if (url === STATUS) {
                return ++statusCalls === 1
                    ? reply(500, 'temporary')
                    : reply(200, { customer: 'hl_abc123' });
            }
            return ++passwordCalls === 1
                ? reply(500, 'temporary')
                : reply(200, { passwords: [`pw_${query?.zone}`] });
        });
        await expect(
            service.resolveConnectUrl({ zone: 'my_browser' }),
        ).rejects.toThrow(APIError);
        await expect(
            service.resolveConnectUrl({ zone: 'my_browser' }),
        ).rejects.toThrow(APIError);
        await expect(
            service.resolveConnectUrl({ zone: 'my_browser' }),
        ).resolves.toContain(':pw_my_browser@');
        // 1st call: status fails. 2nd: status ok (now cached), password fails.
        // 3rd: password only.
        expect(urls(request)).toEqual([STATUS, STATUS, PASSWORDS, PASSWORDS]);
    });

    test.each([
        ['no options', undefined],
        ['no zone', {}],
        ['empty zone', { zone: '' }],
        ['blank zone', { zone: '   ' }],
        ['non-string zone', { zone: 42 }],
        ['zone with a slash', { zone: 'a/b' }],
        ['zone with a space', { zone: 'my zone' }],
        ['zone with a hyphen', { zone: 'my-country-de' }],
        ['zone with capitals', { zone: 'My_Browser' }],
        ['bad country', { zone: 'my_browser', country: 'usa' }],
    ])('rejects %s before any request', async (_label, opts) => {
        const { service, request } = makeService();
        await expect(service.resolveConnectUrl(opts as never)).rejects.toThrow(
            ValidationError,
        );
        expect(request).not.toHaveBeenCalled();
    });

    test('a missing zone names the option', async () => {
        const { service } = makeService();
        await expect(service.resolveConnectUrl({} as never)).rejects.toThrow(
            /zone is required/,
        );
    });

    test('needs the client connection', async () => {
        const service = new BrowserService({});
        await expect(
            service.resolveConnectUrl({ zone: 'my_browser' }),
        ).rejects.toThrow(ValidationError);
    });

    test('a rejected token (401) surfaces as the usual AuthenticationError', async () => {
        const { service } = makeService(() =>
            reply(401, 'Invalid credentials'),
        );
        const err = await service
            .resolveConnectUrl({ zone: 'my_browser' })
            .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(AuthenticationError);
        expect((err as Error).message).toMatch(/invalid API key/);
    });

    test('a refused password lookup (403) names the zone, the reason and the explicit alternative', async () => {
        const { service } = makeService((url) =>
            url === STATUS
                ? reply(200, { customer: 'hl_abc123' })
                : reply(403, { error: 'token may not read zone passwords' }),
        );
        const err = await service
            .resolveConnectUrl({ zone: 'my_browser' })
            .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(AuthenticationError);
        const message = (err as Error).message;
        expect(message).toContain("zone 'my_browser'");
        expect(message).toContain('token may not read zone passwords');
        expect(message).toContain('browserUsername');
    });

    test('a refused status lookup (403) quotes the reason without the credentials hint', async () => {
        const { service } = makeService(() =>
            reply(403, { error: 'customer is not active' }),
        );
        const err = await service
            .resolveConnectUrl({ zone: 'my_browser' })
            .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(AuthenticationError);
        const message = (err as Error).message;
        expect(message).toContain('customer is not active');
        expect(message).not.toContain('browserUsername');
    });

    const zoneMissing =
        (zones: unknown): Handler =>
        (url) => {
            if (url === STATUS) return reply(200, { customer: 'hl_abc123' });
            if (url === PASSWORDS) return reply(422, 'zone not found');
            if (url === ZONES) {
                return zones instanceof Error
                    ? reply(500, 'down')
                    : reply(200, zones);
            }
            throw new Error(`unexpected request: ${url}`);
        };

    test('an unknown zone (422) lists the Browser API zones on the account', async () => {
        const { service } = makeService(
            zoneMissing([
                { name: 'browser_one', type: 'browser_api', status: 'active' },
                { name: 'unlocker', type: 'unblocker', status: 'active' },
                {
                    zone: 'browser_two',
                    zone_type: 'browser_api',
                    status: 'active',
                },
            ]),
        );
        const err = await service
            .resolveConnectUrl({ zone: 'nope' })
            .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ZoneError);
        const message = (err as Error).message;
        expect(message).toContain("'nope' was not found");
        expect(message).toContain('browser_one, browser_two');
        expect(message).not.toContain('unlocker');
        expect(message).toContain('https://brightdata.com/cp/zones');
    });

    test('an unknown zone on an account without Browser API zones says so', async () => {
        const { service } = makeService(
            zoneMissing([
                { name: 'unlocker', type: 'unblocker', status: 'active' },
            ]),
        );
        await expect(
            service.resolveConnectUrl({ zone: 'nope' }),
        ).rejects.toThrow(
            /no Browser API zone\. Create or check zones at: https:\/\/brightdata\.com\/cp\/zones/,
        );
    });

    test('a failing zone listing does not replace the zone error', async () => {
        const { service } = makeService(zoneMissing(new Error('down')));
        const err = await service
            .resolveConnectUrl({ zone: 'nope' })
            .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ZoneError);
        const message = (err as Error).message;
        expect(message).not.toMatch(
            /zones on this account|no Browser API zone/,
        );
        expect(message).toContain('https://brightdata.com/cp/zones');
    });

    test('a status response without a customer id is an APIError', async () => {
        const { service } = makeService(() => reply(200, { status: 'active' }));
        await expect(
            service.resolveConnectUrl({ zone: 'my_browser' }),
        ).rejects.toThrow(APIError);
    });

    test('a zone without a password is a ZoneError', async () => {
        const { service } = makeService((url) =>
            url === STATUS
                ? reply(200, { customer: 'hl_abc123' })
                : reply(200, { passwords: [] }),
        );
        await expect(
            service.resolveConnectUrl({ zone: 'my_browser' }),
        ).rejects.toThrow(ZoneError);
    });
});

describe('bdclient.browser', () => {
    const clients: bdclient[] = [];
    const newClient = (opts = {}) => {
        const client = new bdclient({
            apiKey: 'test-api-key-1234567890',
            ...opts,
        });
        clients.push(client);
        return client;
    };

    afterEach(async () => {
        vi.unstubAllEnvs();
        for (const client of clients.splice(0)) await client.close();
    });

    test('is available with the API token alone', () => {
        vi.stubEnv('BRIGHTDATA_BROWSERAPI_USERNAME', '');
        vi.stubEnv('BRIGHTDATA_BROWSERAPI_PASSWORD', '');
        const client = newClient();
        expect(() => client.browser).not.toThrow();
        expect(typeof client.browser.resolveConnectUrl).toBe('function');
        expect(() => client.browser.getConnectUrl()).toThrow(ValidationError);
    });

    test('explicit options take precedence over env vars', () => {
        vi.stubEnv('BRIGHTDATA_BROWSERAPI_USERNAME', 'env-user');
        vi.stubEnv('BRIGHTDATA_BROWSERAPI_PASSWORD', 'env-pass');
        const client = newClient({
            browserUsername: 'opt-user',
            browserPassword: 'opt-pass',
        });
        expect(client.browser.getConnectUrl()).toContain(
            'wss://opt-user:opt-pass@',
        );
    });

    test('falls back to env vars', () => {
        vi.stubEnv('BRIGHTDATA_BROWSERAPI_USERNAME', 'env-user');
        vi.stubEnv('BRIGHTDATA_BROWSERAPI_PASSWORD', 'env-pass');
        const client = newClient();
        expect(client.browser.getConnectUrl()).toContain(
            'wss://env-user:env-pass@',
        );
    });
});
