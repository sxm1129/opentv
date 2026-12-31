import type { SkillCategory } from '@shared/skill-catalog';

export type FilterGroupId = 'all' | 'film' | 'short-drama' | 'comic' | 'commercial' | 'game-mv' | 'ops';

export const FILTER_GROUPS: ReadonlyArray<{
  id: FilterGroupId;
  categories?: readonly SkillCategory[];
}> = [
  { id: 'all' },
  { id: 'film', categories: ['film-directing'] },
  { id: 'short-drama', categories: ['short-drama'] },
  { id: 'comic', categories: ['comic-anime'] },
  { id: 'commercial', categories: ['commercial'] },
  { id: 'game-mv', categories: ['gaming-pv', 'music-mv'] },
  { id: 'ops', categories: ['workflow-ops'] },
];

export function formatTabFileLabel(relPath: string, guideLabel: string): string {
  if (relPath === 'SKILL.md') return guideLabel;
  const base = relPath.split('/').pop() ?? relPath;
  return base.replace(/\.md$/i, '');
}

export function trimSentence(text: string): string {
  return text.trim().replace(/[\u3002\uff1b;]+$/, '');
}
