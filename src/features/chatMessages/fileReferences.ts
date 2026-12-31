import { parseSshWorkspace as parseSshIdentity, sshWorkspace } from '@cardbush/bush-protocol';
import type { Processor } from 'unified';
import { basename, isAbsoluteLocalPath, resourceTargetKind, stripWrappingQuotes } from '../../shared/localPaths';

function parseSshWorkspace(value: string) {
  try { return parseSshIdentity(value); } catch { return undefined; }
}

export const localFileReferenceScheme = 'cardbush-local-file:';

export type LocalFileReference = {
  path: string;
  label: string;
};

const fileExtensionPattern = /\.[a-z0-9][a-z0-9._-]{0,15}$/i;
const trailingLocationPattern = /:(\d+)(?::(\d+))?$/;
const relativeFilePattern = /(?:\.{0,2}[\\/])?(?:[\w@.+-]+[\\/])+[\w@.+-]+\.[a-z0-9][a-z0-9._-]{0,15}(?::\d+(?::\d+)?)?/gi;
const quotedWindowsPathPattern = /"[a-z]:[\\/][^<>:"|?*\r\n`]+(?::\d+(?::\d+)?)?"/gi;
// Allow spaces up to a dotted filename, but stop before the next word in prose.
const windowsFilePattern = /[a-z]:[\\/][^<>:"|?*\r\n`，。；：、！？]+?\.[a-z0-9][\p{L}\p{N}\p{M}_-]*(?::\d+(?::\d+)?)?(?=\.*(?:$|[\s<>:"'|!?*`,;，。；：、(){}\[\]（）【】“”‘’！？]))/giu;
const bareWindowsAbsolutePathPattern = /[a-z]:[\\/](?:[^\s<>:"|?*`,;，。；：、(){}\[\]（）【】“”‘’！？]|（[^（）\s<>:"|?*`]*）)+/gi;
const bareUncAbsolutePathPattern = /\\\\[^\s<>:"|?*`\r\n,;，。；：、(){}\[\]]+/g;
// A POSIX path must begin at a text boundary. Without this guard, the second
// half of a date such as `2026/9/29` is indistinguishable from `/9/29` and is
// incorrectly promoted to a local folder link.
const barePosixAbsolutePathPattern = /(?<![\p{L}\p{N}_])\/(?:[\w@.+~-]+\/)+[\w@.+~-]+/gu;

export function localFileReference(
  value: string,
  workspaceRoot = '',
): LocalFileReference | null {
  const cleaned = cleanFileReferenceValue(value);
  const withoutLocation = cleaned.replace(trailingLocationPattern, '');
  const explicitRemote = parseSshWorkspace(withoutLocation);
  if (explicitRemote) return { path: sshWorkspace(explicitRemote.connectionId, explicitRemote.path), label: basename(withoutLocation) };
  const remoteRoot = parseSshWorkspace(workspaceRoot);
  if (remoteRoot && !/^[a-z][a-z0-9+.-]*:/i.test(withoutLocation) && !withoutLocation.startsWith('\\\\') && looksLikeFilePath(cleaned)) {
    const parts = (withoutLocation.startsWith('/') ? withoutLocation : `${remoteRoot.path}/${withoutLocation}`).split('/');
    const normalized: string[] = [];
    for (const part of parts) { if (part === '..') normalized.pop(); else if (part && part !== '.') normalized.push(part); }
    const path = sshWorkspace(remoteRoot.connectionId, '/' + normalized.join('/'));
    return { path, label: basename(path) };
  }

  if (
    !cleaned ||
    posixPathConflictsWithWindowsWorkspace(withoutLocation, workspaceRoot) ||
    !looksLikeFilePath(cleaned)
  ) {
    return null;
  }
  const resolvedPath = isAbsoluteLocalPath(withoutLocation)
    ? withoutLocation
    : resolveWorkspaceRelativePath(withoutLocation, workspaceRoot);
  if (!resolvedPath) {
    return null;
  }
  return {
    path: resolvedPath,
    label: basename(resolvedPath),
  };
}

export function localFileReferenceHref(path: string) {
  return `${localFileReferenceScheme}${encodeURIComponent(path)}`;
}

export function localFileReferenceFromHref(href: string) {
  if (!href.startsWith(localFileReferenceScheme)) {
    return '';
  }
  try {
    const path = decodeURIComponent(href.slice(localFileReferenceScheme.length));
    return isAbsoluteLocalPath(path) || parseSshWorkspace(path) ? path : '';
  } catch {
    return '';
  }
}

/** Resolve file destinations before Markdown treats a Windows drive as a URL scheme. */
export function markdownLocalFileReference(href: string | undefined, workspaceRoot = '') {
  if (!href || href.startsWith('#')) return null;
  const internalPath = localFileReferenceFromHref(href);
  if (internalPath) return { path: internalPath, label: basename(internalPath) };
  const windowsPath = /^[a-z]:(?:[\\/]|%5c|%2f)/i.test(href);
  const fileUri = /^file:\/\//i.test(href);
  if (!windowsPath && !fileUri && !parseSshWorkspace(href) && /^[a-z][a-z0-9+.-]*:/i.test(href)) return null;
  const reference = localFileReference(href, workspaceRoot);
  // Only bare filenames need a relative prefix. A rejected absolute path
  // must never be reinterpreted as a file under another workspace.
  if (reference || fileUri || /[\\/]/.test(cleanFileReferenceValue(href))) return reference;
  return localFileReference(`./${href}`, workspaceRoot);
}

type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  data?: { originalLiteral?: string };
};

/** GFM leaves [label](path with spaces) as prose. Recover only complete local
 * destinations before bare-path detection can link just the inner filename. */
export function remarkSpacedFileLinks(this: Processor, options: { workspaceRoot: string }) {
  return (tree: MarkdownNode, file: { value: unknown }) => {
    const source = String(file.value);
    if (!source.includes('](') || !source.includes(' ')) return;
    // A formatted label can span several nodes. Both delimiters must still
    // belong to prose, never a code sample or an already parsed link.
    const delimiters = new Set<number>();
    function visit(node: MarkdownNode) {
      if (markdownNativeBoundary(node.type)) return;
      if (node.type !== 'text') {
        node.children?.forEach(visit);
        return;
      }
      const start = node.position?.start.offset, end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      for (const match of source.slice(start, end).matchAll(/\[|\]\(/g)) {
        delimiters.add(start + match.index);
      }
    }
    visit(tree);
    if (delimiters.size < 2) return;
    // Read the original spelling: Markdown may already have consumed a
    // Windows separator before punctuation such as \( or \_.
    const parts: string[] = [];
    let cursor = 0;
    const links = /(?<![\\!])\[[^\[\]\r\n]+\]\(((?:[^()<>"\x60\r\n]|\([^()<>"\x60\r\n]*\))+)\)/g;
    for (const match of source.matchAll(links)) {
      const target = match[1]!;
      const close = match.index + match[0].length - 1;
      const start = close - target.length;
      if (!delimiters.has(match.index) || !delimiters.has(start - 2)) continue;
      if (!target.includes(' ') || target.trim() !== target || target.startsWith('//')) continue;
      const reference = markdownLocalFileReference(target, options.workspaceRoot);
      if (!reference) continue;
      parts.push(source.slice(cursor, start), '<', localFileReferenceHref(reference.path), '>');
      cursor = close;
    }
    if (!parts.length) return;
    const repaired = parts.join('') + source.slice(cursor);
    file.value = repaired;
    return this.parse(repaired);
  };
}

/**
 * CardBush's local-file behavior is a Markdown AST extension. Standard Markdown
 * syntax is parsed first, so links, code and other native nodes are never
 * rewritten as source text merely to add local file navigation.
 */
export function remarkLocalFileReferences(options: { workspaceRoot?: string } = {}) {
  const workspaceRoot = options.workspaceRoot ?? '';
  return (tree: MarkdownNode, file?: { value: unknown }) => {
    visitMarkdownText(tree, workspaceRoot, String(file?.value ?? ''));
  };
}

function posixPathConflictsWithWindowsWorkspace(value: string, workspaceRoot: string) {
  return value.startsWith('/') && /^[a-zA-Z]:[\\/]/.test(workspaceRoot.trim());
}

function visitMarkdownText(node: MarkdownNode, workspaceRoot: string, source: string) {
  if (!node.children || markdownNativeBoundary(node.type)) {
    return;
  }
  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index]!;
    if (child.type === 'text' && typeof child.value === 'string') {
      const replacement = localFileMarkdownNodes(restoreQuotedPaths(child, child.value, source), workspaceRoot);
      if (replacement) {
        node.children.splice(index, 1, ...replacement);
        index += replacement.length - 1;
      }
      continue;
    }
    visitMarkdownText(child, workspaceRoot, source);
  }
}

// Markdown consumes the separator before punctuation such as \( or \[.
// Use the literal only if escapes inside quoted paths explain every change.
function restoreQuotedPaths(node: MarkdownNode, value: string, source: string) {
  if (!value.includes('"')) return value;
  const start = node.position?.start.offset, end = node.position?.end.offset;
  const literal = node.data?.originalLiteral ?? (start !== undefined && end !== undefined ? source.slice(start, end) : undefined);
  if (!literal || literal === value) return value;
  const parsed = literal.replace(quotedWindowsPathPattern, path => path.replace(/\\([!-/:-@[-`{-~])/g, '$1'));
  return parsed === value ? literal : value;
}

function markdownNativeBoundary(type: string) {
  return type === 'link' ||
    type === 'linkReference' ||
    type === 'definition' ||
    type === 'code' ||
    type === 'inlineCode' ||
    type === 'html';
}

function localFileMarkdownNodes(value: string, workspaceRoot: string): MarkdownNode[] | null {
  // A version number may look like a file extension. Prefer the whole path
  // over a shorter file match starting at exactly the same character.
  const matches = [
    ...value.matchAll(/\bfile:\/\/[^\s<>()（）\[\]【】`，。；、]+/gi),
    ...value.matchAll(/ssh:\/\/[^\s<>()（）\[\]【】`]+/g),
    ...value.matchAll(quotedWindowsPathPattern),
    ...value.matchAll(windowsFilePattern),
    ...value.matchAll(relativeFilePattern),
    ...value.matchAll(bareWindowsAbsolutePathPattern),
    ...value.matchAll(bareUncAbsolutePathPattern),
    ...value.matchAll(barePosixAbsolutePathPattern),
  ].sort((left, right) => left.index - right.index || right[0].length - left[0].length);
  if (matches.length === 0) {
    return null;
  }
  let cursor = 0, fileUriEnd = 0;
  const result: MarkdownNode[] = [];
  for (const match of matches) {
    // Replace the entire quoted token. Only the link destination is unwrapped.
    const index = match.index;
    if (index < cursor || index < fileUriEnd) {
      continue;
    }
    if (isInsideWebUrl(value, index)) {
      continue;
    }
    // Consume a complete URI. Its scheme and its embedded drive must never
    // become independent path candidates, even when the URI is invalid.
    if (/^file:\/\//i.test(match[0])) {
      fileUriEnd = index + match[0].length;
      if (resourceTargetKind(match[0]) !== 'local-file') continue;
    }
    let target = match[0];
    if (/^[a-z]:[\\/]/i.test(target)) {
      target = target.replace(/[.!]+$/, '');
      if (value[index - 1] === "'" && target.endsWith("'")) target = target.slice(0, -1);
    }
    const reference = localFileReference(target, workspaceRoot);
    if (!reference) {
      continue;
    }
    if (index > cursor) {
      result.push({ type: 'text', value: value.slice(cursor, index) });
    }
    result.push({
      type: 'link',
      url: localFileReferenceHref(reference.path),
      children: [{ type: 'text', value: reference.label }],
    });
    cursor = index + target.length;
  }
  if (result.length === 0) {
    return null;
  }
  if (cursor < value.length) {
    result.push({ type: 'text', value: value.slice(cursor) });
  }
  return result;
}

function isInsideWebUrl(value: string, index: number) {
  for (const match of value.matchAll(/https?:\/\/[^\s<>()（）\[\]【】]+/gi)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (index >= start && index < end) {
      return true;
    }
  }
  return false;
}

function cleanFileReferenceValue(value: string) {
  const trimmed = value.trim();
  const unwrapped = stripWrappingQuotes(trimmed);
  // Explorer's Copy as path includes quotes. Punctuation inside them is literal.
  if (unwrapped !== trimmed && /^[a-z]:[\\/]/i.test(unwrapped)) return unwrapped;
  if (parseSshWorkspace(unwrapped)) return unwrapped;
  const localValue = /^file:\/\//i.test(unwrapped)
    ? localPathFromFileUrl(unwrapped)
    : decodeFileReference(unwrapped);
  return localValue
    .replace(/[),.;，。；]+$/, '')
    .trim();
}

function resolveWorkspaceRelativePath(value: string, workspaceRoot: string) {
  const rawRoot = stripWrappingQuotes(workspaceRoot.trim());
  const root = rawRoot === '/' || /^[a-zA-Z]:[\\/]$/.test(rawRoot)
    ? rawRoot
    : rawRoot.replace(/[\\/]+$/, '');
  if (!root || !isAbsoluteLocalPath(root)) {
    return '';
  }
  const segments = value
    .replace(/^[.][\\/]/, '')
    .split(/[\\/]+/)
    .filter((segment) => segment && segment !== '.');
  if (
    segments.length === 0 ||
    segments.some((segment) => segment === '..' || segment.includes(':'))
  ) {
    return '';
  }
  const separator = root.includes('\\') ? '\\' : '/';
  const prefix = root.endsWith('\\') || root.endsWith('/')
    ? root
    : `${root}${separator}`;
  return `${prefix}${segments.join(separator)}`;
}

function localPathFromFileUrl(value: string) {
  try {
    const parsed = new URL(value);
    const pathname = decodeURIComponent(parsed.pathname);
    if (parsed.hostname) {
      return `\\\\${parsed.hostname}${pathname.replaceAll('/', '\\')}`;
    }
    return /^\/[a-zA-Z]:\//.test(pathname) ? pathname.slice(1).replaceAll('/', '\\') : pathname;
  } catch {
    return decodeFileReference(value.replace(/^file:\/\//i, ''));
  }
}

function decodeFileReference(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function looksLikeFilePath(value: string) {
  const withoutLocation = value.replace(trailingLocationPattern, '');
  if (isAbsoluteLocalPath(withoutLocation)) {
    return true;
  }
  if (!fileExtensionPattern.test(withoutLocation)) {
    return false;
  }
  return /[\\/]/.test(withoutLocation);
}
