export const choiceKey='hsb:analytics:v1';
export const consentChangedEvent='hsb:analytics-choice';
function notifyChoice(){if(typeof window.dispatchEvent === 'function') window.dispatchEvent(new Event(consentChangedEvent));}
export type Choice='yes'|'no';
let deniedHere=false;
export function choice(): Choice|null {
  if(deniedHere) return 'no';
  try {const value=window.localStorage.getItem(choiceKey);return value==='yes'||value==='no'?value:null;} catch {return null;}
}
export function analyticsAllowed(){return choice()==='yes';}
export function saveChoice(value:Choice){
  // Only an explicit, verified write can release a failed-choice fence.
  deniedHere=false;
  try {window.localStorage.setItem(choiceKey,value);if(window.localStorage.getItem(choiceKey)===value){notifyChoice();return true;}}catch{ /* fail closed */ }
  deniedHere=true;notifyChoice();return false;
}
export function syncChoice(){return choice();}