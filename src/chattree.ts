// Parent/child chat nesting, kept as plain JS in a string (like grouping.ts) so the one
// implementation serves the desktop page and, evaluated below, the phone's list and the tests.
//
// nestFamilies(rows, o) takes the rows in view and options:
//   o.key(c)      a row's key ('<agent>:<sid>')
//   o.parent(c)   its parent's key, or ''
//   o.status(c)   'turn' | 'working' | 'idle'   (turn = waiting on Will)
//   o.live(c)     the chat has an open pane
//   o.urgency(c)  a number, higher = more urgent (picks which member decides the family's section)
//   o.cmp(a,b)    optional child order; default is the incoming row order
// A row whose parent is not in `rows` (filtered out, archived), a self-parent and a row that closes a
// loop are all roots. Returns:
//   roots   the rows with no parent in view, incoming order
//   kids    key -> direct children
//   depth   key -> nesting level for display, capped at 2
//   count   key -> descendants, size -> 1 + descendants (only parents / every row)
//   status  key -> the most urgent descendant's status (parents only)
//   dim     key -> true for a parent that is not live while a descendant is
//   rep     root key -> the most urgent member of its family (the root wins a tie)
export const CHATTREE_JS = `
var FAM_MAX_DEPTH=2, FAM_STATUS_RANK={idle:0,working:1,turn:2};
// Section urgency of the main list, most urgent first: a family sits in the section of its most urgent member.
var FAM_SECTION_URGENCY={'Your turn':5,'Working':4,'Waiting on others':3,'Recent':2,'Saved for later':1,'Closed':0};
function nestFamilies(rows,o){
  var by={},par={},kids={},depth={},count={},size={},status={},dim={},rep={},roots=[];
  rows.forEach(function(c){by[o.key(c)]=c;});
  rows.forEach(function(c){var k=o.key(c),p=o.parent(c);
    if(!p||p===k||!by[p]){roots.push(c);return;}
    var seen={},cur=p,loop=false;
    while(cur&&!seen[cur]){if(cur===k){loop=true;break;}seen[cur]=1;var cc=by[cur];cur=cc?o.parent(cc):'';}
    if(loop){roots.push(c);return;}
    par[k]=p;(kids[p]=kids[p]||[]).push(c);});
  if(o.cmp)Object.keys(kids).forEach(function(k){kids[k].sort(o.cmp);});
  function walk(c,d){var k=o.key(c);depth[k]=Math.min(d,FAM_MAX_DEPTH);
    var n=0,best=-1,live=false,top=null,topU=o.urgency(c),topRow=c;
    (kids[k]||[]).forEach(function(x){var r=walk(x,d+1);n+=r.size;if(r.rank>best)best=r.rank;if(r.live)live=true;
      if(r.urgency>topU){topU=r.urgency;topRow=r.row;}});
    size[k]=1+n;
    if(kids[k]){count[k]=n;status[k]=best>=2?'turn':best===1?'working':'idle';if(!o.live(c)&&live)dim[k]=true;}
    return {size:1+n,rank:Math.max(best,FAM_STATUS_RANK[o.status(c)]||0),live:live||!!o.live(c),urgency:topU,row:topRow};}
  roots.forEach(function(c){var r=walk(c,0);rep[o.key(c)]=r.row;});
  return {roots:roots,kids:kids,depth:depth,count:count,size:size,status:status,dim:dim,rep:rep};
}
// The row, then every descendant depth-first (what a list draws).
function famFlatten(fam,c,key){var out=[c];(fam.kids[key(c)]||[]).forEach(function(x){out=out.concat(famFlatten(fam,x,key));});return out;}
// groupChats predicates for the ROOTS of the families: every status question is asked of the family's
// most urgent member, so the whole family lands in the section its most urgent member would.
function famFacade(f,fam,key){var r=function(c){return fam.rep[key(c)]||c;};
  return {saved:function(c){return f.saved(r(c));},working:function(c){return f.working(r(c));},turn:function(c){return f.turn(r(c));},live:function(c){return f.live(r(c));},
    done:f.done?function(c){return f.done(r(c));}:undefined,parked:f.parked?function(c){return f.parked(r(c));}:undefined,
    tags:f.tags,fresh:f.fresh,cmp:f.cmp};}
`;

export interface FamOptions<T> {
  key(c: T): string;
  parent(c: T): string;
  status(c: T): 'turn' | 'working' | 'idle';
  live(c: T): boolean;
  urgency(c: T): number;
  cmp?(a: T, b: T): number;
}

export interface Families<T> {
  roots: T[];
  kids: Record<string, T[]>;
  depth: Record<string, number>;
  count: Record<string, number>;
  size: Record<string, number>;
  status: Record<string, 'turn' | 'working' | 'idle'>;
  dim: Record<string, boolean>;
  rep: Record<string, T>;
}

const lib = new Function(`${CHATTREE_JS}; return { nestFamilies, famFlatten, FAM_SECTION_URGENCY };`)() as {
  nestFamilies: <T>(rows: T[], o: FamOptions<T>) => Families<T>;
  famFlatten: <T>(fam: Families<T>, c: T, key: (c: T) => string) => T[];
  FAM_SECTION_URGENCY: Record<string, number>;
};

export const nestFamilies = lib.nestFamilies;
export const famFlatten = lib.famFlatten;
export const FAM_SECTION_URGENCY = lib.FAM_SECTION_URGENCY;
