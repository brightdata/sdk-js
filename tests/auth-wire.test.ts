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
import { AuthenticationError } from '../src/utils/errors';
import { API_TOKENS_URL } from '../src/utils/constants';

// Drives a real bdclient and Transport against a local server that replays
// what api.brightdata.com actually returns for a bad token (observed with
// fake tokens: HTTP 401, `text/html`, a one-line plain-text body). Checks that
// the error names the token's source and masked form, quotes the reason, and
// never contains the token itself.

const UUID_TOKEN = '1a2b3c4d-1111-4222-8333-9e8f7a6b5c4d';

type Reply = { status: number; body: string; type?: string };

describe('auth errors through real HTTP', () => {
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

    async function clientAgainst(apiKey: string, reply: Reply) {
        server = createServer((_req: IncomingMessage, res: ServerResponse) => {
            res.writeHead(reply.status, {
                'Content-Type': reply.type ?? 'text/html; charset=utf-8',
            });
            res.end(reply.body);
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string')
            throw new Error('missing local listener');
        const origin = `http://127.0.0.1:${address.port}`;

        for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) {
            vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
                output.push(
                    args
                        .map((a) =>
                            typeof a === 'string' ? a : util.inspect(a),
                        )
                        .join(' '),
                );
            });
        }

        const client = new bdclient({
            apiKey,
            verbose: true,
            logLevel: 'DEBUG',
        });
        clients.push(client);
        const transport = (client as unknown as { transport: Transport })
            .transport;
        const originalRequest = transport.request.bind(transport);
        // Change only the destination; dispatch, interceptors and the
        // token-note stamping stay those of the real Transport.
        vi.spyOn(transport, 'request').mockImplementation((url, options) =>
            originalRequest(
                `${origin}${new URL(String(url)).pathname}`,
                options,
            ),
        );
        return client;
    }

    const failure = (p: Promise<unknown>) => p.catch((e: unknown) => e);

    test('a rejected token (401) names its source and masked form, never the token', async () => {
        const client = await clientAgainst(UUID_TOKEN, {
            status: 401,
            body: 'Invalid credentials',
        });

        const err = await failure(client.listZones());

        expect(err).toBeInstanceOf(AuthenticationError);
        expect((err as Error).message).toBe(
            'invalid API key: Bright Data rejected the token from the apiKey option ' +
                '(1a2b****5c4d, 36 chars) (HTTP 401: Invalid credentials). ' +
                `Check your API tokens at ${API_TOKENS_URL}`,
        );
        expect(JSON.stringify(err)).not.toContain(UUID_TOKEN);
        expect(output.join('\n')).not.toContain(UUID_TOKEN);
    });

    test('a token that lost its dashes gets the dashes hint and its length', async () => {
        const stripped = UUID_TOKEN.replace(/-/g, '');
        const client = await clientAgainst(stripped, {
            status: 401,
            body: 'Invalid credentials',
        });

        const message = ((await failure(client.listZones())) as Error).message;

        expect(message).toContain('32 chars');
        expect(message).toContain('check that no dashes were lost');
        expect(message).not.toContain(stripped);
    });

    test('a proxy username used as the token is explained', async () => {
        const client = await clientAgainst('brd-customer-hl_12345-zone-web', {
            status: 401,
            body: 'Auth method is not supported',
        });

        const message = ((await failure(client.listZones())) as Error).message;

        expect(message).toContain('HTTP 401: Auth method is not supported');
        expect(message).toContain(
            'it looks like a proxy or zone username, not an API token',
        );
    });

    test('a refused request (403) has its own wording, with the reason and the token note', async () => {
        const client = await clientAgainst(UUID_TOKEN, {
            status: 403,
            body: '{"error":"customer is not active"}',
            type: 'application/json',
        });

        const err = await failure(client.listZones());

        expect(err).toBeInstanceOf(AuthenticationError);
        expect((err as Error).message).toBe(
            'insufficient permissions: Bright Data refused this request ' +
                '(HTTP 403: customer is not active). ' +
                'The SDK used the token from the apiKey option (1a2b****5c4d, 36 chars).',
        );
    });

    test('Bright Search errors carry the same note and keep their context', async () => {
        const client = await clientAgainst(UUID_TOKEN, {
            status: 401,
            body: 'Invalid credentials',
        });

        const err = (await failure(
            client.search.business.companies('acme', { mode: 'instant' }),
        )) as AuthenticationError;

        expect(err).toBeInstanceOf(AuthenticationError);
        expect(err.message).toContain(
            'rejected the token from the apiKey option (1a2b****5c4d, 36 chars)',
        );
        expect(err.message.length).toBeLessThan(650);
        expect(err.context?.statusCode).toBe(401);
        expect(err.context?.responseText).toBe('Invalid credentials');
        expect(err.message).not.toContain(UUID_TOKEN);
    });
});
