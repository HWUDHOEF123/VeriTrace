import { useMemo } from 'react';
import { Folder } from 'lucide-react';
import type { ImageDraft, Source, SourceImport, SourceKind } from '../../api/types';
import { SourceKindIcon } from '../../components/SourceKindIcon';
import { zhCN } from '../../i18n/zh-CN';
import { formatActiveDraftStage, objectBrowser as copy } from '../../i18n/zh-CN/object-browser';
import type { BrowserResult } from './ResultRow';
import { EmptyResult } from './Outline';
import type { DisclosureState, OutlineNode } from './flattenOutline';
import { matches } from './useObjectSearch';

const SOURCE_KINDS: SourceKind[] = ['document', 'image', 'note'];
type SourceResult = Extract<BrowserResult, { kind: 'source' | 'import' | 'draft' }>;

export function useSourceGroups(
  snapshotSources: readonly Source[] | undefined, liveSources: Record<string, Source>,
  imports: SourceImport[], drafts: ImageDraft[], query: string, canOpenImport: boolean, canOpenDraft: boolean,
) {
  return useMemo(() => {
    const sourceById = new Map(snapshotSources?.map((source) => [source.id, source]));
    for (const source of Object.values(liveSources)) sourceById.set(source.id, source);
    const draftById = new Map(drafts.map((draft) => [draft.id, draft]));
    const groups = new Map(SOURCE_KINDS.map((kind) => [kind, [] as SourceResult[]]));
    const pendingAndImported: { kind: SourceKind; entry: SourceResult }[] = [];
    const importedSourceIds = new Set<string>();
    const matchingImportSourceIds = new Set<string>();
    const importedDraftIds = new Set<string>();
    const sourceResult = (source: Source): SourceResult => ({
      kind: 'source', key: 'source-' + source.id, source, label: source.title,
    });

    for (const batch of imports) {
      for (const item of batch.items) {
        const source = item.source_id ? sourceById.get(item.source_id) : undefined;
        const kind = source && item.status !== 'duplicate' ? source.kind : item.kind;
        const matchesItem = matches(query, batch.name, item.title, ...item.paths, zhCN.sourceKinds[kind],
          copy.imports.statuses[item.status]);
        if (item.draft_id) importedDraftIds.add(item.draft_id);
        if (source) {
          // A duplicate's filename and path also find the canonical source row.
          if (matchesItem) matchingImportSourceIds.add(source.id);
          if (item.status !== 'duplicate' && !importedSourceIds.has(source.id)) {
            importedSourceIds.add(source.id);
            pendingAndImported.push({ kind, entry: sourceResult(source) });
          }
        } else if (matchesItem) {
          const draft = item.draft_id ? draftById.get(item.draft_id) : undefined;
          const stage = draft ? formatActiveDraftStage(draft.status)
            : item.status === 'transcribing' ? copy.imports.statuses.transcribing : null;
          pendingAndImported.push({ kind, entry: {
            kind: 'import', key: 'import-' + batch.id + '-' + item.id, batchId: batch.id,
            label: item.title, stage, openable: canOpenImport,
          } });
        }
      }
    }

    const matchesSource = (source: Source) => matchingImportSourceIds.has(source.id) ||
      matches(query, source.title, source.speaker, source.source_type, zhCN.sourceKinds[source.kind],
        source.url, source.notes);
    for (const source of sourceById.values()) {
      if (!importedSourceIds.has(source.id) && matchesSource(source)) {
        groups.get(source.kind)!.push(sourceResult(source));
      }
    }
    for (const { kind, entry } of pendingAndImported) {
      if (entry.kind !== 'source' || matchesSource(entry.source)) groups.get(kind)!.push(entry);
    }
    for (const draft of drafts) {
      const confirmedSource = draft.confirmed_source_id ? sourceById.get(draft.confirmed_source_id) : undefined;
      const label = confirmedSource?.title || copy.draftTitle(draft.id.slice(0, 8));
      if (!importedDraftIds.has(draft.id) && matches(query, label, draft.id, copy.drafts, copy.draftStatus[draft.status])) {
        groups.get('image')!.push({
          kind: 'draft', key: 'draft-' + draft.id, draftId: draft.id, label,
          stage: formatActiveDraftStage(draft.status), openable: canOpenDraft,
        });
      }
    }
    if (query) {
      const rank = ({ label }: SourceResult) => {
        const title = label.toLowerCase();
        return title.startsWith(query) ? 0 : title.includes(query) ? 1 : 2;
      };
      for (const group of groups.values()) group.sort((a, b) => rank(a) - rank(b));
    }
    return groups;
  }, [snapshotSources, liveSources, imports, drafts, query, canOpenImport, canOpenDraft]);
}

export function sourceSection(groups: ReturnType<typeof useSourceGroups>, count: number,
  disclosure: DisclosureState, searching: boolean): OutlineNode {
  return {
    kind: 'group', key: 'sources', label: copy.sourceCategories,
    header: { label: copy.sources, count, icon: <Folder size={15} aria-hidden="true" />,
      ...disclosure('sources', count > 0) },
    children: Array.from(groups, ([kind, rows]) => ({
      kind: 'group', key: kind,
      header: { label: zhCN.sourceKinds[kind], count: rows.length, icon: <SourceKindIcon kind={kind} />,
        ...disclosure('source-' + kind, rows.length > 0) },
      children: rows.length ? [{ kind: 'results', key: 'matches', rows }] : [{
        kind: 'content', key: 'empty', height: 48,
        content: <EmptyResult>{searching ? copy.noResults : copy.noSources}</EmptyResult>,
      }],
    })),
  };
}
