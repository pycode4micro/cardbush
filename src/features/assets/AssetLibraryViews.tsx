import { useId, useState, type ReactNode } from 'react';
import { ArrowDownToLine, ChevronRight, Copy, Folder, FolderInput, Folders, LibraryBig, Plus, RefreshCw, Search, Square, SquareCheck, X } from 'lucide-react';
import type { AssetDetail, AssetPage, AssetRef, AssetSelection, AssetSummary } from '@cardbush/bush-protocol';
import { uiText } from '../../i18n';
import type { AppLanguage, ProjectItem } from '../../types';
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
  creator:string; setCreator:(v:string)=>void; kind:string; setKind:(v:string)=>void;
  busy:boolean; loading:boolean; page:AssetPage; pick:()=>void; select:(r:AssetRef)=>void; more:()=>void; refresh:()=>void;
  children?:ReactNode; organizing:boolean; checked:ReadonlyMap<string,AssetSummary>; toggle:(row:AssetSummary)=>void;
}) {
  const {t} = p;
  return <section className="asset-directory" aria-label={t('assets.title')}>
    <header className="asset-tools">
      <label className="asset-search"><Search/><input aria-label={t('assets.search')} placeholder={t('assets.search')} value={p.query} onChange={e=>p.setQuery(e.target.value)}/></label>
      <button aria-label={t('assets.refresh')} onClick={p.refresh}><RefreshCw/></button>
      <button className="asset-primary" disabled={p.busy} onClick={p.pick}><Plus/>{t('assets.add')}</button>
    </header>
    <div className="asset-filters"><ProjectSelect {...p} value={p.project} onChange={p.setProject} disabled={p.busy} all/>
      <input aria-label={t('assets.creator')} placeholder={t('assets.anyCreator')} value={p.creator} onChange={e=>p.setCreator(e.target.value)}/>
      <input aria-label={t('assets.kind')} placeholder={t('assets.anyKind')} value={p.kind} onChange={e=>p.setKind(e.target.value)}/>
    </div>
    {p.children}
    {!p.project && p.projects.length > 0 && <p className="asset-category-hint">{t('assets.chooseCategoryProject')}</p>}
    <div className="asset-table">
      <div className="asset-row asset-row-heading" aria-hidden="true"><span>{t('assets.name')}</span><span>{t(p.project ? 'assets.categoryPath' : 'assets.project')}</span><span>{t('assets.creator')}</span><span>{t('assets.updated')}</span></div>
      {p.page.items.map(row=>{
        const location = p.project ? p.categoryName(row.category_id) : p.projectName(row.project);
        return <button className="asset-row" key={row.asset_id} disabled={p.organizing && p.busy}
        onClick={()=>p.organizing ? p.toggle(row) : p.select(row)} aria-pressed={p.organizing ? p.checked.has(row.asset_id) : undefined}
        aria-label={t(p.organizing ? 'assets.selectAsset' : 'assets.open',{name:row.name})}>
        <span className="asset-name">{p.organizing && (p.checked.has(row.asset_id) ? <SquareCheck/> : <Square/>)}<FileTypeIcon path={row.entry}/><span><strong>{row.name}</strong><small>{row.description || row.kind}</small></span></span>
        <span title={location}>{location}</span><span>{p.label(row.creator)}</span>
        <span>{new Intl.DateTimeFormat(p.language,{month:'short',day:'numeric',year:'numeric'}).format(new Date(row.updatedAt))}</span>
      </button>;})}
      {!p.page.items.length && <div className="asset-empty" role="status"><LibraryBig/><strong>{t(p.loading?'assets.loading':'assets.empty')}</strong>
        {!p.loading && <span>{t('assets.emptyHint')}</span>}</div>}
      {p.page.nextOffset !== null && <button disabled={p.busy} onClick={p.more}>{t('assets.more')}</button>}
    </div>
  </section>;
}
type ImportFields = {entry:string;name:string;description:string;originalAuthor:string;project:string;shared:boolean};
export function AssetImportView(p:ProjectProps & {selection:AssetSelection;busy:boolean;project:string;categoryPath:string;pick:()=>void;close:()=>void;submit:(v:ImportFields)=>void}) {
  const {t,selection} = p;
  const [entryIndex,setEntryIndex] = useState(0), [name,setName] = useState(selection.files[0].split('/').at(-1) || '');
  const [description,setDescription] = useState(''), [project,setProject] = useState(p.project), [shared,setShared] = useState(true);
  const [originalAuthor,setOriginalAuthor] = useState('');
  const entry = selection.files[entryIndex];
  return <form className="asset-inspector" onSubmit={e=>{ e.preventDefault(); p.submit({entry,name,description,originalAuthor,project,shared}); }}>
    <header><h2>{t('assets.import')}</h2><button type="button" disabled={p.busy} aria-label={t('assets.close')} onClick={p.close}><X/></button></header>
    <label>{t('assets.name')}<input required maxLength={200} value={name} onChange={e=>setName(e.target.value)}/></label>
    <label>{t('assets.entry')}<select value={entryIndex} onChange={e=>setEntryIndex(Number(e.target.value))}>{selection.files.map((f,i)=><option key={f} value={i}>{f}</option>)}</select></label>
    <button type="button" disabled={p.busy} onClick={p.pick}><Plus/>{t('assets.addFiles')}</button>
    <label>{t('assets.description')}<textarea value={description} maxLength={2000} onChange={e=>setDescription(e.target.value)}/></label>
    <label>{t('assets.creator')}<input value={originalAuthor} maxLength={300} onChange={e=>setOriginalAuthor(e.target.value)}/></label>
    <ProjectSelect {...p} value={project} onChange={setProject}/>
    {project && <p>{t('assets.importCategory',{name:project === p.project && p.categoryPath || t('assets.uncategorized')})}</p>}
    <label className="asset-check"><input type="checkbox" checked={shared} onChange={e=>setShared(e.target.checked)}/>{t('assets.shared')}</label>
    <button className="asset-primary" type="submit" disabled={p.busy || !name.trim()}><FolderInput/>{t('assets.import')}</button>
  </form>;
}
type EditFields = {description:string;tags:string[];shared:boolean};
export function AssetDetailView(p:{
  t:Text;detail:AssetDetail;preview:string|null;busy:boolean;projectName:(v:string)=>string;label:(v:string)=>string;
  close:()=>void;select:(r:AssetRef)=>void;copy:()=>void;checkout:()=>void;save:(v:EditFields)=>void;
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
    <details><summary>{t('assets.files')} · {d.fileCount}</summary><ul>{d.files.map(f=><li key={f.path}><FileTypeIcon path={f.path}/>{f.path}</li>)}</ul></details>
    <details><summary>{t('assets.usedBy')}</summary>{d.usedBy.length ? <ul>{d.usedBy.map(r=><li key={r.project+':'+r.version}>{t('assets.usedVersion',{project:p.projectName(r.project),version:r.version})}</li>)}</ul> : <p>{t('assets.noUsage')}</p>}</details>
    {d.derived_from && <button onClick={()=>p.select(d.derived_from!)}>{t('assets.derivedVersion',{version:d.derived_from.version})}<ChevronRight/></button>}
    <label>{t('assets.description')}<textarea value={description} maxLength={2000} readOnly={!editable} onChange={e=>setDescription(e.target.value)}/></label>
    <label>{t('assets.tags')}<input placeholder={t('assets.tagHint')} value={tags} readOnly={!editable} onChange={e=>setTags(e.target.value)}/></label>
    <label className="asset-check"><input type="checkbox" disabled={!editable} checked={shared} onChange={e=>setShared(e.target.checked)}/>{t('assets.shared')}</label>
    {editable && <button disabled={p.busy || description===d.description && tags===d.tags.join(', ') && shared===d.shared}
      onClick={()=>p.save({description,tags:tags.split(/[,，]/).map(tag=>tag.trim()).filter(Boolean),shared})}>{t('assets.save')}</button>}
  </aside>;
}
