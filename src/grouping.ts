// Sidebar grouping, kept as plain browser JS in a string (like chatmenu.ts) so the
// pure part is testable without a DOM. groupChats(rows, mode, f) returns
// [{name, tag, rows}] sections; `f` supplies the page's own predicates:
//   f.saved(c) f.working(c) f.turn(c) f.live(c) f.tags(c)->names f.fresh(c)->ms
//   f.done(c) (Send & close: lands in Closed, shown only in All history)
//   f.parked(c)-> '' | 'waiting' | 'replied' (Send & park: waiting joins Waiting on others, a reply joins Your turn)
// 'status' is the original grouping and keeps the incoming row order. 'tag' makes
// one section per tag (name order), Untagged last; a chat with two tags is in both;
// inside a section: Working, then Your turn, then most recent.
export const GROUPING_JS = `
// User-defined groups (chatgroups.ts): carve the chats a person moved into a group out of the
// list. groups is the ordered definition list [{id,name}], groupOf(c) -> a group id or 0/null.
// Returns {groups:[{id,name,rows}], rest}: each group's rows keep the incoming order (the page
// sorts them with the same comparator as the main list), groups keep definition order, and a
// chat whose group no longer exists falls into rest. Empty groups are kept only with keepEmpty
// (so a filter or search that matches nothing in a group hides it).
function splitUserGroups(rows,groups,groupOf,keepEmpty){
  var by={},rest=[];
  rows.forEach(function(c){var g=groupOf(c);if(g&&groups.some(function(x){return x.id===g;}))(by[g]=by[g]||[]).push(c);else rest.push(c);});
  var out=[];groups.forEach(function(g){if(by[g.id]||keepEmpty)out.push({id:g.id,name:g.name,rows:by[g.id]||[]});});
  return {groups:out,rest:rest};
}
// Empty groups fold into one line (never a section each). emptyGroupsOf(groups, split) is the
// definition list minus the groups splitUserGroups kept (definition order); emptyFoldLabel is the
// line's text: a right caret closed, a down caret open, singular for one.
function emptyGroupsOf(groups,split){var have={};split.groups.forEach(function(g){have[g.id]=1;});return groups.filter(function(g){return !have[g.id];});}
function emptyFoldLabel(n,open){return (open?'\\u25BE ':'\\u25B8 ')+n+(n===1?' empty group':' empty groups');}
// Drag and drop in the sidebar. reorderIds moves one group id next to another (after=true puts it
// below) and returns a new list; unknown ids or a drop on itself return the list unchanged.
// dropGroupOf reads the group id off a section header's data-gid (none = the ungrouped sections).
function reorderIds(ids,dragId,targetId,after){
  var di=ids.indexOf(dragId);if(di<0||dragId===targetId||ids.indexOf(targetId)<0)return ids.slice();
  var rest=ids.filter(function(x){return x!==dragId;});var ti=rest.indexOf(targetId);
  rest.splice(ti+(after?1:0),0,dragId);return rest;
}
function dropGroupOf(gid){var n=Number(gid);return n>0?n:0;}
// A drop or reorder shows at once; a poll that left before the write landed still has the old
// grouping. Lay each pending change ({chats:{key:{gid,until,acked}}, order:{ids,until,acked}})
// over the poll's chats and groups. A hold ends once the write is confirmed and a poll agrees,
// or when it expires. Mutates hold and the chats' group; returns the groups in display order.
function applyGroupHoldsTo(hold,chats,groups,keyOf,now){
  var byGid=function(id){for(var i=0;i<groups.length;i++)if(groups[i].id===id)return groups[i];return null;};
  Object.keys(hold.chats).forEach(function(k){var h=hold.chats[k],x=null;
    for(var i=0;i<chats.length;i++)if(keyOf(chats[i])===k){x=chats[i];break;}
    if(!x||now>h.until){delete hold.chats[k];return;}
    if((x.group?x.group.id:0)===h.gid){if(h.acked)delete hold.chats[k];return;}
    x.group=h.gid?(byGid(h.gid)||x.group):null;});
  var o=hold.order;if(!o)return groups;if(now>o.until){hold.order=null;return groups;}
  var cur=groups.map(function(g){return g.id;});
  if(cur.join(',')===o.ids.join(',')){if(o.acked)hold.order=null;return groups;}
  if(cur.length!==o.ids.length||!o.ids.every(function(i){return cur.indexOf(i)>=0;}))return groups;
  return o.ids.map(byGid);
}
// Scroll speed (px per frame) for a drag at y in a list spanning top..bottom: 0 in the middle,
// rising to 22 in the last 56 px (or a quarter of a short list) and past either edge.
function dndScrollSpeed(top,bottom,y){var edge=Math.min(56,(bottom-top)/4),max=22;
  if(y<top+edge)return -Math.min(max,Math.ceil((top+edge-y)/edge*max));
  if(y>bottom-edge)return Math.min(max,Math.ceil((y-(bottom-edge))/edge*max));return 0;}
var STATUS_GROUPS=['Working','Your turn','Waiting on others','Saved for later','Recent','Closed'];
function statusGroupOf(c,f){var pk=f.parked?f.parked(c):'';if(pk==='waiting')return 'Waiting on others';if(pk==='replied')return 'Your turn';if(f.saved(c))return 'Saved for later';if(f.done&&f.done(c))return 'Closed';if(f.working(c))return 'Working';if(f.live(c)&&f.turn(c))return 'Your turn';return 'Recent';}
function groupChats(rows,mode,f){
  var by={},out=[];
  if(mode==='tag'){
    var untagged=[];
    rows.forEach(function(c){var ts=f.tags(c)||[];if(!ts.length){untagged.push(c);return;}ts.forEach(function(t){(by[t]=by[t]||[]).push(c);});});
    var tier=function(c){var pk=f.parked?f.parked(c):'';return f.working(c)?0:((f.live(c)&&f.turn(c))||pk==='replied'?1:(pk==='waiting'?3:2));};
    var order=function(a,b){return tier(a)-tier(b)||(f.cmp?f.cmp(a,b):f.fresh(b)-f.fresh(a));};
    Object.keys(by).sort(function(a,b){return a.toLowerCase()<b.toLowerCase()?-1:a.toLowerCase()>b.toLowerCase()?1:0;}).forEach(function(t){out.push({name:t,tag:t,rows:by[t].slice().sort(order)});});
    if(untagged.length)out.push({name:'Untagged',tag:'',rows:untagged.slice().sort(order)});
    return out;
  }
  rows.forEach(function(c){var g=statusGroupOf(c,f);(by[g]=by[g]||[]).push(c);});
  STATUS_GROUPS.forEach(function(g){if(by[g])out.push({name:g,tag:'',rows:by[g]});});
  return out;
}
`;
