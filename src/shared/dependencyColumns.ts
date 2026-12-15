/** Group DAG nodes by longest dependency path, keeping declaration order within each column. */
export function dependencyColumns<T extends { id: string }>(nodes: T[], dependenciesOf: (node: T) => string[]) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const levels = new Map<string, number>(), visiting = new Set<string>();
  const depth = (node: T): number => {
    if (levels.has(node.id)) return levels.get(node.id)!;
    if (visiting.has(node.id)) return 0;
    visiting.add(node.id);
    const dependencies = dependenciesOf(node).map(id => byId.get(id)).filter((item): item is T => Boolean(item));
    const level = dependencies.length ? Math.max(...dependencies.map(depth)) + 1 : 0;
    visiting.delete(node.id); levels.set(node.id, level); return level;
  };
  const groups = new Map<number, T[]>();
  nodes.forEach(node => { const level = depth(node); groups.set(level, [...groups.get(level) ?? [], node]); });
  return groups;
}
