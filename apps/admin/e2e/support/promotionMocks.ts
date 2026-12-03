import { randomUUID } from 'node:crypto';
import type { Page, Route } from '@playwright/test';

/**
 * Response bodies for states a two-server run doesn't produce (a refused or empty pull, a rate limit, a
 * restricted or stale dry run...), shaped exactly as the route schemas in
 * apps/api/src/routes/admin/{environments,promotions,changeSets}/schemas.ts send them, for `page.route`.
 */

const hex = (digit: string) => digit.repeat(64);
export const pinOf = (digit: string) => `pin:${hex(digit)}`;
const digestOf = (digit: string) => `sha256:${hex(digit)}`;
const NOW = '2026-12-02T09:00:00.000Z';

/** The error shape every endpoint answers with (`ErrorResponseSchema`). */
export const errorBody = (code: string, message: string, details?: unknown) => ({
  error: { code, message, ...(details === undefined ? {} : { details }) },
});

/** Answers a routed request with `status` and a JSON body. */
export const fulfillJson = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

/** One upstream set as `GET /environments/:id/incoming` lists it, not pulled here. */
export const incomingSet = (id: string, title: string) => ({
  id,
  title,
  shippedAt: NOW,
  shippedSeq: 41,
  counts: { entries: 3, schema: 1 },
  promotedFrom: null,
  pulled: null,
});

type PlanEntry = {
  entryId: string;
  modelId: string;
  modelApiKey: string | null;
  title: string | null;
  status: 'added' | 'updated' | 'unchanged' | 'conflict' | 'restricted';
  reason: string | null;
  detail: string | null;
  targetPin: string | null;
};

/** An entry locale of a dry run (`EntryPlanItemSchema`). */
export const planEntry = (entry: PlanEntry) => ({
  entryId: entry.entryId,
  upstreamEntryId: entry.entryId,
  modelId: entry.modelId,
  modelApiKey: entry.modelApiKey,
  title: entry.title,
  locale: 'en',
  upstreamLocale: 'en',
  action: 'publish',
  status: entry.status,
  reason: entry.reason,
  detail: entry.detail,
  targetPin: entry.targetPin,
  overwrite: false,
  draftKept: false,
  fields:
    entry.status === 'restricted'
      ? []
      : [
          {
            fieldId: 'title',
            apiKey: 'title',
            label: 'Title',
            type: 'string',
            before: 'Here',
            after: entry.title,
            summary: { before: 'Here', after: entry.title },
          },
        ],
});

/** A definition of a dry run (`DefinitionPlanItemSchema`) whose upstream version was chosen out of date. */
export const staleDefinition = (definition: Record<string, unknown> & { id: string; apiKey: string }) => ({
  id: definition.id,
  kind: 'collection',
  scope: 'site',
  apiKey: definition.apiKey,
  action: 'conflict',
  reason: 'staleOverwrite',
  baseVersion: 1,
  breaking: false,
  destructive: false,
  changes: [],
  olderClientsEffects: [],
  issues: [],
  before: definition,
  after: { ...definition, label: `${String(definition.label)} (upstream)` },
  dependency: true,
  targetPin: pinOf('d'),
  overwrite: false,
});

type DryRunOptions = {
  upstreamUrl: string;
  set: { id: string; title: string };
  definitions?: unknown[];
  entries?: unknown[];
  refused?: unknown[];
};

/** `POST /environments/:id/dry-run`: the plan, and no set here holding it. */
export const dryRunBody = ({
  upstreamUrl,
  set,
  definitions = [],
  entries = [],
  refused = [],
}: DryRunOptions) => ({
  upstream: {
    url: upstreamUrl,
    siteKey: 'default',
    shapioVersion: '0.10.0',
    schemaVersion: 'schema:7',
    changeSet: {
      id: set.id,
      title: set.title,
      description: '',
      shippedSeq: 41,
      shippedAt: NOW,
      promotedFrom: null,
    },
  },
  bundleDigest: digestOf('a'),
  definitions,
  entries,
  media: { files: [], folders: 0, conflicts: [] },
  permissions: { refused },
  acknowledgements: { breaking: false, destructive: false },
  olderClients: { versions: [], truncated: false },
  target: { schemaVersion: 12, snapshot: 9, openSetsTouchingSameDefinitions: [] },
  conflicts: 1,
  ok: false,
  alreadyPulled: null,
});

type PromotionOptions = {
  environmentId: string;
  environmentName: string;
  set: { id: string; title: string };
  status: 'refused' | 'done';
  plan: unknown;
  nothingToChange?: boolean;
};

/** One pull (`PromotionSchema`), finished. */
export const promotionBody = ({
  environmentId,
  environmentName,
  set,
  status,
  plan,
  nothingToChange = false,
}: PromotionOptions) => ({
  id: randomUUID(),
  environmentId,
  environmentName,
  upstreamChangeSetId: set.id,
  upstreamTitle: set.title,
  status,
  overwrite: [],
  plan,
  error: status === 'refused' ? { code: 'PROMOTION_REFUSED', message: 'The pull found conflicts.' } : null,
  changeSetId: null,
  nothingToChange,
  requestedBy: null,
  requestedByToken: null,
  createdAt: NOW,
  updatedAt: NOW,
  finishedAt: NOW,
});

/** What a pull keeps of its plan (`PromotionPlanSummarySchema`). */
export const planSummary = ({
  conflicts,
  restrictedEntries,
}: {
  conflicts: number;
  restrictedEntries: number;
}) => ({
  bundleDigest: digestOf('b'),
  ok: conflicts === 0 && restrictedEntries === 0,
  conflicts,
  definitions: [],
  entries: [],
  restrictedEntries,
  media: { files: 0, folders: 0, conflicts: [] },
  permissions: { refused: [] },
});

/**
 * Routes the Incoming screen of one environment to a mocked upstream set: its list, its dry run (`dryRun`
 * answers with a status and body), and the environment's pulls. Returns the function that removes the routes.
 */
export const routeIncoming = async (
  page: Page,
  environmentId: string,
  mocks: {
    set: { id: string; title: string };
    dryRun: () => { status: number; body: unknown };
    promotions?: unknown[];
  },
) => {
  const incoming = new RegExp(`/api/admin/environments/${environmentId}/incoming`);
  const dryRun = new RegExp(`/api/admin/environments/${environmentId}/dry-run$`);
  const promotions = /\/api\/admin\/promotions\?/;
  await page.route(incoming, (route) =>
    fulfillJson(route, 200, { items: [incomingSet(mocks.set.id, mocks.set.title)], nextCursor: null }),
  );
  await page.route(dryRun, (route) => {
    const { status, body } = mocks.dryRun();
    return fulfillJson(route, status, body);
  });
  await page.route(promotions, (route) =>
    route.request().method() === 'GET'
      ? fulfillJson(route, 200, { items: mocks.promotions ?? [] })
      : route.fallback(),
  );
  return async () => {
    await page.unroute(incoming);
    await page.unroute(dryRun);
    await page.unroute(promotions);
  };
};
