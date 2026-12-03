import { PROMOTION_ERRORS } from '../../constants/promotion.js';
import { AppError } from '../../helpers/appError.js';
import { PROMOTION_MAX_HOPS, type PromotedFrom, type PromotionHop } from './format.js';
import type { ParsedBundle } from './parse.js';

/** The environment as the pull needs it (name and URL are copied onto the set's provenance). */
export type PullEnvironment = { name: string; url: string; upstreamSiteKey: string };

/**
 * The direct upstream's hop, from what this workspace knows: the environment's URL and workspace (never the
 * URL the bundle claims), the set asked for (the bundle was checked to be that set), its title and snapshot.
 */
const directHop = (bundle: ParsedBundle, environment: PullEnvironment): PromotionHop => ({
  environmentName: environment.name,
  reportedByUpstream: false,
  url: environment.url,
  siteKey: environment.upstreamSiteKey,
  changeSetId: bundle.header.changeSet.id,
  title: bundle.header.changeSet.title,
  shippedSeq: bundle.header.changeSet.shippedSeq,
});

/**
 * A hop the upstream reported (its own origin and hops): nothing here checked it, so it is marked as such, and
 * the environment names there mean nothing here.
 */
const reported = (hop: PromotionHop): PromotionHop => ({
  ...hop,
  environmentName: null,
  reportedByUpstream: true,
});

/**
 * The set's provenance: the upstream set's origin (or the upstream set itself) and every hop since. The direct
 * upstream is the last hop of `via`, or the origin when `via` is empty; it alone carries the name of the
 * environment it was pulled through here, and it alone was checked here (`reportedByUpstream: false`). Earlier
 * hops are what the upstream reported (`reportedByUpstream: true`), with no environment name.
 */
export const provenanceOf = (
  bundle: ParsedBundle,
  environment: PullEnvironment,
  promotionId: string,
): PromotedFrom => {
  const earlier = bundle.header.changeSet.promotedFrom;
  const direct = directHop(bundle, environment);
  const via = earlier ? [...earlier.via.map(reported), direct] : [];
  if (via.length > PROMOTION_MAX_HOPS) {
    throw new AppError(
      409,
      PROMOTION_ERRORS.bundleInvalid,
      `The set passed through more than ${PROMOTION_MAX_HOPS} instances`,
    );
  }
  return {
    origin: earlier ? reported(earlier.origin) : direct,
    via,
    promotionId,
    bundleDigest: bundle.digest,
  };
};
