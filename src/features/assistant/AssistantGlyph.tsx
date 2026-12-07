import type { AssistantIconPreference } from './assistantIcon';

export function AssistantGlyph({ kind, image }: AssistantIconPreference) {
  if (kind === 'custom' && image) return <img className="assistant-glyph" data-icon={kind} src={image} alt="" draggable={false}/>;
  return <svg className="assistant-glyph" data-icon={kind} viewBox="0 0 24 24" aria-hidden="true">
    {kind === 'card' ? <path fill="currentColor" fillRule="evenodd" d="M6.5 4.5h10.3l5 5a2 2 0 0 1 .5 1.9l-1.7 6.5a2.6 2.6 0 0 1-2.5 2H4a2.5 2.5 0 0 1-2.4-3.1l2.4-10.3a2.6 2.6 0 0 1 2.5-2Zm10.1 1.9v3.9h3.9ZM8.2 10.5a.95.95 0 0 0-.95.95v2.2a.95.95 0 1 0 1.9 0v-2.2a.95.95 0 0 0-.95-.95Zm5.1 0a.95.95 0 0 0-.95.95v2.2a.95.95 0 1 0 1.9 0v-2.2a.95.95 0 0 0-.95-.95Z"/>
      : <g fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
        <rect x="2.5" y="6.9" width="19" height="13.4" rx="4.2"/>
        <path d="M12 3.4v3.5M8.5 12v2.9m7-2.9v2.9"/>
      </g>}
  </svg>;
}
