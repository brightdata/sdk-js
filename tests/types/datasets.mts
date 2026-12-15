// Compiled against the published declaration shape by the post-build smoke script.
import type { bdclient } from '@brightdata/sdk';
import type { DatasetMetadata } from '@brightdata/sdk/datasets';

declare const client: bdclient;
const metadata: DatasetMetadata =
    await client.datasets.instagramProfiles.getMetadata();
const fieldType: string | undefined = metadata.fields.url?.type;
const pii: boolean | undefined = metadata.fields.url?.pii;

// @ts-expect-error Fields are keyed by name, not an array.
metadata.fields.map(() => {});
