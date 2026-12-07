import { emptyEventPreferences } from './events/eventPreferences';
import { uiText } from '../../i18n';
import { useEffect, useRef, useState } from 'react';
import { readAssistantProfile, saveAssistantProfile } from './assistantProfile';
import { AssistantSettingsDialogView } from './AssistantSettingsDialogView';
import { prepareAvatarImage } from '../../shared/avatarImage';
import { readAssistantIcon, saveAssistantIcon, type AssistantIconPreference } from './assistantIcon';

export function AssistantSettingsDialog({ language, onClose }: { language: string; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null), nameInput = useRef<HTMLInputElement>(null);
  const [initialProfile] = useState(readAssistantProfile);
  const [name, setName] = useState(initialProfile.name), [persona, setPersona] = useState(initialProfile.persona);
  const [error, setError] = useState('');
  const [initialProactive] = useState(() => initialProfile.proactive ?? emptyEventPreferences());
  const [proactive, setProactive] = useState(initialProactive);
  const [initialIcon] = useState(readAssistantIcon);
  const [icon, setIcon] = useState(initialIcon);
  const [preparing, setPreparing] = useState(false);
  const selection = useRef(0);
  const selectIcon = (kind: AssistantIconPreference['kind']) => {
    ++selection.current;
    setPreparing(false); setError('');
    setIcon(current => ({ ...current, kind }));
  };
  const uploadIcon = async (file: File) => {
    const request = ++selection.current;
    setPreparing(true); setError('');
    try {
      const image = await prepareAvatarImage(file, language);
      if (request === selection.current) setIcon({ kind: 'custom', image });
    } catch (cause) {
      if (request === selection.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally { if (request === selection.current) setPreparing(false); }
  };
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const node = dialog.current; node?.showModal(); nameInput.current?.focus({ preventScroll: true });
    return () => { node?.close(); if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  const save = () => {
    if (preparing) return;
    if (!name.trim()) { setError(uiText(language)('assistantSettingsDialog.enterAName')); nameInput.current?.focus(); return; }
    try {
      const previousIcon = readAssistantIcon();
      const iconChanged = icon.kind !== initialIcon.kind || icon.image !== initialIcon.image;
      if (iconChanged) saveAssistantIcon(icon);
      try {
        const edits = {
          ...(initialProfile.name !== name.trim() && { name: name.trim() }),
          ...(initialProfile.persona !== persona && { persona }),
          ...(initialProactive !== proactive && { proactive }),
        };
        if (Object.keys(edits).length) saveAssistantProfile({ ...readAssistantProfile(), ...edits });
      } catch (cause) {
        if (iconChanged) saveAssistantIcon(previousIcon);
        throw cause;
      }
      onClose();
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
  };
  return <AssistantSettingsDialogView language={language} dialogRef={dialog} nameInputRef={nameInput}
    name={name} persona={persona} proactive={proactive} error={error}
    icon={icon} preparing={preparing} onIcon={selectIcon} onUpload={uploadIcon}
    onName={value => { setName(value); setError(''); }} onPersona={setPersona} onProactive={setProactive}
    onClose={onClose} onSave={save}/>;
}
