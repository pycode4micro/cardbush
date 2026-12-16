import { useId, useState, type ReactNode } from 'react';
import { ArrowDownToLine, ChevronRight, Copy, Folder, FolderInput, Folders, Grid2X2, List, Plus, RefreshCw, Search, Shapes, X } from 'lucide-react';
import type { AssetDetail, AssetMediaType, AssetPage, AssetRef, AssetSelection, AssetSummary } from '@cardbush/bush-protocol';
import { uiText } from '../../i18n';
import type { AppLanguage, ProjectItem } from '../../types';
import { AssetResults, mediaPresentation, type LoadThumbnail, type AssetViewMode, type AssetActions } from './AssetResults';
import { FileTypeIcon } from '../chatMessages/FileTypeIcon';
import { SettingsDropdown } from '../settings/SettingsDropdown';

type Text = ReturnType<typeof uiText>;
type ProjectProps = { t:Text; projects:ProjectItem[] };
function ProjectSelect({t,projects,value,onChange,all,disabled}:ProjectProps & {value:string;onChange:(v:string)=>void;all?:boolean;disabled?:boolean}) {
  const id = useId(), label = t('assets.project');
  const options = [
    {value:'', label:t(all ? 'assets.allProjects' : 'assets.unassigned'), icon:<Folders aria-hidden="true"/>},
    ...projects.map(project => ({
      value:project.rootPath, label:project.title, description:<bdi>{project.rootPath}</bdi>, icon:<Folder aria-hidden="true"/>,
    })),
  ];
  return <div className="asset-project-select">
    {!all && <label htmlFor={id}>{label}</label>}
    <SettingsDropdown id={id} label={label} value={value} options={options} onChange={onChange} disabled={disabled} align="start"/>
  </div>;
}
export function AssetDirectoryView(p:ProjectProps & {
  language:AppLanguage; projectName:(v:string)=>string; categoryName:(id?:string|null)=>string; label:(v:string)=>string;
  query:string; setQuery:(v:string)=>void; project:string; setProject:(v:string)=>void;
  creator:string; setCreator:(v:string)=>void; mediaType:AssetMediaType|''; setMediaType:(v:AssetMediaType|'')=>void; tree?:ReactNode; thumbnail:LoadThumbnail;
  busy:boolean; importing:boolean; loading:boolean; page:AssetPage; pick:()=>void; actions:AssetActions; more:()=>void; refresh:()=>void;
  children?:ReactNode; organizing:boolean; checked:ReadonlyMap<string,AssetSummary>; toggle:(row:AssetSummary)=>void;
}) {
  const {t} = p, [mode,setMode] = useState<AssetViewMode>('list');
  const types = Object.entries(mediaPresentation).map(([value,{key,Icon}])=>({value,label:t(key),icon:<Icon/>}));
  return <section className="asset-directory" aria-label={t('assets.title')}>
    <header className="asset-tools">
      <h2 className="asset-directory-title">{t('assets.title')}</h2>
      <button aria-label={t('assets.refresh')} disabled={p.busy} onClick={p.refresh}><RefreshCw/></button>
      <button className="asset-primary" disabled={p.busy || p.importing} onClick={p.pick}><Plus/>{t('assets.add')}</button>
    </header>
    <div className="asset-filters">
      <label className="asset-search"><Search/><input aria-label={t('assets.search')} placeholder={t('assets.search')} value={p.query} onChange={e=>p.setQuery(e.target.value)}/></label>
      <ProjectSelect {...p} value={p.project} onChange={p.setProject} disabled={p.busy} all/>
      <div className="asset-type-select"><SettingsDropdown label={t('assets.kind')} value={p.mediaType} align="start"
        options={[{value:'',label:t('assets.anyKind'),icon:<Shapes/>},...types]} onChange={value=>p.setMediaType(value as AssetMediaType|'')}/></div>
      <input aria-label={t('assets.creator')} placeholder={t('assets.anyCreator')} value={p.creator} onChange={e=>p.setCreator(e.target.value)}/>
      <div className="asset-view-switch" role="group" aria-label={t('assets.view')}>
        {([['list',List,'assets.listView'],['grid',Grid2X2,'assets.gridView']] as const).map(([value,Icon,key])=>
          <button key={value} type="button" aria-pressed={mode===value} aria-label={t(key)} title={t(key)} onClick={()=>setMode(value)}><Icon/></button>)}
      </div>
    </div>
    <div className="asset-browser">{p.tree}<div className="asset-browser-main">
      {p.children}
      <AssetResults {...p} mode={mode} filtered={Boolean(p.query || p.mediaType || p.creator)}/>
    </div></div>
  </section>;
}
type ImportFields = {entry:string;name:string;description:string;originalAuthor:string;project:string;shared:boolean};
export function AssetImportView(p:ProjectProps & {selection:AssetSelection;replacing?:AssetSummary;busy:boolean;project:string;categoryPath:string;pick:()=>void;close:()=>void;submit:(v:ImportFields)=>void}) {
  const {t,selection} = p;
  const [entryIndex,setEntryIndex] = useState(0), [name,setName] = useState(selection.files[0].split('/').at(-1) || '');
  const [description,setDescription] = useState(''), [project,setProject] = useState(p.project), [shared,setShared] = useState(true);
  const [originalAuthor,setOriginalAuthor] = useState('');
  const entry = selection.files[entryIndex];
  return <form className="asset-inspector" onSubmit={e=>{ e.preventDefault(); p.submit({entry,name,description,originalAuthor,project,shared}); }}>
    <header><h2>{t(p.replacing?'assets.replace':'assets.import')}</h2><button type="button" disabled={p.busy} aria-label={t('assets.close')} onClick={p.close}><X/></button></header>
    {p.replacing ? <p>{t('assets.replaceHint',{name:p.replacing.name,count:selection.files.length})}</p>
      : <label>{t('assets.name')}<input required maxLength={200} value={name} onChange={e=>setName(e.target.value)}/></label>}
    <label>{t('assets.entry')}<select value={entryIndex} onChange={e=>setEntryIndex(Number(e.target.value))}>{selection.files.map((f,i)=><option key={f} value={i}>{f}</option>)}</select></label>
    <button type="button" disabled={p.busy} onClick={p.pick}><Plus/>{t('assets.addFiles')}</button>
    {!p.replacing && <>
      <label>{t('assets.description')}<textarea value={description} maxLength={2000} onChange={e=>setDescription(e.target.value)}/></label>
      <label>{t('assets.creator')}<input value={originalAuthor} maxLength={300} onChange={e=>setOriginalAuthor(e.target.value)}/></label>
      <ProjectSelect {...p} value={project} onChange={setProject}/>
      {project && <p>{t('assets.importCategory',{name:project === p.project && p.categoryPath || t('assets.uncategorized')})}</p>}
      <label className="asset-check"><input type="checkbox" checked={shared} onChange={e=>setShared(e.target.checked)}/>{t('assets.shared')}</label>
    </>}
    <button className="asset-primary" type="submit" disabled={p.busy || (!p.replacing && !name.trim())}><FolderInput/>{t(p.replacing?'assets.saveVersion':'assets.import')}</button>
  </form>;
}
type EditFields = {description:string;tags:string[];shared:boolean};
export function AssetDetailView(p:{
  t:Text;detail:AssetDetail;preview:string|null;matchedPaths?:string[];busy:boolean;projectName:(v:string)=>string;label:(v:string)=>string;
  close:()=>void;select:(r:AssetRef)=>void;copy:()=>void;checkout:()=>void;save:(v:EditFields)=>void;open:AssetActions['open'];
}) {
  const {t,detail:d} = p;
  const [description,setDescription] = useState(d.description), [tags,setTags] = useState(d.tags.join(', ')), [shared,setShared] = useState(d.shared);
  const editable = d.version === d.versions[0];
  return <aside className="asset-inspector" aria-label={t('assets.details')}>
    <header><h2>{d.name}</h2><button onClick={p.close} aria-label={t('assets.close')}><X/></button></header>
    {p.preview && <img className="asset-preview" src={p.preview} alt={d.name}/>}
    <div className="asset-actions"><button className="asset-primary" disabled={p.busy} onClick={p.checkout}><ArrowDownToLine/>{t('assets.checkout')}</button>
      <button disabled={p.busy} onClick={p.copy}><Copy/>{t('assets.copy')}</button></div>
    <dl>{[[t('assets.project'),p.projectName(d.project)],[t('assets.categoryPath'),d.category_path.join(' / ') || t('assets.uncategorized')],[t('assets.creator'),p.label(d.creator)],[t('assets.submitter'),p.label(d.submittedBy)],
      [t('assets.source'),d.sourceSession],[t('assets.entry'),d.entry],[t('assets.engine'),d.engine]].filter(([,v])=>v).map(([k,v])=><div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    <label>{t('assets.version')}<select value={d.version} onChange={e=>p.select({asset_id:d.asset_id,version:Number(e.target.value)})}>
      {d.versions.map(v=><option key={v} value={v}>{t('assets.versionNumber',{version:v})}</option>)}</select></label>
    <details open={p.matchedPaths?.length ? true : undefined}><summary>{t('assets.files')} · {d.fileCount}</summary>
      <ul className="asset-files">{d.files.map(f=><li key={f.path}><button disabled={p.busy} onClick={()=>p.open(d,f.path)} aria-label={t('assets.open',{name:f.path})}>
        <FileTypeIcon path={f.path}/>{p.matchedPaths?.includes(f.path)?<mark>{f.path}</mark>:f.path}</button></li>)}</ul></details>
    <details><summary>{t('assets.usedBy')}</summary>{d.usedBy.length ? <ul>{d.usedBy.map(r=><li key={r.project+':'+r.version}>{t('assets.usedVersion',{project:p.projectName(r.project),version:r.version})}</li>)}</ul> : <p>{t('assets.noUsage')}</p>}</details>
    {d.derived_from && <button onClick={()=>p.select(d.derived_from!)}>{t('assets.derivedVersion',{version:d.derived_from.version})}<ChevronRight/></button>}
    <label>{t('assets.description')}<textarea value={description} maxLength={2000} readOnly={!editable} onChange={e=>setDescription(e.target.value)}/></label>
    <label>{t('assets.tags')}<input placeholder={t('assets.tagHint')} value={tags} readOnly={!editable} onChange={e=>setTags(e.target.value)}/></label>
    <label className="asset-check"><input type="checkbox" disabled={!editable} checked={shared} onChange={e=>setShared(e.target.checked)}/>{t('assets.shared')}</label>
    {editable && <button disabled={p.busy || description===d.description && tags===d.tags.join(', ') && shared===d.shared}
      onClick={()=>p.save({description,tags:tags.split(/[,，]/).map(tag=>tag.trim()).filter(Boolean),shared})}>{t('assets.save')}</button>}
  </aside>;
}
