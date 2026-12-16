import { useEffect, useId, useMemo, useState } from 'react';
import { ChevronRight, Folder, FolderTree, FolderOpen, FolderPlus, FolderInput, Pencil } from 'lucide-react';
import type { AssetCategory } from '@cardbush/bush-protocol';
import type { uiText } from '../../i18n';
import { SettingsDropdown } from '../settings/SettingsDropdown';

type Text = ReturnType<typeof uiText>;
// undefined browses the whole project; null selects assets without a placement.
export type CategoryFilter = string | null | undefined;
export function categoryTrail(categories:ReadonlyMap<string,AssetCategory>, id?:string|null) {
  const trail:AssetCategory[] = [];
  let node = id ? categories.get(id) : undefined;
  while (node) {
    trail.push(node);
    node = node.parent_id ? categories.get(node.parent_id) : undefined;
  }
  return trail.reverse();
}

export function AssetCategoryTree({t,categories,current,navigate}:{
  t:Text; categories:AssetCategory[]; current:CategoryFilter; navigate:(id:CategoryFilter)=>void;
}) {
  const id = useId(), [open,setOpen] = useState(false), [expanded,setExpanded] = useState(new Set<string>());
  const children = useMemo(()=>{
    const map = new Map<string|null,AssetCategory[]>();
    for (const c of categories) {
      const group = map.get(c.parent_id);
      if (group) group.push(c); else map.set(c.parent_id,[c]);
    }
    return map;
  },[categories]);
  useEffect(()=>{
    const trail = categoryTrail(new Map(categories.map(c=>[c.id,c])),current);
    if (trail.length) setExpanded(previous=>new Set([...previous,...trail.map(c=>c.id)]));
  },[categories,current]);
  function select(value:CategoryFilter) { navigate(value); setOpen(false); }
  function branches(parent:string|null) {
    return children.get(parent)?.map(c=>{
      const active = current===c.id, nested = children.has(c.id), shown = expanded.has(c.id);
      return <li key={c.id}><div className="asset-branch" data-current={active}>
        {nested && <button type="button" className="asset-branch-arrow" aria-expanded={shown}
          aria-label={t(shown?'assets.collapseCategory':'assets.expandCategory',{name:c.name})}
          onClick={()=>setExpanded(previous=>{
            const next = new Set(previous); if (next.has(c.id)) next.delete(c.id); else next.add(c.id); return next;
          })}><ChevronRight/></button>}
        <button type="button" className="asset-branch-label" data-category={c.id} aria-current={active?'location':undefined}
          title={c.name} onClick={()=>select(c.id)}>{active?<FolderOpen/>:<Folder/>}<span>{c.name}</span></button>
      </div>{nested && shown && <ul>{branches(c.id)}</ul>}</li>;
    });
  }
  return <aside className="asset-tree" data-open={open}>
    <h3><FolderTree/>{t('assets.categories')}</h3>
    <button className="asset-tree-toggle" aria-controls={id} aria-expanded={open} onClick={()=>setOpen(!open)}>
      <FolderTree/>{t('assets.categories')}<ChevronRight/></button>
    <nav id={id} aria-label={t('assets.categories')}>
      <button className="asset-tree-root" aria-current={current===undefined?'location':undefined} onClick={()=>select(undefined)}><FolderOpen/>{t('assets.allCategories')}</button>
      <ul>{branches(null)}</ul>
      <button className="asset-tree-root" aria-current={current===null?'location':undefined} onClick={()=>select(null)}><Folder/>{t('assets.uncategorized')}</button>
    </nav>
  </aside>;
}

export function AssetCategoryBrowser(p:{
  t:Text; categories:AssetCategory[]; current:CategoryFilter; navigate:(id:CategoryFilter)=>void;
  busy:boolean; organizing:boolean; toggleOrganizing:()=>void; count:number; hasItems:boolean;
  save:(name:string,parent:string|null,id?:string)=>Promise<boolean>; move:(id:string|null)=>Promise<boolean>;
}) {
  const {t,current,categories} = p;
  const byId = useMemo(()=>new Map(categories.map(c=>[c.id,c])),[categories]);
  const [edit,setEdit] = useState<'new'|'edit'>(), [name,setName] = useState(''), [parent,setParent] = useState('');
  const choosingDestination = Boolean(edit || p.organizing);
  const options = useMemo(()=>!choosingDestination ? [] : categories.map(item=>{
    const trail = categoryTrail(byId,item.id);
    return {value:item.id, label:trail.map(node=>node.name).join(' / '), trail};
  }).sort((a,b)=>a.label.localeCompare(b.label)),[byId,categories,choosingDestination]);
  const trail = categoryTrail(byId,current), node = trail.at(-1);
  const [target,setTarget] = useState('');
  const begin = (mode:'new'|'edit') => {
    setName(mode === 'edit' ? node?.name ?? '' : '');
    setParent((mode === 'edit' ? node?.parent_id : current) ?? '');
    setEdit(mode);
  };
  const destinationOptions = edit === 'edit' ? options.filter(opt=>!opt.trail.some(c=>c.id===current)) : options;
  return <section className="asset-categories" aria-label={t('assets.categories')} onKeyDown={event=>{
    if (event.key!=='Escape' || event.defaultPrevented || p.busy) return;
    if (edit) setEdit(undefined);
    else if (p.organizing) p.toggleOrganizing();
  }}>
    {!edit && !p.organizing && <div className="asset-category-bar">
      <nav className="asset-category-trail" aria-label={t('assets.categoryPath')}>
        <button type="button" aria-current={current === undefined ? 'location' : undefined} onClick={()=>p.navigate(undefined)}>
          <FolderOpen/>{t('assets.allCategories')}</button>
        {trail.map(item=><span key={item.id}><ChevronRight/><button aria-current={current===item.id ? 'location' : undefined}
          onClick={()=>p.navigate(item.id)}>{item.name}</button></span>)}
        {current === null && <span aria-current="location"><ChevronRight/>{t('assets.uncategorized')}</span>}
      </nav>
      <div className="asset-category-actions">
        {current!==null && <button disabled={p.busy} onClick={()=>begin('new')} aria-label={t('assets.newCategory')}><FolderPlus/>{t('assets.newCategory')}</button>}
        {node && <button disabled={p.busy} onClick={()=>begin('edit')} aria-label={t('assets.editCategory')} title={t('assets.editCategory')}><Pencil/></button>}
        {p.hasItems && <button disabled={p.busy} aria-pressed={p.organizing} onClick={()=>{setTarget(''); p.toggleOrganizing();}}><FolderInput/>{t('assets.organize')}</button>}
      </div>
    </div>}
    {edit && <form className="asset-category-form" onSubmit={async e=>{
      e.preventDefault();
      if (await p.save(name,parent || null,edit === 'edit' ? node?.id : undefined)) setEdit(undefined);
    }}>
      <label>{t('assets.categoryName')}<input autoFocus required maxLength={100} value={name} onChange={e=>setName(e.target.value)}/></label>
      <label>{t('assets.parentCategory')}<SettingsDropdown value={parent} label={t('assets.parentCategory')} align="start"
        options={[{value:'',label:t('assets.categoryRoot')},...destinationOptions]} onChange={setParent}/></label>
      <button type="submit" className="asset-primary" disabled={p.busy || !name.trim()}>{t('assets.saveCategory')}</button>
      <button type="button" disabled={p.busy} onClick={()=>setEdit(undefined)}>{t('assets.cancel')}</button>
    </form>}
    {p.organizing && <div className="asset-batch-actions">
      <span role="status">{p.count ? t('assets.selectedCount',{count:p.count}) : t('assets.pickToMove')}</span>
      {p.count>0 && <><SettingsDropdown label={t('assets.destinationCategory')} value={target} align="start"
        options={[{value:'',label:t('assets.uncategorized')},...options]} onChange={setTarget}/>
      <button className="asset-primary" disabled={p.busy} onClick={()=>p.move(target || null)}>{t('assets.moveSelected')}</button></>}
      <button type="button" disabled={p.busy} onClick={p.toggleOrganizing}>{t('assets.cancel')}</button>
    </div>}
  </section>;
}
