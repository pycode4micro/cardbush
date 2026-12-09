import { uiText } from '../../i18n';
import { Network } from 'lucide-react';
import { graphLinks, layoutNodes, nodeDependencies, nodeName, nodePosition, type MdDocument } from './markdownGraph';

/** A quiet overview of the article. The full canvas is an explicit secondary view. */
export function MdGraphOverview({ document, flow, onOpen, language }: { document: MdDocument; flow?: boolean; onOpen: () => void; language: string }) {
  if (!document.nodes.length) return null;
  return <button type="button" className="md-graph-overview" onClick={onOpen} aria-label={uiText(language)('mdGraphOverview.expandGraph')}>
    <span><Network size={13}/>{uiText(language)('mdGraphOverview.overview')}</span>
    <MdGraphThumbnail document={document} flow={flow}/>
  </button>;
}

export function MdGraphThumbnail({ document, flow, states }: { document: MdDocument; flow?: boolean;
  states?: ReadonlyMap<string, { status: string; label: string }>;
}) {
  if (!document.nodes.length) return null;
  const layout = layoutNodes(document.nodes, flow);
  const points = new Map(document.nodes.map(node => [node.id, nodePosition(node) ?? layout.get(node.id)!]));
  const values = [...points.values()], x = Math.min(...values.map(point => point.x)) - 24, y = Math.min(...values.map(point => point.y)) - 24;
  const width = Math.max(...values.map(point => point.x)) - x + 208, height = Math.max(...values.map(point => point.y)) - y + 100;
  return <svg viewBox={`${x} ${y} ${width} ${height}`} aria-hidden="true">
      {document.nodes.flatMap(node => graphLinks(node).filter(id => points.has(id)).map(id => {
        const from = points.get(id)!, to = points.get(node.id)!;
        return <path key={`${id}:${node.id}`} d={`M${from.x + 184},${from.y + 38} L${to.x},${to.y + 38}`} strokeDasharray={flow && !nodeDependencies(node).includes(id) ? '6 6' : undefined}/>;
      }))}
      {document.nodes.map(node => { const point = points.get(node.id)!; const state = states?.get(node.id); return <g key={node.id} data-status={state?.status}>
        <rect x={point.x} y={point.y} width="184" height="76" rx="12"/>
        <text x={point.x + 16} y={point.y + (state ? 32 : 44)}>{nodeName(node).slice(0, 12)}</text>
        {state && <text x={point.x + 16} y={point.y + 58}>{state.label}</text>}
      </g>; })}
    </svg>;
}
