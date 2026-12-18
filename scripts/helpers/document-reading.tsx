import React from 'react';
import { createRoot } from 'react-dom/client';
import { DocumentReadingProvider, DocumentReadingSelect } from '../../src/features/inspector/DocumentReading';
import { InspectorWebview } from '../../src/features/inspector/InspectorWebview';
import { inspectorSource } from '../../src/features/inspector/inspectorTargets';
import '../../src/styles/theme.css';
import '../../src/styles/app.css';

const root = createRoot(document.getElementById('root')!);
const noop = () => {};
window.showReading = (target: string, theme = 'dark', language = 'zh', source = inspectorSource(target)) =>
  root.render(<React.StrictMode><div className={'app theme-' + theme}>
    <DocumentReadingProvider theme={theme}>
      <div className="right-inspector-navigation">
        <div className="right-inspector-address"><span>{target}</span></div>
        <DocumentReadingSelect target={target} language={language}/>
      </div>
      <InspectorWebview key={target} identity={target} target={target} source={source} language={language}
        onNavigationStateChange={noop} onOpenTarget={noop}/>
    </DocumentReadingProvider>
  </div></React.StrictMode>);
