import type { UsageAnalyticsSummary } from '../../../shared/types.ts';

const collapsedLimit = 5;

export function selectUsageProjects(
  projects: UsageAnalyticsSummary['byProject'],
  { query = '', hideZero = false, expanded = false, byRuns = false } = {},
) {
  const keyword = query.trim().toLowerCase();
  const matches = keyword
    ? projects.filter(row => row.projectName.toLowerCase().includes(keyword))
    : projects;
  const ranked = matches
    .filter(row => !hideZero || (byRuns ? row.generations > 0 : row.costUsd !== 0 || row.unknownCostCount))
    .sort((first, second) => (byRuns ? second.generations - first.generations : second.costUsd - first.costUsd));

  return {
    rows: expanded ? ranked : ranked.slice(0, collapsedLimit),
    count: ranked.length,
    canExpand: ranked.length > collapsedLimit,
    onlyZeroCost: matches.length > 0 && ranked.length === 0,
    maxCost: projects.reduce((max, row) => Math.max(max, row.costUsd), 0),
    maxGenerations: projects.reduce((max, row) => Math.max(max, row.generations), 0),
  };
}
