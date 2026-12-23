// Just enough of a page for the airport interface under Node: elements that nest, show text and take clicks.
export function fakePage() {
  const make=tag=>{
    const el={tag,children:[],parent:null,attrs:{},dataset:{},style:{},className:'',hidden:false,own:'',scrollTop:0,isConnected:true,
      append(...c) { for(const x of c) { x.parent=el; el.children.push(x); } },
      remove() { if(el.parent) el.parent.children=el.parent.children.filter(x=>x!==el); el.parent=null; el.isConnected=false; },
      replaceChildren(...c) { el.children=[]; el.own=''; el.append(...c); },
      setAttribute(k,v) { el.attrs[k]=v; },getAttribute:k=>el.attrs[k]??null,toggleAttribute(k,on) { if(on) el.attrs[k]=''; else delete el.attrs[k]; },
      contains:x=>{ for(let n=x;n;n=n.parent) if(n===el) return true; return false; },focus() {},addEventListener() {},
      get textContent() { return el.own+el.children.map(c=>c.textContent).join(''); },
      set textContent(v) { el.children=[]; el.own=String(v); },
      find:cls=>{ for(const c of el.children) { if((c.className??'').split(' ').includes(cls)) return c; const inner=c.find?.(cls); if(inner) return inner; } return null; },
      all:cls=>el.children.flatMap(c=>[...((c.className??'').split(' ').includes(cls)?[c]:[]),...(c.all?.(cls)??[])])};
    return el;
  };
  const body=make('body');
  return {body,document:{body,activeElement:null,createElement:make,createTextNode:text=>({textContent:text}),addEventListener() {},removeEventListener() {}},
    window:{addEventListener() {},removeEventListener() {}}};
}
// Run with the page as the globals.
export async function onPage(run) {
  const page=fakePage(), saved={document:globalThis.document,window:globalThis.window,innerWidth:globalThis.innerWidth};
  Object.assign(globalThis,{document:page.document,window:page.window,innerWidth:1200});
  try { return await run(page); } finally { Object.assign(globalThis,saved); }
}
