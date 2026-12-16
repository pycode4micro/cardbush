import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, Box, Check, Copy, File, FileText, FileUp, Image, Info, LibraryBig, Music2, PanelRightOpen, Pencil, Square, SquareCheck, Trash2, Video, X } from 'lucide-react';
import type { AssetMediaType, AssetPage, AssetRef, AssetSearchHit, AssetSummary } from '@cardbush/bush-protocol';
import type { uiText } from '../../i18n';
import { FileTypeIcon } from '../chatMessages/FileTypeIcon';
import { useSidebarContextMenu, type SidebarMenuEvent } from '../sidebar/SidebarContextMenu';

export const mediaPresentation = {
  image:{key:'assets.typeImage',Icon:Image}, model:{key:'assets.typeModel',Icon:Box},
  document:{key:'assets.typeDocument',Icon:FileText}, audio:{key:'assets.typeAudio',Icon:Music2},
  video:{key:'assets.typeVideo',Icon:Video}, other:{key:'assets.typeOther',Icon:File},
} as const satisfies Record<AssetMediaType,{key:Parameters<ReturnType<typeof uiText>>[0];Icon:typeof Image}>;
export type AssetViewMode = 'list'|'grid';
export type LoadThumbnail = (ref:AssetRef)=>Promise<string|null>;
function AssetThumbnail({row,load}:{row:AssetSearchHit;load:LoadThumbnail}) {
  const frame = useRef<HTMLSpanElement>(null), [image,setImage] = useState<string|null>(null);
  useEffect(()=>{
    if (!frame.current || (!row.preview && row.media_type!=='image')) return;
    let active = true;
    const observer = new IntersectionObserver(entries=>{
      if (!entries.some(item=>item.isIntersecting)) return;
      observer.disconnect();
      void load({asset_id:row.asset_id,version:row.version}).then(value=>{if (active) setImage(value);}).catch(()=>{});
    });
    observer.observe(frame.current);
    return ()=>{active=false; observer.disconnect();};
  },[load,row.asset_id,row.version,row.media_type,row.preview]);
  return <span ref={frame} className="asset-cover" aria-hidden="true">{image
    ? <img src={image} alt="" onError={()=>setImage(null)}/> : <FileTypeIcon path={row.entry}/>}</span>;
}
export type AssetActions = {
  open:(item:AssetSummary,path?:string)=>void; properties:(item:AssetSummary)=>void;
  rename:(item:AssetSummary,name:string)=>Promise<boolean>;
  copy:(item:AssetRef)=>void; checkout:(item:AssetRef)=>void;
  replace:(item:AssetSummary)=>void; remove:(item:AssetSummary)=>void;
};
export function AssetResults(p:{
  t:ReturnType<typeof uiText>; language:string; project:string; projectName:(v:string)=>string; categoryName:(id?:string|null)=>string;
  label:(v:string)=>string; mode:AssetViewMode; page:AssetPage; loading:boolean; filtered:boolean; busy:boolean; organizing:boolean;
  checked:ReadonlyMap<string,AssetSummary>; toggle:(row:AssetSummary)=>void; actions:AssetActions; more:()=>void; thumbnail:LoadThumbnail;
}) {
  const {t,actions} = p, dates = new Intl.DateTimeFormat(p.language,{month:'short',day:'numeric',year:'numeric'});
  const {menu,openContextMenu,closeMenus} = useSidebarContextMenu();
  const [editing,setEditing] = useState<string>(), [name,setName] = useState('');
  useEffect(()=>{ closeMenus(); setEditing(undefined); },[closeMenus,p.page,p.language,p.organizing,p.mode]);
  const beginRename = (row:AssetSummary) => { setName(row.name); setEditing(row.asset_id); };
  const showMenu = (event:SidebarMenuEvent,row:AssetSummary) => {
    event.preventDefault();
    if (p.busy || p.organizing) return;
    openContextMenu(event,row.asset_id,[
      {key:'open',label:t('assets.openFile'),icon:<PanelRightOpen/>,onClick:()=>actions.open(row)},
      {key:'checkout',label:t('assets.checkout'),icon:<ArrowDownToLine/>,onClick:()=>actions.checkout(row)},
      {key:'copy',label:t('assets.copy'),icon:<Copy/>,onClick:()=>actions.copy(row)},
      {key:'rename',label:t('assets.rename'),icon:<Pencil/>,separatorBefore:true,onClick:()=>beginRename(row)},
      {key:'replace',label:t('assets.replace'),icon:<FileUp/>,onClick:()=>actions.replace(row)},
      {key:'properties',label:t('assets.properties'),icon:<Info/>,onClick:()=>actions.properties(row)},
      {key:'remove',label:t('assets.remove'),icon:<Trash2/>,danger:true,separatorBefore:true,onClick:()=>actions.remove(row)},
    ]);
  };
  return <div className="asset-table" data-view={p.mode}>
    {menu}
    {p.page.items.length>0 && <div className="asset-row asset-row-heading" aria-hidden="true"><span>{t('assets.name')}</span>
      <span>{t(p.project?'assets.categoryPath':'assets.project')}</span><span>{t('assets.creator')}</span><span>{t('assets.updated')}</span></div>}
    <div className="asset-items">
      {p.page.items.map(row=>{
        const location = p.project ? p.categoryName(row.category_id) : p.projectName(row.project);
        const subtitle = row.description || (row.entry !== row.name ? row.entry : '');
        if (editing===row.asset_id) return <form key={row.asset_id} className="asset-rename"
          onKeyDown={event=>{if (event.key==='Escape' && !p.busy && !event.nativeEvent.isComposing) setEditing(undefined);}}
          onSubmit={async event=>{
            event.preventDefault();
            if (name.trim()===row.name || await actions.rename(row,name.trim())) setEditing(undefined);
          }}>
          <input required autoFocus maxLength={200} aria-label={t('assets.rename')} value={name} disabled={p.busy}
            onFocus={event=>event.target.select()} onChange={event=>setName(event.target.value)}/>
          <button type="submit" className="asset-primary" aria-label={t('assets.rename')} disabled={p.busy || !name.trim()}><Check/></button>
          <button type="button" aria-label={t('assets.cancel')} disabled={p.busy} onClick={()=>setEditing(undefined)}><X/></button>
        </form>;
        return <button className="asset-row" key={row.asset_id+':'+row.version} disabled={p.busy}
          onContextMenu={event=>showMenu(event,row)}
          onKeyDown={event=>{
            if (p.organizing || event.repeat) return;
            if (event.key==='ContextMenu' || event.key==='F10' && event.shiftKey) showMenu(event,row);
            if (event.key==='F2') { event.preventDefault(); beginRename(row); }
            if (event.key==='Delete') { event.preventDefault(); actions.remove(row); }
          }}
          onClick={()=>p.organizing ? p.toggle(row) : actions.open(row)} aria-pressed={p.organizing ? p.checked.has(row.asset_id) : undefined}
          aria-label={t(p.organizing ? 'assets.selectAsset':'assets.open',{name:row.name})}>
          <span className="asset-name">{p.organizing && (p.checked.has(row.asset_id)?<SquareCheck/>:<Square/>)}
            {p.mode==='grid'?<AssetThumbnail row={row} load={p.thumbnail}/>:<FileTypeIcon path={row.entry}/>}
            <span><strong title={row.name}>{row.name}</strong>
              {row.matched_paths?.length ? row.matched_paths.map(path=><small className="asset-hit" key={path} title={path}>{path}</small>)
                : subtitle && <small title={subtitle}>{subtitle}</small>}
              {row.more_matched_paths && <small>{t('assets.additionalMatches')}</small>}
              <small className="asset-item-meta">{t('assets.itemMeta',{type:t(mediaPresentation[row.media_type].key),count:row.fileCount,version:row.version})}</small>
            </span>
          </span><span title={location}>{location}</span><span title={p.label(row.creator)}>{p.label(row.creator)}</span>
          <span>{dates.format(new Date(row.updatedAt))}</span>
        </button>;
      })}
    </div>
    {!p.page.items.length && <div className="asset-empty" role="status"><LibraryBig/><strong>{t(p.loading?'assets.loading':'assets.empty')}</strong>
      {!p.loading && <span>{t(p.filtered?'assets.filteredHint':'assets.emptyHint')}</span>}</div>}
    {p.page.nextOffset !== null && <button disabled={p.busy} onClick={p.more}>{t('assets.more')}</button>}
  </div>;
}
