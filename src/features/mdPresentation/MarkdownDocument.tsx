import { useUiLanguage } from '../../i18n/react';
import { uiText } from '../../i18n';
import { useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { markdownGfmOptions } from './markdownGfmOptions';
import { mapWikiLinks } from './markdownGraph';
import { decodeFragment, scrollMarkdownAnchor } from './markdownAnchors';
import { openMarkdownExternalLink } from './markdownLinkNavigation';
import { WebLink, webLinkAddress } from '../browser/WebLink';
export { markdownOutline } from './markdownAnchors';

export function MarkdownDocument({ source, scope, onNavigate, language: selectedLanguage, loadEmbeddedResources = true }: {
  source: string; scope: string; onNavigate?: (id: string) => void; language?: string; loadEmbeddedResources?: boolean;
}) {
  const inheritedLanguage = useUiLanguage();
  const language = selectedLanguage ?? inheritedLanguage;
  const root = useRef<HTMLDivElement>(null), [missing, setMissing] = useState('');
  const heading = ({ node, children, ...props }: React.ComponentProps<'h1'> & { node?: { position?: { start: { line: number } } } }) =>
    ({ ...props, id: `${scope}-${node?.position?.start.line}`, children });
  return <div ref={root} className="markdown-document"><ReactMarkdown remarkPlugins={[[remarkGfm, markdownGfmOptions]]} components={{
    h1: props => <h1 {...heading(props)}/>, h2: props => <h2 {...heading(props)}/>, h3: props => <h3 {...heading(props)}/>,
    h4: props => <h4 {...heading(props)}/>, h5: props => <h5 {...heading(props)}/>, h6: props => <h6 {...heading(props)}/>,
    a: ({ href, children, title }) => {
      if (onNavigate && href?.startsWith('#md-node=')) return <button type="button" className="md-wiki-link" onClick={() => onNavigate(decodeFragment(href.slice(9)))}>{children}</button>;
      if (href?.startsWith('#')) return <a href={href} onClick={event => {
        event.preventDefault();
        setMissing(scrollMarkdownAnchor(root.current, href) ? '' : href);
      }}>{children}</a>;
      const Link = loadEmbeddedResources && webLinkAddress(href) ? WebLink : 'a';
      return <Link href={href} title={title} target="_blank" rel="noreferrer" onClick={event => {
        event.preventDefault();
        if (href) void openMarkdownExternalLink(href, event.currentTarget.textContent ?? '').then(opened => setMissing(opened ? '' : href)).catch(() => setMissing(href));
      }}>{children}</Link>;
    },
    ...(loadEmbeddedResources ? {} : { img: ({ alt }: { alt?: string }) => alt ? <span>{alt}</span> : null }),
  }}>{onNavigate ? mapWikiLinks(source, (id, label) => `[${label.replaceAll('[', '\\[').replaceAll(']', '\\]')}](#md-node=${encodeURIComponent(id)})`) : source}</ReactMarkdown>
    {missing && <small role="status" className="md-link-notice">{uiText(language)('markdownDocument.linkTargetNotFound')}{missing}</small>}
  </div>;
}
