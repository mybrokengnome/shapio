import type { AdminUser } from '@shapio/client';
import { useTranslation } from 'react-i18next';
import { TableCard } from '@/components/TableCard';
import { Table as TableRoot, TableBody, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useCanCreateResetLinkFor } from '../hooks/useCanCreateResetLinkFor';
import { Row } from './Row';

type TableProps = {
  users: AdminUser[];
  roleNames: ReadonlyMap<string, string>;
  siteNames: ReadonlyMap<string, string>;
  currentUserId: string | undefined;
  onToggleStatus: (user: AdminUser) => Promise<unknown>;
  onRemove: (user: AdminUser) => Promise<unknown>;
  onCreateResetLink: (user: AdminUser) => Promise<boolean>;
};

export const Table = ({
  users,
  roleNames,
  siteNames,
  currentUserId,
  onToggleStatus,
  onRemove,
  onCreateResetLink,
}: TableProps) => {
  const { t } = useTranslation();
  const canCreateResetLinkFor = useCanCreateResetLinkFor();
  return (
    <TableCard>
      <TableRoot>
        <TableHeader>
          <TableRow>
            <TableHead>{t('users.name')}</TableHead>
            <TableHead>{t('users.roles')}</TableHead>
            <TableHead>{t('users.status')}</TableHead>
            <TableHead>{t('users.lastLogin')}</TableHead>
            <TableHead>
              <span className="sr-only">{t('common.actions')}</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {users.map((user) => (
            <Row
              key={user.id}
              user={user}
              roleNames={roleNames}
              siteNames={siteNames}
              isSelf={user.id === currentUserId}
              onToggleStatus={onToggleStatus}
              onRemove={onRemove}
              canCreateResetLink={canCreateResetLinkFor(user)}
              onCreateResetLink={onCreateResetLink}
            />
          ))}
        </TableBody>
      </TableRoot>
    </TableCard>
  );
};
