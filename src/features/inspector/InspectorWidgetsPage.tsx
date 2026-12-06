import { useRef } from 'react';
import type { AppLanguage } from '../../types';
import { HtmlComponentContext, type HtmlComponentHost } from '../components/HtmlComponentContext';
import { HomeBoard } from '../desktop/HomeBoard';

export function InspectorWidgetsPage({ language, active, host }: {
  language: AppLanguage; active: boolean; host: HtmlComponentHost;
}) {
  // Retained hidden pages must not publish another conversation’s context to their frames.
  const lastHost = useRef(host);
  if (active) lastHost.current = host;
  return <div className="inspector-widgets-page">
    <HtmlComponentContext.Provider value={lastHost.current}>
      <HomeBoard language={language} visible={active}/>
    </HtmlComponentContext.Provider>
  </div>;
}
