// Settings > Clean up: the page part of src/cleanup.ts. Spliced after the settings
// view, whose sx* helpers it uses. No backslash, backtick or dollar-brace.

export const CLEANUP_VIEW_JS = String.raw`
// ---- Settings > Clean up ---------------------------------------------------------
var CLN={d:null,err:'',in:false,busy:false,trees:null,treeBusy:false};
function clnLoad(){return sxJ('/api/cleanup').then(function(j){if(j&&j.ok){CLN.d=j;CLN.err='';}else CLN.err=sxErr(j);sxRerender();}).catch(function(){CLN.err='Could not check this Mac';sxRerender();});}
function clnEnter(){if(CLN.in)return;CLN.in=true;clnLoad();}
function clnSize(mb){return mb>=1024?(mb/1024).toFixed(1)+' GB':mb+' MB';}
function clnFor(s){return s<3600?Math.max(1,Math.floor(s/60))+'m':s<86400?Math.floor(s/3600)+'h':Math.floor(s/86400)+'d';}
function clnSum(a){return a.reduce(function(n,x){return n+x.mb;},0);}
function clnDir(d){return d?sxEsc(shortPath(d)):'';}
function clnLine(parts){return parts.filter(function(x){return x;}).join(' · ');}
function sxCleanup(){var d=CLN.d,h=sxKey('cleanup_enabled',{title:'Clean up on a schedule',help:'Ends browsers, dev servers, test runs and node processes whose tmux pane closed at least 10 minutes ago. Your own Chrome, databases, tunnels and open chats are never ended by it.'})+
   sxKey('cleanup_every_min',{title:'Run every',unit:'minutes',min:5,max:1440})+
   sxKey('cleanup_protect',{title:'Never touch',help:'Text to look for in a command, separated by colons. A process that contains one is left alone and not listed.',ph:'my-server.ts:my-daemon',noDef:true});
  if(!d)return h+(CLN.err?sxNote(sxEsc(CLN.err),'err'):'<p class="sxempty">'+loadingMark(14)+'checking this Mac…</p>');
  if(CLN.err)h+=sxNote(sxEsc(CLN.err),'err');
  var L=d.leftovers;
  h+=sxGrp('Left behind');
  h+=sxRow(L.length?L.length+(L.length===1?' leftover, about ':' leftovers, about ')+clnSize(clnSum(L)):'Nothing left behind',(d.lastRunAt?'Last scheduled run '+sxEsc(sxAgo(d.lastRunAt))+'.':'')+(L.length?' The pane that started each of these has closed.':''),sxBtn('cln_check','Check again',{dis:CLN.busy})+sxBtn('cln_run',CLN.busy?'Working…':'Clean up now',{pri:true,dis:CLN.busy||!L.length}));
  h+=L.map(function(u){return sxRow(sxEsc(u.what),clnLine([clnSize(u.mb),'running '+clnFor(u.ageS),clnDir(u.dir)]),'');}).join('');
  h+=sxGrp('Worth a look');
  h+=d.flagged.length?d.flagged.map(function(u){return sxRow(sxEsc(u.what)+' · '+sxEsc(u.why),clnLine([clnSize(u.mb),'running '+clnFor(u.ageS),u.chat?'started by '+sxEsc(u.chat):'not started by a chat Loom can name',clnDir(u.dir)]),sxBtn('cln_stop','Stop',{arg:u.id,danger:true,dis:CLN.busy}));}).join(''):'<p class="sxempty">Nothing is using an unusual amount of memory.</p>';
  h+=sxGrp('Chats idle for 3 days or more');
  h+=d.chats.length?d.chats.map(function(c){return sxRow(sxEsc(c.title),clnLine(['last active '+sxEsc(sxAgo(c.at)),clnSize(c.mb)]),sxBtn('cln_chat','Close chat',{arg:c.id,dis:CLN.busy}));}).join(''):'<p class="sxempty">None.</p>';
  h+=sxGrp('Merged worktrees');
  var T=CLN.trees;
  h+=sxRow('Worktrees you can remove','Merged, with no uncommitted or untracked files, and nothing running in them.',sxBtn('cln_trees',CLN.treeBusy?'Checking…':T?'Check again':'Check',{dis:CLN.treeBusy}));
  if(T)h+=T.length?T.map(function(t,i){return sxRow(sxEsc(t.name),clnLine([sxEsc(t.branch),clnDir(t.path)]),sxBtn('cln_tree','Remove',{arg:i,danger:true,dis:CLN.treeBusy}));}).join(''):'<p class="sxempty">None to remove.</p>';
  h+=sxGrp('Recent cleanups');
  h+=d.log.length?d.log.map(function(r){return sxRow(sxEsc(sxWhen(r.at))+' · about '+clnSize(r.mb),r.items.map(function(i){return clnLine([sxEsc(i.what),clnSize(i.mb),clnDir(i.dir)]);}).join('<br>'),sxPill('off',r.by==='you'?'You':'Schedule'));}).join(''):'<p class="sxempty">None yet.</p>';
  return h;}
function clnDone(j){CLN.busy=false;if(!j||!j.ok)sxBad(sxErr(j));else toast(j.ended?'Ended '+j.ended+', about '+clnSize(j.mb)+' freed':'Nothing was ended');clnLoad();}
function clnPost(u,b){CLN.busy=true;sxRerender(true);sxPost(u,b).then(clnDone).catch(function(){clnDone(null);});}
function clnTreesLoad(){CLN.treeBusy=true;sxRerender(true);return sxPost('/api/trees/prune',{dry_run:true,source:'cleanup'}).then(function(j){CLN.treeBusy=false;if(!j.ok){sxBad(sxErr(j));sxRerender(true);return;}
  CLN.trees=[];j.results.forEach(function(r){r.removed.forEach(function(w){CLN.trees.push({repo:r.repo,name:w.name,branch:w.branch,path:w.path});});});sxRerender(true);}).catch(function(){CLN.treeBusy=false;sxBad('Could not check worktrees');sxRerender(true);});}
function clnAct(a,arg,btn){var d=CLN.d;
  if(a==='cln_check'){btn.disabled=true;btn.textContent='Checking…';clnLoad();return;}
  if(a==='cln_trees'){clnTreesLoad();return;}
  if(a==='cln_tree'){var t=CLN.trees&&CLN.trees[+arg];if(!t)return;
   sxConfirm({title:'Remove this worktree',body:'<code>'+sxEsc(shortPath(t.path))+'</code><br>It is checked again first, and never forced. Ignored files in it are deleted too.',ok:'Remove',danger:true}).then(function(y){if(!y)return;CLN.treeBusy=true;sxRerender(true);
    sxPost('/api/trees/prune',{repo:t.repo,paths:[t.path],source:'cleanup'}).then(function(j){CLN.treeBusy=false;var n=j.ok?j.results.reduce(function(s,r){return s+r.removed.length;},0):0;
     if(!j.ok)sxBad(sxErr(j));else if(!n)sxBad('It was kept: something changed since the check');else{toast('Removed '+t.name);CLN.trees=CLN.trees.filter(function(x){return x!==t;});}sxRerender(true);}).catch(function(){CLN.treeBusy=false;sxBad('Could not remove it');sxRerender(true);});});return;}
  if(!d)return;
  if(a==='cln_run'){var L=d.leftovers.slice();sxConfirm({title:'End '+L.length+(L.length===1?' leftover':' leftovers'),body:L.map(function(u){return clnLine([sxEsc(u.what),clnSize(u.mb),clnDir(u.dir)]);}).join('<br>'),ok:'Clean up',danger:true}).then(function(y){if(y)clnPost('/api/cleanup/run',{ids:L.map(function(u){return u.id;})});});return;}
  if(a==='cln_stop'){var u=d.flagged.filter(function(x){return x.id===arg;})[0];if(!u)return;
   sxConfirm({title:'Stop this '+u.what.toLowerCase(),body:clnLine([clnSize(u.mb),u.chat?'started by '+sxEsc(u.chat):'',clnDir(u.dir)])+'<br>'+(u.chat?'That chat is still open and may be using it.':'Loom cannot tell what started it.'),ok:'Stop',danger:true}).then(function(y){if(y)clnPost('/api/cleanup/stop',{id:u.id});});return;}
  if(a==='cln_chat'){var c=d.chats.filter(function(x){return x.id===arg;})[0];if(!c)return;
   sxConfirm({title:'Close this chat',body:'<b>'+sxEsc(c.title)+'</b><br>You can resume it later. Anything still running inside it stops.',ok:'Close chat'}).then(function(y){if(!y)return;CLN.busy=true;sxRerender(true);
    sxPost('/api/cleanup/close-chat',{id:c.id}).then(function(j){CLN.busy=false;if(!j.ok)sxBad(sxErr(j));else toast('Closed '+c.title);clnLoad();}).catch(function(){CLN.busy=false;sxBad('Could not close it');sxRerender(true);});});}}
`;
