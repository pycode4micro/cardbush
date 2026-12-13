import { uiText, type MessageKey } from '../../i18n';
import type { AppLanguage, TerminalRuntime } from '../../types';
import { SettingsCard, SettingsRadio } from './SettingsControls';

const shells: { value: TerminalRuntime; title: MessageKey; subtitle: MessageKey }[] = [
  { value: 'auto', title: 'settingsView.automaticTerminal', subtitle: 'settingsView.automaticTerminalDescription' },
  { value: 'powershell', title: 'settingsView.powershell', subtitle: 'settingsView.useInstalledPowershellForLocalPathsAnd' },
  { value: 'cmd', title: 'settingsView.commandPrompt', subtitle: 'settingsView.commandPromptDescription' },
  { value: 'wsl', title: 'settingsView.wsl', subtitle: 'settingsView.runCommandsThroughWindowsSubsystemForLinux' },
  { value: 'git_bash', title: 'settingsView.git_bash', subtitle: 'settingsView.useGitForWindowsBashForUnix' },
  { value: 'bash', title: 'settingsView.nativeShell', subtitle: 'settingsView.useTheSystemShellFallingBackTo' },
];

export function TerminalSettingsPanel({ language, available, value, onChange }: {
  language: AppLanguage; available: TerminalRuntime[]; value: TerminalRuntime; onChange: (shell: TerminalRuntime) => void;
}) {
  const t = uiText(language);
  return <SettingsCard title={t('settingsView.defaultTerminal')}>
    {shells.filter(shell => available.includes(shell.value)).map(shell =>
      <SettingsRadio key={shell.value} name="terminal-runtime" value={shell.value} title={t(shell.title)}
        subtitle={t(shell.subtitle)} checked={value === shell.value} onChange={() => onChange(shell.value)} />)}
  </SettingsCard>;
}
