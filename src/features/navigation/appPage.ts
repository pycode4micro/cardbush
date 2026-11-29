import type { AppSection } from '../../types';
import type { SettingsPage } from '../settings/settingsNavigation';
export type FeatureSection = Exclude<AppSection, 'home' | 'assistant' | 'chat'>;
export type HomePage = { kind: 'overview'; editing?: true } | { kind: 'events' | 'projects' | 'recent' } |
  { kind: 'project' | 'component'; id: string } | { kind: 'event'; id: string; page?: string };

export type WorkspaceDestination = AppSection | 'tabs';
/** Library pages can browse the conversation's tabs without inheriting its open split. */
export function splitPage(section: AppSection) {
  return section === 'chat' || section === 'assistant' || section === 'md-presentation' || section === 'team' ? undefined : section;
}

export type AppPage =
  | { section: 'tabs' }
  | { section: 'home'; page: HomePage }
  | { section: 'chat'; conversationId: string }
  | { section: 'settings'; agentId: string; settingsSection: SettingsPage; pluginTab: 'plugins' | 'skills' }
  | { section: Exclude<AppSection, 'chat' | 'home'> };
