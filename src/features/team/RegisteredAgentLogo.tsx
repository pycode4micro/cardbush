import { CARDBUSH_AGENT_ID } from '@cardbush/bush-protocol';

// Only bundled artwork, never a URL supplied by the model or an Agent.
export function registeredAgentLogo(id: string) {
  return id === CARDBUSH_AGENT_ID ? './cardbush-logo.png' : './agent-cloud.svg';
}

export function RegisteredAgentLogo({ id }: { id: string }) {
  return <img className="registered-agent-logo" src={registeredAgentLogo(id)} alt="" draggable={false} />;
}
