import type { ReactNode } from 'react';
import type { BrowserResult } from './ResultRow';

export type BrowserScope = 'visible' | 'all';
export type DisclosureState = (key: string, openOnSearch: boolean) => {
  expanded: boolean;
  onToggle: () => void;
};

export type OutlineNode =
  | { kind: 'group'; key: string; label?: string; header?: Disclosure; children: OutlineNode[] }
  | { kind: 'content'; key: string; content: ReactNode; height: number }
  | { kind: 'results'; key: string; rows: BrowserResult[]; relations?: boolean };

type Disclosure = ReturnType<DisclosureState> & {
  label: string;
  count: number;
  icon?: ReactNode;
};

type IndexedNode = {
  node: OutlineNode;
  start: number;
  end: number;
  children?: IndexedNode[];
};

export function flattenOutline(outline: OutlineNode[]) {
  const rows: { key: string; height: number }[] = [];
  const results: { result: BrowserResult; index: number }[] = [];
  function indexNode(node: OutlineNode, parentKey: string): IndexedNode {
    const key = parentKey + '/' + node.key;
    const start = rows.length;
    let children: IndexedNode[] | undefined;
    switch (node.kind) {
      case 'group':
        if (node.header) rows.push({ key, height: 28 });
        if (!node.header || node.header.expanded) {
          children = node.children.map((child) => indexNode(child, key));
        }
        break;
      case 'content':
        rows.push({ key, height: node.height });
        break;
      case 'results':
        for (const result of node.rows) {
          if (result.openable !== false) results.push({ result, index: rows.length });
          rows.push({ key: key + '/' + result.key, height: 28 });
        }
        break;
    }
    return { node, start, end: rows.length, children };
  }
  const nodes = outline.map((node) => indexNode(node, ''));
  return { nodes, rows, results };
}
