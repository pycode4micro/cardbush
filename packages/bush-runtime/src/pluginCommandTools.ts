import { dirname } from 'node:path';
import type { ModelRequest } from '@cardbush/bush-protocol';
import { CLAUDE_TOOL_NAMES, type PluginCommand } from './pluginExtensions.js';
import { bashExecutable, executePluginProcess } from './pluginHookRunner.js';
import type { ToolRegistry, ToolAdmissionDecision, ToolHandlerContext } from './toolRegistry.js';
import { toolTurnResources } from './toolTurnResources.js';
import { childAgentDispatchDenial, childAgentToolDenial } from './childAgentPolicy.js';
import { briefText, catalogPage, catalogPageProperties, decodeCatalogQuery, projectCatalogPage } from './catalogPage.js';
import { renderTextFields } from './toolResultText.js';
import { literalSourceSpans, projectFileSourceResult, type FileSourceSpan } from './fileSourceReceipt.js';

interface CommandInput { command: string; arguments: string; prepared?: CommandPlan }
interface CommandPlan { command: PluginCommand; arguments: string; tokens: string[]; cwd: string; pieces: Array<{ text?: string; sourceOffset?: number; script?: string; admissionScript?: string }> }

export function parsePluginCommandInvocation(text: string) {
  const match = text.trimStart().match(/^(?:\/|\$)([A-Za-z0-9_.-]+(?::[A-Za-z0-9_-]+)?)(?:\s+([\s\S]*))?$/);
  return match ? { command: match[1]!, arguments: match[2] ?? '' } : undefined;
}

/** Commands retain their own identity and invocation lifecycle; no Skill files are generated. */
export function registerPluginCommandTools(registry: ToolRegistry, load: () => Promise<PluginCommand[]>, options: {
  skill?: boolean;
  onInvoke?: (command: PluginCommand, context: ToolHandlerContext<unknown>) => Promise<string | void>;
  fork?: (command: PluginCommand, prompt: string, context: ToolHandlerContext<unknown>) => Promise<string>;
} = {}) {
  const { desktopControl } = toolTurnResources(registry);
  const toolName = options.skill ? 'run_skill' : 'run_plugin_command';
  if (!options.skill)
  registry.register({
    modelAvailable: request => request.metadata.builtinPluginCommandsAvailable !== false,
    definition: { name: 'list_plugin_commands', description: 'Discover installed plugin Commands with brief descriptions and argument hints. Search with query and continue with next_offset. Pass command for one full description and argument hint. Invoke with run_plugin_command; user-only commands require the shown slash command from the user.', inputSchema: { type: 'object', properties: { ...catalogPageProperties, command: { type: 'string', minLength: 1 } }, additionalProperties: false } },
    manifest: { effect_kind: 'observation', operation: 'plugins.commands.list', risk: 'low', owner: 'runtime', dispatch_scope: 'parent_session', mutating: false },
    decodeInput: value => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Command discovery arguments must be an object.');
      const input = value as Record<string, unknown>;
      if (Object.keys(input).some(key => !['command', 'query', 'offset', 'limit'].includes(key))) throw new Error('Invalid command discovery arguments.');
      if (input.command !== undefined && (typeof input.command !== 'string' || !input.command.trim() || ['query', 'offset', 'limit'].some(key => input[key] !== undefined))) throw new Error('Use command alone to inspect one command.');
      return { ...decodeCatalogQuery(input), command: (input.command as string | undefined)?.trim() };
    }, parallelSafe: true,
    projectModelPage: (value, budget) => projectCatalogPage(value, budget, ['commands']),
    execute: async context => {
      const commands = (await load()).sort((a, b) => a.id.localeCompare(b.id));
      const describe = (command: PluginCommand) => ({ id: command.id, description: command.description, argumentHint: command.argumentHint, userInvocable: command.userInvocable, modelInvocable: !command.disableModelInvocation });
      if (context.input.command) {
        const command = commands.find(item => item.id === context.input.command);
        if (!command) throw new Error('Plugin Command is unavailable.');
        return describe(command);
      }
      const needle = context.input.query?.toLowerCase();
      const summaries = commands.filter(command => !needle || `${command.id} ${command.description}`.toLowerCase().includes(needle)).map(command => ({
        ...describe(command), description: briefText(command.description), argumentHint: briefText(command.argumentHint ?? '', 160),
        ...(command.description.length > 320 || (command.argumentHint?.length ?? 0) > 160 ? { truncated: true } : {}),
      }));
      const { items, ...page } = catalogPage(summaries, { ...context.input, query: undefined });
      return { commands: items, ...page };
    },
  });
  registry.register<CommandInput>({
    modelAvailable: request => options.skill === true || request.metadata.builtinPluginCommandsAvailable !== false,
    definition: { name: toolName, description: `Invoke an installed plugin ${options.skill ? 'Skill using the exact plugin:name id from search_plugins in skill mode (reading SKILL.md alone does not invoke it)' : 'Command using its exact plugin:name id'} and argument string. The host checks invocation policy, dependencies and permissions, expands parameters and executes declared dynamic context. Follow the returned instructions.`,
      inputSchema: { type: 'object', properties: { command: { type: 'string' }, arguments: { type: 'string', default: '' } }, required: ['command'], additionalProperties: false } },
    manifest: { effect_kind: 'filesystem_change', operation: 'plugins.commands.invoke', risk: 'medium', owner: 'runtime', dispatch_scope: 'parent_session', mutating: true },
    executionChannel: 'runtime:default', parallelSafe: false,
    decodeInput: value => {
      const input = value as Record<string, unknown>;
      if (!input || typeof input.command !== 'string' || (input.arguments !== undefined && typeof input.arguments !== 'string')) throw new Error('Command id and arguments must be strings.');
      return { command: input.command, arguments: String(input.arguments ?? '') };
    },
    authorize: async context => {
      const command = (await load()).find(item => item.id === context.input.command);
      if (!command) return deny('plugin_command_unavailable', '命令不存在或所属插件已停用。');
      const childDenial = command.context === 'fork' ? childAgentDispatchDenial(context.turn?.request) : undefined;
      if (childDenial) return deny(childDenial.code, childDenial.message);
      const userInvoked = context.turn?.request.metadata.pluginCommandUserCallId === context.toolCall.id && context.turn.request.metadata.pluginCommandUserId === command.id;
      if (userInvoked ? !command.userInvocable : command.disableModelInvocation) return deny('plugin_command_invocation_disabled', userInvoked ? '此命令不允许通过用户输入直接调用。' : options.skill ? '此技能需要用户显式调用。' : '此命令只能由用户通过 /命令名 调用。');
      const disabled = stringArray(context.turn?.request.metadata.disabledSkills), allowed = context.turn?.request.metadata.allowedSkills;
      if (options.skill && (disabled.includes(command.name) || disabled.includes(command.id) || (Array.isArray(allowed) && !allowed.includes(command.name) && !allowed.includes(command.id)))) return deny('plugin_skill_disabled', '此技能已停用或不在当前任务允许的技能范围内。');
      const missing = (command.dependencyServers ?? []).filter(server => !context.turn?.request.tools.some(tool => registry.resolve(tool.name)?.mcpHook?.server === server));
      if (missing.length) return deny('plugin_skill_dependency_unavailable', `请先连接技能依赖的 MCP 服务：${missing.join(', ')}。`);
      const plan = await prepareCommand(command, context.input.arguments, context.turn?.request);
      context.input.prepared = plan;
      const asks: Array<Extract<ToolAdmissionDecision, { kind: 'ask' }>['request']> = [];
      for (const piece of plan.pieces) {
        if (piece.script === undefined) continue;
        if (deniesShell(command.disallowedTools) || deniesShell(context.turn?.request.metadata.pluginCommandDisallowedTools)) return deny('plugin_command_tool_disallowed', 'Command disallowed-tools prevents dynamic shell context.');
        const terminal = registry.resolve('terminal_exec');
        if (!terminal?.authorize || !context.turn?.request.tools.some(tool => tool.name === 'terminal_exec')) return deny('plugin_command_shell_unavailable', 'Dynamic command context requires the exposed terminal_exec tool.');
        const terminalDenial = childAgentToolDenial(context.turn.request, terminal);
        if (terminalDenial) return deny(terminalDenial.code, terminalDenial.message);
        const admission = await terminal.authorize({ ...context,
          toolCall: { ...context.toolCall, name: 'terminal_exec', argumentsText: JSON.stringify({ command: piece.admissionScript, cwd: plan.cwd }) },
          input: { command: piece.admissionScript, cwd: plan.cwd, yieldTimeMs: 1000, shell: command.shell === 'bash' ? 'posix' : 'powershell' },
          actionManifest: { ...context.actionManifest, ...terminal.manifest } });
        if (admission.kind === 'deny') return admission;
        if (admission.kind === 'ask') asks.push(admission.request);
      }
      return asks.length ? { kind: 'ask', request: {
        reason: `Command /${command.id} needs dynamic context:\n${asks.map(value => value.reason).join('\n')}`,
        actions: [...new Set(asks.flatMap(value => value.actions))], targets: asks.flatMap(value => value.targets), capabilityIds: [...new Set(asks.flatMap(value => value.capabilityIds))],
      } } : { kind: 'allow' };
    },
    execute: async context => {
      const plan = context.input.prepared;
      if (!plan) throw new Error('Command preparation is missing.');
      const command = plan.command;
      if (context.turn && !command.context) context.turn.request.metadata.pluginCommandDisallowedTools = [...new Set([
        ...stringArray(context.turn.request.metadata.pluginCommandDisallowedTools), ...command.disallowedTools ?? [],
      ])];
      const contextResults: Array<{ command: string; stdout: string; stderr: string; exitCode: number }> = [];
      const sourceSpans: FileSourceSpan[] = [];
      let prompt = '';
      for (const piece of plan.pieces) {
        if (context.signal?.aborted) throw context.signal.reason ?? new DOMException('Command cancelled.', 'AbortError');
        if (piece.script === undefined) {
          if (options.skill && command.sourceSnapshot) sourceSpans.push(...literalSourceSpans(piece.text ?? '', piece.sourceOffset ?? 0,
            command.sourceSnapshot.startLine, prompt.length, text => substitute(text, plan), command.prompt));
          prompt += substitute(piece.text ?? '', plan); continue;
        }
        desktopControl.assertLocalCommandAllowed(context);
        const result = await executePluginProcess({ command: piece.script, shell: command.shell, timeout: 30 }, '', plan.cwd, { ...process.env }, context.signal);
        contextResults.push({ command: piece.script, ...result });
        if (result.exitCode !== 0) throw Object.assign(new Error(`Command /${command.id} context failed (${result.exitCode}): ${result.stderr || result.stdout}`), { code: 'plugin_command_context_failed', details: { contextResults } });
        prompt += result.stdout.slice(0, 24000);
      }
      if (!/\$(?:ARGUMENTS\b|\d+\b)/.test(command.prompt) && !command.arguments.some(name => command.prompt.includes(`$${name}`)) && plan.arguments.trim()) prompt += `\n\nArguments: ${plan.arguments}`;
      const activation = await options.onInvoke?.(command, context);
      if (activation) prompt += `\n\n${activation}`;
      if (command.context === 'fork') {
        if (!options.fork) throw new Error('Isolated Skill/Command execution is unavailable.');
        const result = await options.fork(command, prompt, context);
        return { command: command.id, source: command.path, contextResults, instructions: `Isolated ${command.kind ?? 'command'} ${command.id}:\n${result}` };
      }
      const prefix = `Run command /${command.id} in the current task. Command resources: ${dirname(command.path)}. Plugin root: ${command.root}.\nUse CardBush tools and the current model. Host permission rules apply.\n${command.allowedTools?.length ? `Declared tool preapprovals: ${command.allowedTools.join(', ')}. These do not override CardBush permissions.\n` : ''}`;
      return { command: command.id, source: command.path, arguments: plan.arguments, contextResults,
        ...(options.skill && command.sourceSnapshot ? { source_read: { path: command.path, sha256: command.sourceSnapshot.sha256, start_line: command.sourceSnapshot.startLine,
          spans: sourceSpans.map(span => ({ ...span, offset: span.offset + prefix.length })) } } : {}),
        instructions: prefix + prompt };
    },
    renderModelResult: value => {
      const result = value as { instructions?: string; source_read?: unknown };
      return result.source_read ? renderTextFields({ source_read: result.source_read, instructions: result.instructions }, ['instructions']) : result.instructions;
    },
    ...(options.skill ? { projectModelResult: projectFileSourceResult } : {}),
  });
}

function deny(code: string, message: string): ToolAdmissionDecision { return { kind: 'deny', code, message }; }
function stringArray(value: unknown): string[] { return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []; }
function deniesShell(value: unknown) { return stringArray(value).some(name => ['Bash', 'PowerShell', 'terminal_exec'].includes(name)); }
export function pluginCommandDeniesTool(request: ModelRequest | undefined, name: string) {
  return stringArray(request?.metadata.pluginCommandDisallowedTools).some(rule => (CLAUDE_TOOL_NAMES[rule] ?? [rule]).includes(name));
}
export function commandArguments(text: string): string[] {
  const tokens: string[] = []; let token = '', quote = '', started = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\\' && quote === '"' && ['"', '\\'].includes(text[i + 1] ?? '')) { token += text[++i]; started = true; }
    else if (quote) { if (ch === quote) quote = ''; else token += ch; started = true; }
    else if (ch === '"' || ch === "'") { quote = ch; started = true; }
    else if (/\s/.test(ch)) { if (started) tokens.push(token); token = ''; started = false; }
    else { token += ch; started = true; }
  }
  if (quote) throw new Error('命令参数的引号未闭合。');
  if (started) tokens.push(token);
  return tokens;
}
function values(plan: CommandPlan): Record<string, string> {
  return { ARGUMENTS: plan.arguments, CLAUDE_PLUGIN_ROOT: plan.command.root, CODEX_PLUGIN_ROOT: plan.command.root, CARDBUSH_PLUGIN_ROOT: plan.command.root,
    CLAUDE_PROJECT_DIR: plan.cwd, CLAUDE_SKILL_DIR: dirname(plan.command.path), ...Object.fromEntries(plan.command.arguments.map((name, index) => [name, plan.tokens[index] ?? ''])) };
}
function substitute(text: string, plan: CommandPlan) {
  const variables = values(plan);
  return text.replace(/\$ARGUMENTS\[(\d+)\]|\$(\d+)\b|\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g,
    (match, indexed, numeric, braced, named) => indexed !== undefined || numeric !== undefined ? plan.tokens[Number(indexed ?? numeric)] ?? '' : variables[braced ?? named] ?? match);
}
const bashQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const powershellQuote = (text: string) => `'${text.replaceAll("'", "''")}'`;
async function prepareCommand(command: PluginCommand, args: string, request?: ModelRequest): Promise<CommandPlan> {
  if (args.length > 64000 || command.prompt.length > 256000) throw new Error('Command input is too large.');
  const plan: CommandPlan = { command, arguments: args, tokens: commandArguments(args), cwd: String(request?.metadata.workspaceDir || request?.metadata.projectDir || process.cwd()), pieces: [] };
  const matches = [...command.prompt.matchAll(/```![ \t]*\r?\n([\s\S]*?)\r?\n```|!`([^`\r\n]+)`/g)];
  if (matches.length > 20) throw new Error('Command exceeds 20 dynamic context steps.');
  let offset = 0;
  for (const match of matches) {
    plan.pieces.push({ text: command.prompt.slice(offset, match.index), sourceOffset: offset });
    const raw = match[1] ?? match[2]!;
    let script: string;
    if (command.shell === 'powershell') {
      script = `${Object.entries(values(plan)).map(([name, value]) => `$${name} = ${powershellQuote(value)}\n$env:${name} = ${powershellQuote(value)}`).join('\n')}\n$cardbushCommandArgs = @(${plan.tokens.map(powershellQuote).join(',')})\n` +
        raw.replace(/\$ARGUMENTS\[(\d+)\]|\$(\d+)\b/g, (_, a, b) => `$cardbushCommandArgs[${a ?? b}]`);
    } else {
      script = `${Object.entries(values(plan)).map(([name, value]) => `export ${name}=${bashQuote(value)}`).join('\n')}\nset -- ${plan.tokens.map(bashQuote).join(' ')}\n` +
        raw.replace(/\$ARGUMENTS\[(\d+)\]|\$(\d+)\b/g, (_, a, b) => `\${${Number(a ?? b) + 1}}`);
    }
    if (command.shell === 'bash') await bashExecutable();
    // Admission inspects the original script with its real shell grammar, never an opaque launcher.
    plan.pieces.push({ script, admissionScript: script }); offset = match.index! + match[0].length;
  }
  plan.pieces.push({ text: command.prompt.slice(offset), sourceOffset: offset });
  return plan;
}
