import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown } from 'lucide-react';

export interface SettingsDropdownOption {
  value: string;
  label: ReactNode;
  selectedLabel?: ReactNode;
  description?: ReactNode;
  group?: string;
  searchText?: string;
  icon?: ReactNode;
  disabled?: boolean;
}

export function SettingsDropdown({ id, name, label, describedBy, value, options, disabled, onChange, minMenuWidth = 218, align = 'end' }: {
  id?: string;
  name?: string;
  label: string;
  describedBy?: string;
  value: string;
  options: SettingsDropdownOption[];
  disabled?: boolean;
  onChange: (value: string) => void;
  minMenuWidth?: number;
  align?: 'start' | 'end';
}) {
  const generatedId = useId();
  const menuId = `${id ?? generatedId}-options`;
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const selectedIndex = options.findIndex(option => option.value === value);
  const [activeIndex, setActiveIndex] = useState(Math.max(0, selectedIndex));
  const search = useRef({ text: '', time: 0 });
  const enabledIndices = options.flatMap((option, index) => option.disabled ? [] : [index]);
  const groups: { label?: string; items: { option: SettingsDropdownOption; index: number }[] }[] = [];
  options.forEach((option, index) => {
    if (!groups.length || groups.at(-1)!.label !== option.group) groups.push({ label: option.group, items: [] });
    groups.at(-1)!.items.push({ option, index });
  });

  const close = (restoreFocus = false) => {
    menu.current?.hidePopover();
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  };
  const show = (index = selectedIndex) => {
    setActiveIndex(index >= 0 && !options[index]?.disabled ? index : enabledIndices[0] ?? 0);
    setOpen(true);
  };
  const choose = (index: number) => {
    if (!options[index] || options[index].disabled) return;
    if (options[index].value !== value) onChange(options[index].value);
    close(true);
  };

  useLayoutEffect(() => {
    if (!open || disabled || !trigger.current || !menu.current) return;
    const rect = trigger.current.getBoundingClientRect();
    const gap = 6, margin = 12;
    const width = Math.max(0, Math.min(Math.max(rect.width, minMenuWidth), window.innerWidth - margin * 2));
    // Measure wrapped labels at the actual width before choosing a side.
    Object.assign(menu.current.style, { width: `${width}px`, maxHeight: '336px' });
    menu.current.showPopover();
    const below = window.innerHeight - rect.bottom - gap - margin;
    const above = rect.top - gap - margin;
    const wanted = Math.min(336, menu.current.scrollHeight + 2);
    const upwards = below < wanted && above > below;
    const height = Math.max(0, Math.min(336, upwards ? above : below));
    const alignLeft = (align === 'start') !== (getComputedStyle(trigger.current).direction === 'rtl');
    Object.assign(menu.current.style, {
      left: `${Math.min(Math.max(margin, alignLeft ? rect.left : rect.right - width), window.innerWidth - width - margin)}px`,
      top: `${upwards ? rect.top - gap : rect.bottom + gap}px`,
      width: `${width}px`, maxHeight: `${height}px`,
      translate: upwards ? '0 -100%' : 'none',
    });
  }, [open, disabled, options.length, minMenuWidth, align]);

  useEffect(() => {
    const node = menu.current;
    const sync = (event: Event) => { if ((event as ToggleEvent).newState === 'closed') setOpen(false); };
    node?.addEventListener('toggle', sync);
    return () => node?.removeEventListener('toggle', sync);
  }, []);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => { if (!menu.current?.contains(event.target as Node)) close(); };
    window.addEventListener('resize', dismiss);
    document.addEventListener('scroll', dismiss, true);
    return () => { window.removeEventListener('resize', dismiss); document.removeEventListener('scroll', dismiss, true); };
  }, [open]);
  useEffect(() => {
    if (disabled) close();
  }, [disabled]);
  useEffect(() => {
    const list = menu.current;
    const option = list?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`);
    if (!open || !list || !option) return;
    // Scroll the menu itself; scrollIntoView can move the settings page too.
    if (option.offsetTop < list.scrollTop) list.scrollTop = option.offsetTop - 5;
    else if (option.offsetTop + option.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = option.offsetTop + option.offsetHeight - list.clientHeight + 5;
    }
  }, [activeIndex, open]);

  return <div className="settings-dropdown">
    {name && <input type="hidden" name={name} value={value} disabled={disabled} />}
    <button ref={trigger} id={id} value={value} type="button" className="settings-dropdown-trigger" role="combobox"
      aria-label={label} aria-describedby={describedBy} aria-controls={menuId} aria-expanded={open}
      aria-haspopup="listbox" aria-activedescendant={open ? `${menuId}-${activeIndex}` : undefined}
      disabled={disabled} onClick={() => open ? close() : show()}
      onKeyDown={event => {
        if (event.key === 'Tab') { if (open) close(); return; }
        if (event.key === 'Escape') { if (open) { event.preventDefault(); event.stopPropagation(); close(true); } return; }
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          if (event.key === 'Home') return show(enabledIndices[0]);
          if (event.key === 'End') return show(enabledIndices.at(-1));
          if (!open) return show();
          const current = enabledIndices.indexOf(activeIndex);
          setActiveIndex(enabledIndices[(current + (event.key === 'ArrowDown' ? 1 : -1) + enabledIndices.length) % enabledIndices.length] ?? 0);
        } else if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          if (open) choose(activeIndex); else show();
        } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          const now = Date.now();
          search.current = { text: now - search.current.time < 700 ? search.current.text + event.key : event.key, time: now };
          const text = search.current.text.toLocaleLowerCase();
          const index = options.findIndex(option => !option.disabled && (option.searchText ?? String(option.label)).toLocaleLowerCase().startsWith(text));
          if (index >= 0) { event.preventDefault(); show(index); }
        }
      }}>
      {options[selectedIndex]?.icon}<span>{options[selectedIndex]?.selectedLabel ?? options[selectedIndex]?.label ?? value}</span><ChevronDown size={14} aria-hidden="true" />
    </button>
    <div ref={menu} id={menuId} popover="auto" className="settings-dropdown-popover" role="listbox" aria-label={label}>
      {groups.map((group, groupIndex) => <div key={groupIndex} role={group.label ? 'group' : 'presentation'} aria-label={group.label}>
      {group.label && <div className="settings-dropdown-group-label" aria-hidden="true">{group.label}</div>}
      {group.items.map(({ option, index }) => <button key={option.value} value={option.value} id={`${menuId}-${index}`} data-index={index}
        className={`settings-dropdown-option${index === activeIndex ? ' highlighted' : ''}`} type="button" role="option"
        aria-selected={value === option.value} disabled={option.disabled} tabIndex={-1}
        onPointerMove={() => !option.disabled && setActiveIndex(index)} onPointerDown={event => event.preventDefault()}
        onClick={() => choose(index)}>
        {option.icon}<span>{option.label}{option.description && <small className="settings-dropdown-description">{option.description}</small>}</span>{value === option.value && <Check size={14} aria-hidden="true" />}
      </button>)}</div>)}
    </div>
  </div>;
}
