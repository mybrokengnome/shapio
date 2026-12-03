import { Copy, Trash2, Undo2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { InlineConfirm } from '@/components/InlineConfirm';
import { Button } from '@/components/ui/button';
import { DrawerSection } from '../DrawerSection';

const withNote = (description: string, note: string | undefined) =>
  note ? `${description} ${note}` : description;

type DangerZoneProps = {
  title: string;
  /** A shared entry in its home: how many entries of other workspaces link to it (plan shared-content, D6). */
  linkNote?: string;
  /** Present while this locale is live. */
  onUnpublish?: () => Promise<unknown>;
  onDuplicate?: () => void;
  onDelete?: () => Promise<unknown>;
  /** Moving the entry to another kind of its family (entries of a type with kinds). */
  changeKind?: ReactNode;
};

/**
 * Taking the entry offline, copying it, deleting it (each consequential one confirmed in place), and
 * changing its kind (confirmed in a blocking dialog: dropped values don't come back from here).
 */
export const DangerZone = ({
  title,
  linkNote,
  onUnpublish,
  onDuplicate,
  onDelete,
  changeKind,
}: DangerZoneProps) => {
  const { t } = useTranslation();
  if (!onUnpublish && !onDuplicate && !onDelete && !changeKind) {
    return null;
  }
  return (
    <DrawerSection id="entry-settings-danger" title={t('entry.settings.danger')}>
      <div className="flex flex-wrap gap-2">
        {onUnpublish ? (
          <InlineConfirm
            tone="default"
            align="start"
            title={t('entry.settings.unpublishTitle')}
            description={withNote(t('entry.settings.unpublishDescription'), linkNote)}
            confirmLabel={t('content.actions.unpublish')}
            onConfirm={onUnpublish}
            trigger={
              <Button type="button" variant="outline" size="sm">
                <Undo2 aria-hidden="true" />
                {t('content.actions.unpublish')}
              </Button>
            }
          />
        ) : null}
        {onDuplicate ? (
          <Button type="button" variant="outline" size="sm" onClick={onDuplicate}>
            <Copy aria-hidden="true" />
            {t('content.actions.duplicate')}
          </Button>
        ) : null}
        {onDelete ? (
          <InlineConfirm
            tone="danger"
            align="start"
            title={t('content.form.deleteTitle', { title })}
            description={withNote(t('content.form.deleteDescription'), linkNote)}
            confirmLabel={t('common.delete')}
            onConfirm={onDelete}
            trigger={
              <Button type="button" variant="destructive-ghost" size="sm">
                <Trash2 aria-hidden="true" />
                {t('content.actions.delete')}
              </Button>
            }
          />
        ) : null}
      </div>
      {changeKind}
    </DrawerSection>
  );
};
