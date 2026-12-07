import { AudioLines, CircleAlert, Ellipsis, Hourglass, LoaderCircle, Mic, MicOff, PhoneCall, RotateCw } from 'lucide-react';
import { useAssistantActivity, useAssistantExpression, useAssistantTool, type AssistantActivity } from './assistantActivity';
import { useAssistantIcon } from './assistantIcon';
import { AssistantGlyph } from './AssistantGlyph';
import { PixelToolIcon } from '../tools/PixelToolIcon';
import { toolProp, type ToolProp } from '../tools/pixelToolArt';
import './assistantCharacter.css';

const cues = {
  thinking: Ellipsis, waiting: Hourglass, working: LoaderCircle, retrying: RotateCw, error: CircleAlert,
  connecting: PhoneCall, listening: Mic, speaking: AudioLines, muted: MicOff,
} satisfies Record<Exclude<AssistantActivity, 'idle'>, typeof Ellipsis>;

const toolGestures: Partial<Record<ToolProp, string>> = {
  pencil: 'write', brush: 'write', lens: 'scan', page: 'scan', terminal: 'type', screen: 'type',
};
const expressions = { happy: 'nod', curious: 'glance', caring: 'soften', surprised: 'lift' } as const;

function ActiveIcon({ state }: { state: AssistantActivity }) {
  const icon = useAssistantIcon();
  const expression = useAssistantExpression(), tool = useAssistantTool();
  const executing = state === 'thinking' || state === 'working';
  const reaction = executing || state === 'idle' ? expression : undefined;
  const prop = executing && tool ? toolProp(tool) : undefined;
  const Cue = state === 'idle' ? undefined : cues[state];
  return <span className="assistant-character" data-state={state} aria-hidden="true">
    <span className="assistant-icon-face" key={reaction?.replyId} data-expression={reaction?.mood}
      data-gesture={reaction && expressions[reaction.mood]}><AssistantGlyph {...icon}/></span>
    {prop ? <span className="assistant-tool-prop" data-gesture={toolGestures[prop] ?? 'tap'}><PixelToolIcon prop={prop}/></span>
      : Cue && <span className="assistant-state-cue" data-cue={state}><Cue/></span>}
  </span>;
}

export function AssistantStage({ state }: { state: AssistantActivity }) {
  return <span className="assistant-stage" aria-hidden="true" data-state={state}>
    <span className="assistant-stage-actor"><ActiveIcon state={state}/></span>
  </span>;
}

export function AssistantCharacter() {
  return <ActiveIcon state={useAssistantActivity()}/>;
}
