import type {
  Environment,
  EnvironmentTestResult,
  IncomingPage,
  PromotedFrom,
  Promotion,
  PromotionDryRun,
  PromotionPlanDefinition,
} from '@shapio/client';

/**
 * Typed responses of the environment and promotion routes for component
 * tests, shaped as their TypeBox schemas (`routes/admin/{environments,promotions}/schemas.ts`).
 */

const hash = (digit: string) => `sha256:${digit.repeat(64)}`;
const pin = (digit: string) => `pin:${digit.repeat(64)}`;

export const STAGING: Environment = {
  id: '6f1c2f8e-2b8a-4d4e-9a35-0c1d2e3f4a51',
  name: 'Staging',
  position: 0,
  url: 'https://staging.example.com',
  upstreamSiteKey: 'main',
  hasSecret: true,
  secretEnvRef: null,
  secretUnreadable: false,
  allowPrivateNetwork: false,
  enabled: true,
  createdBy: null,
  createdAt: '2026-11-30T10:00:00.000Z',
  updatedAt: '2026-11-30T10:00:00.000Z',
  version: 1,
};

export const DEV: Environment = {
  ...STAGING,
  id: '0b6f9a77-31d2-4e0e-8f4c-7d3c1b2a9e10',
  name: 'Dev',
  position: 1,
  url: 'http://127.0.0.1:4500',
  upstreamSiteKey: 'main',
  secretEnvRef: 'SHAPIO_DEV_PULL_TOKEN',
  allowPrivateNetwork: true,
  enabled: false,
  version: 3,
};

export const TEST_PASSED_WITH_WARNING: EnvironmentTestResult = {
  ok: true,
  upstream: {
    shapioVersion: '0.10.0',
    workspace: { key: 'main', name: 'Main' },
    schemaVersion: 'schema-1:42',
    snapshot: 118,
    exportOnly: false,
  },
  checks: [
    { name: 'reach', ok: true, level: 'error', code: null, message: 'The upstream answered' },
    { name: 'version', ok: true, level: 'error', code: null, message: 'Both run Shapio 0.10' },
    { name: 'workspace', ok: true, level: 'error', code: null, message: 'Workspace main' },
    {
      name: 'exportOnly',
      ok: false,
      level: 'warning',
      code: null,
      message: 'This token can do more than pull shipped change sets. Use a role that holds only that.',
    },
  ],
};

export const TEST_VERSION_MISMATCH: EnvironmentTestResult = {
  ok: false,
  upstream: { ...TEST_PASSED_WITH_WARNING.upstream!, shapioVersion: '0.11.1', exportOnly: true },
  checks: [
    { name: 'reach', ok: true, level: 'error', code: null, message: 'The upstream answered' },
    {
      name: 'version',
      ok: false,
      level: 'error',
      code: 'PROMOTION_VERSION_MISMATCH',
      message:
        'The upstream runs Shapio 0.11.1; this instance runs 0.10.0. Both must run the same 0.x version to pull.',
    },
    { name: 'workspace', ok: true, level: 'error', code: null, message: 'Workspace main' },
    { name: 'exportOnly', ok: true, level: 'warning', code: null, message: 'The token can only export' },
  ],
};

const SPRING_ID = 'a1d4c5e6-7f80-4912-a3b4-c5d6e7f80912';
const PRICING_ID = 'b2e5d6f7-8091-4a23-b4c5-d6e7f8091a23';
const LEGAL_ID = 'c3f6e7f8-9102-4b34-c5d6-e7f8091a2b34';

/** A set staging pulled from dev and shipped there: its provenance names dev as the origin. */
export const FROM_DEV: PromotedFrom = {
  origin: {
    environmentName: null,
    url: 'https://dev.example.com',
    siteKey: 'main',
    changeSetId: 'd4a7f8a9-0213-4c45-d6e7-f8091a2b3c45',
    title: 'Spring launch',
    shippedSeq: 57,
  },
  via: [],
  promotionId: 'e5b8a9b0-1324-4d56-e7f8-091a2b3c4d56',
  bundleDigest: hash('a'),
};

export const INCOMING_PAGE: IncomingPage = {
  items: [
    {
      id: SPRING_ID,
      title: 'Spring launch',
      shippedAt: '2026-12-02T08:30:00.000Z',
      shippedSeq: 121,
      counts: { entries: 2, schema: 2 },
      promotedFrom: FROM_DEV,
      pulled: null,
    },
    {
      id: PRICING_ID,
      title: 'Pricing page copy',
      shippedAt: '2026-12-01T15:10:00.000Z',
      shippedSeq: 119,
      counts: { entries: 2, schema: 0 },
      promotedFrom: null,
      pulled: { changeSetId: 'f6c9b0c1-2435-4e67-f809-1a2b3c4d5e67', status: 'open' },
    },
    {
      id: LEGAL_ID,
      title: 'Legal footer',
      shippedAt: '2026-11-28T11:00:00.000Z',
      shippedSeq: 112,
      counts: { entries: 1, schema: 0 },
      promotedFrom: null,
      pulled: null,
    },
  ],
  nextCursor: null,
};

export const ARTICLE_ID = '17b2c3d4-e5f6-4a07-b8c9-d0e1f2a3b4c5';
export const HOME_ID = '28c3d4e5-f6a7-4b18-a9d0-e1f2a3b4c5d6';

const ARTICLE_MODEL_ID = '39d4e5f6-a7b8-4c29-90e1-f2a3b4c5d6e7';
const HOME_MODEL_ID = '5bf6a7b8-c9d0-4e4b-a2a3-b4c5d6e7f809';
const TITLE_FIELD_ID = '4ae5f6a7-b8c9-4d3a-a1f2-a3b4c5d6e7f7';
const HERO_FIELD_ID = '4ae5f6a7-b8c9-4d3a-a1f2-a3b4c5d6e7f8';

/** The smallest definitions `parseDefinition` accepts: the dry run diffs them itself. */
const ARTICLE_BEFORE = {
  id: ARTICLE_MODEL_ID,
  kind: 'collection',
  apiKey: 'article',
  pluralApiKey: 'articles',
  label: 'Article',
  fields: [{ id: TITLE_FIELD_ID, apiKey: 'title', label: 'Title', type: 'string' }],
};
const ARTICLE_AFTER = {
  ...ARTICLE_BEFORE,
  fields: [
    ...ARTICLE_BEFORE.fields,
    { id: HERO_FIELD_ID, apiKey: 'hero', label: 'Hero image', type: 'media' },
  ],
};

export const SPRING_PLAN: PromotionDryRun = {
  alreadyPulled: null,
  upstream: {
    url: 'https://staging.example.com',
    siteKey: 'main',
    shapioVersion: '0.10.0',
    schemaVersion: 'schema-1:42',
    changeSet: {
      id: SPRING_ID,
      title: 'Spring launch',
      description: 'New hero field and the launch article.',
      shippedSeq: 121,
      shippedAt: '2026-12-02T08:30:00.000Z',
      promotedFrom: FROM_DEV,
    },
  },
  bundleDigest: hash('c'),
  definitions: [
    {
      id: ARTICLE_MODEL_ID,
      kind: 'collection',
      scope: 'site',
      apiKey: 'article',
      action: 'update',
      reason: null,
      baseVersion: 3,
      breaking: false,
      destructive: false,
      changes: [{ kind: 'field.added', fieldId: HERO_FIELD_ID, breaking: false, destructive: false }],
      olderClientsEffects: ['transparent'],
      issues: [],
      before: ARTICLE_BEFORE,
      after: ARTICLE_AFTER,
      dependency: false,
      targetPin: pin('e'),
      overwrite: false,
    },
    {
      id: HOME_MODEL_ID,
      kind: 'singleton',
      scope: 'site',
      apiKey: 'homepage',
      action: 'skip',
      reason: 'alreadyApplied',
      baseVersion: 2,
      breaking: false,
      destructive: false,
      changes: [],
      olderClientsEffects: [],
      issues: [],
      before: null,
      after: null,
      dependency: false,
      targetPin: pin('f'),
      overwrite: false,
    },
  ],
  entries: [
    {
      entryId: ARTICLE_ID,
      upstreamEntryId: ARTICLE_ID,
      modelId: ARTICLE_MODEL_ID,
      modelApiKey: 'article',
      title: 'We are launching',
      locale: 'en',
      upstreamLocale: 'en',
      action: 'publish',
      status: 'added',
      reason: null,
      detail: null,
      targetPin: pin('0'),
      overwrite: false,
      draftKept: false,
      fields: [
        {
          fieldId: TITLE_FIELD_ID,
          apiKey: 'title',
          label: 'Title',
          type: 'string',
          before: null,
          after: 'We are launching',
          summary: { before: null, after: 'We are launching' },
        },
        {
          fieldId: 'f-body',
          apiKey: 'body',
          label: 'Body',
          type: 'richtext',
          before: null,
          after: {
            format: 'shapio-richtext',
            version: 1,
            doc: {
              type: 'doc',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Two seasons.' }] }],
            },
          },
          summary: { before: null, after: 'Two seasons.' },
        },
        {
          fieldId: 'f-cover',
          apiKey: 'cover',
          label: 'Cover',
          type: 'media',
          before: null,
          after: '6a07b8c9-d0e1-4f5c-a3b4-c5d6e7f8091b',
          summary: { before: null, after: 'hero.jpg' },
        },
      ],
    },
    {
      entryId: HOME_ID,
      upstreamEntryId: HOME_ID,
      modelId: HOME_MODEL_ID,
      modelApiKey: 'homepage',
      title: null,
      locale: 'en',
      upstreamLocale: 'en',
      action: 'publish',
      status: 'conflict',
      reason: 'changedOnTarget',
      detail: null,
      targetPin: pin('b'),
      overwrite: false,
      draftKept: true,
      fields: [
        {
          fieldId: 'f-headline',
          apiKey: 'headline',
          label: 'Headline',
          type: 'string',
          before: 'Welcome, winter visitors',
          after: 'Spring is here',
          summary: { before: 'Welcome, winter visitors', after: 'Spring is here' },
        },
      ],
    },
  ],
  media: {
    files: [
      {
        assetId: '6a07b8c9-d0e1-4f5c-a3b4-c5d6e7f8091b',
        filename: 'hero.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 482_133,
      },
    ],
    folders: 0,
    conflicts: [],
  },
  permissions: { refused: [] },
  acknowledgements: { breaking: true, destructive: false },
  olderClients: { versions: [], truncated: false },
  target: {
    schemaVersion: 88,
    snapshot: 204,
    openSetsTouchingSameDefinitions: [
      { id: '6c07b8c9-d0e1-4f5c-a3b4-c5d6e7f8091a', title: 'Article tags', definitionId: ARTICLE_MODEL_ID },
    ],
  },
  conflicts: 1,
  ok: false,
};

/**
 * A definition the set's entries need that differs here (`definitionDiffers`): the dry run offers the upstream's
 * version, sent back as `{ definitionId, targetPin }`.
 */
export const DIFFERING_DEPENDENCY: PromotionPlanDefinition = {
  ...SPRING_PLAN.definitions[0]!,
  action: 'conflict',
  reason: 'definitionDiffers',
  baseVersion: 3,
  dependency: true,
  targetPin: pin('9'),
};

/** The provenance an arrived set carries here: pulled from staging, which had pulled it from dev. */
export const ARRIVED_FROM: PromotedFrom = {
  origin: FROM_DEV.origin,
  via: [
    {
      environmentName: 'Staging',
      url: 'https://staging.example.com',
      siteKey: 'main',
      changeSetId: SPRING_ID,
      title: 'Spring launch',
      shippedSeq: 121,
    },
  ],
  promotionId: 'e5b8a9b0-1324-4d56-a7f8-091a2b3c4d57',
  bundleDigest: hash('c'),
};

/** A pull that has started downloading. */
export const RUNNING_PULL: Promotion = {
  id: '7d18c9d0-e1f2-4a6d-b4c5-d6e7f8091a2b',
  environmentId: STAGING.id,
  environmentName: 'Staging',
  upstreamChangeSetId: LEGAL_ID,
  upstreamTitle: 'Legal footer',
  status: 'fetching',
  overwrite: [],
  plan: null,
  error: null,
  changeSetId: null,
  nothingToChange: false,
  requestedBy: '8e29d0e1-f2a3-4b7e-a5d6-e7f8091a2b3c',
  requestedByToken: null,
  createdAt: '2026-12-02T09:58:00.000Z',
  updatedAt: '2026-12-02T09:58:10.000Z',
  finishedAt: null,
};

/** The pull that created an arrived set: production pulled it from staging, which had pulled it from dev. */
export const DONE_PULL: Promotion = {
  ...RUNNING_PULL,
  id: 'e5b8a9b0-1324-4d56-a7f8-091a2b3c4d57',
  upstreamChangeSetId: SPRING_ID,
  upstreamTitle: 'Spring launch',
  status: 'done',
  overwrite: [{ entryId: HOME_ID, locale: 'en', targetPin: pin('b') }],
  plan: {
    bundleDigest: SPRING_PLAN.bundleDigest,
    ok: true,
    conflicts: 0,
    definitions: [],
    entries: SPRING_PLAN.entries.map(({ entryId, modelId, locale, action, status }) => ({
      entryId,
      modelId,
      locale,
      action,
      status,
    })),
    restrictedEntries: 0,
    media: { files: SPRING_PLAN.media.files.length, folders: 0, conflicts: [] },
    permissions: { refused: [] },
  },
  changeSetId: 'f6c9b0c1-2435-4e67-a809-1a2b3c4d5e67',
  finishedAt: '2026-12-02T09:59:00.000Z',
};
