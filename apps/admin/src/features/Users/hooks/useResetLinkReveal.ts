import type { AdminUser, PasswordResetLink } from '@shapio/client';
import { useState } from 'react';
import { useIssuePasswordResetLink } from '@/api/users';
import { settle } from '@/helpers/settle';

export type RevealedResetLink = PasswordResetLink & { email: string };

/**
 * A password reset link for another admin, shown once in a `SecretReveal` (never in a URL). Creating one
 * makes that person's earlier reset links stop working; a failure is reported by the mutation cache.
 * `reveal` resolves to whether the link is shown.
 */
export const useResetLinkReveal = () => {
  const issueLink = useIssuePasswordResetLink();
  const [revealed, setRevealed] = useState<RevealedResetLink | undefined>(undefined);
  const reveal = async ({ id, email }: Pick<AdminUser, 'id' | 'email'>): Promise<boolean> => {
    const result = await settle(issueLink.mutateAsync(id));
    if (result.ok) {
      setRevealed({ ...result.value, email });
    }
    return result.ok;
  };
  return { revealed, reveal, dismiss: () => setRevealed(undefined) };
};
