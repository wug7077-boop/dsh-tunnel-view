import React, {useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';
import {TreeConfigPanel} from 'legacy/TreeConfigPanel';
import {PlacementPanel} from 'legacy/PlacementPanel';
import {TreeMixEditor} from 'legacy/TreeMixEditor';
import {ElementConfigPanel} from 'legacy/ElementConfigPanel';
import {SurfaceCoordinationPanel} from 'legacy/SurfaceCoordinationPanel';
import {ELEMENT_META, SPECIES_TEXTURE_SETS} from 'legacy/element-meta';
import {resolveElementScalePatch} from 'legacy/element-scale-patch';
import {SEEDTHREE_EDITOR_META, buildSeedthreeParameterIndex, collectSeedthreeChanges, type SeedthreeFieldChange} from 'legacy/seedthreeWorkbenchModel';
import {presetSaveBlockingReason} from 'legacy/seedthreeViewModel';
import {DEFAULT_SEEDTHREE_PRESET_CONFIG,normalizeSeedthreePresetConfig,patchSeedthreeSurfaceCoordinationConfig,type SeedthreePresetConfig,type SeedthreeSchemaResponse,type SeedthreeSpeciesItem} from '@shared/types/seedthree-config';
import {applyConfigChanges, createDraftStore, equalValues} from './vegetation-drafts.js';
let species: Array<{ key: string; name: string }> = [], schemas = {}, shaders: Array<{ id: string; name: string }> = [], options: Array<{ value: string; label: string }> = [];
let defaults = DEFAULT_SEEDTHREE_PRESET_CONFIG;
const isObject = v => v && typeof v==='object' && !Array.isArray(v);
function overlay(before,after) {
  if(!isObject(before)||!isObject(after))return after;
  const result={...before};
  for(const [key,v] of Object.entries(after)) result[key]=overlay(before[key],v);
  return result;
}
function prepareConfig(raw){
  function preserve(input,normalized){
    if(Array.isArray(input)&&Array.isArray(normalized))return normalized.map((v,i)=>preserve(input[i],v));
    if(!isObject(input)||!isObject(normalized))return normalized;
    const out={...input};
    for(const [k,v] of Object.entries(normalized))out[k]=preserve(input[k],v);
    return out;
  }
  const view = preserve(raw,normalizeSeedthreePresetConfig(raw));
  const trees = raw?.trees;
  if (Array.isArray(trees?.speciesMix)) {
    // Runtime normalization drops disabled or incomplete rows. Keep the editable
    // rows at their original indices so editing or removing one preserves its peers.
    view.trees.speciesMix = trees.speciesMix.map(row => ({
      ...row, species: row?.species ?? defaults.trees.species, weight: row?.weight ?? 1,
      seed: row?.seed ?? 1, controls: row?.controls ?? {}, lod: row?.lod ?? {},
    }));
  }
  // The renderer repairs reversed ranges and disables invalid fades. While editing,
  // show supplied values verbatim so the operator can correct the failing field.
  view.trees.rings = { ...defaults.trees.rings, ...trees?.rings };
  const fade = trees?.farCard?.farFade;
  if (isObject(fade)) {
    const fallback = defaults.trees.farCard.farFade!;
    view.trees.farCard.farFade = {
      ...fallback, ...fade, distance: { ...fallback.distance, ...fade.distance },
    };
  }
  return view;
}
function Editor({record,onChange}){
  const [element,setElement]=useState('trees'), [group,setGroup]=useState('shape'), [topic,setTopic]=useState('coverage'), [row,setRow]=useState(0), [query,setQuery]=useState('');
  const treePanel=useRef(null),placementPanel=useRef(null),area=useRef(null);
  const cfg=record.config,t=cfg.trees, mix=t.speciesMix, mixed=!!mix.length;
  const index=Math.max(0,Math.min(row,mix.length-1)),activeTree=mixed?mix[index]:t;
  function patchConfig(patch){onChange({...record,config:overlay(cfg,patch)});}
  const patchTree=p=>patchConfig({trees:p});
  function patchRow(i,patch){patchTree({speciesMix:mix.map((item,n)=>n===i?overlay(item,patch):item)});}
  function patchKnobs(key, values){
    const patch = {[key]:values};
    if(mixed) patchRow(index,patch); else patchTree(patch);
  }
  function enter(){patchTree({speciesMix:[{species:t.species,weight:1,seed:t.seed,controls:{...t.controls},lod:{...t.lod}}]});setRow(0);}
  function exit(){
    const {species, seed, controls, lod} = mix[0];
    const trees = {...t, species, seed, controls, lod, speciesMix:[]};
    onChange({...record, config:{...cfg, trees}}, 'restore-first-species');
    setRow(0);
  }
  function addRow(){
    const next=species.find(s=>!mix.some(r=>r.species===s.key));
    patchTree({speciesMix:[...mix,{species:next?.key??'whiteOak',weight:1,seed:t.seed,controls:{},lod:{}}]});
    setRow(mix.length);
  }
  function removeRow(i){
    patchTree({speciesMix:mix.filter((_,n)=>i!==n)});
    setRow(Math.max(0,Math.min(index,mix.length-2)));
  }
  const targets=buildSeedthreeParameterIndex({presetDraft:cfg,schemasBySpecies:schemas,activeMixIndex:index});
  const search=query.trim().toLowerCase();
  function jump(target){
    setQuery('');setElement(target.element||'trees');
    if(target.treeGroup)setGroup(target.treeGroup);
    if(target.placementTopic)setTopic(target.placementTopic);
    if(target.mixIndex!==undefined)setRow(target.mixIndex);
    requestAnimationFrame(()=>requestAnimationFrame(()=>{
      for(const ref of [placementPanel,treePanel]) if(ref.current?.focusField(target.fieldPath)==='focused')return;
      const anchor=area.current?.querySelector('[data-st3-field="'+CSS.escape(target.fieldPath)+'"]');
      (anchor||area.current)?.scrollIntoView({block:'center'});
    }));
  }
  const placement=<PlacementPanel ref={placementPanel} placement={t.placement} rings={t.rings} farCard={t.farCard} outerRing={t.outerRing} showHorizontalCard={t.showHorizontalCard} enabled={t.enabled}
    onPlacementChange={placement=>patchTree({placement})} onRingsChange={rings=>patchTree({rings})} onFarCardChange={farCard=>patchTree({farCard})} onOuterRingChange={outerRing=>patchTree({outerRing})}
    onShowHorizontalCardChange={showHorizontalCard=>patchTree({showHorizontalCard})} activeTopic={topic} onTopicChange={setTopic}
    grassEnabled={cfg.grass.enabled} onGrassEnabledChange={enabled=>patchConfig({grass:{enabled}})}/>;
  const editor = element==='trees'?<TreeConfigPanel ref={treePanel} trees={t} schema={schemas[activeTree.species]||null} speciesList={species} isMix={mixed} activeIndex={index} onTreePatch={patchTree}
    onControlsPatch={values=>patchKnobs('controls',values)} onLodPatch={(k,v)=>patchKnobs('lod',{[k]:v})} activeGroup={group} onGroupChange={setGroup} placementSlot={placement}
    mixSlot={mixed?<TreeMixEditor rows={mix} speciesOptions={options} activeIndex={index} onActivate={setRow} onPatchRow={patchRow}
      onAdd={addRow} onRemove={removeRow} onExitMix={exit} mixMode={t.mixMode} onMixModeChange={mixMode=>patchTree({mixMode})}/>:null}/>:
    element==='surface'?<><SurfaceCoordinationPanel value={cfg.surfaceCoordination} onPatch={patch=>patchConfig({surfaceCoordination:patchSeedthreeSurfaceCoordinationConfig(cfg.surfaceCoordination,patch)})}/></>:
    <ElementConfigPanel key={element} kind={element} meta={ELEMENT_META[element]} value={{...cfg[element],displayRadius:cfg[element].rings.displayRadius}}
      onPatch={({displayRadius,...rest})=>patchConfig({[element]:{...rest,...(displayRadius===undefined?{}:{rings:{displayRadius}})}})}
      onScaleChange={p=>patchConfig({[element]:{scale:resolveElementScalePatch(cfg[element].scale,p)}})}/>;
  return <div className="complete-config">
    <div className="pair"><label className="field">预设名称<input autoComplete="off" placeholder="输入预设名称" value={record.name} onChange={e=>onChange({...record,name:e.target.value})}/></label>
      <label className="field">表面着色器预设（旧版叠加）<select value={cfg.surface.presetId||''} onChange={e=>patchConfig({surface:{presetId:e.target.value||null}})}><option value="">无</option>{shaders.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select><small>旧版独立材质替换；若已在下方「地表协调」启用新版地表，建议此处保持「无」以避免叠加冲突。</small></label></div>
    <div className="row"><label className="check"><input type="checkbox" checked={cfg.enabled} onChange={e=>patchConfig({enabled:e.target.checked})}/>启用植被预设</label><button type="button" onClick={mixed?exit:enter}>{mixed?'恢复单物种':'添加混交物种'}</button></div>
    <label className="field">搜索完整参数<input type="search" value={query} onChange={e=>setQuery(e.target.value)} placeholder="例如：树冠、淡出、尺寸"/></label>
    {search&&<div className="parameter-hits">{targets.filter(x=>(x.label+' '+x.fieldPath).toLowerCase().includes(search)).map(x=><button key={x.id} onClick={()=>jump(x)}>{x.label}<small>{x.fieldPath}{x.unavailableReason?' · '+x.unavailableReason:''}</small></button>)}{!targets.some(x=>(x.label+' '+x.fieldPath).toLowerCase().includes(search))&&<small>无匹配参数</small>}</div>}
    <div className="element-nav" aria-label="植被元素">{SEEDTHREE_EDITOR_META.map(meta=><button key={meta.key} type="button" disabled={element===meta.key} aria-current={element===meta.key?"true":undefined} onClick={()=>setElement(meta.key)}>{meta.label}</button>)}</div>
    <div ref={area} className="legacy-panel">{editor}</div>
  </div>;
}
const roots = new WeakMap<HTMLElement, ReturnType<typeof createRoot>>()
export function disposeVegetationEditor(node: HTMLElement) {
  roots.get(node)?.unmount()
  roots.delete(node)
}
/** 编辑中的一份预设草稿；config 为服务端原样保存的配置，旧记录可能缺少个别分组。 */
export interface VegetationPresetDraft { name: string; config: SeedthreePresetConfig }
/** 植被词表：页面经 `/twin/api/vegetation/vocabulary` 取得后交给 `configure`。 */
export interface VegetationVocabulary {
  species: SeedthreeSpeciesItem[]
  schemasBySpecies: Record<string, SeedthreeSchemaResponse | null | undefined>
  shaders?: Array<{ id: string; name: string }>
  defaultConfig?: SeedthreePresetConfig
}
/** DSH 宿主页面（`web/vegetation/config-panel.js`）经 ESM 导入使用的编辑器契约。 */
export interface VegetationEditor {
  applyConfigChanges: typeof applyConfigChanges
  createDraftStore: typeof createDraftStore
  equalValues: typeof equalValues
  configure(vocabulary: VegetationVocabulary, surfaces: Array<{ id: string; name: string }>): void
  resources(config: SeedthreePresetConfig): Array<{ path: string; required: boolean; owner: string }>
  initial(): SeedthreePresetConfig
  prepare(raw: SeedthreePresetConfig): SeedthreePresetConfig
  diff(current: VegetationPresetDraft, base: VegetationPresetDraft): SeedthreeFieldChange[]
  validate(record: VegetationPresetDraft): string | null
  draw(node: HTMLElement, key: string, record: VegetationPresetDraft,
    onChange: (record: VegetationPresetDraft, action?: 'restore-first-species') => void): void
}
export const vegEditor: VegetationEditor = {
  applyConfigChanges, createDraftStore, equalValues,
  configure:(v, surfaces)=>{ species=v.species; schemas=v.schemasBySpecies; shaders=surfaces || v.shaders || []; options=species.map(s=>({value:s.key,label:s.name})); defaults=v.defaultConfig ?? DEFAULT_SEEDTHREE_PRESET_CONFIG; },
  resources:(config)=>{
    const trees=config.trees || {}, mix=trees.speciesMix || [];
    const speciesKeys=mix.length ? mix.map(row=>row.species) : [trees.species];
    const items: Array<{ path: string; required: boolean; owner: string }>=[];
    for(const key of new Set<string>(speciesKeys)){
      const groups=SPECIES_TEXTURE_SETS[key];
      if(groups) for(const [group,paths] of Object.entries(groups)) for(const path of paths) items.push({path,required:group!=='optional',owner:key});
    }
    for(const key of ['grass','shrubs','rocks','fallenLimbs']) if(config[key]?.enabled) for(const item of ELEMENT_META[key].textures) items.push({...item,owner:key});
    return items.filter((item,index)=>items.findIndex(x=>x.path===item.path)===index);
  },
  initial:()=>structuredClone(DEFAULT_SEEDTHREE_PRESET_CONFIG),
  prepare:prepareConfig,
  diff:(current,base)=>collectSeedthreeChanges(current.config,base.config,{presetName:current.name,baselineName:base.name}),
  validate:record=>{
    const trees = record.config.trees;
    return presetSaveBlockingReason({ presetName: record.name, trees: {
      ...trees, rings: trees.rings === undefined ? defaults.trees.rings : trees.rings,
    } });
  },
  draw:(node,key,record,onChange)=>{const root = roots.get(node) ?? createRoot(node); roots.set(node,root); root.render(<Editor key={key} record={record} onChange={onChange}/>);},
};
