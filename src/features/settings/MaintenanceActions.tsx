import { Database, FileClock, LoaderCircle, MessagesSquare, Trash2 } from 'lucide-react';
import { uiText } from '../../i18n';
import type { AppLanguage } from '../../types';
import { SettingsSwitch } from './SettingsControls';

const actions = [
  {
    target: 'conversation', icon: MessagesSquare, action: 'common.clear',
    title: 'settingsView.clearConversationHistory',
    description: 'settingsView.deleteConversationsMessagesAndSummariesKeepProject',
  },
  {
    target: 'logs', icon: FileClock, action: 'common.clear',
    title: 'settingsView.clearLogsCache',
    description: 'settingsView.clearRuntimeLogsAndOldCrashReports',
  },
  {
    target: 'cache', icon: Database, action: 'settingsView.clear',
    title: 'settingsView.clearApplicationCache',
    description: 'settingsView.clearApplicationCacheDescription',
  },
] as const;

export type MaintenanceTarget = (typeof actions)[number]['target'];

type MaintenanceActionsProps = {
  language: AppLanguage;
  busyTarget: MaintenanceTarget | '';
  runtimeBusy: boolean;
  supported: Record<MaintenanceTarget, boolean>;
  cookies?: { checked: boolean; onChange: (checked: boolean) => void };
  onClear: (target: MaintenanceTarget) => void;
};

export function MaintenanceActions({
  language, busyTarget, runtimeBusy, supported, cookies, onClear,
}: MaintenanceActionsProps) {
  const t = uiText(language);
  return (
    <div className="maintenance-action-list">
      {actions.map(({ target, icon: Icon, title, description, action }) => {
        const disabled = Boolean(busyTarget) || !supported[target] || (target === 'conversation' && runtimeBusy);
        return (
          <div key={target} className="maintenance-action-row">
            <Icon aria-hidden="true" />
            <span>
              <strong>{t(title)}</strong>
              <small>{t(description)}</small>
            </span>
            <button
              className="secondary-button"
              type="button"
              aria-label={t(title)}
              title={supported[target] ? undefined : t('settingsView.thisApiIsNotAvailableInThe')}
              disabled={disabled}
              onClick={() => onClear(target)}
            >
              {busyTarget === target ? <LoaderCircle aria-hidden="true" /> : <Trash2 aria-hidden="true" />}
              {t(action)}
            </button>
            {target === 'cache' && supported.cache && cookies && (
              <div className="maintenance-action-option">
                <SettingsSwitch
                  title={t('settingsView.alsoClearBrowserCookies')}
                  subtitle={t('settingsView.clearingBrowserCookiesMaySignOut')}
                  checked={cookies.checked}
                  disabled={disabled}
                  onChange={cookies.onChange}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
