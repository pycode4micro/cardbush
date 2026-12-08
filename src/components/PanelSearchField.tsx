import { Search } from 'lucide-react';
import type { ComponentProps } from 'react';

export function PanelSearchField({ label, className = '', ...inputProps }: ComponentProps<'input'> & { label: string }) {
  return <div className={`panel-search-field ${className}`.trim()}>
    <Search aria-hidden="true" />
    <input aria-label={label} placeholder={label} {...inputProps} />
  </div>;
}
