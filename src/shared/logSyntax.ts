import type { GrammarValue, TokenObject } from 'prismjs';
import { Prism } from './prismInstance';
import 'prismjs/components/prism-log';

// These fields can also occur inside quoted values in structured logs.
const fields = {
  'log-control': /⟨0x[\dA-F]{2}(?:×\d+)?⟩/,
  'log-timestamp': /\b(?:\d{4}[-/]\d{2}[-/]\d{2}[T ])?\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/,
  'log-error': /\b(?:fatal|crit(?:ical)?|err(?:or)?|fail(?:ed|ure)?|panic|alert|emerg(?:ency)?|severe)\b/i,
  'log-warning': /\b(?:warn(?:ing)?|wrn)\b/i,
  'log-info': /\b(?:info|inf|notice|status)\b/i,
  'log-success': /\b(?:success|succeeded|passed|ok)\b/i,
  'log-debug': /\b(?:debug|dbg|fine)\b/i,
  'log-trace': /\b(?:trace|trc|verbose|vrb|finer|finest)\b/i,
  'log-exception': /\b(?:\w+(?:Error|Exception)\b|Traceback|Caused by:)/,
};

const log = Prism.languages.log as Record<string, GrammarValue>;
Prism.languages.log = {
  // Frames can start a new virtual block without their exception header.
  'log-frame': /^[ \t]+(?:at[ \t]+[\w.$<>]+|File "[^"\r\n]+", line \d+)/m,
  property: /"[\w.-]+"(?=[ \t]*:)|(?<![\w.-])[a-z_][\w.-]*(?==)/i,
  string: { ...log.string as TokenObject, inside: fields },
  ...fields,
  url: log.url,
  'file-path': log['file-path'],
  'ip-address': log['ip-address'],
  uuid: log.uuid,
  boolean: log.boolean,
  number: log.number,
};
