import { uiText } from '../i18n';

/** Present inert log text. Keep line breaks and tabs, and compact runs of
 * identical control characters without interpreting terminal commands. */
export function formatLogPreview(text: string) {
  const plain = text.replace(/\x1b\[[\d;:]{0,64}m/g, '');
  const content = plain.replace(/([\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f])\1*/g, run => {
    const hex = run.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase();
    return '⟨0x' + hex + (run.length > 1 ? '×' + run.length : '') + '⟩';
  });
  return { content, escapedControls: content !== plain };
}

// Bound parsing/DOM work without dropping the readable, already byte-bounded content.
export function shouldUsePlainTextPreview(content: string): boolean {
  if (content.length > 200_000) return true;
  let lines = 1, lineLength = 0;
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index];
    if (character === '\n' || character === '\r') {
      if (character === '\r' && content[index + 1] === '\n') index += 1;
      if (++lines > 4000) return true;
      lineLength = 0;
    } else if (++lineLength > 10_000) return true;
  }
  return false;
}

export function textPreviewErrorCode(error: unknown): 'text_preview_binary' | 'text_preview_encoding' | undefined {
  const message = error instanceof Error ? error.message : String(error);
  // Electron contextBridge may omit custom Error properties; keep the code in
  // the message as well so callers receive the same fact across both bridges.
  for (const code of ['text_preview_binary', 'text_preview_encoding'] as const) {
    if (message.includes(`[${code}]`)) return code;
  }
  return undefined;
}

export function textPreviewErrorMessage(error: unknown, language: string): string {
  const code = textPreviewErrorCode(error);
  if (code === 'text_preview_binary') {
    return uiText(language)('textPreview.thisIsABinaryFileAndCannot');
  }
  if (code === 'text_preview_encoding') {
    return uiText(language)('textPreview.theTextEncodingIsUnsupportedOrContains');
  }
  return error instanceof Error ? error.message : String(error);
}
