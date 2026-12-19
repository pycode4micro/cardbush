import { Suspense, type KeyboardEvent, type ReactNode } from 'react';
import { Blocks, CalendarClock, ChevronRight, MessageSquare, Plus, Settings2, Waves } from 'lucide-react';
import type { EventPresentation, FriendsSnapshot, FriendsWorkEvent } from '@cardbush/bush-protocol';
import { uiText } from '../../i18n';
import type { AppLanguage, ConversationSummary, ProjectItem } from '../../types';
import { FriendsEventDetails, FriendsExecutionRequests } from '../assistant/events/EventDetails';
import { eventFailureText, latestEventOutcome, outcomeLabel } from '../assistant/events/eventOutcome';
import { DeferredModuleNotice, recoverableLazy } from '../../shared/recoverableLazy';
import { useDisclosureState } from '../navigation/useDisclosureState';
import { HtmlComponentSurface } from '../components/HtmlComponentSurface';
import { HtmlComponentContext } from '../components/HtmlComponentContext';
import type { HtmlComponent } from '../components/componentModel';
import { conversationMatchesScope } from '../conversationScope';
import type { HomePage } from '../navigation/appPage';
import { usePageScroll, type PageOffsets } from '../navigation/usePageScroll';
import type { SidebarMenuEvent } from '../sidebar/SidebarContextMenu';

const AutomationCalendar = recoverableLazy('desktop-calendar', async () => {
  const module = await import('../automations/AutomationCalendar');
  return { default: module.AutomationCalendar };
}, (props, retry) => <DeferredModuleNotice language={props.language} retry={retry}/>);

export type LibraryReadingState = { offsets: PageOffsets; detailOffsets: PageOffsets; expanded: Set<string>; calendarDay?: Date };
function EventCalendar({language, reading, snapshot}: {language: AppLanguage; reading: LibraryReadingState; snapshot?: FriendsSnapshot}) {
  const disclosure = useDisclosureState('calendar', reading.expanded);
  return <details {...disclosure}><summary>{uiText(language)('automationPanel.calendarView')}</summary>
    {disclosure.open && <Suspense fallback={<p role="status">{uiText(language)('common.loading')}</p>}>
      <AutomationCalendar language={language} snapshot={snapshot} initialDay={reading.calendarDay} onSelectDay={day => { reading.calendarDay = day; }}/>
    </Suspense>}
  </details>;
}

type MenuHandler = (trigger: SidebarMenuEvent) => void;
function menuTriggerProps(openMenu?: MenuHandler) {
  if (!openMenu) return;
  return { 'aria-haspopup': 'menu' as const, onContextMenu: openMenu, onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openMenu(event);
  }};
}
function Row({title, detail, icon, trailing, open, openMenu}: {title: string; detail?: ReactNode; icon: ReactNode; trailing?: ReactNode; open(): void; openMenu?: MenuHandler}) {
  return <button className="desktop-row" type="button" onClick={open} {...menuTriggerProps(openMenu)}><span className="desktop-row-icon">{icon}</span>
    <span><strong>{title}</strong>{detail && <small>{detail}</small>}</span>{trailing}<ChevronRight className="desktop-row-arrow"/></button>;
}
function EventRow({event, language, open, openMenu}: {event: FriendsWorkEvent; language: string; open(): void; openMenu: MenuHandler}) {
  const t = uiText(language);
  const outcome = latestEventOutcome(event);
  const status = t(`yourFriends.status.${event.status}`);
  const text = outcome?.text?.trim();
  const preview = text && outcome?.status === 'failed' ? eventFailureText(text, language) : text;
  const label = outcome && outcomeLabel(outcome.status, language);
  return <Row title={event.title} icon={<CalendarClock/>} open={open} openMenu={openMenu}
    trailing={event.status !== outcome?.status && <small className="event-schedule-status">{status}</small>}
    detail={<span className="event-row-detail" data-outcome={outcome?.status}>
      {outcome ? <>
        <span className="event-outcome-status">{label}</span>
        {outcome.at && <time dateTime={outcome.at}>{new Date(outcome.at).toLocaleString(language,
          {dateStyle:'short', timeStyle:'short', timeZone:event.recurrence?.timeZone})}</time>}
        {preview && <span className="event-preview">{preview.slice(0, 240)}</span>}
      </> : <span>{t('assistant.events.notRun')}</span>}
    </span>}/>;
}
type HomeProps = {
  visible: boolean;
  reading: LibraryReadingState;
  projectsRef: (element: HTMLDivElement | null) => void;
  language: AppLanguage; page: HomePage; projects: ProjectItem[]; conversations: ConversationSummary[]; assistantName: string;
  events: FriendsWorkEvent[]; snapshot?: FriendsSnapshot; components: HtmlComponent[]; error: boolean; retry(): Promise<void>;
  onEventMenu(trigger: SidebarMenuEvent, event: FriendsWorkEvent): void;
  onEditEvent(): void;
  onPage(page: HomePage): void; onProject(project: ProjectItem): void; onConversation(id: string): void;
  onAssistant(): void;
};
export function DesktopHomeView(p: HomeProps) {
  const {language, page, events, projects, conversations, onPage} = p;
  const t = uiText(language), recent = t('chatSidebar.recent'), projectLabel = t('archivedItemsPanel.projects'), eventLabel = t('desktop.events');
  const selected = page.kind === 'event' ? events.find(item => item.id === page.id) : undefined;
  const pages = selected?.presentation?.pages ?? [];
  const subpage = page.kind === 'event' ? pages.find(item => item.id === page.page) : undefined;
  const parents: EventPresentation['pages'] = [];
  for (let parentId = subpage?.parentId; parentId;) {
    const parent = pages.find(item => item.id === parentId);
    if (!parent || parents.includes(parent)) break;
    parents.unshift(parent);
    parentId = parent.parentId;
  }
  const children = pages.filter(item => item.parentId === subpage?.id);
  const project = page.kind === 'project' ? projects.find(item => item.id === page.id) : undefined;
  const attached = subpage?.componentId ? p.components.find(item => item.id === subpage.componentId) : undefined;
  const heading = page.kind === 'events' ? eventLabel : page.kind === 'event' ? subpage?.title ?? selected?.title ?? eventLabel : project?.title ?? projectLabel;
  const detail = 'id' in page;
  const pageKey = detail ? JSON.stringify([page.kind, page.id, page.kind === 'event' ? page.page : undefined])
    : page.kind;
  const scroll = usePageScroll(detail ? p.reading.detailOffsets : p.reading.offsets, pageKey);
  const recentRows = (items: ConversationSummary[]) => items.map(item => <Row key={item.id} title={item.title} detail={item.preview}
    icon={<MessageSquare/>} open={() => p.onConversation(item.id)}/>);
  return <section key={pageKey} className="desktop-library" aria-label={heading} data-desktop-page={page.kind}
    data-page-visible={p.visible} aria-hidden={!p.visible || undefined} inert={!p.visible} ref={scroll}>
    {page.kind !== 'events' && <nav className="desktop-crumbs" aria-label={t('desktop.breadcrumb')}>
      {page.kind === 'event' ? <button onClick={() => onPage({kind:'events'})}>{eventLabel}</button>
        : <button onClick={p.onAssistant}>{p.assistantName}</button>}
      {subpage && selected && <><ChevronRight/><button onClick={() => onPage({kind:'event',id:selected.id})}>{selected.title}</button></>}
      {selected && parents.map(parent => <span className="desktop-crumb-part" key={parent.id}><ChevronRight/><button onClick={() => onPage({kind:'event',id:selected.id,page:parent.id})}>{parent.title}</button></span>)}
      {project && <><ChevronRight/><button onClick={() => onPage({kind:'projects'})}>{projectLabel}</button></>}
    </nav>}
    {page.kind === 'events' ? <header className="desktop-event-heading">
      <h1>{heading}</h1>
      <button type="button" className="desktop-event-edit" onClick={p.onEditEvent}><Plus/>{t('assistant.events.create')}</button>
    </header> : selected && !subpage ? <header className="desktop-detail-heading">
      {selected.presentation?.cover && <div aria-hidden="true" className="desktop-detail-art" data-cover={selected.presentation.cover}/>}
      <div><small>{t(`yourFriends.status.${selected.status}`)}</small><h1>{heading}</h1>
        {!selected.conversationExecution && (selected.presentation?.summary || selected.intent !== selected.title) && <p>{selected.presentation?.summary ?? selected.intent}</p>}</div>
      <button type="button" className="desktop-event-edit" onClick={p.onEditEvent}><Settings2/>{t('assistant.events.manage')}</button>
    </header> : <h1>{heading}</h1>}
    {page.kind === 'events' && <div className="desktop-list">
      {events.map(item => <EventRow key={item.id} event={item} language={language}
        open={() => onPage({kind:'event', id:item.id})} openMenu={trigger => p.onEventMenu(trigger, item)}/>)}
      {!events.length && <p role="status">{t(p.error ? 'desktop.eventsUnavailable' : !p.snapshot ? 'desktop.loadingEvents' : 'yourFriends.noEvents')}</p>}
      {p.error && <Row title={t('desktop.retryEvents')} icon={<Waves/>} open={p.retry}/>}
      <EventCalendar language={language} reading={p.reading} snapshot={p.snapshot}/></div>}
    {page.kind === 'projects' && <div className="desktop-list" ref={p.projectsRef}/>}
    {project && <><p className="desktop-path">{project.rootPath}</p><section className="desktop-shelf"><h2>{recent}</h2><div className="desktop-list">
      {recentRows(conversations.filter(item => conversationMatchesScope(item,{mode:'project',projectId:project.id,projectDir:project.rootPath})))}
      {!project.missing && <Row title={t('chatSidebar.newChat')} icon={<Plus/>} open={() => p.onProject(project)}/>}</div></section></>}
    {subpage && <section className="desktop-authored" data-layout={subpage.layout}>{subpage.items.map((item,index) =>
      <div key={index}><h2>{item.label}</h2><p>{item.text}</p></div>)}{attached && <div className="desktop-component"><HtmlComponentContext.Provider value={null}>
        <HtmlComponentSurface component={attached} eventPage={subpage} active/>
      </HtmlComponentContext.Provider></div>}</section>}
    {selected && children.length > 0 && <div className="desktop-list">{children.map(item =>
      <Row key={item.id} title={item.title} detail={item.items[0]?.label} icon={<Blocks/>} open={() => onPage({kind:'event',id:selected.id,page:item.id})}/>)}</div>}
    {selected && !subpage && <FriendsEventDetails event={selected} snapshot={p.snapshot} language={language} showHeading={false} expanded={p.reading.expanded}/>}
    {selected && !subpage && p.snapshot?.active?.eventId === selected.id && Boolean(p.snapshot.permissions.length || p.snapshot.solutions.length) &&
      <FriendsExecutionRequests snapshot={p.snapshot} language={language} refresh={p.retry}/>}
    {((page.kind === 'event' && !selected) || (page.kind === 'project' && !project)) &&
      <p role="status">{t(page.kind === 'event' && !p.snapshot ? (p.error ? 'desktop.eventsUnavailable' : 'desktop.loadingEvents') : 'desktop.itemUnavailable')}</p>}
  </section>;
}
