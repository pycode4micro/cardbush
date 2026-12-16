import { useEffect, useMemo, useRef, useState } from 'react';
import type { AssetCategory, AssetDetail, AssetMediaType, AssetPage, AssetRef, AssetSearchHit, AssetSelection, AssetSummary, DesktopAssetApi } from '@cardbush/bush-protocol';
import { uiText } from '../../i18n';
import { basename, samePath } from '../../shared/localPaths';
import type { AppLanguage, ProjectItem } from '../../types';
import { copyText } from '../messageFeedback';
import { confirmAction } from '../../components/confirmAction';
import { openInspector } from '../inspector/inspectorEvents';
import type { AssetActions } from './AssetResults';
import { AssetDirectoryView, AssetDetailView, AssetImportView } from './AssetLibraryViews';
import { AssetCategoryBrowser, AssetCategoryTree, categoryTrail, type CategoryFilter } from './AssetCategoryBrowser';
import './asset-library.css';

const emptyPage: AssetPage = {items:[],nextOffset:null};
const versionRef = ({asset_id,version}:AssetRef) => ({asset_id,version});
export function AssetLibraryPage({language,projects,closePreview}: {language:AppLanguage;projects:ProjectItem[];closePreview?:()=>void}) {
  const t = uiText(language), api: DesktopAssetApi | undefined = window.cardbushDesktop?.assetLibrary;
  const [query,setQuery] = useState(''), [project,setProject] = useState(''), [creator,setCreator] = useState(''), [mediaType,setMediaType] = useState<AssetMediaType|''>('');
  const [page,setPage] = useState(emptyPage), [refresh,setRefresh] = useState(0), [loading,setLoading] = useState(true);
  const [selected,setSelected] = useState<AssetRef>(), [detail,setDetail] = useState<AssetDetail>(), [preview,setPreview] = useState<string|null>(null);
  const [selection,setSelection] = useState<AssetSelection>(), [busy,setBusy] = useState(false);
  const [replacing,setReplacing] = useState<AssetSummary>();
  const container = useRef<HTMLDivElement>(null), pending = useRef(false);
  const [category,setCategory] = useState<CategoryFilter>(), [categories,setCategories] = useState<AssetCategory[]>([]);
  const [organizing,setOrganizing] = useState(false), [checked,setChecked] = useState(new Map<string,AssetSummary>());
  const byId = useMemo(()=>new Map(categories.map(c=>[c.id,c])),[categories]);
  const categoryName = (id?:string|null) => id ? categoryTrail(byId,id).map(c=>c.name).join(' / ') || t('assets.loading') : t('assets.uncategorized');
  const [notice,setNotice] = useState(''), [error,setError] = useState('');
  const generation = useRef(0);
  useEffect(()=>{
    if (!notice) return;
    const timer = window.setTimeout(()=>setNotice(''),4000);
    return ()=>window.clearTimeout(timer);
  },[notice]);
  // Immutable version references can share the same thumbnail across filters and view switches.
  const thumbnail = useMemo(()=>{
    const cache = new Map<string,Promise<string|null>>();
    return (ref:AssetRef) => {
      const key = ref.asset_id+':'+ref.version;
      let value = cache.get(key);
      if (!value && api) {
        value = api({action:'preview',...ref,thumbnail:true}).catch(()=>{cache.delete(key); return null;});
        cache.set(key,value);
        if (cache.size>64) cache.delete(cache.keys().next().value!);
      }
      return value ?? Promise.resolve(null);
    };
  },[api]);
  const report = (e:unknown) => {
    const reason = e instanceof Error ? e.message : String(e);
    const messages = { asset_version_conflict:'assets.versionConflict',asset_checkout_modified:'assets.modified',asset_source_changed:'assets.sourceChanged',
      asset_invalid_manifest:'assets.invalidManifest',asset_selection_expired:'assets.expired',asset_category_duplicate:'assets.categoryDuplicate',
      asset_category_cycle:'assets.categoryCycle',asset_category_unavailable:'assets.categoryUnavailable',asset_placement_conflict:'assets.placementConflict',
      asset_category_invalid_name:'assets.invalidCategoryName' } as const;
    const code = Object.keys(messages).find(key => reason.includes(key)) as keyof typeof messages | undefined;
    setError(code ? t(messages[code]) : t('assets.error',{reason}));
  };
  useEffect(()=>{
    let active = true;
    if (api && project) void api({action:'categories',project}).then(items=>{if (active) setCategories(items);})
      .catch(e=>{if (active) report(e);});
    return ()=>{active=false;};
  },[api,project,refresh,language]);
  useEffect(() => {
    const current = ++generation.current;
    if (!api) { setLoading(false); return; }
    setPage(emptyPage); setLoading(true);
    const timer = window.setTimeout(() => {
      void api({action:'search',query,project,creator,media_type:mediaType || undefined,category_id:category}).then(value => {
        if (generation.current === current) setPage(value);
      }).catch(e => { if (generation.current === current) report(e); }).finally(() => { if (generation.current === current) setLoading(false); });
    },120);
    return () => { window.clearTimeout(timer); ++generation.current; };
  },[api,query,project,creator,mediaType,category,refresh,language]);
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
    if (pending.current || !api) return false;
    pending.current = true;
    setBusy(true); setError(''); setNotice('');
    try { await work(api); return true; } catch(e) { report(e); return false; } finally { pending.current = false; setBusy(false); }
  };
  const visible = () => container.current?.checkVisibility() && !container.current.closest('[inert]');
  const pick = (item?:AssetSummary,append=false) => perform(async command => {
    const files = await command({action:'select',selection:append ? selection?.selection : undefined});
    if (!files || !visible()) return;
    if (!append) { closePreview?.(); setReplacing(item); clearSelection(); }
    setSelected(undefined); setSelection(files);
  });
  const select = (item:AssetRef) => {
    setSelection(undefined); setReplacing(undefined); setSelected(versionRef(item)); setNotice(''); setError('');
  };
  const actions:AssetActions = {
    open:(item,path)=>perform(async command=>{
      const target = await command({action:'open',...versionRef(item),path});
      if (!visible()) return;
      setSelected(undefined); setSelection(undefined); setReplacing(undefined);
      openInspector(target,path ? basename(path) : item.name);
    }),
    properties:item=>{ closePreview?.(); select(item); },
    rename:(item,name)=>perform(async command=>{
      const {description,tags,shared} = item;
      const saved = await command({action:'edit',...versionRef(item),name,description,tags,shared});
      if (selected?.asset_id===item.asset_id) select(saved);
      setRefresh(n=>n+1);
    }),
    copy:item=>perform(async()=>{ await copyText(JSON.stringify(versionRef(item))); setNotice(t('assets.copied')); }),
    checkout:item=>perform(async command=>{
      const value = await command({action:'checkout',...versionRef(item)});
      if (value) { setNotice(t('assets.received',{path:value.entry})); setRefresh(n=>n+1); }
    }),
    replace:item=>pick(item),
    remove:item=>perform(async command=>{
      if (!await confirmAction({title:t('assets.remove'),message:t('assets.removeConfirm',{name:item.name}),
        confirmLabel:t('assets.remove'),cancelLabel:t('assets.cancel')})) return;
      await command({action:'remove',...versionRef(item)});
      if (selected?.asset_id===item.asset_id) setSelected(undefined);
      if (replacing?.asset_id===item.asset_id) { setSelection(undefined); setReplacing(undefined); }
      setRefresh(n=>n+1);
    }),
  };
  const projectName = (path:string) => {
    if (!path) return t('assets.unassigned');
    return projects.find(item => samePath(item.rootPath, path))?.title || basename(path);
  };
  const label = (value:string) => value === 'user' ? t('assets.user') : value || t('assets.unknown');
  const more = () => perform(async command => {
    const current = generation.current;
    if (page.nextOffset === null) return;
    const next = await command({action:'search',query,project,creator,media_type:mediaType || undefined,category_id:category,offset:page.nextOffset});
    if (current === generation.current) setPage(previous => {
      const items = new Map<string,AssetSearchHit>(previous.items.map(row => [row.asset_id,row]));
      next.items.forEach(row => items.set(row.asset_id,row)); return {...next,items:[...items.values()]};
    });
  });
  const clearSelection = () => {setChecked(new Map()); setOrganizing(false);};
  const navigate = (next:CategoryFilter) => {setCategory(next); clearSelection(); setError(''); setNotice('');};
  const switchProject = (next:string) => {
    navigate(undefined); setCategories([]); setProject(next); setSelection(undefined); setSelected(undefined); setReplacing(undefined);
  };
  const toggle = (row:AssetSummary) => setChecked(previous=>{
    const next = new Map(previous);
    if (next.has(row.asset_id)) next.delete(row.asset_id); else next.set(row.asset_id,row);
    return next;
  });
  useEffect(()=>{setChecked(new Map());},[query,creator,mediaType]);
  return <div className="asset-library" ref={container}>
    <AssetDirectoryView {...{t,language,projects,projectName,categoryName,label,query,setQuery,project,setProject:switchProject,creator,setCreator,mediaType,setMediaType,page,loading,thumbnail,
      organizing,checked,toggle,busy:busy || !api,importing:!!selection,pick:()=>pick(),actions,more,refresh:()=>{clearSelection(); setRefresh(n=>n+1);}}}
      tree={project && <AssetCategoryTree key={project} t={t} categories={categories} current={category} navigate={navigate}/>}>
      {project && <AssetCategoryBrowser key={project+':'+String(category)} t={t} current={category} categories={categories} navigate={navigate}
        busy={busy || !api} organizing={organizing} count={checked.size} hasItems={page.items.length>0} toggleOrganizing={()=>{setChecked(new Map()); setOrganizing(!organizing);}}
        save={(name,parent_id,id)=>perform(async command=>{
          const item = await command({action:'saveCategory',project,id,name,parent_id});
          setCategories(previous=>[...previous.filter(c=>c.id!==item.id),item]);
          navigate(item.id); setRefresh(n=>n+1);
        })}
        move={category_id=>perform(async command=>{
          const assets = [...checked.values()].map(row=>({asset_id:row.asset_id,version:row.version,category_id:row.category_id ?? null}));
          await command({action:'categorize',project,category_id,assets});
          clearSelection(); setRefresh(n=>n+1); setNotice(t('assets.categorized',{count:assets.length}));
        })}/>}
    </AssetDirectoryView>
    {(!api || error || notice) && <p role={error ? 'alert':'status'} className="asset-feedback">{!api ? t('assets.unavailable') : error || notice}</p>}
    {selection && <AssetImportView key={replacing?.asset_id} {...{t,projects,selection,busy,replacing,pick:()=>pick(replacing,true),project,categoryPath:categoryName(category),
      close:()=>{setSelection(undefined);setReplacing(undefined);}}} submit={fields=>perform(async command=>{
      if (replacing) await command({action:'replace',...versionRef(replacing),selection:selection.selection,entry:fields.entry});
      else await command({action:'import',selection:selection.selection,...fields,category_id:fields.project === project ? category : undefined});
      setSelection(undefined); setReplacing(undefined); setRefresh(n=>n+1); setNotice(t(replacing?'assets.recorded':'assets.added'));
    })}/>}
    {detail && <AssetDetailView key={detail.asset_id+':'+detail.version+':'+refresh} {...{t,detail,preview,busy,projectName,label,select,open:actions.open,close:()=>setSelected(undefined)}}
      matchedPaths={page.items.find(item=>item.asset_id===detail.asset_id && item.version===detail.version)?.matched_paths}
      copy={()=>actions.copy(detail)} checkout={()=>actions.checkout(detail)}
      save={fields=>perform(async command=>{ select(await command({action:'edit',asset_id:detail.asset_id,version:detail.version,...fields}));
        setNotice(t('assets.recorded')); setRefresh(n=>n+1); })}/>}
  </div>;
}
