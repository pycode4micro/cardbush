import type { AppLanguage } from '../../types';
import { uiText } from '../../i18n';
import type { CumulativeUsageStatistics } from './usageActivity';
import { SettingsCard } from './SettingsControls';
import './usageCosts.css';

type Costs = CumulativeUsageStatistics['costs'];

export function UsageCosts({ language, costs }: { language: AppLanguage; costs: Costs }) {
  const t = uiText(language);
  const money = new Intl.NumberFormat(language, { style: 'currency', currency: 'USD', maximumFractionDigits: 5 });
  const date = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' });
  const number = new Intl.NumberFormat(language);
  const estimate = (item: Pick<Costs, 'low' | 'high' | 'priced'>, tools = 0) => {
    if (!item.priced) return t('usageCosts.unpriced');
    const low = money.format(item.low + tools), high = money.format(item.high + tools);
    return low === high ? low : t('usageCosts.range', { low, high });
  };
  return <SettingsCard title={t('usageCosts.title')}>
    <div className="usage-costs">
      <div className="usage-costs-total">
        <strong>{estimate(costs, costs.tools)}</strong>
        <span>{t('usageCosts.coverage', { priced: number.format(costs.priced), unknown: number.format(costs.unpriced) })}</span>
      </div>
      <div className="usage-insights">
        {costs.priced > 0 && <span>{t('usageCosts.tools', { amount: money.format(costs.tools) })}</span>}
        {costs.writes !== undefined && <span>{t('usageCosts.writes', { tokens: number.format(costs.writes) })}</span>}
        <span>{t('usageCosts.receipts', { missing: number.format(costs.missing), partial: number.format(costs.partial) })}</span>
      </div>
      <p className="usage-recording-note">{t('usageCosts.note')}</p>
      {costs.recent.length > 0 && <details>
        <summary>{t('usageCosts.recent')}</summary>
        {costs.recent.map((item, index) => <div className="usage-costs-row" key={index}>
          <div>
            <strong>{item.model}</strong>
            <span>{date.format(new Date(item.latest))} · {item.maintenance ? t('usageCosts.maintenance') : item.id}</span>
            <span>{t('usageCosts.row', { tokens: number.format(item.tokens), priced: number.format(item.priced),
              total: number.format(item.receipts), missing: number.format(item.missing) })}</span>
          </div>
          <div>
            <strong>{estimate(item)}</strong>
            {item.source === 'chatgpt' && <span>{t('usageCosts.login')}</span>}
            {item.source === 'openai_api' && <span>{t('usageCosts.api')}</span>}
            {item.source === 'custom' && <span>{t('usageCosts.other')}</span>}
          </div>
        </div>)}
      </details>}
    </div>
  </SettingsCard>;
}
