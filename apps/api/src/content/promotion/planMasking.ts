import type { ChangeSetServiceContext } from '../../services/changeSets.js';
import { canReadDefinition } from '../../services/schemaAccess.js';
import type { PromotionPlanView } from './plan.js';
import type { DefinitionPlanItem } from './planDefinitions.js';

/**
 * What a dry run's caller may see of a plan (security review H3). Entry titles and field diffs were already
 * read through the caller's grant on each entry (planEntries.ts). Here:
 * - a definition that exists on this instance shows its bodies (`before`, `after`) only to a caller who may
 *   read it (`canReadDefinition`, as the schema routes); one new here has no body on this instance to protect;
 * - a caller who lacks any right the pull needs gets the refusals, conflicts and counts, and no content at
 *   all: no titles, no field values, no definition bodies.
 */
const withoutBodies = (item: DefinitionPlanItem): DefinitionPlanItem => ({
  ...item,
  before: null,
  after: null,
});

const maskDefinitions = async (
  context: ChangeSetServiceContext,
  items: readonly DefinitionPlanItem[],
): Promise<DefinitionPlanItem[]> =>
  Promise.all(
    items.map(async (item) =>
      context.snapshot.network.byId.has(item.id) && !(await canReadDefinition(context, item.id))
        ? withoutBodies(item)
        : item,
    ),
  );

export const maskPlanView = async (
  context: ChangeSetServiceContext,
  view: PromotionPlanView,
): Promise<PromotionPlanView> => {
  if (view.permissions.refused.length > 0) {
    return {
      ...view,
      definitions: view.definitions.map(withoutBodies),
      entries: view.entries.map((entry) => ({ ...entry, title: null, fields: [] })),
    };
  }
  return { ...view, definitions: await maskDefinitions(context, view.definitions) };
};
