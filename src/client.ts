import { ScrapeAPI } from './api/unlocker/scrape.js';
import { ZonesAPI } from './api/zones.js';
import { ScrapeRouter } from './api/scrape/router.js';
import { SearchRouter } from './api/search/router.js';
import { DatasetsClient } from './api/datasets/client.js';
import { DiscoverService } from './api/discover/service.js';
import type { DiscoverResult } from './api/discover/result.js';
import type { DiscoverJob } from './api/discover/job.js';
import type { DiscoverOptions } from './schemas/discover.js';
import { ScraperStudioService } from './api/scraperstudio/service.js';
import { BrowserService } from './api/browser/service.js';
import { CrawlerService } from './api/crawler/service.js';
import { SnapshotAPI } from './api/scrape/snapshot.js';
import { setup as setupLogger, getLogger } from './utils/logger.js';
import {
    API_TOKENS_URL,
    DEFAULT_WEB_UNLOCKER_ZONE,
    DEFAULT_SERP_ZONE,
} from './utils/constants.js';
import { ValidationError, AuthenticationError } from './utils/errors.js';
import { readCliCredentials, type AuthSource } from './utils/cli-credentials.js';
import {
    describeToken,
    isPlaceholderToken,
    maskToken,
    type TokenOrigin,
} from './utils/auth.js';
import { writeContent, stringifyResults, getFilename } from './utils/files.js';
import { assertSchema } from './schemas/utils.js';
import { ScrapeOptionsSchema } from './schemas/request.js';
import {
    URLParamSchema,
    ApiKeySchema,
    VerboseSchema,
    ClientOptionsSchema,
} from './schemas/client.js';
import { SaveOptionsSchema } from './schemas/misc.js';
import { Transport } from './core/transport.js';
import type { BdClientOptions, SaveOptions } from './types/client.js';
import type { ZoneInfo } from './types/zones.js';
import type {
    ScrapeJSONOptions,
    SingleJSONResponse,
    BatchJSONResponse,
    ScrapeOptions,
    SingleRawResponse,
    BatchRawResponse,
    AnyResponse,
} from './types/request.js';

function defineLazy<T>(obj: object, key: string, factory: () => T): void {
    Object.defineProperty(obj, key, {
        get() {
            const value = factory();
            Object.defineProperty(obj, key, {
                value,
                writable: false,
                configurable: true,
                enumerable: true,
            });
            return value;
        },
        configurable: true,
        enumerable: true,
    });
}

/**
 * Create a new bdclient instance
 *
 * @example
 * ```javascript
 * // Basic usage — the account API token from https://brightdata.com/cp/api_tokens
 * // (not a zone username or password)
 * const client = new bdclient({
 *     apiKey: process.env.MY_BRIGHTDATA_TOKEN,
 * });
 *
 * // Advanced configuration
 * const client = new bdclient({
 *     apiKey: process.env.MY_BRIGHTDATA_TOKEN,
 *     autoCreateZones: true,
 *     webUnlockerZone: 'my_web_zone',
 *     serpZone: 'my_serp_zone',
 *     logLevel: 'DEBUG',
 *     verbose: true,
 * });
 *
 * // Using environment variables: BRIGHTDATA_API_TOKEN (or BRIGHTDATA_API_KEY)
 * const client = new bdclient(); // Automatically uses the env var
 * ```
 */
export class bdclient {
    private _scrapeAPI: ScrapeAPI | null = null;
    private _discoverService: DiscoverService | null = null;
    private zonesAPI: ZonesAPI;
    private transport: Transport;
    private autoCreateZones: boolean;
    private webUnlockerZone: string;
    private serpZone: string;
    private logger!: ReturnType<typeof getLogger>;
    declare scrape: ScrapeRouter;
    declare search: SearchRouter;
    declare datasets: DatasetsClient;
    declare scraperStudio: ScraperStudioService;
    declare browser: BrowserService;
    declare crawler: CrawlerService;

    constructor(options?: BdClientOptions) {
        const opt = assertSchema(
            ClientOptionsSchema,
            options || {},
            'bdclient.options',
        );
        const {
            BRIGHTDATA_API_TOKEN,
            BRIGHTDATA_API_KEY,
            BRIGHTDATA_VERBOSE,
            BRIGHTDATA_WEB_UNLOCKER_ZONE,
            BRIGHTDATA_SERP_ZONE,
        } = process.env;

        const isVerbose = opt.verbose
            ? opt.verbose
            : assertSchema(
                  VerboseSchema,
                  BRIGHTDATA_VERBOSE || '0',
                  'bdclient.options.verbose',
              );

        this.logger = getLogger('client');
        setupLogger(opt.logLevel, opt.structuredLogging, isVerbose);
        this.logger.info('initializing Bright Data SDK client');

        // Resolve the API token by precedence: param → env → CLI store → error,
        // recording how it was obtained: `authSource` for the User-Agent
        // (telemetry), `origin` for messages people read.
        let raw: string;
        let origin: TokenOrigin;
        let authSource: AuthSource;
        if (opt.apiKey !== undefined) {
            // An explicitly passed '' is reported as empty, not silently skipped.
            raw = opt.apiKey;
            origin = 'the apiKey option';
            authSource = 'param';
        } else if (BRIGHTDATA_API_TOKEN || BRIGHTDATA_API_KEY) {
            // `||` (not `??`): an empty BRIGHTDATA_API_TOKEN falls through to KEY.
            origin = BRIGHTDATA_API_TOKEN
                ? 'BRIGHTDATA_API_TOKEN'
                : 'BRIGHTDATA_API_KEY';
            raw = (BRIGHTDATA_API_TOKEN || BRIGHTDATA_API_KEY)!;
            authSource = 'env';
        } else {
            const cliKey = readCliCredentials();
            if (!cliKey) {
                throw new AuthenticationError(
                    'No API token found. Run `npx @brightdata/cli login` or set ' +
                        `BRIGHTDATA_API_TOKEN. Get a token at ${API_TOKENS_URL}`,
                );
            }
            raw = cliKey;
            origin = 'the Bright Data CLI login';
            authSource = 'cli_credentials';
        }

        // Refuse only values that can never be a real token; anything else
        // goes to the API, and a rejection explains itself (see describeToken).
        const resolved = raw.trim();
        const Origin = origin.charAt(0).toUpperCase() + origin.slice(1);
        if (!resolved) {
            throw new ValidationError(
                `${Origin} is set but empty. Get a token at ${API_TOKENS_URL}`,
            );
        }
        if (isPlaceholderToken(resolved)) {
            throw new ValidationError(
                `${Origin} contains the placeholder text '${resolved}', not a real API token. ` +
                    `Get a token at ${API_TOKENS_URL}, or run \`npx @brightdata/cli login\`.`,
            );
        }
        if (resolved !== raw) {
            const lineBreak = /[\r\n]/.test(raw)
                ? ' or a line break (\\r\\n)'
                : '';
            this.logger.warning(
                `The API token from ${origin} had surrounding whitespace${lineBreak} ` +
                    'and was trimmed. If it comes from a .env file, check its line endings (use LF).',
            );
        }
        const apiKey = assertSchema(
            ApiKeySchema,
            resolved,
            'bdclient.options.apiKey',
        );
        const tokenNote = describeToken(origin, apiKey);

        // Hints stay out of this line: they are for rejection errors only.
        this.logger.info(
            `using API token from ${origin} (${maskToken(apiKey)})`,
        );
        this.logger.info('HTTP client configured with secure headers');

        this.transport = new Transport({
            apiKey,
            authSource,
            tokenNote,
            timeout: opt.timeout,
            rateLimit: opt.rateLimit,
            ratePeriod: opt.ratePeriod,
        });

        this.autoCreateZones = opt.autoCreateZones;
        this.webUnlockerZone =
            opt.webUnlockerZone ||
            BRIGHTDATA_WEB_UNLOCKER_ZONE ||
            DEFAULT_WEB_UNLOCKER_ZONE;
        this.serpZone =
            opt.serpZone || BRIGHTDATA_SERP_ZONE || DEFAULT_SERP_ZONE;

        this.zonesAPI = new ZonesAPI({ transport: this.transport });

        defineLazy(this, 'scrape', () =>
            new ScrapeRouter({ transport: this.transport }),
        );

        defineLazy(this, 'search', () =>
            new SearchRouter({
                transport: this.transport,
                zonesAPI: this.zonesAPI,
                autoCreateZones: this.autoCreateZones,
                zone: this.serpZone,
            }),
        );

        defineLazy(this, 'datasets', () =>
            new DatasetsClient({ transport: this.transport }),
        );

        defineLazy(this, 'scraperStudio', () =>
            new ScraperStudioService({ transport: this.transport }),
        );

        defineLazy(this, 'browser', () => {
            const username =
                opt.browserUsername ||
                process.env.BRIGHTDATA_BROWSERAPI_USERNAME;
            const password =
                opt.browserPassword ||
                process.env.BRIGHTDATA_BROWSERAPI_PASSWORD;

            if (!username || !password) {
                throw new ValidationError(
                    'Browser API requires credentials. Pass browserUsername and browserPassword to the client, ' +
                        'or set BRIGHTDATA_BROWSERAPI_USERNAME and BRIGHTDATA_BROWSERAPI_PASSWORD environment variables.',
                );
            }

            return new BrowserService({
                username,
                password,
                host: opt.browserHost,
                port: opt.browserPort,
            });
        });

        defineLazy(this, 'crawler', () => {
            const snapshotOps = new SnapshotAPI({ transport: this.transport });
            return new CrawlerService({
                transport: this.transport,
                snapshotOps,
            });
        });
    }

    private get scrapeAPI(): ScrapeAPI {
        if (!this._scrapeAPI) {
            this._scrapeAPI = new ScrapeAPI({
                transport: this.transport,
                zonesAPI: this.zonesAPI,
                autoCreateZones: this.autoCreateZones,
                zone: this.webUnlockerZone,
            });
        }
        return this._scrapeAPI;
    }

    private get discoverService(): DiscoverService {
        if (!this._discoverService) {
            this._discoverService = new DiscoverService({
                transport: this.transport,
            });
        }
        return this._discoverService;
    }

    /**
     * Scrape a single URL using Bright Data Web Unlocker API
     *
     * Bypasses anti-bot protection and returns website content
     *
     * @example
     * ```javascript
     * // Simple scraping (returns HTML)
     * const html = await client.scrapeUrl('https://example.com');
     *
     * // Get structured JSON data
     * const data = await client.scrapeUrl('https://example.com', {
     *     format: 'json'
     * });
     *
     * // Advanced options
     * const result = await client.scrapeUrl('https://example.com', {
     *     method: 'GET',                 // 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'
     *     country: 'us',                 // 'us' | 'gb' | 'de' | 'jp' etc.
     *     format: 'raw',                 // 'raw' | 'json'
     *     dataFormat: 'markdown',        // 'html' | 'markdown' | 'screenshot'
     *     timeout: 30000,                // 5000-300000 milliseconds
     *     zone: 'my_custom_zone'         // Custom zone name
     * });
     *
     * // E-commerce scraping
     * const productData = await client.scrapeUrl('https://amazon.com/dp/B123', {
     *     format: 'json',
     *     country: 'us'
     * });
     * ```
     */
    // prettier-ignore
    async scrapeUrl(url: string, opts?: ScrapeJSONOptions): Promise<SingleJSONResponse>;
    // prettier-ignore
    async scrapeUrl(url: string, opts?: ScrapeOptions): Promise<SingleRawResponse>;
    // prettier-ignore
    async scrapeUrl(url: string[], opts?: ScrapeJSONOptions): Promise<BatchJSONResponse>;
    // prettier-ignore
    async scrapeUrl(url: string[], opts?: ScrapeOptions): Promise<BatchRawResponse>;
    async scrapeUrl(
        url: string | string[],
        options: ScrapeOptions | ScrapeJSONOptions = {},
    ): Promise<AnyResponse> {
        const label = 'bdclient.scrapeUrl.';
        const safeUrl = assertSchema(URLParamSchema, url, `${label}url`);
        const safeOptions = assertSchema(
            ScrapeOptionsSchema,
            options,
            `${label}options`,
        );

        this.logger.info(
            'starting scrape operation for ' +
                `${Array.isArray(url) ? url.length : 1} URL(s)`,
        );

        return Array.isArray(safeUrl)
            ? this.scrapeAPI.handle(safeUrl, safeOptions)
            : this.scrapeAPI.handle(safeUrl, safeOptions);
    }
    /**
     * Write content to a local file
     *
     * Saves scraped data or search results to disk in various formats
     *
     * @example
     * ```javascript
     * // Save scraped data as JSON
     * const data = await client.scrapeUrl('https://example.com');
     * const filePath = await client.saveResults(data, {
     *     filename: 'scraped_data.json',
     *     format: 'json',
     * });
     *
     * // Auto-generate filename
     * const filePath = await client.saveResults(data);
     * // Creates: brightdata_content_1758705609651.json
     *
     * // Save as plain text
     * const html = await client.scrapeUrl('https://example.com');
     * const txtPath = await client.saveResults(html, {
     *     filename: 'page.txt',
     *     format: 'txt',
     * });
     *
     * // Different formats
     *  await client.saveResults(data, {
     *     filename: 'data.json',
     *     format: 'json', // JSON format
     * });
     *  await client.saveResults(data, {
     *      filename: 'data.txt',
     *      format: 'txt', // Text format
     *  });
     * ```
     */
    async saveResults(content: AnyResponse, options: SaveOptions = {}) {
        if (!content) {
            throw new ValidationError('content is required');
        }

        const { format, filename } = assertSchema(SaveOptionsSchema, options);
        const fname = getFilename(filename, format);
        this.logger.info(`saving ${fname}`);
        const data = stringifyResults(content, format);
        return await writeContent(data, fname);
    }
    /**
     * List all active zones in your Bright Data account
     *
     * Retrieves information about available proxy zones and their status
     *
     * @example
     * ```javascript
     * // List all zones
     * const zones = await client.listZones();
     *
     * // Process zone information
     * for (let zone of zones) {
     *     console.log(`Zone: ${zone.name}`);
     *     console.log(`Type: ${zone.type}`);
     *     console.log(`Status: ${zone.status}`);
     *     console.log(`IPs: ${zone.ips}`);
     *     console.log(`Bandwidth: ${zone.bandwidth}`);
     *     console.log('---');
     * };
     *
     * // Find specific zone
     * const webZone = zones.find(z => z.name === 'web_unlocker_1');
     * if (webZone) {
     *     console.log(`Found zone: ${webZone.name}, Status: ${webZone.status}`);
     * }
     *
     * // Check zone availability
     * const activeZones = zones.filter(z => z.status === 'active');
     * console.log(`Active zones: ${activeZones.length}`);
     * ```
     */
    async listZones(): Promise<ZoneInfo[]> {
        return await this.zonesAPI.listZones();
    }

    /**
     * Search the web with AI-powered relevance ranking.
     * Triggers a search, polls until complete, returns results.
     *
     * @example
     * ```javascript
     * const result = await client.discover('AI trends 2026', {
     *     intent: 'latest technology developments',
     *     includeContent: true,
     * });
     * for (const item of result.data) {
     *     console.log(`[${item.relevance_score}] ${item.title}`);
     * }
     * ```
     */
    async discover(query: string, opts?: DiscoverOptions): Promise<DiscoverResult> {
        return this.discoverService.search(query, opts);
    }

    /**
     * Trigger a discover search and return a job for manual polling.
     *
     * @example
     * ```javascript
     * const job = await client.discoverTrigger('market research SaaS', {
     *     intent: 'competitor pricing',
     * });
     * await job.wait({ timeout: 60_000 });
     * const data = await job.fetch();
     * ```
     */
    async discoverTrigger(query: string, opts?: DiscoverOptions): Promise<DiscoverJob> {
        return this.discoverService.trigger(query, opts);
    }

    async close(): Promise<void> {
        await this.transport.close();
    }

    async [Symbol.asyncDispose](): Promise<void> {
        await this.close();
    }
}
