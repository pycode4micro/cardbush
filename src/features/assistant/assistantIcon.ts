import { useSyncExternalStore } from 'react';

export interface AssistantIconPreference {
  kind: 'robot' | 'card' | 'custom';
  image?: string;
}

const key = 'cardbush_assistant_sidebar_icon_v1';
const changed = 'cardbush:assistant-sidebar-icon';
const defaultIcon: AssistantIconPreference = { kind: 'robot' };
let previous: string | null = null;
let cached = defaultIcon;

export function readAssistantIcon(): AssistantIconPreference {
  let raw: string | null;
  try { raw = localStorage.getItem(key); } catch { return defaultIcon; }
  if (raw === previous) return cached;
  previous = raw;
  cached = defaultIcon;
  if (raw) {
    try {
      const { kind, image } = JSON.parse(raw);
      const validImage = typeof image === 'string' && /^data:image\/(?:webp|png);base64,[A-Za-z0-9+/]+=*$/.test(image);
      const selected = kind === 'card' || (kind === 'custom' && validImage) ? kind : 'robot';
      cached = { kind: selected, ...(validImage ? { image } : {}) };
    } catch { /* A damaged appearance preference falls back to the built-in icon. */ }
  }
  return cached;
}

export function saveAssistantIcon(value: AssistantIconPreference) {
  if (value.kind === 'robot' && !value.image) localStorage.removeItem(key);
  else localStorage.setItem(key, JSON.stringify(value));
  window.dispatchEvent(new Event(changed));
}

function subscribe(listener: () => void) {
  const onStorage = (event: StorageEvent) => { if (event.key === key || event.key === null) listener(); };
  window.addEventListener('storage', onStorage);
  window.addEventListener(changed, listener);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(changed, listener);
  };
}

export const useAssistantIcon = () => useSyncExternalStore(subscribe, readAssistantIcon);
