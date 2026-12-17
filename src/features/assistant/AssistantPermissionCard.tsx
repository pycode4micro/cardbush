import { useMemo, useState } from 'react';
import type { AssistantManagementSnapshot } from '@cardbush/bush-protocol';
import { createRuntimeInteractions } from '../../runtime-client/RuntimeInteractionBridge';
import { PermissionRequestDialog } from '../interactions/PermissionRequestDialog';
import { EventRouteChoices } from './EventRouteChoices';
import { assistantBackend } from './assistantBackend';

/** Same permission choices and answer validation as ordinary conversations. */
export function AssistantPermissionCard({ permission, language, onResolved }: {
  permission: AssistantManagementSnapshot['permissions'][number]; language: string; onResolved(): Promise<void>;
}) {
  const { interactions, interaction } = useMemo(() => {
    const interactions = createRuntimeInteractions();
    const interaction = interactions.registerRuntimePermission({ ...permission, answer: assistantBackend.answerPermission })!;
    return { interactions, interaction };
  }, [permission, language]);
  const [choices, setChoices] = useState<string[]>([]);
  const { actions, targets, requestedCapabilityIds: ids } = permission.request;
  const routes = actions.length === 1 && actions[0] === 'assistant.event.subscribe' &&
    ids.length > 0 && ids.every(id => id.startsWith('agent-thread:route:'));
  const selected = ids.filter(id => choices.includes(id));
  return <PermissionRequestDialog language={language} interaction={interaction}
    permissionDecisions={routes ? ['allow_once', 'deny'] : undefined}
    selection={routes && ids.length > 1 ? {
      valid: selected.length > 0,
      content: <EventRouteChoices language={language} routes={targets.slice(-ids.length).map((target, i) =>
        ({ id: ids[i]!, description: target.value }))} selected={selected}
        onChange={(id, checked) => setChoices(previous => checked ? [...previous, id] : previous.filter(v => v !== id))} />,
    } : undefined}
    onReply={async answers => {
      const decision = answers[0]?.selectedOptionId;
      if (decision !== 'allow_once' && decision !== 'allow_session' && decision !== 'deny') return;
      await interactions.answerRuntimeInteraction(permission.permissionId, decision,
        routes && ids.length > 1 ? selected : undefined); await onResolved();
    }}
    onCancel={async () => { await interactions.answerRuntimeInteraction(permission.permissionId, 'cancel'); await onResolved(); }}/>;
}
