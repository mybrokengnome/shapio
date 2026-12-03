import type { ChangeSetServiceContext } from '../../services/changeSets.js';
import { loadSummaryLookups, summarizeValue, type SummaryLookups } from '../../services/reviewSummary.js';
import type { EntriesInput, EntryPlanItem, PlannedItem } from './planEntries.js';

/**
 * Readable summaries of a plan's field diffs, made by the change set review's `summarizeValue`, so the dry run
 * shows rich text as its text, media as file names, and relations as titles. Nothing appears that the plan
 * does not already show the caller or that the review would not show them:
 * - names and titles found on this workspace go through the review's own lookups (`media.read` for asset names,
 *   a read grant on the target's title field for entry titles);
 * - an asset the bundle brings and this workspace lacks is named by the file name the plan lists for it;
 * - an entry the bundle brings is titled by its own plan item's title, which is null when the caller may not
 *   read that entry (restricted, another workspace's, or a title field they may not read).
 */

/** Titles of the bundle's entries as their own plan items show them, by entry ID and locale. */
const bundleTitlesOf = (planned: readonly PlannedItem[]) => {
  const titles = new Map<string, Map<string, string>>();
  for (const { plan } of planned) {
    if (plan.title === null) {
      continue;
    }
    for (const id of new Set([plan.entryId, plan.upstreamEntryId])) {
      const byLocale = titles.get(id) ?? new Map<string, string>();
      byLocale.set(plan.locale, plan.title);
      titles.set(id, byLocale);
    }
  }
  return (id: string, locale: string) => {
    const byLocale = titles.get(id);
    return byLocale ? (byLocale.get(locale) ?? byLocale.values().next().value) : undefined;
  };
};

/** This workspace's lookups, falling back to what the bundle brings. */
const withBundle = (
  lookups: SummaryLookups,
  locale: string,
  mediaNames: ReadonlyMap<string, string>,
  bundleTitle: (id: string, locale: string) => string | undefined,
): SummaryLookups => ({
  component: lookups.component,
  mediaName: (id) => lookups.mediaName(id) ?? mediaNames.get(id),
  entryTitle: (id) => lookups.entryTitle(id) ?? bundleTitle(id, locale),
});

/** The plan items with their fields summarized (one lookup query per kind for the whole plan). */
export const summarizePlanFields = async (
  context: ChangeSetServiceContext,
  input: Pick<EntriesInput, 'proposed' | 'bundleMediaNames'>,
  planned: readonly PlannedItem[],
): Promise<EntryPlanItem[]> => {
  const lookupsFor = await loadSummaryLookups(
    context,
    [input.proposed, context.snapshot],
    planned.flatMap(({ diffs }) =>
      diffs.map(({ field, before, after }) => ({ field, values: [before, after] })),
    ),
  );
  const bundleTitle = bundleTitlesOf(planned);
  return planned.map(({ plan, diffs }) => {
    const lookups = withBundle(lookupsFor(plan.locale), plan.locale, input.bundleMediaNames, bundleTitle);
    return {
      ...plan,
      fields: diffs.map(({ field, before, after }) => ({
        fieldId: field.id,
        apiKey: field.apiKey,
        label: field.label,
        type: field.type,
        before,
        after,
        summary: {
          before: summarizeValue(field, before, lookups),
          after: summarizeValue(field, after, lookups),
        },
      })),
    };
  });
};
