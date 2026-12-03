import { Trans } from 'react-i18next';
import { TextLink } from '@/components/TextLink';

/** An entry item of the set, as the timeline names and links it. */
export type TimelineEntry = { modelKey: string | null; title: string | null; newEntry: boolean };

type DraftKeptProps = {
  item: { entryId: string; locale: string };
  /** The set's entry item for it (absent once removed from the set). */
  entry: TimelineEntry | undefined;
};

/**
 * `item.draftKept`: a pulled item published while this workspace had its own unpublished edits to the entry,
 * so the entry's draft was left as it was. Names the entry and links it.
 */
export const DraftKept = ({ item, entry }: DraftKeptProps) => {
  const name = entry?.title ?? item.entryId;
  return (
    <p className="text-sm">
      <Trans
        i18nKey="changes.timeline.draftKeptDetail"
        values={{ name, locale: item.locale }}
        components={{
          entry:
            entry?.modelKey && !entry.newEntry ? (
              <TextLink
                to="/content/$modelKey/$entryId"
                params={{ modelKey: entry.modelKey, entryId: item.entryId }}
                search={{ locale: item.locale }}
              />
            ) : (
              <span className="font-medium" />
            ),
        }}
      />
    </p>
  );
};
