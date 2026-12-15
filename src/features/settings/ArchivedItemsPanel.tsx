import { uiText } from '../../i18n';
import { ArchiveRestore, Folder, MessageSquare, Search, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { AppLanguage, ConversationSummary, ProjectItem } from '../../types';
import { conversationDisplayTitle } from '../../shared/conversationTitle';
import { conversationMatchesScope } from '../conversationScope';
import { SESSION_RETENTION_DAYS } from '@cardbush/bush-protocol';
import { changeConversationTrash, fetchTrashedConversations, type TrashedConversation } from '../../backend/api';
import { confirmAction } from '../../components/confirmAction';
import { selectConversationModel } from './conversationModel';
import { SettingsCard } from './SettingsControls';

const pageSize = 20;
const noProjects: ProjectItem[] = [];

type ArchivedItemsProps = {
  language: AppLanguage;
  conversations: (ConversationSummary & { expiresAt?: number })[];
  projects?: ProjectItem[];
  onRestoreProjects?: (ids: string[]) => void;
  onNotify: (message: string) => void;
};

export function ConversationTrashPanel({ active, onChanged, ...props }: Omit<ArchivedItemsProps, 'conversations'> & {
  active: boolean; onChanged?: () => void | Promise<void>;
}) {
  const t = uiText(props.language);
  const [items, setItems] = useState<TrashedConversation[]>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(value => value + 1);
  useEffect(() => {
    if (!active) return;
    let current = true;
    setError('');
    void fetchTrashedConversations().then(rows => {
      if (current) setItems(rows);
    }, cause => { if (current) setError(String(cause)); });
    return () => { current = false; };
  }, [active, revision]);

  useEffect(() => {
    if (!active || !items?.length) return;
    const remaining = items[items.length - 1].expiresAt - Date.now();
    const timer = window.setTimeout(() => setItems(rows => rows?.filter(row => row.expiresAt > Date.now())),
      Math.max(0, Math.min(remaining, 2_147_483_647)));
    return () => window.clearTimeout(timer);
  }, [active, items]);

  async function change(ids: string[], action: 'restore' | 'purge') {
    const changed = new Set<string>();
    try {
      for (const sessionId of ids) {
        const item = items?.find(row => row.id === sessionId);
        if (!item) throw new Error(t('sessionTrash.stale'));
        await changeConversationTrash({ action, sessionId, ticket: item.ticket });
        changed.add(sessionId);
        if (action === 'purge') selectConversationModel('', sessionId);
      }
    } catch (cause) {
      refresh();
      throw cause;
    } finally {
      if (changed.size) {
        setItems(rows => rows?.filter(row => !changed.has(row.id)));
        if (action === 'restore') await onChanged?.();
      }
    }
  }

  if (!items || error) return <SettingsCard title={t('sessionTrash.title')}>
    {error ? <p role="alert" className="settings-inline-error">{error}
      <button type="button" className="secondary-button" onClick={refresh}>{t('common.retry')}</button>
    </p> : <p role="status">{t('sessionTrash.loading')}</p>}
  </SettingsCard>;
  return <ArchivedItemsManager {...props} conversations={items} onRestoreConversations={ids => change(ids, 'restore')}
    onPurge={id => change([id], 'purge')} />;
}

/** Both hosts share presentation; each supplies its own archived rows and restore operation. */
export function ArchivedItemsManager({ language, conversations: archivedConversations, projects = noProjects, onRestoreProjects, onNotify,
  onRestoreConversations, onPurge, showProjects = true }: ArchivedItemsProps & {
  onRestoreConversations: (ids: string[]) => void | Promise<void>; showProjects?: boolean; onPurge?: (id: string) => Promise<void>;
}) {
  const t = uiText(language);
  const [tab, setTab] = useState<'conversations' | 'projects'>('conversations');
  const trash = Boolean(onPurge) && tab === 'conversations';
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const restoring = useRef(false);

  const archivedProjects = useMemo(() => projects.filter(item => item.archived), [projects]);
  const rows = useMemo(() => tab === 'conversations'
    ? archivedConversations.map(item => {
      const project = projects.find(candidate => conversationMatchesScope(item,
        { mode: 'project', projectId: candidate.id, projectDir: candidate.rootPath }));
      const date = new Date(item.expiresAt ?? item.updatedAt);
      const formatted = Number.isNaN(date.getTime()) ? '' : date.toLocaleString(language,
        { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      return { id: item.id, title: conversationDisplayTitle(item.title),
        detail: [project?.title, item.expiresAt ? t('sessionTrash.expires', { date: formatted }) : formatted].filter(Boolean).join(' · '),
        archivedProjectId: project?.archived ? project.id : undefined };
    })
    : archivedProjects.map(item => ({ id: item.id, title: item.title, detail: item.rootPath,
      archivedProjectId: undefined as string | undefined })),
  [tab, archivedConversations, archivedProjects, projects, language]);
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const filtered = rows.filter(item => terms.every(term => `${item.title} ${item.detail}`.toLocaleLowerCase().includes(term)));
  const lastPage = Math.max(0, Math.ceil(filtered.length / pageSize) - 1);
  const currentPage = Math.min(page, lastPage);
  const visibleRows = filtered.slice(currentPage * pageSize, (currentPage + 1) * pageSize);

  async function restore(items: typeof rows) {
    if (restoring.current) return;
    restoring.current = true; setBusy(true); setError('');
    try {
      if (tab === 'conversations') {
        await onRestoreConversations(items.map(item => item.id));
        const parentIds = [...new Set(items.flatMap(item => item.archivedProjectId ? [item.archivedProjectId] : []))];
        if (parentIds.length) onRestoreProjects?.(parentIds);
      } else {
        onRestoreProjects?.(items.map(item => item.id));
      }
      onNotify(uiText(language)('archivedItemsPanel.restored', { value1: items.length, value2: (tab === 'conversations' ? uiText(language)('archivedItemsPanel.chats') : uiText(language)('archivedItemsPanel.projects_bcfe89c')) }));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally { restoring.current = false; setBusy(false); }
  }
  async function purge(item: typeof rows[number]) {
    if (restoring.current || !onPurge) return;
    restoring.current = true; setBusy(true); setError('');
    try {
      if (!await confirmAction({ title: t('sessionTrash.permanent'), message: t('sessionTrash.warn', { title: item.title }),
        confirmLabel: t('sessionTrash.permanent'), cancelLabel: t('agentConnectionForm.cancel') })) return;
      await onPurge(item.id);
      onNotify(t('sessionTrash.purged'));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally { restoring.current = false; setBusy(false); }
  }
  const canRestore = (items: typeof rows) => !busy && Boolean(items.length) &&
    (Boolean(onRestoreProjects) || (tab === 'conversations' && !items.some(item => item.archivedProjectId)));

  return <SettingsCard title={onPurge ? t('sessionTrash.title') : t('agentArchivesPanel.archivedItems')}
    subtitle={onPurge ? t('sessionTrash.description', { days: SESSION_RETENTION_DAYS }) : t('archivedItemsPanel.archivingHidesSidebarEntriesAndKeepsTheir')}>
    <div className="archive-manager">
      <div className="archive-manager-toolbar">
        <div className="archive-manager-tabs" role="group" aria-label={t(onPurge ? 'sessionTrash.scope' : 'archivedItemsPanel.archiveType')}>
          {(['conversations', 'projects'] as const).filter(value => showProjects || value === 'conversations').map(value => <button key={value} type="button" disabled={busy}
            aria-pressed={tab === value} onClick={() => { setTab(value); setPage(0); setError(''); }}>
            {value === 'conversations' ? <MessageSquare size={15} /> : <Folder size={15} />}
            {value === 'conversations' ? t(onPurge ? 'sessionTrash.tab' : 'conversationSearchDialog.chats') : t('sessionTrash.projectTab')}
            <span>{value === 'conversations' ? archivedConversations.length : archivedProjects.length}</span>
          </button>)}
        </div>
        <button type="button" className="secondary-button" disabled={!canRestore(filtered)} onClick={() => void restore(filtered)}>
          <ArchiveRestore size={14} />{query.trim() ? (uiText(language)('archivedItemsPanel.restoreResults')) : (uiText(language)('archivedItemsPanel.restoreAll'))}
        </button>
      </div>
      <label className="archive-manager-search"><Search size={16} aria-hidden="true" />
        <input type="search" value={query} onChange={event => { setQuery(event.target.value); setPage(0); }}
          aria-label={t(trash ? 'sessionTrash.search' : 'archivedItemsPanel.searchArchives')} placeholder={uiText(language)('archivedItemsPanel.searchTitlesOrProjects')} />
      </label>
      <div className="archive-manager-list">
        {visibleRows.map(item => <div className="archive-manager-row" key={item.id} data-archive-id={item.id}>
          {tab === 'conversations' ? <MessageSquare size={17} aria-hidden="true" /> : <Folder size={17} aria-hidden="true" />}
          <div className="archive-manager-info"><strong title={item.title}>{item.title}</strong>
            {item.detail && <small title={item.detail}>{item.detail}</small>}
            {item.archivedProjectId && <small>{uiText(language)('archivedItemsPanel.itsArchivedProjectWillAlsoBeRestored')}</small>}
          </div>
          <button type="button" className="secondary-button" disabled={!canRestore([item])}
            aria-label={`${uiText(language)('archivedItemsPanel.restore')} ${item.title}`} onClick={() => void restore([item])}>
            <ArchiveRestore size={14} />{uiText(language)('archivedItemsPanel.restore')}
          </button>
          {trash && <button type="button" className="icon-button trash-purge" disabled={busy}
            aria-label={t('sessionTrash.purge', { title: item.title })} title={t('sessionTrash.permanent')}
            onClick={() => void purge(item)}><Trash2 aria-hidden="true" /></button>}
        </div>)}
        {!visibleRows.length && <p className="archive-manager-empty">{query.trim()
          ? (t(trash ? 'sessionTrash.none' : 'archivedItemsPanel.noMatchingArchivedItems'))
          : tab === 'conversations' ? (t(trash ? 'sessionTrash.empty' : 'archivedItemsPanel.noArchivedChats')) : (uiText(language)('archivedItemsPanel.noArchivedProjects'))}</p>}
      </div>
      {lastPage > 0 && <div className="archive-manager-pagination">
        <button className="secondary-button" type="button" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>{uiText(language)('browserLibraryDialog.previous')}</button>
        <span>{currentPage + 1} / {lastPage + 1}</span>
        <button className="secondary-button" type="button" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}>{uiText(language)('browserLibraryDialog.next')}</button>
      </div>}
      {error && <p className="settings-inline-error" role="alert">{error}</p>}
    </div>
  </SettingsCard>;
}
