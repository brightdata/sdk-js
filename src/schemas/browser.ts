import { z } from 'zod';

const CountrySchema = z
    .string()
    .length(2, 'country code must be exactly 2 characters')
    .transform((v) => v.toLowerCase())
    .optional();

export const BrowserConnectOptionsSchema = z.object({
    country: CountrySchema,
});

export type BrowserConnectOptions = z.input<typeof BrowserConnectOptionsSchema>;

const ZONE_REQUIRED =
    'zone is required: pass the name of your Browser API zone, e.g. { zone: "my_browser_zone" }';

export const BrowserResolveOptionsSchema = z.object({
    zone: z
        .string({ error: ZONE_REQUIRED })
        .trim()
        .min(1, ZONE_REQUIRED)
        .regex(/^[A-Za-z0-9_-]+$/, 'zone name contains invalid characters'),
    country: CountrySchema,
});

export type BrowserResolveOptions = z.input<typeof BrowserResolveOptionsSchema>;
