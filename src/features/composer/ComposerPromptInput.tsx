import { uiText } from '../../i18n';
import { forwardRef, useContext, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { flushSync } from 'react-dom';
import type { AppLanguage, CardbushAppPlugin, PluginCommandSummary, SkillSummary } from '../../types';
import { fileUrl } from '../../shared/localPaths';
import { focusEditor, observeEditorFocus, restoreNativeEditorFocus } from '../../shared/editorFocus';
import { pluginPromptParts, type PluginPromptPart } from '../plugins/pluginPrompts';
import { promptReferenceParts, type PromptReference } from '../../shared/promptReferences';
import { openPromptReference } from './PromptReferenceLink';
import { registeredAgentLogo } from '../team/RegisteredAgentLogo';
import { CONVERSATION_DRAG_TYPE } from '../chat/ConversationExtraction';
import { skillPromptParts, type SkillPromptPart } from '../skills/skillReferences';
import { ConversationHostContext } from '../conversationHost';
import { ComposerReferenceContext } from './ComposerReferenceContext';
import { useComposerCodeHighlights } from './useComposerCodeHighlights';
import { draftTables } from './clipboardTable';
import { editableTable, editableTableOffset, locateEditableTableOffset, readEditableTable, renderEditableTable, renderEditableTables } from './editableMarkdownTable';

type ComposerPromptPart = PluginPromptPart & SkillPromptPart & { contextReference?: PromptReference };

const emptySkills: SkillSummary[] = [];
const isReference = (part: ComposerPromptPart) => Boolean(part.reference || part.contextReference || part.skillReference);
function referenceTitle(part: ComposerPromptPart) {
  const title = part.plugin?.name || part.reference?.id || part.skill?.displayName || part.skillReference?.title || part.contextReference?.title || '';
  return part.text.startsWith('[@') && (part.reference || part.skillReference) ? '@' + title : title;
}

export interface ComposerPromptInputHandle {
  focus(): void;
  setSelectionRange(start: number, end: number): void;
  getSelectionRange(): { start: number; end: number };
  insertTable(source: string, start: number, end: number): boolean;
}

/** Keep native text editing until the draft contains structured content. */
export const ComposerPromptInput = forwardRef<ComposerPromptInputHandle, {
  value: string;
  plugins: CardbushAppPlugin[];
  skills?: SkillSummary[];
  pluginCommands?: PluginCommandSummary[];
  language: AppLanguage;
  autoFocus?: boolean;
  readOnly?: boolean;
  richReferences?: boolean | 'applications';
  ariaLabel?: string;
  ariaDescribedBy?: string;
  placeholder: string;
  onChange(value: string, caret: number): void;
  onSelectionChange(caret: number): void;
  onKeyDown(event: KeyboardEvent<HTMLElement>): void;
}>(function ComposerPromptInput({ value, plugins, skills = emptySkills, language, autoFocus, readOnly = false, richReferences = true, ariaLabel, ariaDescribedBy, placeholder, onChange, onSelectionChange, onKeyDown }, ref) {
  const host = useContext(ConversationHostContext);
  const { sessionId } = useContext(ComposerReferenceContext);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const editor = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const previousInput = editor.current ?? textarea.current;
  const hadInputFocus = Boolean(previousInput && document.activeElement === previousInput);
  const lastCaret = useRef(value.length);
  const removedSelection = useRef<{ value: string; caret: number } | null>(null);
  const [tableHistory, setTableHistory] = useState(false);
  const nativeTableDraft = useRef<string | undefined>(undefined);
  const change = useRef(onChange);
  change.current = onChange;
  const parsedParts = skillPromptParts(value, skills).flatMap<ComposerPromptPart>(skillPart => skillPart.skillReference ? [skillPart]
    : pluginPromptParts(skillPart.text, plugins).flatMap<ComposerPromptPart>(part => part.reference ? [{ ...part, start: skillPart.start + part.start }]
      : promptReferenceParts(part.text).map(contextPart => ({ text: contextPart.text, start: skillPart.start + part.start + contextPart.start, contextReference: contextPart.reference }))));
  // Remote application references and catalog-backed Skill commands need no local file resolver.
  const parts = richReferences === 'applications' ? parsedParts.map(part => part.skillReference || part.reference || ['application', 'team', 'agent'].includes(part.contextReference?.kind ?? '') ? part : { text: part.text, start: part.start }) : parsedParts;
  const tables = useMemo(() => draftTables(value), [value]);
  const rich = tables.length > 0 || tableHistory || (Boolean(richReferences) && parts.some(isReference));
  useImperativeHandle(ref, () => ({
    focus: () => focusEditor(rich ? editor.current : textarea.current),
    setSelectionRange: (start, end) => {
      lastCaret.current = end;
      if (rich && editor.current) selectOffsets(editor.current, start, end);
      else textarea.current?.setSelectionRange(start, end);
    },
    getSelectionRange: () => {
      if (rich && editor.current) {
        const selection = window.getSelection();
        const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
        if (range && editor.current.contains(range.commonAncestorContainer)) {
          const start = promptOffset(editor.current, range.startContainer, range.startOffset);
          return { start, end: range.collapsed ? start : promptOffset(editor.current, range.endContainer, range.endOffset) };
        }
      }
      return { start: textarea.current?.selectionStart ?? lastCaret.current, end: textarea.current?.selectionEnd ?? lastCaret.current };
    },
    insertTable(source, start, end) {
      if (readOnly) return false;
      if (!tableHistory) {
        // A new paste starts from this draft even if the previous native edit
        // belonged to a cleared draft. Keep the rich input mounted for insertion.
        nativeTableDraft.current = value;
        flushSync(() => setTableHistory(true));
      }
      const node = editor.current;
      if (!node) return false;
      focusEditor(node);
      selectOffsets(node, start, end);
      const container = document.createElement('div');
      container.append(renderEditableTables(source));
      const endsWithTable = end === value.length && editableTable(container.lastElementChild) && !container.lastChild?.textContent;
      if (endsWithTable) container.append(tableTail());
      // The HTML comes from the Markdown projection, including whitelisted
      // markup only. Native insertion keeps the paste in the editor's undo history.
      const inserted = flushSync(() => document.execCommand('insertHTML', false, container.innerHTML));
      // Wait for the native edit's React commit before locating the final line.
      // Scroll only this input, once, without moving a reader or a mid-draft edit.
      const current = editor.current;
      if (inserted && end === value.length && current && document.activeElement === current) {
        const tail = current.lastElementChild;
        if (endsWithTable && tail && isTableTail(tail)) window.getSelection()?.collapse(tail, 0);
        else selectOffsets(current, start + source.length, start + source.length);
        current.scrollTop = current.scrollHeight;
      }
      return inserted;
    },
  }), [readOnly, rich, tableHistory, value]);

  const removeReference = (node: HTMLElement, chip: HTMLElement) => {
    const start = offsetBefore(node, chip);
    const current = readPrompt(node, true);
    lastCaret.current = start;
    const next = current.slice(0, start) + current.slice(start + tokenText(chip)!.length);
    removedSelection.current = { value: next, caret: start };
    change.current(next, start);
  };

  useLayoutEffect(() => {
    const node = editor.current;
    if (!node || composing.current) return;
    // An externally replaced draft starts a fresh native undo history.
    if (tableHistory && nativeTableDraft.current !== undefined && nativeTableDraft.current !== value && !tables.length) {
      setTableHistory(false);
      nativeTableDraft.current = undefined;
    }
    const rendered = Array.from(node.querySelectorAll<HTMLElement>('[data-plugin-reference], [data-context-reference], [data-skill-reference]')).map(chip => [tokenText(chip), chip.querySelector('span')?.textContent]);
    const references = richReferences ? parts.filter(isReference).filter(part =>
      !tables.some(table => part.start >= table.position!.start.offset! && part.start < table.position!.end.offset!)) : [];
    const expected = references.map(part => [part.text, referenceTitle(part)]);
    if (readPrompt(node, true) === value && node.querySelectorAll('table[data-composer-table-source]').length === tables.length &&
      JSON.stringify(rendered) === JSON.stringify(expected)) return;
    const focused = document.activeElement === node;
    const caret = caretOffset(node);
    const fragment = document.createDocumentFragment();
    let start = 0;
    const structured = [...tables.map(table => ({ start: table.position!.start.offset!, table })),
      ...references.map(part => ({ start: part.start, part }))].sort((a, b) => a.start - b.start);
    for (const item of structured) {
      fragment.append(document.createTextNode(value.slice(start, item.start)));
      if ('table' in item) {
        start = item.table.position!.end.offset!;
        fragment.append(renderEditableTable(item.table, value.slice(item.start, start)));
        continue;
      }
      const { part } = item;
      start = item.start + part.text.length;
      const reference = part.contextReference;
      const title = referenceTitle(part);
      const chip = document.createElement('span');
      chip.className = part.reference ? 'composer-plugin-token' : part.skillReference ? 'composer-context-token composer-skill-token' : 'composer-context-token';
      chip.contentEditable = 'false';
      if (part.reference) chip.dataset.pluginReference = part.text;
      else if (part.skillReference) chip.dataset.skillReference = part.text;
      else chip.dataset.contextReference = part.text;
      chip.title = part.skillCommand ? [part.text, part.skillReference?.path].filter(Boolean).join('\n')
        : part.skillReference?.path || (part.plugin ? part.plugin.name : reference?.kind === 'browser' ? reference.url : title);
      if (reference?.kind === 'team' || reference?.kind === 'agent') {
        const team = reference.kind === 'team';
        chip.title = uiText(language)(team ? 'reference.teamTitle' : 'reference.agentTitle', { title });
        chip.classList.add(team ? 'composer-team-token' : 'composer-agent-token');
        chip.tabIndex = 0;
        chip.setAttribute('role', 'link');
        chip.setAttribute('aria-label', uiText(language)(team ? 'composerPromptInput.viewTeam' : 'composerPromptInput.viewAgent', { title }));
      }
      const logo = richReferences === 'applications' ? undefined
        : part.plugin?.logoPath || part.plugin?.logoDarkPath || part.skill?.logoPath || part.skill?.logoDarkPath;
      if (reference?.kind === 'agent') {
        const image = document.createElement('img');
        image.className = 'registered-agent-logo'; image.src = registeredAgentLogo(reference.id);
        image.alt = ''; image.draggable = false;
        chip.append(image);
      } else if (logo) {
        const image = document.createElement('img'); image.src = fileUrl(logo); image.alt = ''; image.draggable = false;
        image.onerror = () => image.replaceWith(referenceGlyph('plugin'));
        chip.append(image);
      } else {
        chip.append(referenceGlyph(reference?.kind || 'plugin'));
      }
      const label = document.createElement('span'); label.textContent = title; chip.append(label);
      const remove = document.createElement('button');
      remove.type = 'button'; remove.tabIndex = -1; remove.textContent = '×';
      remove.setAttribute('aria-label', `${(part.plugin ? uiText(language)('composerPromptInput.removePluginReference') : (part.skillReference ? uiText(language)('composerPromptInput.removeSkillReference') : uiText(language)('composerPromptInput.removeReference')))} ${title}`);
      remove.onmousedown = event => event.preventDefault();
      remove.onclick = () => removeReference(node, chip);
      chip.append(remove); fragment.append(chip);
    }
    // Text after a terminal chip or table gives the caret an insertion position.
    fragment.append(document.createTextNode(value.slice(start)));
    if (start === value.length && editableTable(fragment.lastElementChild)) fragment.append(tableTail());
    // Chromium needs a terminal line box to keep typing after an authored
    // newline; without it native insertion can jump before that newline.
    if (value.endsWith('\n')) {
      const placeholder = document.createElement('br');
      placeholder.dataset.composerPlaceholder = '';
      fragment.append(placeholder);
    }
    node.replaceChildren(fragment);
    if (focused) selectOffsets(node, caret, caret);
  });

  useLayoutEffect(() => {
    composing.current = false;
    const node = editor.current ?? textarea.current;
    if (node) return observeEditorFocus(node);
  }, [rich]);

  useLayoutEffect(() => {
    if (autoFocus) focusEditor(editor.current ?? textarea.current);
  }, [autoFocus]);

  useLayoutEffect(() => {
    const node = editor.current ?? textarea.current;
    const removed = removedSelection.current;
    removedSelection.current = null;
    // React removes the old editor before this effect; its blur cannot tell us
    // whether the user was typing. Capture that fact before replacing the node.
    // Apply removals in this commit, so a delayed frame cannot move a newer caret.
    const caret = removed?.value === value ? removed.caret
      : previousInput !== node && hadInputFocus && (document.activeElement === document.body || document.activeElement === node) ? lastCaret.current : undefined;
    if (caret === undefined) return;
    focusEditor(node);
    if (editor.current) selectOffsets(editor.current, caret, caret);
    else textarea.current?.setSelectionRange(caret, caret);
  });

  const codeHighlights = useComposerCodeHighlights(value, rich, textarea, editor, locatePromptOffset);

  const publish = () => {
    if (editor.current && !composing.current) {
      lastCaret.current = caretOffset(editor.current);
      const next = readPrompt(editor.current, true);
      nativeTableDraft.current = next;
      onChange(next, lastCaret.current);
    }
  };
  const select = () => {
    if (!composing.current) {
      lastCaret.current = editor.current ? caretOffset(editor.current) : textarea.current?.selectionStart ?? 0;
      onSelectionChange(lastCaret.current);
    }
  };
  const keyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) return;
    const token = (event.target as Element).closest<HTMLElement>('.composer-team-token, .composer-agent-token');
    if (token && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault(); event.stopPropagation();
      const reference = promptReferenceParts(token.dataset.contextReference ?? '')[0]?.reference;
      if (reference) void openPromptReference(reference, host, sessionId);
      return;
    }
    onKeyDown(event);
    const node = editor.current;
    const selection = window.getSelection();
    if (rich && node && !readOnly && !event.defaultPrevented && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
      (event.key === 'Backspace' || event.key === 'Delete') && selection?.isCollapsed && node.contains(selection.focusNode)) {
      const caret = caretOffset(node);
      const chip = Array.from(node.querySelectorAll<HTMLElement>('[data-plugin-reference], [data-context-reference], [data-skill-reference]'))
        .find(chip => offsetBefore(node, chip) + (event.key === 'Backspace' ? tokenText(chip)!.length : 0) === caret);
      // An atomic chip at the edge of contentEditable has no text to delete.
      // Remove it through the same path as × instead of relying on a filler BR.
      if (chip) { event.preventDefault(); removeReference(node, chip); return; }
    }
    if (rich && !event.defaultPrevented && event.key === 'Enter' && event.shiftKey) {
      event.preventDefault(); document.execCommand('insertText', false, '\n');
    }
  };
  return rich ? <div ref={editor} className="composer-prompt-editor" data-composer-input
    data-markdown-table={tables.length ? '' : undefined} data-empty={!value ? '' : undefined}
    aria-describedby={ariaDescribedBy}
    role="textbox" aria-label={ariaLabel ?? (uiText(language)('composerPromptInput.message'))} aria-multiline="true" aria-readonly={readOnly}
    contentEditable={!readOnly} suppressContentEditableWarning data-placeholder={placeholder}
    onBlur={() => { composing.current = false; }}
    onPointerDown={event => restoreNativeEditorFocus(event.nativeEvent, event.currentTarget)}
    onInput={event => {
      // An interrupted IME session may never emit compositionend. The next
      // committed input is authoritative and must not stay blocked forever.
      if (event.nativeEvent instanceof InputEvent) composing.current = event.nativeEvent.isComposing;
      if (tables.length && !tableHistory) setTableHistory(true);
      publish();
    }} onClick={event => {
      select();
      if ((event.target as Element).closest('table[data-composer-table-source] a')) event.preventDefault();
      const token = (event.target as Element).closest<HTMLElement>('[data-context-reference]');
      const reference = token && promptReferenceParts(token.dataset.contextReference ?? '')[0]?.reference;
      if ((reference?.kind === 'conversation-extract' || reference?.kind === 'team' || reference?.kind === 'agent') && !(event.target as Element).closest('button')) {
        event.preventDefault(); void openPromptReference(reference, host, sessionId);
      }
    }} onKeyUp={select} onKeyDown={keyDown}
    onCompositionStart={() => { composing.current = true; }}
    onCompositionEnd={() => { composing.current = false; publish(); }}
    onPaste={event => {
      if (event.clipboardData.files.length) return;
      event.preventDefault(); document.execCommand('insertText', false, event.clipboardData.getData('text/plain'));
    }}
    onCopy={event => {
      copyPromptSelection(event);
    }}
    onCut={event => {
      if (!readOnly && copyPromptSelection(event)) document.execCommand('delete');
    }}
    onDrop={event => {
      if (event.dataTransfer.files.length || event.dataTransfer.types.includes('application/x-cardbush-quickload') || event.dataTransfer.types.includes(CONVERSATION_DRAG_TYPE)) return;
      event.preventDefault(); document.execCommand('insertText', false, event.dataTransfer.getData('text/plain'));
    }}
  /> : <><textarea ref={textarea} data-composer-input value={value} placeholder={placeholder} rows={2} readOnly={readOnly}
    aria-describedby={ariaDescribedBy}
    aria-label={ariaLabel ?? (uiText(language)('composerPromptInput.message'))}
    onPointerDown={event => restoreNativeEditorFocus(event.nativeEvent, event.currentTarget)}
    onChange={event => { lastCaret.current = event.currentTarget.selectionStart; onChange(event.target.value, lastCaret.current); }}
    onClick={select} onKeyUp={select} onKeyDown={keyDown} />{codeHighlights}</>;
});

function copyPromptSelection(event: React.ClipboardEvent<HTMLDivElement>) {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return false;
  const range = selection.getRangeAt(0);
  const root = event.currentTarget;
  if (!root.contains(range.commonAncestorContainer)) return false;
  const start = promptOffset(root, range.startContainer, range.startOffset);
  const end = promptOffset(root, range.endContainer, range.endOffset);
  event.preventDefault();
  event.clipboardData.setData('text/plain', readPrompt(root, true).slice(start, end));
  return true;
}

function tableTail() {
  // A blank editing line stays outside the table, without adding a newline to
  // the draft until the user actually types something there.
  const tail = document.createElement('div');
  tail.dataset.composerTableTail = '';
  tail.append(document.createElement('br'));
  return tail;
}

function isTableTail(node: Node): node is HTMLDivElement {
  return node instanceof HTMLDivElement && node.hasAttribute('data-composer-table-tail');
}

function tableTailPrefix(content: string) {
  return !content || /^\n[ \t]*\n/.test(content) ? '' : '\n\n';
}

function readPrompt(node: Node, nativeEditing = false): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
  if (node instanceof HTMLElement) {
    const table = editableTable(node);
    if (table) return readEditableTable(table);
    if (node.hasAttribute('data-composer-placeholder')) return '';
    const token = tokenText(node);
    if (token) return token;
    if (node.tagName === 'BR') return '\n';
  }
  const content = readPromptChildren(node, nativeEditing);
  if (!isTableTail(node)) return content;
  if (content === '\n') return '';
  return tableTailPrefix(content) + content;
}

function readPromptChildren(node: Node, nativeEditing: boolean) {
  const children = Array.from(node.childNodes);
  // Chromium leaves a terminal BR to hold the caret after native deletion or
  // a line break. It is layout scaffolding, not an additional authored line.
  // Normalize only live input; partial copy/selection ranges keep their breaks.
  // The layout effect then replaces native markup with canonical text nodes.
  const last = nativeEditing && node instanceof HTMLElement && /^(DIV|P)$/.test(node.tagName)
    ? children.filter(child => child.nodeType !== Node.TEXT_NODE || Boolean(child.textContent)).at(-1) : undefined;
  const placeholder = last instanceof HTMLBRElement ? last : undefined;
  return children.map((child, index) => {
    if (child === placeholder) return '';
    const block = child instanceof HTMLElement && /^(DIV|P)$/.test(child.tagName) && !isTableTail(child);
    return `${block && index ? '\n' : ''}${readPrompt(child, nativeEditing)}`;
  }).join('');
}

function caretOffset(root: HTMLElement): number {
  const selection = window.getSelection();
  if (!selection?.rangeCount || !root.contains(selection.focusNode)) return 0;
  return promptOffset(root, selection.focusNode!, selection.focusOffset);
}

function promptOffset(root: HTMLElement, node: Node, offset: number): number {
  const element = node instanceof Element ? node : node.parentElement;
  const table = editableTable(element?.closest('table') ?? null);
  if (table && root.contains(table)) {
    return offsetBefore(root, table) + editableTableOffset(table, node, offset);
  }
  const range = document.createRange(); range.selectNodeContents(root);
  range.setEnd(node, offset);
  return readPrompt(range.cloneContents()).length;
}

function offsetBefore(root: HTMLElement, node: Node): number {
  const range = document.createRange(); range.selectNodeContents(root); range.setEndBefore(node);
  return readPrompt(range.cloneContents()).length;
}

function locatePromptOffset(root: HTMLElement, offset: number): [Node, number] {
    const walk = (node: Node): [Node, number] | undefined => {
      if (isTableTail(node)) {
        const prefix = tableTailPrefix(readPromptChildren(node, true));
        if (offset <= prefix.length) return [node, 0];
        offset -= prefix.length;
      }
      const table = editableTable(node);
      if (table) {
        const length = readEditableTable(table).length;
        if (offset === 0) return [table.parentNode!, Array.from(table.parentNode!.childNodes).indexOf(table)];
        if (offset < length) return locateEditableTableOffset(table, offset);
        if (offset === length) return [table.parentNode!, Array.from(table.parentNode!.childNodes).indexOf(table) + 1];
        offset -= length;
        return;
      }
      if (node.nodeType === Node.TEXT_NODE) {
        const length = node.textContent?.length ?? 0;
        if (offset <= length) return [node, offset]; offset -= length; return;
      }
      if (node instanceof HTMLElement && tokenText(node)) {
        const length = tokenText(node)!.length;
        if (offset <= length) return [node.parentNode!, Array.from(node.parentNode!.childNodes).indexOf(node) + (offset ? 1 : 0)];
        offset -= length; return;
      }
      for (const child of node.childNodes) { const found = walk(child); if (found) return found; }
    };
    return walk(root) ?? [root, root.childNodes.length];
}

function selectOffsets(root: HTMLElement, start: number, end: number): void {
  const range = document.createRange(); range.setStart(...locatePromptOffset(root, start)); range.setEnd(...locatePromptOffset(root, end));
  const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
}

function tokenText(node: HTMLElement) { return node.dataset.pluginReference || node.dataset.contextReference || node.dataset.skillReference; }

function referenceGlyph(kind: PromptReference['kind'] | 'plugin'): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [name, value] of Object.entries({ viewBox: '0 0 24 24', width: '16', height: '16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(name, value);
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', kind === 'browser'
    ? 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM3 12h18M12 3c4 4 4 14 0 18-4-4-4-14 0-18Z'
    : kind === 'application' ? 'M3 3h7v7H3ZM14 3h7v7h-7ZM3 14h7v7H3ZM14 14h7v7h-7Z'
    : kind === 'team' ? 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75'
    : kind === 'user-turn' || kind === 'conversation-extract' ? 'M21 15a3 3 0 0 1-3 3H8l-5 3V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3ZM7 8h10M7 12h7'
    : 'M8 3h3a3 3 0 1 1 6 0h4v6a3 3 0 1 0 0 6v6h-6a3 3 0 1 0-6 0H3v-6a3 3 0 1 0 0-6V3Z');
  svg.append(path); return svg;
}
