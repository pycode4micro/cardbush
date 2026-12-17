import { uiText } from '../../i18n';

export function EventRouteChoices({ language, routes, selected, onChange }: {
  language: string;
  routes: { id: string; description: string }[];
  selected: string[];
  onChange(id: string, checked: boolean): void;
}) {
  const t = uiText(language);
  return <fieldset className="permission-event-routes">
    <legend>{t('agentThread.selectRoutes')}</legend>
    <small>{t('agentThread.onlySelected')}</small>
    {routes.map(({ id, description }) => <label key={id}>
      <input type="checkbox" checked={selected.includes(id)} onChange={e => onChange(id, e.currentTarget.checked)} />
      <span>{description.replace(/^[a-f0-9]{64}: /, '')}</span>
    </label>)}
  </fieldset>;
}
