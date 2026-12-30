import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mock the CLI reader so the suite NEVER touches the developer's real
// ~/.config store — otherwise these tests would pass/fail per machine.
vi.mock('../src/utils/cli-credentials', () => ({
    readCliCredentials: vi.fn(() => null),
}));

import { bdclient } from '../src/client';
import { readCliCredentials } from '../src/utils/cli-credentials';
import { getAuthHeaders } from '../src/utils/auth';
import { USER_AGENT } from '../src/utils/constants';
import { AuthenticationError, ValidationError } from '../src/utils/errors';
import { setup as setupLogger } from '../src/utils/logger';

const mockCli = vi.mocked(readCliCredentials);

const TOKEN = 'BRIGHTDATA_API_TOKEN';
const KEY = 'BRIGHTDATA_API_KEY';
let saved: Record<string, string | undefined>;

// Read the composed User-Agent the client's transport will actually send.
function uaOf(client: bdclient): string {
    return (
        client as unknown as {
            transport: { headers: Record<string, string> };
        }
    ).transport.headers['User-Agent'];
}

beforeEach(() => {
    // Isolate the env: no ambient tokens leak into resolution.
    saved = { [TOKEN]: process.env[TOKEN], [KEY]: process.env[KEY] };
    delete process.env[TOKEN];
    delete process.env[KEY];
    mockCli.mockReturnValue(null);
});

afterEach(() => {
    for (const k of [TOKEN, KEY]) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
    }
    vi.clearAllMocks();
});

describe('bdclient token resolution → auth source in User-Agent', () => {
    it('param → auth=param', () => {
        const c = new bdclient({ apiKey: 'param-key-1234567890' });
        expect(uaOf(c)).toBe(`${USER_AGENT} (auth=param)`);
    });

    it('env BRIGHTDATA_API_TOKEN → auth=env', () => {
        process.env[TOKEN] = 'env-token-1234567890';
        expect(uaOf(new bdclient())).toBe(`${USER_AGENT} (auth=env)`);
    });

    it('env BRIGHTDATA_API_KEY (alias) → auth=env', () => {
        process.env[KEY] = 'env-key-1234567890';
        expect(uaOf(new bdclient())).toBe(`${USER_AGENT} (auth=env)`);
    });

    it('empty BRIGHTDATA_API_TOKEN falls through to BRIGHTDATA_API_KEY', () => {
        process.env[TOKEN] = '';
        process.env[KEY] = 'env-key-1234567890';
        expect(uaOf(new bdclient())).toBe(`${USER_AGENT} (auth=env)`);
    });

    it('CLI store → auth=cli_credentials', () => {
        mockCli.mockReturnValue('cli-key-1234567890');
        expect(uaOf(new bdclient())).toBe(
            `${USER_AGENT} (auth=cli_credentials)`,
        );
    });

    it('precedence: param beats env beats CLI', () => {
        process.env[TOKEN] = 'env-token-1234567890';
        mockCli.mockReturnValue('cli-key-1234567890');
        expect(uaOf(new bdclient({ apiKey: 'param-key-1234567890' }))).toBe(
            `${USER_AGENT} (auth=param)`,
        );
    });

    it('precedence: env beats CLI when no param', () => {
        process.env[TOKEN] = 'env-token-1234567890';
        mockCli.mockReturnValue('cli-key-1234567890');
        expect(uaOf(new bdclient())).toBe(`${USER_AGENT} (auth=env)`);
    });

    it('no credentials anywhere → AuthenticationError', () => {
        mockCli.mockReturnValue(null);
        expect(() => new bdclient()).toThrow(AuthenticationError);
    });

    it('param path never reads the CLI store', () => {
        new bdclient({ apiKey: 'param-key-1234567890' });
        expect(mockCli).not.toHaveBeenCalled();
    });
});

describe('getAuthHeaders — User-Agent format', () => {
    it('includes (auth=<source>) when a source is given', () => {
        expect(getAuthHeaders('k', 'cli_credentials')['User-Agent']).toBe(
            `${USER_AGENT} (auth=cli_credentials)`,
        );
    });

    it('omits the suffix when no source (bare User-Agent)', () => {
        expect(getAuthHeaders('k')['User-Agent']).toBe(USER_AGENT);
    });
});

// The note each client hands its Transport: which token, from where, masked.
function noteOf(client: bdclient): string | undefined {
    return (client as unknown as { transport: { tokenNote?: string } })
        .transport.tokenNote;
}

const REAL_LOOKING = '1a2b3c4d-1111-4222-8333-9e8f7a6b5c4d';

describe('bdclient token checks at construction', () => {
    let output: string[];

    beforeEach(() => {
        output = [];
        for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) {
            vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
                output.push(args.map(String).join(' '));
            });
        }
    });

    afterEach(() => {
        vi.restoreAllMocks();
        setupLogger();
    });

    it.each([
        // The README quick-start form, brackets included.
        [
            'the apiKey option',
            () => new bdclient({ apiKey: '[your_api_token]' }),
        ],
        [
            'BRIGHTDATA_API_TOKEN',
            () => {
                process.env[TOKEN] = 'YOUR_API_TOKEN';
                return new bdclient();
            },
        ],
        [
            'BRIGHTDATA_API_KEY',
            () => {
                process.env[KEY] = 'your-api-key';
                return new bdclient();
            },
        ],
    ])(
        'a placeholder in %s fails at construction, naming it',
        (origin, make) => {
            expect(make).toThrow(ValidationError);
            expect(make).toThrow(
                new RegExp(`${origin} contains the placeholder text`, 'i'),
            );
        },
    );

    it('an empty apiKey option is named, not treated as "too short"', () => {
        const make = () => new bdclient({ apiKey: '' });
        expect(make).toThrow(ValidationError);
        expect(make).toThrow('The apiKey option is set but empty');
    });

    it('a whitespace-only BRIGHTDATA_API_TOKEN is named as empty', () => {
        process.env[TOKEN] = '  \r\n';
        expect(() => new bdclient()).toThrow(
            'BRIGHTDATA_API_TOKEN is set but empty',
        );
    });

    it('an empty BRIGHTDATA_API_TOKEN still falls through to BRIGHTDATA_API_KEY', () => {
        process.env[TOKEN] = '';
        process.env[KEY] = REAL_LOOKING;
        expect(noteOf(new bdclient())).toBe(
            'from BRIGHTDATA_API_KEY (1a2b****5c4d, 36 chars)',
        );
    });

    it('a short value still fails as too short', () => {
        expect(() => new bdclient({ apiKey: 'short' })).toThrow(/too short/);
    });

    it.each([
        ['structured logging', true],
        ['plain logging', false],
    ])(
        'a token ending in \\r\\n works and warns exactly once (%s)',
        (_label, structuredLogging) => {
            process.env[TOKEN] = `${REAL_LOOKING}\r\n`;
            const client = new bdclient({ structuredLogging });
            expect(noteOf(client)).toContain('BRIGHTDATA_API_TOKEN');
            const warnings = output.filter((line) =>
                line.includes('had surrounding whitespace'),
            );
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toContain('BRIGHTDATA_API_TOKEN');
            expect(warnings[0]).toContain('line break');
            expect(output.join('\n')).not.toContain(REAL_LOOKING);
        },
    );

    it('a clean token logs no warning', () => {
        new bdclient({ apiKey: REAL_LOOKING });
        expect(output.join('\n')).not.toMatch(/WARNING|whitespace/);
    });

    it('hints are never printed at construction', () => {
        new bdclient({
            apiKey: 'brd-customer-hl_12345-zone-web:abc123',
            verbose: true,
        });
        expect(output.join('\n')).not.toMatch(/proxy|username/);
    });

    it.each([
        ['the apiKey option', () => new bdclient({ apiKey: REAL_LOOKING })],
        [
            'BRIGHTDATA_API_TOKEN',
            () => {
                process.env[TOKEN] = REAL_LOOKING;
                return new bdclient();
            },
        ],
        [
            'BRIGHTDATA_API_KEY',
            () => {
                process.env[KEY] = REAL_LOOKING;
                return new bdclient();
            },
        ],
        [
            'the Bright Data CLI login',
            () => {
                mockCli.mockReturnValue(REAL_LOOKING);
                return new bdclient();
            },
        ],
    ])('the token note names %s', (origin, make) => {
        expect(noteOf(make())).toBe(`from ${origin} (1a2b****5c4d, 36 chars)`);
    });

    it('the User-Agent telemetry values are unchanged', () => {
        process.env[KEY] = REAL_LOOKING;
        expect(uaOf(new bdclient())).toBe(`${USER_AGENT} (auth=env)`);
    });
});
