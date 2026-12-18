'use client';
import {useEffect,useState} from 'react';
import {choice, choiceKey, saveChoice, syncChoice, type Choice} from '../lib/analytics-consent';
import {ATTRIBUTION_STORAGE_KEY} from '../lib/attribution-contract';
import {AnalyticsPageView} from './analytics-page-view';

function clearOptional(){
  window.hsbEvents=[];
  try {window.localStorage.removeItem(ATTRIBUTION_STORAGE_KEY);}catch { /* unavailable */ }
}
// This private candidate does not load GA, Clarity or any vendor script.
export function AnalyticsChoices(){
  const [value,setValue]=useState<Choice|null|undefined>(undefined);
  const [editing,setEditing]=useState(false);
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    function refresh(event?:StorageEvent){
      if(event && event.key!==null && event.key!==choiceKey)return;
      const next=event ? syncChoice():choice();
      if(next!=='yes')clearOptional();
      setValue(next);
    }
    function restore(){refresh();}
    refresh();window.addEventListener('storage',refresh);window.addEventListener('pageshow',restore);
    return ()=>{window.removeEventListener('storage',refresh);window.removeEventListener('pageshow',restore);};
  },[]);
  function choose(next:Choice){
    const ok=saveChoice(next);
    if(!ok || next==='no')clearOptional();
    setValue(ok?next:'no');setFailed(!ok);setEditing(false);
  }
  if(value===undefined)return null;
  const style='min-h-11 rounded-lg border border-[#873834] px-4 py-2 font-semibold text-[#873834]';
  return <>
    {value==='yes' && <AnalyticsPageView/>}
    {value===null||editing ? <section aria-label="Analytics choices" className="bg-[#fff8ec] px-4 py-3 text-sm text-[#322723]">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-3">
        <p className="max-w-xl"><strong>Optional analytics</strong> help us understand which stories people choose and where checkout gets difficult. We save your choice on this device. You can order either way.</p>
        <button type="button" className={style} onClick={()=>choose('no')}>Decline</button>
        <button type="button" className={style} onClick={()=>choose('yes')}>Allow analytics</button>
      </div>
    </section> : <div className="bg-[#fff8ec] px-4 text-center text-sm">
      {failed && <span role="status">Couldn’t save your choice. Analytics are off for this visit. </span>}
      <button className="min-h-11 underline" type="button" onClick={()=>setEditing(true)}>Analytics settings</button>
    </div>}
  </>;
}