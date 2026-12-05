import type { AppLanguage } from '../../types';
import { uiText } from '../../i18n';
import { AssistantStage } from '../assistant/AssistantCharacter';
import { useAssistantActivity } from '../assistant/assistantActivity';
import { useAssistantActions } from '../assistant/useAssistantActions';
import { useSidebarContextMenu } from '../sidebar/SidebarContextMenu';

export function AssistantStageButton({ language, active, unread, onOpen }: {
  language: AppLanguage; active: boolean; unread: number; onOpen(): void;
}) {
  const assistant = useAssistantActions(language);
  const { menu, openContextMenu } = useSidebarContextMenu();
  const activity = useAssistantActivity();
  const t = uiText(language);
  const name = assistant.profile.name;
  const status = t(`assistantActivity.${activity}`);
  const number = new Intl.NumberFormat(language);
  const label = unread > 0
    ? t('assistantActivity.openUnread', { name, status, count: number.format(unread) })
    : t('assistantActivity.open', { name, status });
  return <>
    <button className="sidebar-assistant" type="button" data-nav-section="assistant"
      aria-current={active ? 'page' : undefined} aria-label={label} title={label}
      onClick={onOpen} onContextMenu={event => openContextMenu(event, 'nav:assistant', assistant.items)}
      onKeyDown={event => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openContextMenu(event, 'nav:assistant', assistant.items);
      }}>
      <AssistantStage state={activity}/>
      <span className="sidebar-assistant-name">{name}</span>
      {unread > 0 && <span className="sidebar-assistant-unread" aria-hidden="true">
        {unread > 99 ? t('assistantActivity.unreadOverflow', { count: number.format(99) }) : number.format(unread)}
      </span>}
    </button>
    {menu}
    {assistant.dialog}
  </>;
}
