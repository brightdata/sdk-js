import { assertSchema } from '../../schemas/utils.js';
import {
    BrowserConnectOptionsSchema,
    BrowserResolveOptionsSchema,
} from '../../schemas/browser.js';
import type {
    BrowserConnectOptions,
    BrowserResolveOptions,
} from '../../schemas/browser.js';
import {
    type Transport,
    assertResponse,
    throwInvalidStatus,
} from '../../core/transport.js';
import { API_ENDPOINT } from '../../utils/constants.js';
import { getLogger } from '../../utils/logger.js';
import {
    APIError,
    AuthenticationError,
    ValidationError,
    ZoneError,
} from '../../utils/errors.js';
import { ZonesAPI } from '../zones.js';

const logger = getLogger('api.browser');

const ZONES_PAGE = 'https://brightdata.com/cp/zones';
const REASON_MAX_LENGTH = 200;

const NO_CREDENTIALS_MESSAGE =
    'Browser API requires credentials. Pass browserUsername and browserPassword to the client, ' +
    'or set BRIGHTDATA_BROWSERAPI_USERNAME and BRIGHTDATA_BROWSERAPI_PASSWORD environment variables. ' +
    'Or call `await client.browser.resolveConnectUrl({ zone })` to use your API token alone.';

type Lookup = 'status' | 'passwords';

const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);

// The API's own explanation of a refusal, kept short. A refused request
// never carries the zone password, so its body is safe to quote.
function refusalReason(text: string): string {
    let reason = text;
    try {
        const data: unknown = JSON.parse(text);
        if (isRecord(data)) {
            const field = data.error ?? data.message;
            if (typeof field === 'string') reason = field;
        }
    } catch {
        // not JSON: quote the text as is
    }
    reason = reason.replace(/\s+/g, ' ').trim();
    return reason.length > REASON_MAX_LENGTH
        ? `${reason.slice(0, REASON_MAX_LENGTH)}…`
        : reason;
}

export class BrowserService {
    static readonly DEFAULT_HOST = 'brd.superproxy.io';
    static readonly DEFAULT_PORT = 9222;

    // Credentials live in ES private fields: unlike TypeScript `private`,
    // they are invisible to console.log, util.inspect and JSON.stringify.
    readonly #username: string | undefined;
    readonly #password: string | undefined;
    readonly #transport: Transport | undefined;
    #zonesAPI: ZonesAPI | undefined;
    #customer: Promise<string> | null = null;
    readonly #zonePasswords = new Map<string, Promise<string>>();
    private readonly host: string;
    private readonly port: number;

    constructor(opts: {
        username?: string;
        password?: string;
        host?: string;
        port?: number;
        transport?: Transport;
        zonesAPI?: ZonesAPI;
    }) {
        this.#username = opts.username;
        this.#password = opts.password;
        this.#transport = opts.transport;
        this.#zonesAPI = opts.zonesAPI;
        this.host = opts.host ?? BrowserService.DEFAULT_HOST;
        this.port = opts.port ?? BrowserService.DEFAULT_PORT;
    }

    getConnectUrl(opts?: BrowserConnectOptions): string {
        const safeOpts = assertSchema(
            BrowserConnectOptionsSchema,
            opts ?? {},
            'browser.getConnectUrl',
        );

        if (!this.#username || !this.#password) {
            throw new ValidationError(NO_CREDENTIALS_MESSAGE);
        }

        return this.#buildUrl(this.#username, this.#password, safeOpts.country);
    }

    /**
     * Look up a zone's credentials with the API token and return the CDP URL.
     *
     * Needs only the API token: the customer id and the zone password are read
     * from the Bright Data API, then the URL is built exactly as
     * `getConnectUrl()` builds it. The first call makes two requests; results
     * are cached for the life of the client, so create a new client after
     * rotating a zone password.
     *
     * The returned URL contains the zone password: treat it as a secret.
     *
     * @throws ValidationError when `zone` is missing or invalid
     * @throws ZoneError when the zone does not exist; the message lists the
     *   account's Browser API zones
     * @throws AuthenticationError when the token is rejected (401) or the API
     *   refuses the lookup (403)
     *
     * @example
     * const url = await client.browser.resolveConnectUrl({ zone: 'my_browser_zone', country: 'us' });
     * const browser = await chromium.connectOverCDP(url);
     */
    async resolveConnectUrl(opts: BrowserResolveOptions): Promise<string> {
        const { zone, country } = assertSchema(
            BrowserResolveOptionsSchema,
            opts ?? {},
            'browser.resolveConnectUrl',
        );

        if (!this.#transport) {
            throw new ValidationError(
                "resolveConnectUrl() needs the client's API connection. Call it as " +
                    'client.browser.resolveConnectUrl(...) rather than on a BrowserService created directly.',
            );
        }

        logger.debug(`resolving Browser API credentials for zone ${zone}`);

        const customer = await this.#lookupCustomer(this.#transport);
        const password = await this.#lookupZonePassword(this.#transport, zone);

        return this.#buildUrl(
            `brd-customer-${customer}-zone-${zone}`,
            password,
            country,
        );
    }

    #buildUrl(username: string, password: string, country?: string): string {
        const user = country ? `${username}-country-${country}` : username;
        return `wss://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${this.host}:${this.port}`;
    }

    // Lookups cache the pending promise, so concurrent first calls share one
    // request; a failed lookup is evicted so the next call retries.
    #lookupCustomer(transport: Transport): Promise<string> {
        if (!this.#customer) {
            const pending = this.#fetchCustomer(transport);
            this.#customer = pending;
            pending.catch(() => {
                if (this.#customer === pending) this.#customer = null;
            });
        }
        return this.#customer;
    }

    #lookupZonePassword(transport: Transport, zone: string): Promise<string> {
        let pending = this.#zonePasswords.get(zone);
        if (!pending) {
            pending = this.#fetchZonePassword(transport, zone);
            this.#zonePasswords.set(zone, pending);
            const settled = pending;
            settled.catch(() => {
                if (this.#zonePasswords.get(zone) === settled) {
                    this.#zonePasswords.delete(zone);
                }
            });
        }
        return pending;
    }

    async #fetchCustomer(transport: Transport): Promise<string> {
        const data = await this.#getJSON(
            transport,
            API_ENDPOINT.ACCOUNT_STATUS,
            'status',
        );
        const customer = isRecord(data) ? data.customer : undefined;
        if (
            (typeof customer !== 'string' && typeof customer !== 'number') ||
            customer === ''
        ) {
            throw new APIError(
                'could not read the customer id from the account status response',
            );
        }
        return String(customer);
    }

    async #fetchZonePassword(
        transport: Transport,
        zone: string,
    ): Promise<string> {
        const data = await this.#getJSON(
            transport,
            API_ENDPOINT.ZONE_PASSWORDS,
            'passwords',
            zone,
        );
        const passwords = isRecord(data) ? data.passwords : undefined;
        const password = Array.isArray(passwords) ? passwords[0] : undefined;
        if (typeof password !== 'string' || !password) {
            throw new ZoneError(
                `Zone '${zone}' returned no password. Check the zone at: ${ZONES_PAGE}`,
            );
        }
        return password;
    }

    async #getJSON(
        transport: Transport,
        url: string,
        lookup: Lookup,
        zone?: string,
    ): Promise<unknown> {
        const response = await transport.request(url, {
            query: zone ? { zone } : undefined,
        });

        if (response.statusCode >= 400) {
            let text: string;
            try {
                text = await response.body.text();
            } catch {
                text = '';
            }
            await this.#throwLookupError(
                transport,
                response.statusCode,
                text,
                lookup,
                zone,
            );
        }

        const text = await assertResponse(response);
        // Parsed here rather than with parseJSON(), which logs the start of a
        // body it cannot parse: this body can contain the zone password.
        try {
            return JSON.parse(text) as unknown;
        } catch {
            throw new APIError(
                lookup === 'status'
                    ? 'could not parse the account status response'
                    : 'could not parse the zone passwords response',
            );
        }
    }

    async #throwLookupError(
        transport: Transport,
        status: number,
        text: string,
        lookup: Lookup,
        zone?: string,
    ): Promise<never> {
        if (status === 403) {
            const reason = refusalReason(text);
            const subject =
                lookup === 'passwords'
                    ? `the Browser API credential lookup for zone '${zone}'`
                    : 'the account status lookup needed for Browser API credentials';
            let message = `Bright Data refused ${subject} (HTTP 403)`;
            message += reason ? `: ${reason}.` : '.';
            if (lookup === 'passwords') {
                message +=
                    ' If this token may not read zone credentials, pass browserUsername ' +
                    'and browserPassword to the client and use getConnectUrl().';
            }
            throw new AuthenticationError(message);
        }

        if (status === 422 && lookup === 'passwords' && zone) {
            throw new ZoneError(
                await this.#zoneNotFoundMessage(transport, zone),
            );
        }

        throwInvalidStatus(status, text);
    }

    async #zoneNotFoundMessage(
        transport: Transport,
        zone: string,
    ): Promise<string> {
        let message = `Browser API zone '${zone}' was not found on this account.`;
        let names: string[] | null;
        try {
            this.#zonesAPI ??= new ZonesAPI({ transport });
            const zones = await this.#zonesAPI.listZones();
            names = zones
                .filter((z) => z.type === 'browser_api' && z.name)
                .map((z) => z.name);
        } catch {
            // The listing is a courtesy; it must never replace the zone error.
            names = null;
        }
        if (names?.length) {
            message += ` Browser API zones on this account: ${names.join(', ')}.`;
        } else if (names) {
            message += ' This account has no Browser API zone.';
        }
        return `${message} Create or check zones at: ${ZONES_PAGE}`;
    }
}
