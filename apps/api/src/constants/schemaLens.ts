/**
 * Schema lenses: how a client names the schema version it was built against. Delivery
 * reads take the query parameter (CDNs key on the URL and ignore `Vary`), every other request the header.
 */
export const SCHEMA_VERSION_QUERY_PARAMETER = 'schemaVersion';

/** The request header (lower case, as Node exposes it); docs spell it `Shapio-Schema-Version`. */
export const SCHEMA_VERSION_HEADER = 'shapio-schema-version';

/** On every delivery response: `<schemaId>:<version>` of the schema the instance serves now. */
export const SCHEMA_VERSION_CURRENT_HEADER = 'Shapio-Schema-Version-Current';

/**
 * The API routes (below the API prefix) that read a schema version: delivery, preview, snapshots and the
 * generated contracts, by prefix, and GraphQL by exact path (its playground below it is an admin page, never
 * lensed). Elsewhere the parameter and header mean nothing and are left alone.
 */
export const SCHEMA_LENS_ROUTE_PREFIXES = ['content/', 'preview/', 'snapshots/', 'docs/'] as const;

/** The exact API paths (below the API prefix) that read a schema version: the GraphQL endpoint. */
export const SCHEMA_LENS_ROUTE_PATHS = ['graphql', 'graphql/'] as const;

/**
 * The shape of a `<schemaId>:<version>` token: the schema ID (ASCII letters, digits and hyphens), a colon, and up to
 * ten digits. The groups capture the two parts.
 */
export const SCHEMA_VERSION_TOKEN_PATTERN = /^([0-9A-Za-z-]+):([0-9]{1,10})$/;

/** `<schemaId>:<version>`, as `shapio types generate` writes `SCHEMA_VERSION`. */
export const schemaVersionToken = (schemaId: string, version: number): string => `${schemaId}:${version}`;
