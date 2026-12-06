import { useEffect, useRef, useState } from 'react';
import type { AssetDetail, AssetPage, AssetRef, AssetSelection, AssetSummary, DesktopAssetApi } from '@cardbush/bush-protocol';
import { uiText } from '../../i18n';
import type { AppLanguage, ProjectItem } from '../../types';
import { copyText } from '../messageFeedback';
import { AssetDirectoryView, AssetDetailView, AssetImportView } from './AssetLibraryViews';
import './asset-library.css';

const emptyPage: AssetPage = {items:[],nextOffset:null};
export function AssetLibraryPage({language,projects}: {language:AppLanguage;projects:ProjectItem[]}) {
  const t = uiText(language), api: DesktopAssetApi | undefined = window.cardbushDesktop?.assetLibrary;
  const [query,setQuery] = useState(''), [project,setProject] = useState(''), [creator,setCreator] = useState(''), [kind,setKind] = useState('');
  const [page,setPage] = useState(emptyPage), [refresh,setRefresh] = useState(0), [loading,setLoading] = useState(true);
  const [selected,setSelected] = useState<AssetRef>(), [detail,setDetail] = useState<AssetDetail>(), [preview,setPreview] = useState<string|null>(null);
  const [selection,setSelection] = useState<AssetSelection>(), [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState(''), [error,setError] = useState('');
  const generation = useRef(0);
  const report = (e:unknown) => {
    const reason = e instanceof Error ? e.message : String(e);
    const messages = { asset_version_conflict:'assets.versionConflict',asset_checkout_modified:'assets.modified',asset_source_changed:'assets.sourceChanged',
      asset_invalid_manifest:'assets.invalidManifest',asset_selection_expired:'assets.expired' } as const;
    const code = Object.keys(messages).find(key => reason.includes(key)) as keyof typeof messages | undefined;
    setError(code ? t(messages[code]) : t('assets.error',{reason}));
  };
  useEffect(() => {
    const current = ++generation.current;
    if (!api) { setLoading(false); return; }
    setPage(emptyPage); setLoading(true);
    const timer = window.setTimeout(() => {
      void api({action:'search',query,project,creator,kind}).then(value => {
        if (generation.current === current) setPage(value);
      }).catch(e => { if (generation.current === current) report(e); }).finally(() => { if (generation.current === current) setLoading(false); });
    },120);
    return () => { window.clearTimeout(timer); ++generation.current; };
  },[api,query,project,creator,kind,refresh,language]);
  useEffect(() => {
    let active = true;
    setDetail(undefined); setPreview(null);
    if (selected && api) void api({action:'inspect',...selected}).then(async value => {
      if (!active) return;
      setDetail(value);
      const image = await api({action:'preview',...selected});
      if (active) setPreview(image);
    }).catch(e => { if (active) report(e); });
    return () => { active=false; };
  },[api,selected,refresh,language]);
  const perform = async (work: (command:DesktopAssetApi)=>Promise<void>) => {
    if (busy || !api) return;
    setBusy(true); setError(''); setNotice('');
    try { await work(api); } catch(e) { report(e); } finally { setBusy(false); }
  };
  const pick = () => perform(async command => {
    const files = await command({action:'select',selection:selection?.selection});
    if (files) { setSelected(undefined); setSelection(files); }
  });
  const select = (item:AssetRef) => { setSelection(undefined); setSelected({asset_id:item.asset_id,version:item.version}); setNotice(''); setError(''); };
  const projectName = (path:string) => projects.find(item => item.rootPath === path)?.title || path || t('assets.unassigned');
  const label = (value:string) => value === 'user' ? t('assets.user') : value || t('assets.unknown');
  const more = () => perform(async command => {
    const current = generation.current;
    if (page.nextOffset === null) return;
    const next = await command({action:'search',query,project,creator,kind,offset:page.nextOffset});
    if (current === generation.current) setPage(previous => {
      const items = new Map<string,AssetSummary>(previous.items.map(row => [row.asset_id,row]));
      next.items.forEach(row => items.set(row.asset_id,row)); return {...next,items:[...items.values()]};
    });
  });
  return <div className="asset-library">
    <AssetDirectoryView {...{t,language,projects,projectName,label,query,setQuery,project,setProject,creator,setCreator,kind,setKind,page,loading,
      busy:busy || !api,pick,select,more,refresh:()=>setRefresh(n=>n+1)}}/>
    {(!api || error || notice) && <p role={error ? 'alert':'status'} className="asset-feedback">{!api ? t('assets.unavailable') : error || notice}</p>}
    {selection && <AssetImportView {...{t,projects,selection,busy,pick,project,close:()=>setSelection(undefined)}} submit={fields=>perform(async command=>{
      const ref = await command({action:'import',selection:selection.selection,...fields});
      select(ref); setRefresh(n=>n+1); setNotice(t('assets.added'));
    })}/>}
    {detail && <AssetDetailView key={detail.asset_id+':'+detail.version+':'+refresh} {...{t,detail,preview,busy,projectName,label,select,close:()=>setSelected(undefined)}}
      copy={()=>perform(async()=>{ await copyText(JSON.stringify({asset_id:detail.asset_id,version:detail.version})); setNotice(t('assets.copied')); })}
      checkout={()=>perform(async command=>{ const value = await command({action:'checkout',asset_id:detail.asset_id,version:detail.version});
        if (value) { setNotice(t('assets.received',{path:value.entry})); setRefresh(n=>n+1); } })}
      save={fields=>perform(async command=>{ select(await command({action:'edit',asset_id:detail.asset_id,version:detail.version,...fields}));
        setNotice(t('assets.recorded')); setRefresh(n=>n+1); })}/>}
  </div>;
}
