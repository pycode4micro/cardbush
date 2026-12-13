import { useEffect, useRef, useState } from 'react';
import type { PluginRuntime, PluginRuntimeAction, PluginRuntimeStatus } from '@cardbush/platform/contracts';
import type { AppLanguage } from '../../types';
import { uiText } from '../../i18n';
import { SettingsDropdown } from './SettingsDropdown';
import './pluginRuntimeSettings.css';
import { SettingsCard } from './SettingsControls';
import { useSettingsHost } from './SettingsHostContext';

const runtimes = [
  { kind: 'python', title: 'Python' },
  { kind: 'node', title: 'Node.js' },
] as const;

export function PluginRuntimeSettings({language, visible}: {language: AppLanguage; visible: boolean}) {
  const api = window.cardbushDesktop?.managePluginRuntime;
  const {remote} = useSettingsHost();
  const t = uiText(language);
  const [status, setStatus] = useState<PluginRuntimeStatus[]>();
  const [busy, setBusy] = useState<PluginRuntime>();
  const [failed, setFailed] = useState(false);
  const [selectors, setSelectors] = useState({node:'', python:''});
  const generation = useRef(0);
  useEffect(() => {
    if (!api || remote || !visible) return;
    let mounted = true;
    const refresh = () => {
      const ticket = ++generation.current;
      void api('list').then(value => { if (mounted && ticket === generation.current) { setStatus(value); setFailed(false); } },
        () => { if (mounted && ticket === generation.current) setFailed(true); });
    };
    refresh(); window.addEventListener('focus', refresh);
    return () => { mounted = false; window.removeEventListener('focus', refresh); };
  }, [api, remote, visible]);
  if (!api || remote) return null;
  const apply = async (action: PluginRuntimeAction, kind: PluginRuntime, version?: string) => {
    ++generation.current;
    setBusy(kind); setFailed(false);
    try { const next = await api(action, kind, version); ++generation.current; setStatus(next); setFailed(false); }
    catch { setFailed(true); }
    finally { setBusy(undefined); }
  };
  return <SettingsCard className="plugin-runtimes" title={t('pluginRuntimes.title')}>
    {!status && !failed && <p role="status">{t('common.loading')}</p>}
    {status && <div className="runtime-versions">
      <div className="runtime-columns" aria-hidden="true">
        <span>{t('pluginRuntimes.engine')}</span>
        <span>{t('pluginRuntimes.current')}</span>
        <span>{t('pluginRuntimes.installVersion')}</span>
      </div>
      {runtimes.map(({ kind, title }) => {
        const item = status.find(entry => entry.kind === kind);
        const selector = selectors[kind].trim();
        const invalid = !!selector && !/^\d{1,3}(?:\.\d{1,3}){0,2}$/.test(selector);
        return <div className="runtime-row" key={kind} role="group" aria-label={title} data-runtime={kind}>
          <strong>{title}</strong>
          <div className="runtime-control">
            <span className="runtime-column-label">{t('pluginRuntimes.current')}</span>
            {item?.active ? <>
              <SettingsDropdown name={'plugin-runtime-' + kind} label={t('pluginRuntimes.selectedVersion', { name: title })}
                value={item.active} disabled={!!busy} options={item.versions.map(value => ({ value, label: value }))}
                onChange={version => void apply('use', kind, version)}/>
              <button type="button" className="secondary-button" disabled={!!busy}
                onClick={() => void apply('update', kind)}>{t('pluginRuntimes.update')}</button>
            </> : <span className="runtime-unset">{t('pluginRuntimes.absent')}</span>}
          </div>
          <div className="runtime-control">
            <label className="settings-field">
              <span className="runtime-column-label">{t('pluginRuntimes.installVersion')}</span>
              <input type="text" placeholder={t('pluginRuntimes.defaultVersion')} aria-label={t('pluginRuntimes.version', { name: title })}
                value={selectors[kind]} disabled={!!busy} aria-invalid={invalid} autoComplete="off" spellCheck={false}
                onChange={event => setSelectors({ ...selectors, [kind]: event.target.value })}/>
            </label>
            <button type="button" className="secondary-button" disabled={!!busy || invalid}
              onClick={() => void apply('install', kind, selector || undefined)}>{t('pluginRuntimes.install')}</button>
            {invalid && <small className="runtime-input-error" role="alert">{t('pluginRuntimes.invalidVersion')}</small>}
          </div>
          {busy === kind && <small role="status">{t('pluginRuntimes.working', { name: title })}</small>}
        </div>;
      })}
    </div>}
    {failed && <p className="settings-inline-error" role="alert">{t('pluginRuntimes.failed')}</p>}
  </SettingsCard>;
}
