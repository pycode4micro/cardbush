import type { WebhookRole } from '../../../electron/contextWebhookTypes';
import { uiText } from '../../i18n';

export function WebhookRoleFields({ language, value, onChange, locked }: {
  language: string; value?: WebhookRole; onChange(value?: WebhookRole): void; locked?: boolean;
}) {
  const t = uiText(language);
  return <fieldset className="webhook-role-fields" disabled={locked}>
    <label>{t('webhook.recipient')}<select name="webhook-recipient" value={value ? 'role' : 'assistant'} onChange={event =>
      onChange(event.target.value === 'role' ? { name: '', instructions: '' } : undefined)}>
      <option value="assistant">{t('webhook.recipientAssistant')}</option><option value="role">{t('webhook.recipientRole')}</option>
    </select></label>
    {value && <>
      <label>{t('webhook.roleName')}<input name="webhook-role-name" required maxLength={80} value={value.name} onChange={event => onChange({ ...value, name: event.target.value })}/></label>
      <label>{t('webhook.roleInstructions')}<textarea name="webhook-role-instructions" required maxLength={16000} value={value.instructions} onChange={event => onChange({ ...value, instructions: event.target.value })}/></label>
      <p className="webhook-note">{t('webhook.roleHelp')}</p>
    </>}
  </fieldset>;
}
