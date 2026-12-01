import type { ELK, ElkNode } from 'elkjs/lib/elk-api';
import { layoutCardSize, LAYOUT_GROUP_GAP, type CardSizes, type LayoutEntity, type LayoutLink, type Position } from './layout';

export async function computeLayeredLayout(elk: ELK, entities: readonly LayoutEntity[],
  links: readonly LayoutLink[], sizes?: CardSizes): Promise<Record<string, Position>> {
  const ids = new Map([...entities].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    .map((entity, index) => [entity.id, { id: `node-${index}`, ...layoutCardSize(entity, sizes) }]));
  const targets = new Map<string, Set<string>>([...ids.keys()].map((id) => [id, new Set()]));
  for (const { from_entity: from, to_entity: to } of links) {
    if (from !== to && ids.has(to)) targets.get(from)?.add(to);
  }
  const edges: NonNullable<ElkNode['edges']> = [];
  for (const [from, adjacent] of targets) {
    for (const to of [...adjacent].sort()) {
      edges.push({ id: `edge-${edges.length}`, sources: [ids.get(from)!.id], targets: [ids.get(to)!.id] });
    }
  }
  const result = await elk.layout({
    id: 'canvas', children: [...ids.values()], edges,
    layoutOptions: {
      'elk.algorithm': 'layered', 'elk.direction': 'RIGHT', 'elk.randomSeed': '42',
      'elk.spacing.nodeNode': '28', 'elk.layered.spacing.nodeNodeBetweenLayers': '72',
      'elk.spacing.componentComponent': String(LAYOUT_GROUP_GAP),
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
      'elk.layered.compaction.postCompaction.strategy': 'LEFT',
    },
  });
  const positions = new Map(result.children?.map(({ id, x, y }) => [id, { x, y }]));
  return Object.fromEntries([...ids].map(([id, node]) => {
    const position = positions.get(node.id);
    if (position?.x === undefined || position.y === undefined) throw new Error('ELK omitted a node position');
    return [id, { x: position.x, y: position.y }];
  }));
}
