import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import type { AutomationRun } from '@cardbush/bush-protocol';
import { uiText } from '../../i18n';
import './automations.css';
import { useDisclosureState } from '../navigation/useDisclosureState';
import { eventFailureText } from '../assistant/events/eventOutcome';

// History may outlive its source conversation. Read only the saved result,
// by its exact receipt, without loading or promoting the execution session.
export type ResultContentView = ComponentType<{ content: string; language: string }>;
type ResultProps = { jobId: string; runId: string; summary?: string; language: string; ResultContent: ResultContentView };

export function SavedEventResult({ jobId, runId, summary, language, ResultContent }: ResultProps) {
  const [saved, setSaved] = useState<AutomationRun | null>();
  const t = uiText(language);
  useEffect(() => {
    let current = true;
    void (async () => {
      const page = await window.cardbushDesktop!.automationCommand({ action: 'results', id: jobId, runIds: [runId] }) as
        { results: Array<AutomationRun & { jobId: string }> };
      const run = page.results.find(item => item.id === runId && item.jobId === jobId);
      if (current) setSaved(run ?? null);
    })().catch(() => { if (current) setSaved(null); });
    return () => { current = false; };
  }, [jobId, runId]);
  const content = saved?.result || saved?.summary || summary;
  const error = saved?.error;
  const explanation = error && eventFailureText(error, language);
  return <>
    {error && <p className="event-run-error">{explanation !== error && <span>{explanation}</span>}<code>{error}</code></p>}
    {content && content !== error && <ResultContent content={content} language={language}/>}
    {!content && !error && <p role="status">{t(saved === undefined ? 'common.loading' : 'conversationEvents.resultUnavailable')}</p>}
  </>;
}

export function EventResultDisclosure({ children, expanded, afterResult, ...props }: ResultProps & { children: ReactNode; afterResult?: ReactNode; expanded?: Set<string> }) {
  const disclosure = useDisclosureState(JSON.stringify(['run', props.jobId, props.runId]), expanded);
  return <details className="event-result-disclosure" {...disclosure}>
    <summary>{children}</summary>
    {disclosure.open && <SavedEventResult key={JSON.stringify([props.jobId, props.runId])} {...props}/>}
    {disclosure.open && afterResult}
  </details>;
}
