import { ChevronRight, Filter } from 'lucide-react';
import { useId, useMemo } from 'react';
import type { EntityType, Relation } from '../../api/types';
import { EntityTypeIcon } from '../../components/EntityTypeIcon';
import { RELATION_CATEGORIES, relationCategory, type RelationCategory } from '../../engine/relationColors';
import { DEFAULT_CANVAS_FILTERS, type CanvasFilters } from '../../engine/temporal';
import { zhCN } from '../../i18n/zh-CN';
import { canvasTools } from '../../i18n/zh-CN/canvas-tools';
import { objectBrowser } from '../../i18n/zh-CN/object-browser';
import { relationTypeLabel } from '../../inspector/relationDisplay';
import { selectVisibleCounts } from '../../store/selectors/timeline';
import { useWorkbenchStore } from '../../store/workbenchStore';
import { CanvasPopup, type CanvasPopupControl } from './CanvasPopup';

const copy = canvasTools.filters;
const ENTITY_TYPES = Object.keys(DEFAULT_CANVAS_FILTERS.entityTypes) as EntityType[];
const TIERS = [1, 2, 3] as const;
const ADVANCED_FLAGS = ['showHypotheses', 'hideSynthetic', 'connectedOnly'] as const;

export function CanvasFilterMenu({ popup, relations }: {
  popup: CanvasPopupControl;
  relations: readonly Relation[] | null;
}) {
  const filters = useWorkbenchStore(s => s.filters);
  const id = useId();
  const countId = `${id}-count`;
  const open = popup.open === 'filter' && relations !== null;
  const advancedCount = [
    ENTITY_TYPES.some(type => !filters.entityTypes[type]),
    filters.relationCategory !== null,
    filters.hiddenObjects === 'omit',
    !filters.includeUntiered || TIERS.some(tier => !filters.tiers[tier]),
    ...ADVANCED_FLAGS.map(flag => Boolean(filters[flag]) !== Boolean(DEFAULT_CANVAS_FILTERS[flag])),
  ].filter(Boolean).length;
  const activeCount = advancedCount + [!filters.showHistory, filters.verification !== 'any', filters.review !== 'any']
    .filter(Boolean).length;

  return (
    <div className="vt-popup-anchor">
      <button type="button" data-guide-target="filter" className="vt-dock-action vt-filter-trigger" disabled={!relations}
        aria-label={copy.label} title={copy.label} aria-haspopup="dialog" aria-expanded={open}
        aria-controls={open ? id : undefined} aria-describedby={countId}
        onClick={event => popup.toggle('filter', event.currentTarget)}>
        <Filter aria-hidden="true" />
        <span className="vt-tool-label">{copy.short}</span>
        {activeCount > 0 && <span className="vt-filter-badge" aria-hidden="true">{activeCount}</span>}
      </button>
      <span className="sr-only" id={countId}>{copy.activeCount(activeCount)}</span>
      {open && <CanvasPopup id={id} label={copy.label} className="vt-filter-popup" close={popup.close} form>
        <FilterForm {...{ id, filters, relations, advancedCount }} />
      </CanvasPopup>}
    </div>
  );
}

function FilterForm({ id, filters, relations, advancedCount }: {
  id: string;
  filters: CanvasFilters;
  relations: readonly Relation[];
  advancedCount: number;
}) {
  const setFilters = useWorkbenchStore(s => s.setFilters);
  const { visibleEntities, totalEntities, visibleRelations, totalRelations } = useWorkbenchStore(selectVisibleCounts);
  const categories = useMemo(() => new Set(relations.map(relation => relationCategory(relation.relation_type))), [relations]);
  const tierHintId = `${id}-tiers-hint`;

  return (
    <form className="vt-filter-form">
      <header>
        <h2>{copy.label}</h2>
        <button type="button" onClick={() => setFilters(DEFAULT_CANVAS_FILTERS)}>{copy.reset}</button>
        <div role="status" className="vt-filter-counts">
          <span>{copy.entityCount(visibleEntities, totalEntities)}</span>
          <span>{copy.relationCount(visibleRelations, totalRelations)}</span>
          {totalEntities > 0 && visibleRelations === 0 && <p>{objectBrowser.noVisibleRelations}</p>}
        </div>
      </header>
      <fieldset className="vt-filter-time">
        <legend>{copy.time}</legend>
        <div className="vt-filter-options">
          {[true, false].map(showHistory => (
            <label key={String(showHistory)}>
              <input type="radio" name={`${id}-history`} checked={filters.showHistory === showHistory}
                data-popup-initial-focus={filters.showHistory === showHistory ? '' : undefined}
                onChange={() => setFilters({ showHistory })} />
              {showHistory ? copy.withHistory : copy.currentOnly}
            </label>
          ))}
        </div>
      </fieldset>
      <label className="vt-filter-row">
        {objectBrowser.relationGroupModes.verification}
        <select className="vt-input" value={filters.verification}
          onChange={event => setFilters({ verification: event.target.value as CanvasFilters['verification'] })}>
          <option value="any">{copy.any}</option>
          {(['verified', 'unverified', 'refuted'] as const).map(value => (
            <option key={value} value={value}>{zhCN.verificationStates[value]}</option>
          ))}
          <option value="not_refuted">{copy.notRefuted}</option>
        </select>
      </label>
      <label className="vt-filter-row">
        {copy.review}
        <select className="vt-input" value={filters.review}
          onChange={event => setFilters({ review: event.target.value as CanvasFilters['review'] })}>
          <option value="any">{copy.any}</option>
          <option value="pending">{zhCN.review.title}</option>
          <option value="conflict">{zhCN.review.kinds.conflict}</option>
          <option value="timeline_proposal">{zhCN.review.kinds.timeline_proposal}</option>
        </select>
      </label>
      <details>
        <summary>
          <ChevronRight size={14} aria-hidden="true" />
          <span>{copy.more}{advancedCount > 0 && <span className="vt-filter-more-count"> · {copy.activeCount(advancedCount)}</span>}</span>
        </summary>
        <div className="vt-filter-advanced">
          <fieldset>
            <legend>{copy.entityTypes}</legend>
            <div className="vt-filter-options">
              {ENTITY_TYPES.map(type => (
                <label key={type}>
                  <input type="checkbox" checked={filters.entityTypes[type]}
                    onChange={event => setFilters({ entityTypes: { [type]: event.target.checked } })} />
                  <EntityTypeIcon type={type} />{zhCN.entityTypes[type]}
                </label>
              ))}
            </div>
          </fieldset>
          <label className="vt-filter-row">
            {copy.relationCategory}
            <select className="vt-input" value={filters.relationCategory ?? ''}
              onChange={event => setFilters({ relationCategory: (event.target.value || null) as RelationCategory | null })}>
              <option value="">{copy.any}</option>
              {RELATION_CATEGORIES.filter(type => categories.has(type) || filters.relationCategory === type).map(type => (
                <option key={type} value={type}>{relationTypeLabel({ relation_type: type })}</option>
              ))}
            </select>
          </label>
          <fieldset aria-describedby={tierHintId}>
            <legend>{copy.sourceTiers}</legend>
            <p id={tierHintId}>{copy.sourceTiersHint}</p>
            <div className="vt-filter-options">
              {TIERS.map(tier => (
                <label key={tier}>
                  <input type="checkbox" checked={filters.tiers[tier]}
                    onChange={event => setFilters({ tiers: { [tier]: event.target.checked } })} />
                  {zhCN.badges.tierPrefix}{tier}
                </label>
              ))}
              <label>
                <input type="checkbox" checked={filters.includeUntiered}
                  onChange={event => setFilters({ includeUntiered: event.target.checked })} />
                {copy.untiered}
              </label>
            </div>
          </fieldset>
          <label className="vt-filter-row">
            {copy.hiddenObjects}
            <select className="vt-input" value={filters.hiddenObjects}
              onChange={event => setFilters({ hiddenObjects: event.target.value as CanvasFilters['hiddenObjects'] })}>
              <option value="fade">{copy.fade}</option>
              <option value="omit">{copy.omit}</option>
            </select>
          </label>
          <div className="vt-filter-flags">
            {ADVANCED_FLAGS.map(flag => (
              <label key={flag}>
                <input type="checkbox" checked={Boolean(filters[flag])}
                  onChange={event => setFilters({ [flag]: event.target.checked })} />
                {copy[flag]}
              </label>
            ))}
          </div>
        </div>
      </details>
    </form>
  );
}
