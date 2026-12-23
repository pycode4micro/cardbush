import { uiText } from '../../i18n';
import { ConversationHostContext } from '../conversationHost';
import { Suspense, useContext, useEffect, useEffectEvent, useState } from 'react';
import { MarkdownContent, MessageFileReferenceScope } from '../chatMessages';
import { formatLogPreview, shouldUsePlainTextPreview, textPreviewErrorCode, textPreviewErrorMessage } from '../../shared/textPreview';
import { codeLanguageForPath } from '../../shared/codeLanguages';
import { showUiError } from '../../shared/showUiError';
import type { AppLanguage } from '../../types';
import { parentDirectory } from './inspectorTargets';
import { FilePreviewFallback } from './FilePreviewFallback';
import { DeferredModuleNotice, recoverableLazy } from '../../shared/recoverableLazy';
import { PlainSourceLines } from '../tools/PlainSourceLines';

const SourceSyntaxLines = recoverableLazy(
  'source-syntax',
  () => import('../tools/SourceSyntaxLines'),
  (props) => <>
    <DeferredModuleNotice language={props.language ?? 'en'} basicPreview />
    <PlainSourceLines content={props.content} />
  </>,
);

type PreviewProps = {
  path: string;
  language: AppLanguage;
  onLoadingChange: (loading: boolean) => void;
};
type PreviewData = { content: string; truncated: boolean; encoding?: string; escapedControls?: boolean };

// The file belongs to the host and path. Localize failures at render time so
// changing the UI language preserves the mounted document and reading position.
function useTextPreview({ path, language, onLoadingChange }: PreviewProps, kind: 'markdown' | 'source') {
  const host = useContext(ConversationHostContext);
  const [data, setData] = useState<PreviewData | null>(null);
  const [failure, setFailure] = useState<'unavailable' | { reason: unknown } | null>(null);
  const loadingChanged = useEffectEvent(onLoadingChange);
  const reportFailure = useEffectEvent((reason: unknown) => {
    setFailure({ reason });
    if (!textPreviewErrorCode(reason)) {
      void showUiError(uiText(language)('textInspectorPreview.unableToReadPreview'),
        `${path}\n\n${textPreviewErrorMessage(reason, language)}`);
    }
  });

  useEffect(() => {
    let disposed = false;
    loadingChanged(true);
    setData(null);
    setFailure(null);
    const read = async () => {
      if (host?.readFile) {
        const { blob } = await host.readFile(path);
        return { content: await blob.slice(0, 2 * 1024 * 1024).text(), truncated: blob.size > 2 * 1024 * 1024, encoding: 'utf-8' };
      }
      return window.cardbushDesktop?.readTextPreview?.(path);
    };
    void read().then(result => {
      if (disposed) return;
      if (result) setData(codeLanguageForPath(path)?.id === 'log'
        ? { ...result, ...formatLogPreview(result.content) } : result);
      else setFailure('unavailable');
    }).catch((reason: unknown) => {
      if (!disposed) reportFailure(reason);
    }).finally(() => {
      if (!disposed) loadingChanged(false);
    });
    return () => { disposed = true; };
  }, [host?.id, host?.readFile, path]);

  const error = failure === 'unavailable'
    ? kind === 'markdown' ? uiText(language)('textInspectorPreview.localMarkdownPreviewIsUnavailable')
      : uiText(language)('textInspectorPreview.localSourcePreviewIsUnavailable')
    : failure ? textPreviewErrorMessage(failure.reason, language) : '';
  return { content: data?.content ?? '', truncated: data?.truncated, encoding: data?.encoding, escapedControls: data?.escapedControls, error };
}

export function MarkdownInspectorPreview(props: PreviewProps) {
  const { path, language } = props;
  const { content, truncated, encoding, error } = useTextPreview(props, 'markdown');

  return (
    <article className="markdown-inspector-preview">
      <div className="markdown-inspector-document">
        {error ? (
          <FilePreviewFallback message={error} path={path} language={language} />
        ) : (
          <>
            {encoding === 'gb18030' && <div className="inspector-preview-notice">
              {uiText(language)('textInspectorPreview.previewDecodedAsGb18030OriginalFileUnchanged')}
            </div>}
            {truncated && (
              <div className="inspector-preview-notice">
                {uiText(language)('textInspectorPreview.largeFileShowingTheFirst2Mib')}
              </div>
            )}
            {shouldUsePlainTextPreview(content) ? <Suspense fallback={<PlainSourceLines content={content} />}>
              <SourceSyntaxLines content={content} path={path} language={language} />
            </Suspense> : <MessageFileReferenceScope workspaceRoot={parentDirectory(path)}>
              <MarkdownContent content={content} language={language} compactImages={false} imageLoading="lazy" />
            </MessageFileReferenceScope>}
          </>
        )}
      </div>
    </article>
  );
}

export function SourceInspectorPreview(props: PreviewProps) {
  const { path, language } = props;
  const { content, truncated, encoding, escapedControls, error } = useTextPreview(props, 'source');

  return (
    <article className="source-inspector-preview">
      <div className="source-inspector-document">
        {error ? (
          <FilePreviewFallback message={error} path={path} language={language} />
        ) : (
          <>
            {(encoding === 'gb18030' || escapedControls || truncated) && (
              <div className="inspector-preview-notice source">
                {encoding === 'gb18030' && <div>{uiText(language)('textInspectorPreview.previewDecodedAsGb18030OriginalFileUnchanged')}</div>}
                {escapedControls && <div>{uiText(language)('textInspectorPreview.logControls')}</div>}
                {truncated && <div>{uiText(language)('textInspectorPreview.largeFileShowingTheFirst2Mib')}</div>}
              </div>
            )}
            <Suspense fallback={<PlainSourceLines content={content} />}>
              <SourceSyntaxLines content={content} path={path} language={language} />
            </Suspense>
          </>
        )}
      </div>
    </article>
  );
}
