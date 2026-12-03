import { selectOverwrites, type OverwritePick, type ShapioClient } from '@shapio/client';
import { z } from 'zod';
import type { ToolContext } from '../context.js';
import { runTool } from './results.js';

const READ_ONLY = { readOnlyHint: true, openWorldHint: true } as const;

const ENVIRONMENT = z
  .string()
  .min(1)
  .describe("The environment's name (as environments_list shows it) or ID");

/** An environment of the workspace by ID or name (case ignored); throws a message the agent can act on. */
const findEnvironment = async (client: ShapioClient, ref: string) => {
  const environments = await client.admin.environments.list();
  const wanted = ref.trim().toLowerCase();
  const found =
    environments.find((environment) => environment.id === ref) ??
    environments.find((environment) => environment.name.toLowerCase() === wanted);
  if (!found) {
    const known = environments.map((environment) => environment.name).join(', ') || '(none)';
    throw new Error(`No environment named "${ref}" in this workspace. Known: ${known}`);
  }
  return found;
};

type PickedEntry = { entryId: string; locale?: string | undefined };

const nameOf = (pick: OverwritePick) => {
  if ('definition' in pick) {
    return `content type ${pick.definition}`;
  }
  return `entry ${pick.locale === undefined ? pick.entryId : `${pick.entryId}/${pick.locale}`}`;
};

/**
 * The dry run, again with the pins of the picked overwrites (entries and content types) when there are any;
 * picks the plan does not hold, or that do not differ here, are refused.
 */
const planPull = async (
  client: ShapioClient,
  environmentId: string,
  changeSetId: string,
  entries: readonly PickedEntry[],
  definitions: readonly string[],
) => {
  const first = await client.admin.environments.dryRun(environmentId, { changeSetId });
  const picks: OverwritePick[] = [
    ...entries.map((pick): OverwritePick =>
      pick.locale === undefined ? { entryId: pick.entryId } : { entryId: pick.entryId, locale: pick.locale },
    ),
    ...definitions.map((definition): OverwritePick => ({ definition })),
  ];
  // Already pulled: the plan is empty, so there is nothing to choose.
  if (picks.length === 0 || first.alreadyPulled) {
    return { plan: first, overwrite: [] };
  }
  const selection = selectOverwrites(first, picks);
  const refused = [...selection.missing, ...selection.unchanged];
  if (refused.length > 0) {
    throw new Error(
      `Nothing to take from the upstream for: ${refused.map(nameOf).join(', ')}. Only entries in conflict ` +
        "with reason changedOnTarget or missingOnTarget (overwrite) and content types the set's entries need " +
        'with reason definitionDiffers (useUpstream) can be chosen.',
    );
  }
  const plan = await client.admin.environments.dryRun(environmentId, {
    changeSetId,
    overwrite: selection.overwrite,
  });
  return { plan, overwrite: selection.overwrite };
};

/**
 * Pulling change sets from another instance (environments): an environment is an upstream instance and workspace
 * this workspace pulls shipped change sets from. A pull brings a set here as an open change set, which ships
 * through this workspace's own review and approval, so agents may pull (with `confirm`) but never ship.
 */
export const registerPromotionTools = ({ server, client }: ToolContext) => {
  server.registerTool(
    'environments_list',
    {
      title: 'List environments',
      description:
        'The environments this workspace pulls change sets from: name, upstream URL, upstream workspace key, ' +
        'and whether a read token is set (the token itself is never shown).',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => runTool(() => client.admin.environments.list()),
  );

  server.registerTool(
    'environments_incoming',
    {
      title: 'List incoming change sets',
      description:
        'The shipped change sets an environment offers to pull, newest first, each marked pulled (with the ' +
        'change set it arrived as here) or not. Pass nextCursor back as cursor for older sets.',
      inputSchema: z.object({ environment: ENVIRONMENT, cursor: z.string().optional() }),
      annotations: READ_ONLY,
    },
    ({ environment, cursor }) =>
      runTool(async () => {
        const found = await findEnvironment(client, environment);
        return client.admin.environments.incoming(found.id, cursor ? { cursor } : {});
      }),
  );

  server.registerTool(
    'change_sets_pull',
    {
      title: 'Pull a change set from an environment',
      description:
        "Without confirm: a dry run of pulling one of the environment's shipped change sets (schema and entry " +
        'changes, conflicts with field diffs (each field with its type and a readable summary of both sides), ' +
        'missing rights, what shipping it here will ask for). Writes ' +
        'nothing. With confirm: true, and only when the person you work for asked for it, pulls it: it arrives ' +
        'as an open change set to review and ship here. A pull with conflicts is refused unless each conflicting ' +
        'entry with reason changedOnTarget or missingOnTarget is listed in overwrite, which replaces (or creates) ' +
        "this workspace's content with the upstream's, and each content type the set's entries need that differs here (reason definitionDiffers, " +
        "listed with dependency: true) is listed in useUpstream, which updates it to the upstream's version. " +
        'Other conflicts are fixed first, here or upstream (homeElsewhere: shared entries are pulled into their ' +
        'home workspace; deletedOnTarget: duplicate the entry upstream and pull a set that publishes the copy; ' +
        'staleOverwrite: run the dry run again). Entries with status restricted are ones you cannot read in full ' +
        'here: the plan says nothing else about them and you cannot pull the set. When a change set here ' +
        'already holds it, the result is only alreadyPulled (its ID and status): nothing to pull again. ' +
        'PROMOTION_DRY_RUN_BUSY: wait details.retryAfter seconds (or until your other dry run ends). ' +
        'PROMOTION_UPSTREAM_BUSY means the ' +
        'upstream is rate limiting: wait details.retryAfter seconds. Returns the pull; follow it with ' +
        'change_sets_pull_status.',
      inputSchema: z.object({
        environment: ENVIRONMENT,
        changeSetId: z
          .string()
          .min(1)
          .describe("The change set's ID on the environment (environments_incoming)"),
        overwrite: z
          .array(
            z.object({
              entryId: z.string().min(1),
              locale: z.string().optional().describe('Omit to overwrite each of its locales in the plan'),
            }),
          )
          .optional()
          .describe("Entries whose content here should be replaced by the upstream's"),
        useUpstream: z
          .array(z.string().min(1))
          .optional()
          .describe(
            "API IDs (or IDs) of content types the set's entries need whose upstream version should replace this " +
              "workspace's",
          ),
        confirm: z.boolean().optional().describe('true pulls; anything else only runs the dry run'),
      }),
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    ({ environment, changeSetId, overwrite, useUpstream, confirm }) =>
      runTool(async () => {
        const found = await findEnvironment(client, environment);
        const planned = await planPull(client, found.id, changeSetId, overwrite ?? [], useUpstream ?? []);
        if (planned.plan.alreadyPulled) {
          // The plan is empty then: only the set here that holds it matters.
          return { pulled: false, alreadyPulled: planned.plan.alreadyPulled };
        }
        if (confirm !== true || !planned.plan.ok) {
          return { pulled: false, plan: planned.plan };
        }
        const promotion = await client.admin.promotions.pull({
          environmentId: found.id,
          changeSetId,
          ...(planned.overwrite.length > 0 ? { overwrite: planned.overwrite } : {}),
        });
        return { pulled: true, promotion };
      }),
  );

  server.registerTool(
    'change_sets_pull_status',
    {
      title: 'Follow a pull',
      description:
        'One pull by its ID: its status (queued, fetching, planning, transferring, creating, then done, refused, ' +
        'failed, or canceled), the change set it arrived as (changeSetId, when done; null with nothingToChange: ' +
        'true when everything was already as the set leaves it here, so no change set was needed), a summary ' +
        'of its plan (IDs and statuses only; entries you cannot read in full are counted in restrictedEntries), ' +
        'and its error.',
      inputSchema: z.object({ promotionId: z.string().min(1) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ promotionId }) => runTool(() => client.admin.promotions.get(promotionId)),
  );
};
