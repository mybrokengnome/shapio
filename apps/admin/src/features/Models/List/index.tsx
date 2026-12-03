import type { DefinitionListItem } from '@shapio/client';
import { isModelDefinition, routeKeyOf } from '@shapio/schema';
import { CornerDownRight } from 'lucide-react';
import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { SharedGlyph } from '@/components/SharedGlyph';
import { TableCard } from '@/components/TableCard';
import {
  Table as TableRoot,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { cn } from '@/helpers/cn';
import { formatDateTime, formatRelativeTime } from '@/helpers/formatDate';
import { useSchemaScopeAccess } from '@/hooks/useSchemaScopeAccess';
import { KIND_LABEL_KEYS } from '../constants';
import { DefinitionLink } from '../DefinitionLink';
import { orderAsTree } from '../helpers/tree';
import { PendingChip } from '../PendingChip';

type ListProps = {
  items: DefinitionListItem[];
  /** A Shape column (collection, singleton, component), for lists that mix content types and components. */
  showKind?: boolean;
  /** Mark shared definitions with a globe (where there is more than one site); off where all are shared. */
  markShared?: boolean;
  /** A Members column (interfaces): how many types implement each definition. */
  memberCount?: (definitionId: string) => number;
  /** A Home column (shared content types): the workspace their shared entries live in, if any. */
  showHome?: boolean;
};

/** "article · articles" for a collection or interface (singular and list names), the API ID alone otherwise. */
const apiIdsOf = (definition: DefinitionListItem['definition']) =>
  definition.kind === 'collection' || definition.kind === 'interface'
    ? `${definition.apiKey} · ${routeKeyOf(definition)}`
    : definition.apiKey;

const parentOf = ({ definition }: DefinitionListItem) =>
  isModelDefinition(definition) ? definition.extends : undefined;

/**
 * Definitions with each kind indented under the type it extends (plan polymorphic-types D13), in the given
 * order otherwise.
 */
export const List = ({
  items,
  showKind = false,
  markShared = true,
  memberCount,
  showHome = false,
}: ListProps) => {
  const { t } = useTranslation();
  const { multiSite } = useSchemaScopeAccess();
  const showShared = markShared && multiSite;
  return (
    <TableCard>
      <TableRoot>
        <TableHeader>
          <TableRow>
            <TableHead>{t('models.columns.label')}</TableHead>
            {showKind ? <TableHead>{t('models.columns.shape')}</TableHead> : null}
            {showHome ? <TableHead>{t('sharedEntries.home.column')}</TableHead> : null}
            <TableHead>{t('models.columns.apiKey')}</TableHead>
            <TableHead className="text-right">{t('models.columns.fields')}</TableHead>
            {memberCount ? <TableHead className="text-right">{t('models.columns.members')}</TableHead> : null}
            <TableHead className="text-right">{t('models.columns.version')}</TableHead>
            <TableHead>{t('models.columns.activated')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {orderAsTree(items, (item) => item.definition.id, parentOf).map(({ item, depth }) => {
            const { definition, scope, version, activatedAt, pendingChange } = item;
            const home = showHome ? item.home : null;
            return (
              <TableRow key={definition.id}>
                <TableCell>
                  <span
                    className="flex items-center gap-2 pl-[calc(var(--depth)*1.25rem)]"
                    // The depth is data: a kind sits one step further in than its parent.
                    style={{ '--depth': Math.max(depth - 1, 0) } as CSSProperties}
                  >
                    {depth > 0 ? (
                      <CornerDownRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                    ) : null}
                    <DefinitionLink definition={definition} />
                    {showShared && scope === 'network' ? <SharedGlyph /> : null}
                    {pendingChange ? <PendingChip changeId={pendingChange.id} /> : null}
                  </span>
                </TableCell>
                {showKind ? (
                  <TableCell className="text-muted-foreground">
                    {t(KIND_LABEL_KEYS[definition.kind])}
                  </TableCell>
                ) : null}
                {showHome ? (
                  <TableCell className={cn(!home && 'text-muted-foreground')}>
                    {home
                      ? home.name
                      : isModelDefinition(definition)
                        ? t('sharedEntries.home.eachWorkspaceShort')
                        : t('place.list.emptyValue')}
                  </TableCell>
                ) : null}
                <TableCell className="font-mono text-meta text-muted-foreground">
                  {apiIdsOf(definition)}
                </TableCell>
                <TableCell className="text-right tabular-nums">{definition.fields.length}</TableCell>
                {memberCount ? (
                  <TableCell className="text-right tabular-nums">{memberCount(definition.id)}</TableCell>
                ) : null}
                <TableCell className="text-right text-muted-foreground tabular-nums">
                  {t('models.versionNumber', { version })}
                </TableCell>
                <TableCell className="text-muted-foreground" title={formatDateTime(activatedAt)}>
                  {formatRelativeTime(activatedAt)}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </TableRoot>
    </TableCard>
  );
};
