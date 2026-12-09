import { useEffect, useRef, useState } from 'react';
import { Box, File, FileText, Image, LibraryBig, Music2, Square, SquareCheck, Video } from 'lucide-react';
import type { AssetMediaType, AssetPage, AssetRef, AssetSearchHit, AssetSummary } from '@cardbush/bush-protocol';
import type { uiText } from '../../i18n';
import { FileTypeIcon } from '../chatMessages/FileTypeIcon';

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
  const {Icon} = mediaPresentation[row.media_type];
  return <span ref={frame} className="asset-cover" aria-hidden="true">{image
    ? <img src={image} alt="" onError={()=>setImage(null)}/> : <Icon/>}</span>;
}
export function AssetResults(p:{
  t:ReturnType<typeof uiText>; language:string; project:string; projectName:(v:string)=>string; categoryName:(id?:string|null)=>string;
  label:(v:string)=>string; mode:AssetViewMode; page:AssetPage; loading:boolean; filtered:boolean; busy:boolean; organizing:boolean;
  checked:ReadonlyMap<string,AssetSummary>; toggle:(row:AssetSummary)=>void; select:(ref:AssetRef)=>void; more:()=>void; thumbnail:LoadThumbnail;
}) {
  const {t} = p, dates = new Intl.DateTimeFormat(p.language,{month:'short',day:'numeric',year:'numeric'});
  return <div className="asset-table" data-view={p.mode}>
    <div className="asset-row asset-row-heading" aria-hidden="true"><span>{t('assets.name')}</span>
      <span>{t(p.project?'assets.categoryPath':'assets.project')}</span><span>{t('assets.creator')}</span><span>{t('assets.updated')}</span></div>
    <div className="asset-items">
      {p.page.items.map(row=>{
        const location = p.project ? p.categoryName(row.category_id) : p.projectName(row.project);
        return <button className="asset-row" key={row.asset_id+':'+row.version} disabled={p.organizing && p.busy}
          onClick={()=>p.organizing ? p.toggle(row) : p.select(row)} aria-pressed={p.organizing ? p.checked.has(row.asset_id) : undefined}
          aria-label={t(p.organizing ? 'assets.selectAsset':'assets.open',{name:row.name})}>
          <span className="asset-name">{p.organizing && (p.checked.has(row.asset_id)?<SquareCheck/>:<Square/>)}
            {p.mode==='grid'?<AssetThumbnail row={row} load={p.thumbnail}/>:<FileTypeIcon path={row.entry}/>}
            <span><strong title={row.name}>{row.name}</strong>
              {row.matched_paths?.length ? row.matched_paths.map(path=><small className="asset-hit" key={path} title={path}>{path}</small>)
                : <small title={row.description || row.entry}>{row.description || row.entry}</small>}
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
