import { getEntityTypeColor } from '../../components/EntityTypeIcon';
import type { LayoutKind } from '../layoutRequest';

// Each point uses a 100 × 50 drawing area, with links numbered by point index.
const graphs: Record<Exclude<LayoutKind, 'types' | 'chronological'>, {
  nodes: [number, number][];
  links: [number, number][];
}> = {
  grouped: {
    nodes: [[9, 16], [22, 10], [28, 23], [13, 28], [48, 33], [58, 25], [63, 40], [78, 15], [90, 9], [92, 23]],
    links: [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [7, 8], [7, 9], [8, 9]],
  },
  focus: {
    nodes: [[50, 25], [34, 17], [66, 17], [34, 33], [66, 33], [21, 7], [79, 7], [21, 43], [79, 43]],
    links: [[0, 1], [0, 2], [0, 3], [0, 4], [1, 5], [2, 6], [3, 7], [4, 8]],
  },
  layered: {
    nodes: [[12, 25], [50, 13], [50, 37], [88, 13], [88, 37]],
    links: [[0, 1], [0, 2], [1, 3], [2, 4]],
  },
  compact: {
    nodes: [[27, 25], [39, 12], [42, 36], [55, 21], [66, 34], [73, 13]],
    links: [[0, 1], [0, 2], [1, 3], [2, 3], [3, 4], [3, 5]],
  },
};

export function LayoutPreview({ kind }: { kind: LayoutKind }) {
  if (kind === 'chronological') {
    return (
      <span className="vt-layout-preview" data-layout-preview={kind} aria-hidden="true">
        <span className="vt-layout-time-columns">
          {['01.04', '01.09', '01.15', '01.21'].map((date) => (
            <span key={date} className="vt-layout-time-column" data-date={date}>
              <span className="vt-layout-time-cards"><span /><span /></span>
            </span>
          ))}
          <span className="vt-layout-time-axis" />
        </span>
      </span>
    );
  }

  if (kind === 'types') {
    return (
      <span className="vt-layout-preview" data-layout-preview={kind} aria-hidden="true">
        <span className="vt-layout-lanes">
          {(['Person', 'Organization', 'Location'] as const).map((type) => (
            <span key={type} className="vt-layout-lane" data-entity-type={type} style={{ color: getEntityTypeColor(type) }}>
              <span /><span /><span />
            </span>
          ))}
        </span>
      </span>
    );
  }

  const { nodes, links } = graphs[kind];
  return (
    <span className="vt-layout-preview" data-layout-preview={kind} aria-hidden="true">
      <span className="vt-layout-graph">
        {links.map(([from, to]) => {
          const [x, y] = nodes[from];
          const [endX, endY] = nodes[to];
          const dx = endX - x;
          const dy = endY - y;
          return <span key={`${from}-${to}`} className="vt-layout-link" style={{
            left: `${x}%`, top: `${2 * y}%`, width: `${Math.hypot(dx, dy)}%`, rotate: `${Math.atan2(dy, dx)}rad`,
          }} />;
        })}
        {nodes.map(([x, y], index) => (
          <span key={`${x}-${y}`} className={kind === 'focus' && index === 0 ? 'vt-layout-node vt-layout-center' : 'vt-layout-node'}
            style={{ left: `${x}%`, top: `${2 * y}%` }} />
        ))}
      </span>
    </span>
  );
}
