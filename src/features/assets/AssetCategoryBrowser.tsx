import { useMemo, useState } from 'react';
import { ChevronRight, Folder, FolderOpen, FolderPlus, FolderInput, Pencil } from 'lucide-react';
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

export function AssetCategoryBrowser(p:{
  t:Text; categories:AssetCategory[]; current:CategoryFilter; navigate:(id:CategoryFilter)=>void;
  busy:boolean; organizing:boolean; toggleOrganizing:()=>void; count:number;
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
  return <section className="asset-categories" aria-label={t('assets.categories')}>
    <div className="asset-category-bar">
      <nav className="asset-category-trail" aria-label={t('assets.categoryPath')}>
        <button type="button" aria-current={current === undefined ? 'location' : undefined} onClick={()=>p.navigate(undefined)}>
          <FolderOpen/>{t('assets.allCategories')}</button>
        {trail.map(item=><span key={item.id}><ChevronRight/><button aria-current={current===item.id ? 'location' : undefined}
          onClick={()=>p.navigate(item.id)}>{item.name}</button></span>)}
        {current === null && <span><ChevronRight/>{t('assets.uncategorized')}</span>}
      </nav>
      <div className="asset-category-actions">
        <button disabled={p.busy || current === null} onClick={()=>begin('new')} aria-label={t('assets.newCategory')} title={t('assets.newCategory')}><FolderPlus/></button>
        {node && <button disabled={p.busy} onClick={()=>begin('edit')} aria-label={t('assets.editCategory')} title={t('assets.editCategory')}><Pencil/></button>}
        <button disabled={p.busy} aria-pressed={p.organizing} onClick={p.toggleOrganizing}><FolderInput/>{t('assets.organize')}</button>
      </div>
    </div>
    {current !== null && <div className="asset-category-children">
      {current === undefined && <button onClick={()=>p.navigate(null)}>{t('assets.uncategorized')}</button>}
      {categories.filter(c=>c.parent_id===(current ?? null)).map(c=><button key={c.id} onClick={()=>p.navigate(c.id)}><Folder/>{c.name}</button>)}
    </div>}
    {edit && <form className="asset-category-form" onSubmit={async e=>{
      e.preventDefault();
      if (await p.save(name,parent || null,edit === 'edit' ? node?.id : undefined)) setEdit(undefined);
    }}>
      <label>{t('assets.categoryName')}<input autoFocus required maxLength={100} value={name} onChange={e=>setName(e.target.value)}/></label>
      <label>{t('assets.parentCategory')}<SettingsDropdown value={parent} label={t('assets.parentCategory')} align="start"
        options={[{value:'',label:t('assets.categoryRoot')},...destinationOptions]} onChange={setParent}/></label>
      <button type="submit" disabled={p.busy || !name.trim()}>{t('assets.saveCategory')}</button>
      <button type="button" disabled={p.busy} onClick={()=>setEdit(undefined)}>{t('assets.cancel')}</button>
    </form>}
    {p.organizing && <div className="asset-batch-actions">
      <span>{t('assets.selectedCount',{count:p.count})}</span>
      <SettingsDropdown label={t('assets.destinationCategory')} value={target} align="start"
        options={[{value:'',label:t('assets.uncategorized')},...options]} onChange={setTarget}/>
      <button disabled={!p.count || p.busy} onClick={()=>p.move(target || null)}>{t('assets.moveSelected')}</button>
    </div>}
  </section>;
}
