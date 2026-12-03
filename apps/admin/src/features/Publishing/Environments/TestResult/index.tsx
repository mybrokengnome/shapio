import type { EnvironmentCheck, EnvironmentCheckName, EnvironmentTestResult } from '@shapio/client';
import { AlertTriangle, CheckCircle2, XCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';

const CHECK_LABELS = {
  reach: 'publishing.environments.checks.reach',
  version: 'publishing.environments.checks.version',
  workspace: 'publishing.environments.checks.workspace',
  exportOnly: 'publishing.environments.checks.exportOnly',
} as const satisfies Record<EnvironmentCheckName, string>;

const STATUS_LABELS = {
  passed: 'publishing.environments.checkStatus.passed',
  failed: 'publishing.environments.checkStatus.failed',
  warning: 'publishing.environments.checkStatus.warning',
} as const;

/** A check that failed at warning level passes, but asks for attention. */
const statusOf = (check: EnvironmentCheck) =>
  check.ok ? 'passed' : check.level === 'warning' ? 'warning' : 'failed';

type TestResultProps = { result: EnvironmentTestResult };

/**
 * An environment test: the upstream's version, workspace and snapshot when it answered, and each check. A
 * token that can do more than export passes with a warning.
 */
export const TestResult = ({ result }: TestResultProps) => {
  const { t } = useTranslation();
  const warned = result.ok && result.checks.some((check) => statusOf(check) === 'warning');
  const variant = !result.ok ? 'destructive' : warned ? 'warning' : 'success';
  const Icon = !result.ok ? XCircle : warned ? AlertTriangle : CheckCircle2;
  const upstream = result.upstream;
  return (
    <Alert variant={variant} role="status">
      <Icon aria-hidden="true" />
      <AlertTitle>
        {!result.ok
          ? t('publishing.environments.testFailed')
          : warned
            ? t('publishing.environments.testWarned')
            : t('publishing.environments.testPassed')}
      </AlertTitle>
      <AlertDescription>
        {upstream ? (
          <p>
            {upstream.snapshot === null
              ? t('publishing.environments.upstreamSummaryNoSnapshot', {
                  version: upstream.shapioVersion,
                  workspace: upstream.workspace.name,
                  key: upstream.workspace.key,
                })
              : t('publishing.environments.upstreamSummary', {
                  version: upstream.shapioVersion,
                  workspace: upstream.workspace.name,
                  key: upstream.workspace.key,
                  snapshot: upstream.snapshot,
                })}
          </p>
        ) : null}
        <ul className="space-y-1">
          {result.checks.map((check) => (
            <li key={check.name}>
              <span className="font-medium">
                {t(STATUS_LABELS[statusOf(check)], { name: t(CHECK_LABELS[check.name]) })}
              </span>
              {check.ok ? null : <span className="block">{check.message}</span>}
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
};
