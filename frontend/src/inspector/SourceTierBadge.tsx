import type { Source, Tier } from '../api/types';
import { zhCN } from '../i18n/zh-CN';
import { objectBrowser } from '../i18n/zh-CN/object-browser';

export function getAssessedSourceTier(source: Source): Tier | undefined {
  return source.tier_origin === 'pending' ? undefined : source.reliability_tier;
}

export function RatingBadge({ tier }: { tier: Tier }) {
  return (
    <span className="vt-rating-badge" data-tier={tier} title={objectBrowser.sourceTier.options[tier]}>
      {zhCN.badges.tierPrefix}{tier}
    </span>
  );
}
