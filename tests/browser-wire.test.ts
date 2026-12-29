import {
    createServer,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from 'node:http';
import { once } from 'node:events';
import util from 'node:util';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { bdclient } from '../src/client';
import { Transport } from '../src/core/transport';
import { setup as setupLogger } from '../src/utils/logger';
import { APIError, AuthenticationError, ZoneError } from '../src/utils/errors';

// The zone password is a secret. These tests drive the real Transport, undici
// and logger against a local server and check that the password reaches the
// returned URL and nothing else: no log line at any level, no error message,
// no printed or serialised client.

const API_KEY = 'offline-wire-test-key-123';
const ZONE_PASSWORD = 'ZONE_PASSWORD_CANARY_7f3a';
const EXPLICIT_PASSWORD = 'EXPLICIT_PASSWORD_CANARY_91c2';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

const healthy: Handler = (req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://local');
    if (pathname === '/status') return json(res, 200, { customer: 'hl_wire' });
    if (pathname === '/zone/passwords') {
        return json(res, 200, { passwords: [ZONE_PASSWORD] });
    }
    json(res, 404, 'unexpected');
};

describe('Browser API credential lookup through real HTTP and logging', () => {
    let server: Server | undefined;
    const clients: bdclient[] = [];
    let output: string[] = [];

    afterEach(async () => {
        for (const client of clients.splice(0)) await client.close();
        if (server) {
            server.closeAllConnections();
            await new Promise<void>((resolve, reject) =>
                server!.close((e) => (e ? reject(e) : resolve())),
            );
            server = undefined;
        }
        vi.restoreAllMocks();
        setupLogger();
        output = [];
    });

    async function peer(
        handle: Handler,
        clientOpts: Record<string, unknown> = {},
    ) {
        const requests: { url?: string; authorization?: string }[] = [];
        server = createServer((req, res) => {
            requests.push({
                url: req.url,
                authorization: req.headers.authorization,
            });
            handle(req, res);
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string')
            throw new Error('missing local listener');
        const origin = `http://127.0.0.1:${address.port}`;

        for (const method of [
            'log',
            'warn',
            'error',
            'info',
            'debug',
        ] as const) {
            vi.spyOn(console, method).mockImplementation(
                (...args: unknown[]) => {
                    output.push(
                        args
                            .map((a) =>
                                typeof a === 'string' ? a : util.inspect(a),
                            )
                            .join(' '),
                    );
                },
            );
        }

        const client = new bdclient({ apiKey: API_KEY, ...clientOpts });
        clients.push(client);
        const transport = (client as unknown as { transport: Transport })
            .transport;
        const originalRequest = transport.request.bind(transport);
        // Change only the destination; dispatch, interceptors, logging and
        // errors stay those of the real Transport.
        vi.spyOn(transport, 'request').mockImplementation((url, options) =>
            originalRequest(
                `${origin}${new URL(String(url)).pathname}`,
                options,
            ),
        );
        return { client, requests };
    }

    const leaked = (secret: string) =>
        output.filter((line) => line.includes(secret));

    test.each([
        [
            'verbose, plain logs',
            { logLevel: 'DEBUG', verbose: true, structuredLogging: false },
        ],
        [
            'verbose, structured logs',
            { logLevel: 'DEBUG', verbose: true, structuredLogging: true },
        ],
        ['default logging', {}],
    ])(
        'resolves the URL without logging the password (%s)',
        async (_label, opts) => {
            const { client, requests } = await peer(healthy, opts);
            const url = await client.browser.resolveConnectUrl({
                zone: 'my_browser',
            });

            expect(url).toBe(
                `wss://brd-customer-hl_wire-zone-my_browser:${ZONE_PASSWORD}@brd.superproxy.io:9222`,
            );
            expect(requests.map((r) => r.url)).toEqual([
                '/status',
                '/zone/passwords?zone=my_browser',
            ]);
            for (const r of requests)
                expect(r.authorization).toBe(`Bearer ${API_KEY}`);
            if ((opts as { verbose?: boolean }).verbose) {
                expect(output.some((line) => line.includes('DEBUG'))).toBe(
                    true,
                );
            }
            expect(leaked(ZONE_PASSWORD)).toEqual([]);
        },
    );

    test('printing or serialising the client does not reveal passwords', async () => {
        const { client } = await peer(healthy, {
            browserUsername: 'brd-customer-hl_wire-zone-explicit',
            browserPassword: EXPLICIT_PASSWORD,
        });
        await client.browser.resolveConnectUrl({ zone: 'my_browser' });

        const renderings = [
            util.inspect(client, { depth: 10 }),
            util.inspect(client, { depth: 10, showHidden: true }),
            util.format('%o', client),
            JSON.stringify(client.browser),
        ];
        for (const text of renderings) {
            expect(text).not.toContain(ZONE_PASSWORD);
            expect(text).not.toContain(EXPLICIT_PASSWORD);
        }
    });

    test.each([
        ['default logging', {}],
        ['verbose logging', { logLevel: 'DEBUG', verbose: true }],
    ])(
        'a malformed password response fails without echoing it (%s)',
        async (_label, opts) => {
            const { client } = await peer((req, res) => {
                if (req.url === '/status')
                    return json(res, 200, { customer: 'hl_wire' });
                json(res, 200, `{"passwords":["${ZONE_PASSWORD}`);
            }, opts);

            const err = await client.browser
                .resolveConnectUrl({ zone: 'my_browser' })
                .catch((e: unknown) => e);

            expect(err).toBeInstanceOf(APIError);
            expect((err as Error).message).not.toContain(ZONE_PASSWORD);
            expect(leaked(ZONE_PASSWORD)).toEqual([]);
        },
    );

    test('a refused lookup (403) quotes the API reason', async () => {
        const { client } = await peer(
            (req, res) => {
                if (req.url === '/status')
                    return json(res, 200, { customer: 'hl_wire' });
                json(res, 403, { error: 'zone access denied for this token' });
            },
            { logLevel: 'DEBUG', verbose: true },
        );

        const err = await client.browser
            .resolveConnectUrl({ zone: 'my_browser' })
            .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(AuthenticationError);
        expect((err as Error).message).toContain(
            'zone access denied for this token',
        );
        expect((err as Error).message).toContain("zone 'my_browser'");
    });

    test('an unknown zone (422) lists Browser API zones from the live listing', async () => {
        const { client, requests } = await peer((req, res) => {
            const { pathname } = new URL(req.url ?? '/', 'http://local');
            if (pathname === '/status')
                return json(res, 200, { customer: 'hl_wire' });
            if (pathname === '/zone/passwords')
                return json(res, 422, 'unknown zone');
            json(res, 200, [
                { name: 'browser_one', type: 'browser_api' },
                { name: 'serp_zone', type: 'serp' },
            ]);
        });

        const err = await client.browser
            .resolveConnectUrl({ zone: 'nope' })
            .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(ZoneError);
        expect((err as Error).message).toContain(
            'Browser API zones on this account: browser_one.',
        );
        expect(requests.map((r) => r.url)).toEqual([
            '/status',
            '/zone/passwords?zone=nope',
            '/zone/get_active_zones',
        ]);
    });
});
