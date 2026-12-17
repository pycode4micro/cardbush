import { uiText } from '../../i18n';
import { RegisteredAgentLogo } from './RegisteredAgentLogo';
import type { AgentDirectoryRecord } from '@cardbush/bush-protocol';
import { MdPresentation, type MdPresentationProps } from '../mdPresentation/MdPresentation';
import { documentTeam } from './teamMarkdown';

/** Team supplies execution controls; bush-it continues to own the article and graph. */
export function TeamDocumentEditor({ agents, lockedId, teamEnabled = true, ...props }: MdPresentationProps & {
  agents: AgentDirectoryRecord[]; lockedId?: boolean; teamEnabled?: boolean;
}) {

  return <MdPresentation {...props} flow={teamEnabled} newNodeAttributes={teamEnabled ? { agent_id: '', depends_on: [] } : undefined}
    icon={teamEnabled ? node => 'agent_id' in node.attributes ? <RegisteredAgentLogo id={String(node.attributes.agent_id)}/> : undefined : undefined}
    subtitle={teamEnabled ? node => agents.find(record => record.definition.id === node.attributes.agent_id)?.definition.name || String(node.attributes.agent_id || uiText(props.language)('mdPresentation.chooseAnAgent')) : undefined}
    nodeFields={teamEnabled ? (node, change) => <>
      <label className="md-link-choice"><input type="checkbox" checked={'agent_id' in node.attributes} onChange={event => {
        const attributes = { ...node.attributes };
        if (event.target.checked) { attributes.agent_id = ''; attributes.depends_on = []; }
        else { delete attributes.agent_id; delete attributes.depends_on; }
        change({ attributes });
      }}/><span>{uiText(props.language)('teamDocumentEditor.executeThisSectionAsATeamTask')}</span></label>
      {'agent_id' in node.attributes && <label className="md-field">{uiText(props.language)('teamDocumentEditor.agent')}<select value={String(node.attributes.agent_id || '')} onChange={event => change({ attributes: { ...node.attributes, agent_id: event.target.value } })}>
        <option value="">{uiText(props.language)('teamDocumentEditor.selectAgent')}</option>
        {agents.filter(record => record.definition.enabled).map(record => <option key={record.definition.id} value={record.definition.id}>{'source' in record ? record.definition.id : record.definition.name}</option>)}
      </select></label>}
    </> : undefined}
    documentFields={teamEnabled ? (document, change) => {
      const config = documentTeam(document) ?? {};
      const update = (patch: Record<string, unknown>) => {
        const attributes = { ...document.attributes };
        const team = { id: config.id, max_parallel: config.max_parallel ?? 3, description: config.description ?? '', ...patch };
        if (!attributes.team) { delete attributes.id; delete attributes.max_parallel; }
        change({ ...attributes, team });
      };
      return <fieldset className="md-team-fields"><legend>{uiText(props.language)('teamDocumentEditor.teamExecutionConfiguration')}</legend>
        <label className="md-field">{uiText(props.language)('teamDocumentEditor.team_id')}<input disabled={lockedId} value={String(config.id || '')} onChange={event => update({ id: event.target.value })}/></label>
        <label className="md-field">{uiText(props.language)('teamDocumentEditor.maximumParallelTasks')}<input type="number" min={1} max={8} value={Number(config.max_parallel ?? 3)} onChange={event => update({ max_parallel: Number(event.target.value) })}/></label>
        <label className="md-field">{uiText(props.language)('teamDocumentEditor.teamSummary')}<textarea rows={2} value={String(config.description || '')} onChange={event => update({ description: event.target.value })}/></label>
      </fieldset>;
    } : undefined}/>;
}
