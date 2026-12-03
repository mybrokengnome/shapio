import { homeInUseOf } from '@/api/sharedEntries';
import { FormError } from '@/components/FormError';
import { InUse } from '../../DefinitionPanel/Home/InUse';
import { useHomeChoicesAndNames } from '../../hooks/useHomeChoicesAndNames';

type SaveErrorProps = { error: unknown };

/**
 * Why shipping the draft failed. A re-parent across a home boundary (plan shared-content, D1) refused with
 * `HOME_IN_USE` gets the same counted explanation as the Home control; anything else, `HOME_FORBIDDEN`
 * included, shows the server's message.
 */
export const SaveError = ({ error }: SaveErrorProps) => {
  const { nameOfKey } = useHomeChoicesAndNames(null);
  const inUse = homeInUseOf(error);
  return inUse ? <InUse inUse={inUse} nameOf={nameOfKey} /> : <FormError error={error} />;
};
