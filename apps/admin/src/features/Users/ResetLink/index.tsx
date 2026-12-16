import { useTranslation } from 'react-i18next';
import { SecretReveal } from '@/components/SecretReveal';
import { formatDateTime } from '@/helpers/formatDate';
import type { RevealedResetLink } from '../hooks/useResetLinkReveal';

type ResetLinkProps = {
  link: RevealedResetLink;
  onDismiss: () => void;
};

/** A copyable password reset link for another admin, shown once above the pending invitations. */
export const ResetLink = ({ link, onDismiss }: ResetLinkProps) => {
  const { t } = useTranslation();
  return (
    <SecretReveal
      title={t('users.resetLink.title', { email: link.email })}
      description={t('users.resetLink.description', { date: formatDateTime(link.expiresAt) })}
      label={t('users.resetLink.label')}
      secret={link.resetUrl}
      dismissLabel={t('users.linkCopied')}
      onDismiss={onDismiss}
    />
  );
};
