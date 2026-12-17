// The Agents tab and everything else on the desktop page that belongs to a named agent: the sidebar shelf
// (open | collapsed | hidden), the face in chat rows and the chat header, the "Continued from ... Why: ..."
// line with its switch button, the @ picker over the message boxes, the New / Edit agent form, and the
// send path for a message that starts with @name (POST /api/personas/send).
// Plain browser CSS/HTML/JS in strings, spliced verbatim by dashboard.ts like scheduledview.ts and
// watcherview.ts. String.raw so nothing here needs double escaping; it must never contain a dollar-brace,
// a backtick or a backslash, and the page JS uses no regex literals (dashboard.ts splices some page script
// into a non-raw template).
//
// Faces are SVG strings the server draws (avatar_svg); this file never draws one. Every write is a plain
// fetch() through postJ, and clientfetch.ts puts the launch token on it.

export const PERSONAS_VIEW_CSS = String.raw`
  .tab.agtab.on { background:#2a3a3a; color:#bfe8dc; }
  .tab.agtab.on:hover { background:#324646; }
  #agents-section { display:none; padding:0 20px 24px; --ag-card:#161a24; --ag-line:#232634; --ag-ctl:#1b1f2a; --ag-ctl-line:#2b3040; --ag-text:#e6e6e6; --ag-text2:#c4ccdc; --ag-muted:#8b93a7; --ag-on:#26304a; --ag-accent:#6ea2ff; --ag-amber:#e8b04a; --ag-green:#56d364; --ag-red:#ff9a9e; }
  .tab .agsugdot { display:inline-block; width:6px; height:6px; margin-left:6px; border-radius:50%; background:#e8b04a; vertical-align:middle; }
  #agents-section .agsugs { margin-top:14px; display:flex; flex-direction:column; gap:8px; }
  #agents-section .agsugs h3 { margin:0; font-size:11px; font-weight:700; letter-spacing:.08em; text-transform:uppercase; color:var(--ag-muted); }
  #agents-section .agsug { display:flex; flex-wrap:wrap; align-items:center; gap:8px 14px; padding:10px 14px; border:1px solid #4a4020; border-radius:10px; background:#1c1a12; }
  #agents-section .agsug .m { flex:1 1 320px; min-width:0; }
  #agents-section .agsug .t { color:var(--ag-text); font-size:13.5px; }
  #agents-section .agsug .t span { color:var(--ag-muted); }
  #agents-section .agsug .w { color:var(--ag-text2); font-size:13px; margin-top:2px; }
  #agents-section .agsug .d { color:var(--ag-muted); font-size:12px; margin-top:2px; }
  #agents-section .agsug .bs { display:flex; gap:6px; flex:none; }
  .ag-face { display:inline-block; flex:none; width:36px; height:36px; border-radius:50%; overflow:hidden; line-height:0; background:#1b1f2a; }
  .ag-face svg { display:block; width:100%; height:100%; }
  .ag-face.rs { width:20px; height:20px; margin-top:-1px; }
  .ag-face.sm { width:24px; height:24px; }
  .ag-face.md { width:32px; height:32px; }
  .ag-face.lg { width:28px; height:28px; }
  .ag-face.xl { width:64px; height:64px; }
  .ag-fdot { position:relative; display:inline-block; flex:none; line-height:0; }
  .ag-fdot i { position:absolute; right:-2px; bottom:-2px; width:9px; height:9px; border-radius:50%; border:2px solid #141826; background:var(--pending); }
  #agents-section .agtop { display:flex; gap:12px; align-items:center; margin-top:14px; }
  #agents-section .agtop h2 { margin:0; font-size:18px; font-weight:700; color:var(--ag-text); flex:1; }
  #agents-section .agwrap { display:grid; grid-template-columns:300px minmax(0,1fr); gap:20px; margin-top:12px; align-items:start; }
  @media (max-width:900px) { #agents-section .agwrap { grid-template-columns:minmax(0,1fr); } }
  #agents-section .aglist { display:flex; flex-direction:column; gap:8px; }
  #agents-section .agli { display:flex; align-items:center; gap:12px; width:100%; text-align:left; padding:10px; border:1px solid var(--ag-line); border-radius:10px; background:var(--ag-card); color:var(--ag-text); font:inherit; cursor:pointer; }
  #agents-section .agli:hover { border-color:#34406a; }
  #agents-section .agli.sel { background:#1a2033; border-color:#34406a; }
  #agents-section .agli .m { flex:1; min-width:0; }
  #agents-section .agli b { display:block; font-weight:600; font-size:14px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  #agents-section .agli b span { font-weight:400; color:var(--ag-muted); }
  #agents-section .agli .s { display:block; font-size:12px; color:var(--ag-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  #agents-section .aghint { font-size:12px; color:var(--ag-muted); padding:6px 2px; }
  #agents-section .aghead { display:flex; flex-wrap:wrap; align-items:center; gap:14px; }
  #agents-section .aghead .m { flex:1 1 240px; min-width:0; }
  #agents-section .aghead h1 { margin:0; font-size:24px; font-weight:700; color:var(--ag-text); }
  #agents-section .aghead h1 span { font-size:15px; font-weight:400; color:var(--ag-muted); }
  #agents-section .aghead .ar { color:var(--ag-text2); font-size:13.5px; }
  #agents-section .agcols { display:grid; grid-template-columns:repeat(auto-fit,minmax(320px,1fr)); gap:18px; margin-top:18px; }
  #agents-section .agcol { display:flex; flex-direction:column; gap:16px; min-width:0; }
  #agents-section .agcard { border:1px solid var(--ag-line); border-radius:10px; background:var(--ag-card); padding:14px 16px; }
  #agents-section .agch { display:flex; align-items:center; gap:8px; }
  #agents-section .agch h3 { margin:0; flex:1; font-size:11px; font-weight:700; letter-spacing:.08em; text-transform:uppercase; color:var(--ag-muted); }
  #agents-section .agbrief { margin:8px 0 0; color:var(--ag-text2); white-space:pre-wrap; font-size:13.5px; }
  #agents-section .agrow { display:flex; align-items:flex-start; gap:10px; padding:8px 0; border-bottom:1px solid var(--ag-line); }
  #agents-section .agrow:last-of-type { border-bottom:0; }
  #agents-section .agrow .m { flex:1; min-width:0; }
  #agents-section .agrow .t { color:var(--ag-text); font-size:13.5px; overflow-wrap:anywhere; }
  #agents-section .agrow .d { font-size:12px; color:var(--ag-muted); }
  #agents-section .agrow .bs { display:flex; gap:6px; flex:none; }
  #agents-section .aglog { padding:6px 0; font-size:13px; color:var(--ag-text2); }
  #agents-section .aglog b { font-weight:600; margin-right:4px; }
  #agents-section .agempty { font-size:12.5px; color:var(--ag-muted); padding:8px 0 2px; }
  #agents-section .agconf { display:flex; flex-wrap:wrap; gap:10px; align-items:center; margin-top:12px; padding:10px 12px; border:1px solid #6b2a2e; border-radius:8px; background:#2a1518; color:#f0bcbf; font-size:13px; }
  #agents-section .agconf span { flex:1 1 280px; }
  #agents-section textarea, .ag-modal textarea { box-sizing:border-box; width:100%; background:var(--ag-ctl,#1b1f2a); color:#e6e6e6; border:1px solid #2b3040; border-radius:8px; padding:8px 10px; font:13px/1.5 -apple-system,Segoe UI,Roboto,sans-serif; resize:vertical; min-height:60px; }
  .agbtn { font:inherit; font-size:12.5px; padding:5px 12px; border:1px solid #2b3040; border-radius:7px; background:#1b1f2a; color:#c4ccdc; cursor:pointer; white-space:nowrap; }
  .agbtn:hover:not(:disabled) { border-color:#4d5b80; color:#fff; background:#1b1f2a; }
  .agbtn:disabled { opacity:.5; cursor:default; }
  .agbtn.pri { background:#1f6f3f; border-color:#1f6f3f; color:#fff; font-weight:600; }
  .agbtn.pri:hover:not(:disabled) { background:#25804a; border-color:#25804a; }
  .agbtn.danger { border-color:#6b2a2e; background:#2a1518; color:#ff9a9e; }
  .agbtn.sm { padding:2px 9px; font-size:12px; }
  #agentpin:empty { display:none; }
  .ag-shelf { margin:8px 8px 6px; border:1px solid #34406a; border-radius:10px; background:#141826; padding:8px 10px; display:flex; flex-direction:column; gap:4px; }
  .ag-shelf .ag-sh { display:flex; align-items:center; gap:8px; }
  .ag-shelf .ag-sh b { flex:1; font-size:11px; font-weight:700; letter-spacing:.08em; color:#8b93a7; }
  .ag-shelf .agbtn { padding:2px 8px; font-size:12px; line-height:1.4; }
  .ag-shelf .ag-ar { display:flex; align-items:center; gap:10px; width:100%; text-align:left; padding:4px; border-radius:8px; background:transparent; border:0; color:#e6e6e6; font:inherit; cursor:pointer; }
  .ag-shelf .ag-ar:hover { background:#1a2033; }
  .ag-shelf .ag-ar .m { flex:1; min-width:0; }
  .ag-shelf .ag-ar b { display:block; font-size:13px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .ag-shelf .ag-ar .s { display:block; font-size:12px; color:#8b93a7; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .ag-shelf .ag-ar .st { flex:none; font-size:12px; }
  .ag-shelf.col { flex-direction:row; align-items:center; flex-wrap:nowrap; gap:5px; padding:6px 10px; }
  .ag-shelf.col .ag-sl, .ag-shelf.col .agbtn { flex:none; }
  .ag-shelf .ag-sllink { background:transparent; border:0; padding:0 3px 0 0; font-size:11px; font-weight:700; letter-spacing:.08em; color:#8b93a7; cursor:pointer; }
  .ag-shelf .ag-sllink:hover { color:#c4ccdc; }
  .ag-strip { flex:1; min-width:0; display:flex; gap:6px; overflow-x:auto; overscroll-behavior-x:contain; scrollbar-width:none; padding:2px 0; }
  .ag-strip::-webkit-scrollbar { display:none; }
  .ag-strip .ag-fb { flex:none; }
  .ag-shelf.col .ag-fb { background:transparent; border:0; padding:0; border-radius:50%; cursor:pointer; line-height:0; }
  .ag-shelf.col .ag-sp, .ag-shelf.hid .ag-sp { flex:1; }
  .ag-shelf.hid { flex-direction:row; align-items:center; gap:8px; padding:2px 10px; margin:4px 8px 2px; border-color:transparent; background:transparent; }
  .ag-shelf.hid .ag-n { font-size:12px; color:#6c7489; }
  .ag-chip { display:inline-flex; align-items:center; gap:6px; flex-shrink:0; font-size:11px; padding:2px 8px; border-radius:6px; background:#26304a; color:#9cc0ff; border:0; cursor:pointer; }
  .ag-chip:hover { background:#2e3b5c; }
  .ag-dec { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-top:6px; padding:6px 10px; border:1px solid #34406a; border-radius:8px; background:#141826; font-size:12.5px; color:#c4ccdc; }
  .ag-dec .tx { flex:1 1 260px; min-width:0; }
  .ag-dec a { color:#6ea2ff; cursor:pointer; text-decoration:none; }
  .ag-dec a:hover { color:#9cc0ff; text-decoration:underline; }
  .ag-pick { position:fixed; z-index:90; width:min(420px,92vw); box-sizing:border-box; background:#161a24; border:1px solid #34406a; border-radius:10px; padding:6px; box-shadow:0 12px 36px rgba(0,0,0,.55); max-height:300px; overflow-y:auto; }
  .ag-pick[hidden] { display:none; }
  .ag-pick .agp { display:flex; align-items:center; gap:10px; padding:6px 8px; border-radius:6px; cursor:pointer; color:#e6e6e6; }
  .ag-pick .agp.sel { background:#1a2033; }
  .ag-pick .agp b { font-weight:600; }
  .ag-pick .agp span.a { color:#8b93a7; font-size:13px; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .ag-pick .agp i { font-style:normal; width:24px; height:24px; border-radius:50%; background:#23262f; color:#8b93a7; display:inline-flex; align-items:center; justify-content:center; font-size:12px; flex:none; }
  .ag-pick .agh { padding:6px 8px 2px; font-size:12px; color:#8b93a7; border-top:1px solid #232634; margin-top:4px; }
  .ag-modal { width:min(640px,94vw); background:#11141d; border:1px solid #2b3040; border-radius:12px; padding:22px 26px; display:flex; flex-direction:column; gap:14px; box-shadow:0 24px 60px rgba(0,0,0,.5); }
  .ag-modal h2 { margin:0; font-size:20px; color:#e6e6e6; }
  .ag-modal .agf { display:flex; flex-direction:column; gap:5px; flex:1; min-width:0; }
  .ag-modal .agf label { font-size:12px; color:#c4ccdc; }
  .ag-modal .agf input { height:34px; box-sizing:border-box; padding:0 12px; border:1px solid #2b3040; border-radius:8px; background:#1b1f2a; color:#e6e6e6; font:inherit; }
  .ag-modal .agf input:disabled { opacity:.6; }
  .ag-modal .agf .h { font-size:11.5px; color:#8b93a7; }
  .ag-modal .agr { display:flex; gap:14px; flex-wrap:wrap; }
  .ag-modal .agface { display:flex; align-items:center; gap:14px; padding:12px 14px; border:1px solid #232634; border-radius:10px; background:#161a24; }
  .ag-modal .agface .m { flex:1; min-width:0; }
  .ag-modal .agface .m b { display:block; font-weight:600; color:#e6e6e6; }
  .ag-modal .agface .m span { font-size:12.5px; color:#8b93a7; }
  .ag-modal .agnote { font-size:12.5px; color:#c4ccdc; padding:8px 12px; border:1px solid #4a4020; border-radius:8px; background:#1c1a12; }
  .ag-modal .agerr { color:#ff9a9e; font-size:12.5px; min-height:16px; }
  .ag-modal .agbts { display:flex; justify-content:flex-end; gap:10px; }
`;

export const PERSONAS_VIEW_HTML = `
<section id="agents-section" aria-label="Agents">
  <div class="agtop"><h2>Agents</h2><span id="ag-shelfctl"></span><button type="button" class="agbtn" id="ag-look" data-ag="suglook" title="Loom reads your recent chats and your agents, and says if a new agent or a split would help">Look for suggestions</button><button type="button" class="agbtn pri" data-ag="new">+ New agent</button></div>
  <div id="ag-body"><div class="aghint">Loading.</div></div>
</section>
<div id="ag-form" class="loverlay" hidden></div>
<div id="ag-pick" class="ag-pick" role="listbox" aria-label="Agents and running chats" hidden></div>
`;

/** Pure helpers, exported for tests and embedded in the page. */
export const PERSONAS_PURE_JS = String.raw`
var AG_CAP=150;
function agStateLabel(s){return s==='working'?'Working':s==='your_turn'?'Your turn':'Asleep';}
function agStateColor(s){return s==='working'?'#e8b04a':s==='your_turn'?'#6ea2ff':'#8b93a7';}
function agIsLower(ch){return ch>='a'&&ch<='z';}
function agIsDigit(ch){return ch>='0'&&ch<='9';}
function agIsSpace(ch){var n=ch?ch.charCodeAt(0):-1;return n===32||n===10||n===9||n===13;}
// A handle from a display name: lower-case letters and digits, starting with a letter, at most 20.
function agHandleFrom(name){var s=String(name||'').toLowerCase(),o='';for(var i=0;i<s.length;i++){var ch=s.charAt(i);if(agIsLower(ch)||(o&&agIsDigit(ch)))o+=ch;}return o.slice(0,20);}
// Same rule as the server: one word, a letter first, 2 to 20 of a-z and 0-9, and not new or continue.
function agHandleOk(h){h=String(h||'');if(h.length<2||h.length>20||h==='new'||h==='continue'||!agIsLower(h.charAt(0)))return false;for(var i=1;i<h.length;i++){var ch=h.charAt(i);if(!agIsLower(ch)&&!agIsDigit(ch))return false;}return true;}
// "@name rest": name is lower-case letters, digits and hyphens. Null when the text does not start that way.
function agParseAt(text){var s=String(text||'');if(s.charAt(0)!=='@')return null;var i=1;
  while(i<s.length){var ch=s.charAt(i).toLowerCase();if(agIsLower(ch)||agIsDigit(ch)||ch==='-')i++;else break;}
  if(i===1)return null;if(i<s.length&&!agIsSpace(s.charAt(i)))return null;
  return {name:s.slice(1,i).toLowerCase(),rest:s.slice(i).trim()};}
// 'agent' for an agent handle (no hyphen), 'pane' for a running pane name, else ''.
function agKindOf(name,personas,panes){if(name.indexOf('-')<0){for(var i=0;i<(personas||[]).length;i++)if(personas[i].handle===name)return 'agent';return '';}
  for(var j=0;j<(panes||[]).length;j++)if(panes[j].name===name)return 'pane';return '';}
// What to type after the @ and where: the query the picker filters by, or null when the picker is not open
// (the text does not start with @, or the caret is past the first word).
function agPickQuery(value,caret){var v=String(value||'');if(v.charAt(0)!=='@')return null;var e=1;while(e<v.length&&!agIsSpace(v.charAt(e)))e++;
  if(caret<1||caret>e)return null;return v.slice(1,caret).toLowerCase();}
function agPickApply(value,name){var v=String(value||''),e=1;while(e<v.length&&!agIsSpace(v.charAt(e)))e++;
  while(e<v.length&&agIsSpace(v.charAt(e)))e++;return {value:'@'+name+' '+v.slice(e),caret:name.length+2};}
// The picker's rows: agents whose handle, name or area starts with q (handle matches first), then running
// chats whose pane name starts with q. panes is [{name,title}].
function agPickerItems(q,personas,panes){q=String(q||'').toLowerCase();var a=[],b=[];
  (personas||[]).forEach(function(p){var h=p.handle.toLowerCase(),n=String(p.name||'').toLowerCase(),r=String(p.area||'').toLowerCase();
    var s=!q||h.indexOf(q)===0?0:n.indexOf(q)===0?1:r.indexOf(q)>=0?2:-1;if(s>=0)a.push({s:s,it:{kind:'agent',handle:p.handle,name:p.name,area:p.area||'',svg:p.avatar_svg||''}});});
  a.sort(function(x,y){return x.s-y.s;});
  (panes||[]).forEach(function(p){if(!q||String(p.name).toLowerCase().indexOf(q)===0)b.push({kind:'pane',handle:p.name,name:p.name,area:p.title||'',svg:''});});
  return a.map(function(x){return x.it;}).concat(b.slice(0,6));}
// Chats of one agent that are running, newest first. pcs is DATA.persona_chats, live is DATA.live.
function agRunning(personaId,pcs,live,chats){var out=[];(chats||[]).forEach(function(c){var k=c.agent+':'+c.session_id,i=(pcs||{})[k];if(i&&i.persona_id===personaId&&(live||{})[k])out.push(c);});
  out.sort(function(a,b){return (b.last_active_at||0)-(a.last_active_at||0);});return out;}
// True when the agent has some other chat than this one (so "continue the previous chat" means something).
function agHasOther(personaId,key,pcs){for(var k in (pcs||{})){if(k!==key&&pcs[k].persona_id===personaId)return true;}return false;}
// The line under a chat header. info is DATA.persona_chats[key]; titleOf(sid) names another chat.
// Returns null (nothing to say) or {pre, link:{sid,title}|null, post, btn}.
function agDecisionLine(info,titleOf,hasOther){if(!info)return null;var d=info.decision,why=d&&d.reason?' Why: '+d.reason:'',from=info.from_session_id||'';
  var link=from?{sid:from,title:titleOf(from)||'an earlier chat'}:null;
  if(info.origin==='handoff'||(d&&d.decision==='handoff'))return {pre:'Started new with a handoff from ',link:link||{sid:'',title:'an earlier chat'},post:'.'+why,btn:''};
  if(!d)return null;
  if(d.decision==='resume'||d.decision==='relay')return {pre:link?'Continued from ':d.decision==='relay'?'Sent into this running chat.':'Continued this chat.',link:link,post:link?'.'+why:why,btn:'Start new instead'};
  return {pre:'New chat.'+why,link:null,post:'',btn:hasOther?'Continue the previous chat instead':''};}
function agDecisionWhat(kind){return kind==='resume'?{t:'Resumed',c:'#6ea2ff'}:kind==='relay'?{t:'Sent to a running chat',c:'#6ea2ff'}:kind==='handoff'?{t:'New chat, with handoff',c:'#e8b04a'}:{t:'New chat',c:'#56d364'};}
function agPlural(n,one,many){return n+' '+(n===1?one:many);}
// The toast after "Look for suggestions": j is the run route's answer.
function agSugToast(j){if(!j||!j.ok)return 'Could not look for suggestions';if(j.added>0)return agPlural(j.added,'new suggestion','new suggestions');
  if(j.skipped==='open')return 'Three suggestions are already waiting. Use or dismiss one first.';return 'Nothing to suggest right now';}
function agSugBased(s){return 'Based on '+agPlural(((s.payload||{}).chats||[]).length,'chat','chats');}
function agSugMoves(s){var n=((s.payload||{}).move||[]).length;return n?'Moves '+agPlural(n,'memory line','memory lines'):'';}
// What the New agent form starts with for a suggestion. note is the line above the buttons for a split.
function agSugPrefill(s){var p=s.payload||{},split=s.kind==='split',b=split?(p.new||{}):p;
  var note=split?s.agent_name+' keeps: '+((p.keep||{}).area||'its area')+'. '+(agSugMoves(s)||'No memory lines move')+' to the new agent. Its chats stay with '+s.agent_name+'.':'';
  return {name:b.name||'',handle:b.handle||'',area:b.area||'',brief:b.brief||'',note:note,split:split};}
function agMemFrom(m,titleOf,relFn){var when=m.created_at?' · '+relFn(m.created_at):'';
  if(m.source==='user')return 'From you'+when;if(m.source==='review')return 'From the nightly review'+when;
  var t=m.source_session_id?titleOf(m.source_session_id):'';return (t?'From '+t:'From a chat')+when;}
`;

// The page script proper. Kept apart from PERSONAS_PURE_JS so the pure part can be evaluated alone in tests.
const PERSONAS_PAGE_JS = String.raw`
var AG={list:[],sugs:[],looking:false,loaded:false,at:0,busy:false,err:'',sel:'',confirmDel:false,memAdd:false,memEdit:0,form:null,pick:{open:false,ta:null,items:[],sel:0}};
function agFace(svg,cls){return '<span class="ag-face '+(cls||'')+'" aria-hidden="true">'+(svg||'')+'</span>';}
function agPersonaById(id){return (DATA.personas||[]).find(function(p){return p.id===id;})||null;}
function agInfo(c){return (DATA.persona_chats||{})[c.agent+':'+c.session_id]||null;}
function agPanes(){var out=[];(DATA.chats||[]).forEach(function(c){var L=DATA.live[chatKey(c)];if(L&&L.name)out.push({name:L.name,title:disp(c)});});return out;}
function agTitleOf(sid){var c=(DATA.chats||[]).find(function(x){return x.session_id===sid;});return c?disp(c):'';}
// ---- face and chip in chat rows and the chat header (ordinary chats get empty strings) ----
function agRowFace(c){var i=agInfo(c);if(!i)return '';var p=agPersonaById(i.persona_id);return p?'<span class="ag-fdot" title="'+esc(p.name+' · '+p.area)+'">'+agFace(p.avatar_svg,'rs')+'</span>':'';}
function agHeadFace(c){var i=agInfo(c);if(!i)return '';var p=agPersonaById(i.persona_id);return p?agFace(p.avatar_svg,'lg'):'';}
function agChip(c){var i=agInfo(c);if(!i)return '';var p=agPersonaById(i.persona_id);if(!p)return '';
  return '<button type="button" class="ag-chip" data-ag="chip" data-id="'+esc(p.id)+'" title="Open '+esc(p.name)+' on the Agents tab">'+esc(p.name)+(p.area?' · '+esc(p.area):'')+'</button>';}
function agDecisionHtml(c){var i=agInfo(c);if(!i)return '';var ln=agDecisionLine(i,agTitleOf,agHasOther(i.persona_id,c.agent+':'+c.session_id,DATA.persona_chats));if(!ln)return '';
  return '<div class="ag-dec"><span class="tx">'+esc(ln.pre)+(ln.link?'<a data-ag="prev" data-sid="'+esc(ln.link.sid)+'">'+esc(ln.link.title)+'</a>':'')+esc(ln.post)+'</span>'+
    (ln.btn?'<button type="button" class="agbtn sm" data-ag="switch" data-sid="'+esc(c.session_id)+'">'+esc(ln.btn)+'</button>':'')+'</div>';}
function agSig(c){var i=agInfo(c);if(!i)return '';var p=agPersonaById(i.persona_id);return JSON.stringify([i,p&&p.name,p&&p.area]);}
// ---- open an agent: its newest running chat, else the Agents tab with it selected ----
function agOpenTab(id){AG.sel=id;AG.confirmDel=false;AG.memAdd=false;AG.memEdit=0;tab='agents';stateFilter='all';onlyGroup=null;syncControls();liveToggle();chips();render();}
function agOpenAgent(id){var run=agRunning(id,DATA.persona_chats,DATA.live,DATA.chats);if(run.length){openInBoard(run[0].session_id,run[0].agent);return;}agOpenTab(id);}
// A chat that was just started is not on the board until its transcript is indexed, which takes a few
// seconds: keep looking for up to half a minute before opening it, and say so plainly if it never shows.
function agFollow(j){var d=j&&j.decision;if(!d||!d.session_id)return;var sid=d.session_id,n=0;
  (function look(){if(chatAny('claude',sid)){window.loomOpenChat('claude',sid,true);return;}
    if(++n>20){toast('The chat started. It will appear on the board in a moment.');return;}
    if(typeof refresh==='function')refresh();setTimeout(look,1500);})();}
// ---- the sidebar shelf ----
function agShelfDot(s){return s==='asleep'?'':'<i style="background:'+agStateColor(s)+'"></i>';}
function agShelfHtml(){var ps=DATA.personas||[],sh=DATA.agents_shelf||'open';if(!ps.length)return '';
  if(sh==='hidden')return '<div class="ag-shelf hid"><b class="ag-sl" style="font-size:11px;letter-spacing:.08em;color:#8b93a7">AGENTS</b><span class="ag-n">'+ps.length+' hidden</span><span class="ag-sp"></span><button type="button" class="agbtn" data-ag="shelf" data-state="open" title="Show your agents here again">Show</button></div>';
  // One quick row: the AGENTS label opens the Agents tab, the faces scroll sideways (a face opens that agent), Hide tucks it away.
  return '<div class="ag-shelf col"><button type="button" class="ag-sl ag-sllink" data-ag="shelftab" title="Open the Agents tab">AGENTS</button><div class="ag-strip">'+ps.map(function(p){return '<button type="button" class="ag-fb" data-ag="shelfagent" data-id="'+esc(p.id)+'" title="'+esc(p.name+' · '+agStateLabel(p.state))+'" aria-label="'+esc(p.name+', '+agStateLabel(p.state))+'"><span class="ag-fdot">'+agFace(p.avatar_svg,'md')+agShelfDot(p.state)+'</span></button>';}).join('')+'</div><button type="button" class="agbtn" data-ag="shelf" data-state="hidden" title="Hide this row. Show in sidebar on the Agents tab brings it back.">Hide</button></div>';}
function renderAgentShelf(){var el=$('#agentpin');if(!el)return;var h=agShelfHtml();if(el.dataset.h!==h){el.dataset.h=h;el.innerHTML=h;}}
function agSetShelf(state){var was=DATA.agents_shelf;DATA.agents_shelf=state;renderAgentShelf();if(tab==='agents')renderAgents();
  postJ('/api/personas/shelf',{state:state}).then(function(j){if(!j.ok)throw new Error(j.detail||'failed');}).catch(function(){DATA.agents_shelf=was;renderAgentShelf();if(tab==='agents')renderAgents();toast('Could not change the shelf','#8a2b2e');});}
// ---- the Agents tab ----
function agLoad(force){if(AG.busy)return;if(!force&&Date.now()-AG.at<5000)return;AG.busy=true;
  fetch('/api/personas').then(function(r){return r.json();}).then(function(j){AG.busy=false;AG.at=Date.now();if(!j||!j.ok){AG.err='could not load';}else{AG.err='';AG.list=j.personas||[];AG.sugs=j.suggestions||[];AG.loaded=true;if(!AG.list.some(function(p){return p.id===AG.sel;}))AG.sel=AG.list[0]?AG.list[0].id:'';}if(tab==='agents')renderAgents();})
  .catch(function(){AG.busy=false;AG.err='Loom server not reachable';if(tab==='agents')renderAgents();});}
function agAfter(){agLoad(true);if(typeof refresh==='function')refresh();}
function agBusyEdit(){return !!(AG.form||AG.memAdd||AG.memEdit||AG.confirmDel);}
function agListHtml(){return AG.list.map(function(p){var n=(p.chats||[]).length,m=(p.memory||[]).length;
  return '<button type="button" class="agli'+(p.id===AG.sel?' sel':'')+'" data-ag="pick" data-id="'+esc(p.id)+'"><span class="ag-fdot">'+agFace(p.avatar_svg,'md')+agShelfDot(p.state)+'</span><span class="m"><b>'+esc(p.name)+' <span>@'+esc(p.handle)+'</span></b><span class="s">'+esc(p.area)+'</span><span class="s">'+n+' chat'+(n===1?'':'s')+' · '+m+' memory line'+(m===1?'':'s')+' · '+agStateLabel(p.state)+'</span></span></button>';}).join('');}
// ---- suggestions: Loom noticed something and asks; nothing changes until you press the button ----
function agSugById(id){return AG.sugs.find(function(x){return x.id===id;})||null;}
function agSugDrop(id){AG.sugs=AG.sugs.filter(function(x){return x.id!==id;});DATA.agent_suggestions=(DATA.agent_suggestions||[]).filter(function(x){return x.id!==id;});renderTabs();}
function agSugCard(s){var p=s.payload||{},who,more;
  if(s.kind==='split'){var n=p.new||{},mv=agSugMoves(s);
    who='Split <b>'+esc(s.agent_name)+'</b>: keep '+esc((p.keep||{}).area||'its area')+', new <b>'+esc(n.name)+'</b> <span>@'+esc(n.handle)+' for '+esc(n.area)+'</span>';more=mv;}
  else{who='New agent: <b>'+esc(p.name)+'</b> <span>@'+esc(p.handle)+' · '+esc(p.area)+'</span>';more=agSugBased(s);}
  return '<div class="agsug"><div class="m"><div class="t">'+who+'</div>'+(s.why?'<div class="w">'+esc(s.why)+'</div>':'')+(more?'<div class="d">'+esc(more)+'</div>':'')+'</div>'+
    '<div class="bs"><button type="button" class="agbtn pri" data-ag="sugyes" data-id="'+s.id+'">'+(s.kind==='split'?'Split':'Create')+'</button><button type="button" class="agbtn" data-ag="sugno" data-id="'+s.id+'">Dismiss</button></div></div>';}
function agSugHtml(){if(!AG.sugs.length)return '';return '<div class="agsugs"><h3>Suggestions</h3>'+AG.sugs.map(agSugCard).join('')+'</div>';}
function agChatRow(p,c){var run=c.state!=='not_running',ch=chatAny(c.agent,c.session_id);
  var meta=(run?(c.state==='working'?'Running now, working':'Running now, your turn'):'Not running')+(c.last_active_at?' · '+rel(c.last_active_at):'')+(c.origin==='handoff'?' · started with a handoff':c.origin==='adopted'?' · from before this agent':'');
  return '<div class="agrow"><div class="m"><div class="t">'+esc(c.title||'Untitled')+'</div><div class="d">'+esc(meta)+'</div></div><div class="bs"><button type="button" class="agbtn sm" data-ag="chat" data-sid="'+esc(c.session_id)+'" data-agent="'+esc(c.agent)+'" data-run="'+(run?'1':'')+'"'+(ch||run?'':' disabled title="This chat is not on the board"')+'>'+(run?'Open':'Resume')+'</button></div></div>';}
function agMemRow(p,m){if(AG.memEdit===m.id)return '<div class="agrow"><div class="m"><textarea id="ag-memtext" aria-label="Memory line" maxlength="500">'+esc(m.text)+'</textarea></div><div class="bs"><button type="button" class="agbtn sm pri" data-ag="memeditsave" data-mid="'+m.id+'">Save</button><button type="button" class="agbtn sm" data-ag="memcancel">Cancel</button></div></div>';
  return '<div class="agrow"><div class="m"><div class="t">'+esc(m.text)+'</div><div class="d">'+esc(agMemFrom(m,agTitleOf,rel))+'</div></div><div class="bs"><button type="button" class="agbtn sm" data-ag="memedit" data-mid="'+m.id+'" aria-label="Edit this line">Edit</button><button type="button" class="agbtn sm" data-ag="memforget" data-mid="'+m.id+'" aria-label="Forget this line">Forget</button></div></div>';}
function agDetailHtml(p){var mem=p.memory||[],chats=p.chats||[],dec=p.decisions||[];
  var conf=AG.confirmDel?'<div class="agconf" role="alertdialog" aria-label="Delete '+esc(p.name)+'"><span>Delete '+esc(p.name)+'? Its brief, memory and decision log are removed. Its chats stay as ordinary chats.</span><button type="button" class="agbtn danger" data-ag="delyes">Delete '+esc(p.name)+'</button><button type="button" class="agbtn" data-ag="delno">Keep</button></div>':'';
  return '<div class="aghead">'+agFace(p.avatar_svg,'xl')+'<div class="m"><h1>'+esc(p.name)+' <span>@'+esc(p.handle)+'</span></h1><div class="ar">'+esc(p.area)+(p.project_dir?' · '+esc(p.project_dir):'')+'</div></div>'+
    '<button type="button" class="agbtn pri" data-ag="msg" data-id="'+esc(p.id)+'">Message '+esc(p.name)+'</button><button type="button" class="agbtn" data-ag="redraw" data-id="'+esc(p.id)+'">Redraw face</button><button type="button" class="agbtn danger" data-ag="del">Delete agent</button></div>'+conf+
    '<div class="agcols"><div class="agcol">'+
      '<div class="agcard"><div class="agch"><h3>Brief</h3><button type="button" class="agbtn sm" data-ag="edit" data-id="'+esc(p.id)+'">Edit</button></div>'+(p.brief?'<p class="agbrief">'+esc(p.brief)+'</p>':'<div class="agempty">No brief yet. Edit it to tell '+esc(p.name)+' how to work.</div>')+'</div>'+
      '<div class="agcard"><div class="agch"><h3>Chats</h3></div>'+(chats.length?chats.map(function(c){return agChatRow(p,c);}).join(''):'<div class="agempty">No chats yet. Message '+esc(p.name)+' to start one.</div>')+'</div>'+
    '</div><div class="agcol">'+
      '<div class="agcard"><div class="agch"><h3>Memory · '+mem.length+' of '+AG_CAP+' lines</h3><span class="bs"><button type="button" class="agbtn sm" data-ag="memtidy" title="Merge repeats and drop stale lines. Lines you wrote stay as they are.">Tidy memory</button><button type="button" class="agbtn sm" data-ag="memadd">Add a line</button></span></div>'+
        (AG.memAdd?'<div class="agrow"><div class="m"><textarea id="ag-memnew" aria-label="New memory line" maxlength="500" placeholder="One lesson, in a sentence."></textarea></div><div class="bs"><button type="button" class="agbtn sm pri" data-ag="memsave">Add</button><button type="button" class="agbtn sm" data-ag="memcancel">Cancel</button></div></div>':'')+
        (mem.length?mem.map(function(m){return agMemRow(p,m);}).join(''):(AG.memAdd?'':'<div class="agempty">Nothing learned yet.</div>'))+
        '<div class="agempty">'+esc(p.name)+' adds up to three lessons when a chat ends. A nightly review merges repeats and drops stale lines.</div></div>'+
      '<div class="agcard"><div class="agch"><h3>Resume or new: last decisions</h3></div>'+(dec.length?dec.map(function(d){var w=agDecisionWhat(d.decision);return '<div class="aglog"><b style="color:'+w.c+'">'+esc(w.t)+'</b>'+esc(d.reason||'')+'</div>';}).join(''):'<div class="agempty">No messages yet.</div>')+'</div>'+
    '</div></div>';}
function agShelfCtl(){var el=$('#ag-shelfctl');if(!el)return;var h=DATA.agents_shelf==='hidden'&&(DATA.personas||[]).length?'<button type="button" class="agbtn" data-ag="shelf" data-state="open" title="Bring the agent shelf back to the sidebar">Show in sidebar</button>':'';if(el.dataset.h!==h){el.dataset.h=h;el.innerHTML=h;}}
function renderAgents(){agLoad(false);var b=$('#ag-body');if(!b)return;agShelfCtl();
  if(!AG.loaded){b.innerHTML='<div class="aghint">'+(AG.err?esc(AG.err):loadingMark(14)+'Loading.')+'</div>';b.dataset.html='';return;}
  var html;
  if(!AG.list.length)html=agSugHtml()+'<div class="agcard" style="margin-top:14px"><div class="agempty">No agents yet. An agent is a named, long-lived helper that owns an area of work: a brief, a memory of lessons, a face, and its own list of chats. Write @name in any message box to reach it.</div></div>';
  else{var p=AG.list.find(function(x){return x.id===AG.sel;})||AG.list[0];
    html=agSugHtml()+'<div class="agwrap"><div class="aglist"><div class="aghint" style="padding-top:0">An agent that is not running costs nothing. It is only its brief, its memory and its list of chats.</div>'+agListHtml()+'</div><div class="agdetail">'+agDetailHtml(p)+'</div></div>';}
  if(b.dataset.html!==html){b.dataset.html=html;b.innerHTML=html;}}
// ---- writes ----
function agPost(url,body,okMsg){return postJ(url,body).then(function(j){if(!j.ok){toast(j.detail||j.error||'failed','#8a2b2e');return j;}if(okMsg)toast(okMsg);agAfter();return j;}).catch(function(){toast('Loom server not reachable','#8a2b2e');return {ok:false};});}
function agSelected(){return AG.list.find(function(x){return x.id===AG.sel;})||null;}
// ---- New / Edit form ----
function agFormBtn(f){return f.id?'Save':f.split?'Split':'Create agent';}
function agFormOpen(p,sug){var pre=sug?agSugPrefill(sug):null,par=sug&&sug.kind==='split'?AG.list.find(function(x){return x.id===(sug.payload||{}).agent_id;}):null;
  AG.form={id:p?p.id:'',busy:false,touched:!!p||!!sug,svg:p?p.avatar_svg:'',sug:sug?sug.id:0,split:!!(pre&&pre.split)};var el=$('#ag-form');
  var v=p?{name:p.name,handle:'@'+p.handle,area:p.area,brief:p.brief,dir:p.project_dir}:pre?{name:pre.name,handle:'@'+pre.handle,area:pre.area,brief:pre.brief,dir:par?par.project_dir:''}:{name:'',handle:'',area:'',brief:'',dir:''};
  var dirs=composerProjects().map(function(d){return '<option value="'+esc(d)+'"></option>';}).join('');
  el.innerHTML='<div class="ag-modal" role="dialog" aria-modal="true" aria-label="'+(p?'Edit agent':'New agent')+'"><h2>'+(p?'Edit '+esc(p.name):pre&&pre.split?'Split '+esc(sug.agent_name):'New agent')+'</h2>'+(pre&&pre.note?'<div class="agnote">'+esc(pre.note)+'</div>':'')+
    '<div class="agr"><div class="agf"><label for="ag-f-name">Name</label><input id="ag-f-name" maxlength="40" value="'+esc(v.name)+'" placeholder="Kit"/></div><div class="agf"><label for="ag-f-handle">Handle</label><input id="ag-f-handle" maxlength="20" value="'+esc(v.handle)+'" placeholder="@kit"'+(p?' disabled':'')+'/><span class="h">'+(p?'A handle does not change.':'One word, letters and digits. You write it as @handle.')+'</span></div></div>'+
    '<div class="agf"><label for="ag-f-area">What it owns</label><input id="ag-f-area" maxlength="120" value="'+esc(v.area)+'" placeholder="Releases and CI"/></div>'+
    '<div class="agf"><label for="ag-f-brief">Brief: how it should work</label><textarea id="ag-f-brief" style="min-height:96px" placeholder="You own releases and CI for acme/web. When a release goes red, find the cause before retrying.">'+esc(v.brief)+'</textarea></div>'+
    '<div class="agf"><label for="ag-f-dir">Where its chats start</label><input id="ag-f-dir" list="ag-f-dirs" value="'+esc(v.dir)+'" placeholder="/path/to/acme-web"/><datalist id="ag-f-dirs">'+dirs+'</datalist></div>'+
    '<div class="agface" id="ag-f-face">'+agFormFace()+'</div><div class="agerr" id="ag-f-err" role="alert"></div>'+
    '<div class="agbts"><button type="button" class="agbtn" data-ag="formcancel">Cancel</button><button type="button" class="agbtn pri" id="ag-f-save" data-ag="formsave">'+agFormBtn(AG.form)+'</button></div></div>';
  el.hidden=false;setTimeout(function(){var i=$('#ag-f-name');if(i)i.focus();},0);}
function agFormFace(){var f=AG.form,p=f&&f.id?AG.list.find(function(x){return x.id===f.id;}):null;
  if(!f.id)return '<span class="ag-face md" aria-hidden="true"></span><div class="m"><b>The agent picks its own face</b><span>It reads its brief and chooses its look when you create it. You can ask it to try again afterwards.</span></div>';
  return agFace(f.svg,'lg')+'<div class="m"><b>'+esc(p?p.name:'It')+' draws its own face</b><span>The agent reads its brief and draws a logo for itself. It takes about a minute to appear, and Try again draws a new one.</span></div><button type="button" class="agbtn" data-ag="formface" id="ag-f-try">Try again</button>';}
function agFormClose(){AG.form=null;var el=$('#ag-form');if(el){el.hidden=true;el.innerHTML='';}}
function agFormVal(id){var e=$('#'+id);return e?e.value:'';}
function agFormSave(){var f=AG.form;if(!f||f.busy)return;var name=agFormVal('ag-f-name').trim(),area=agFormVal('ag-f-area').trim(),brief=agFormVal('ag-f-brief'),dir=agFormVal('ag-f-dir').trim();
  var handle=agFormVal('ag-f-handle').trim();if(handle.charAt(0)==='@')handle=handle.slice(1);handle=handle.toLowerCase();var err=$('#ag-f-err'),btn=$('#ag-f-save');
  if(!name){err.textContent='Give it a name.';return;}
  if(!f.id&&!agHandleOk(handle)){err.textContent='A handle is one word of 2 to 20 letters and digits, starting with a letter, and not new or continue.';return;}
  f.busy=true;btn.disabled=true;btn.textContent=f.id?'Saving':f.split?'Splitting':'Creating';err.textContent='';
  var body={name:name,area:area,brief:brief,project_dir:dir},req;
  if(f.id){body.id=f.id;req=postJ('/api/personas/update',body);}
  else if(f.sug){body.id=f.sug;body.handle=handle;req=postJ('/api/personas/suggest/accept',body);}
  else{body.handle=handle;req=postJ('/api/personas/create',body);}
  req.then(function(j){f.busy=false;btn.disabled=false;btn.textContent=agFormBtn(f);if(!j.ok){err.textContent=j.detail||j.error||'could not save';return;}
    var made=j.persona&&j.persona.id;agFormClose();if(made)AG.sel=made;if(f.sug)agSugDrop(f.sug);toast(f.id?'Saved':f.split?name+' is ready. '+agPlural(j.moved||0,'memory line moved','memory lines moved'):name+' is ready'+(j.adopted?'. It took over '+agPlural(j.adopted,'chat','chats')+' and will learn from them':''));agAfter();if(!f.id&&made&&tab!=='agents')agOpenTab(made);})
  .catch(function(){f.busy=false;btn.disabled=false;btn.textContent=agFormBtn(f);err.textContent='Loom server not reachable';});}
function agFormTry(){var f=AG.form;if(!f||!f.id)return;var b=$('#ag-f-try');if(b)b.disabled=true;
  postJ('/api/personas/avatar',{id:f.id}).then(function(j){if(AG.form!==f)return;if(j.ok){f.svg=j.avatar_svg;$('#ag-f-face').innerHTML=agFormFace();agAfter();}else{$('#ag-f-err').textContent=j.detail||'could not redraw';if(b)b.disabled=false;}}).catch(function(){if(b)b.disabled=false;});}
// ---- sending a message that starts with @name ----
// Is this text an @ message for an agent or running pane other than the chat it is typed in (selfKey, or '')?
function agRouteText(text,selfKey){var a=agParseAt(text);if(!a)return null;var k=agKindOf(a.name,DATA.personas||[],agPanes());if(!k)return null;
  if(selfKey){var i=(DATA.persona_chats||{})[selfKey];if(k==='agent'&&i){var p=agPersonaById(i.persona_id);if(p&&p.handle===a.name)return null;}
    var L=DATA.live[selfKey];if(k==='pane'&&L&&L.name===a.name)return null;}
  return {kind:k,name:a.name,rest:a.rest};}
function agSendText(text,opts){opts=opts||{};return postJ('/api/personas/send',{text:text,focus:!!opts.focus}).then(function(j){
    if(!j.ok){toast(j.detail||j.error||'could not send','#8a2b2e');if(opts.fail)opts.fail(j);return j;}
    var d=j.decision||{};toast(d.reason?'Sent. '+d.reason:(j.detail||'Sent'));
    if(typeof refresh==='function'){refresh();setTimeout(refresh,2000);}if(opts.open)agFollow(j);if(opts.done)opts.done(j);return j;})
  .catch(function(){toast('Loom server not reachable','#8a2b2e');if(opts.fail)opts.fail({});return {ok:false};});}
function agComposerSend(prompt){if(CIMAGES.length){$('#cmsg').textContent='Images cannot go with an @ message yet. Remove them or drop the @.';return;}
  composerBusy=true;$('#claunch').disabled=true;$('#cmsg').textContent='sending';
  agSendText(prompt.trim(),{focus:$('#cfocus').checked,open:true,done:function(){lsSet('loom.lastPrompt',JSON.stringify({t:Date.now(),text:prompt}));$('#cmsg').textContent='Sent';resetComposer();setTimeout(closeComposer,700);},fail:function(j){$('#cmsg').textContent='Not sent: '+(j.detail||'failed');}})
  .then(function(){composerBusy=false;$('#claunch').disabled=false;});}
// ---- the @ picker ----
function agPickEl(){return $('#ag-pick');}
function agPickClose(){AG.pick.open=false;AG.pick.ta=null;var el=agPickEl();if(el)el.hidden=true;}
function agPickDraw(){var el=agPickEl(),P=AG.pick;if(!el||!P.ta)return;var r=P.ta.getBoundingClientRect();
  el.style.left=Math.max(8,r.left)+'px';el.style.bottom=Math.max(8,window.innerHeight-r.top+6)+'px';
  el.innerHTML=P.items.map(function(it,i){return '<div class="agp'+(i===P.sel?' sel':'')+'" role="option" data-i="'+i+'">'+(it.kind==='agent'?agFace(it.svg,'sm'):'<i>#</i>')+'<b>@'+esc(it.handle)+'</b><span class="a">'+esc(it.kind==='agent'?it.area:'running chat'+(it.area?' · '+it.area:''))+'</span></div>';}).join('')+
    '<div class="agh">Add <b>new</b> or <b>continue</b> after the name to choose yourself.</div>';el.hidden=false;}
function agPickUpdate(ta){var q=agPickQuery(ta.value,ta.selectionStart);if(q===null){agPickClose();return;}
  var items=agPickerItems(q,DATA.personas||[],agPanes());if(!items.length){agPickClose();return;}
  AG.pick.open=true;AG.pick.ta=ta;AG.pick.items=items;if(AG.pick.sel>=items.length)AG.pick.sel=0;agPickDraw();}
function agPickChoose(i){var P=AG.pick,it=P.items[i],ta=P.ta;if(!it||!ta)return;var r=agPickApply(ta.value,it.handle);ta.value=r.value;ta.focus();try{ta.setSelectionRange(r.caret,r.caret);}catch(e){}
  agPickClose();ta.dispatchEvent(new Event('input',{bubbles:true}));}
document.addEventListener('input',function(e){var t=e.target;if(!t||(t.id!=='cprompt'&&t.id!=='pinput'))return;if(AG.pick.ta!==t)AG.pick.sel=0;agPickUpdate(t);});
document.addEventListener('keydown',function(e){var P=AG.pick;if(!P.open||e.target!==P.ta)return;var k=e.key;
  if(k==='ArrowDown'||k==='ArrowUp'){e.preventDefault();e.stopImmediatePropagation();var n=P.items.length;P.sel=(P.sel+(k==='ArrowDown'?1:n-1))%n;agPickDraw();return;}
  if(k==='Enter'||k==='Tab'){if(e.metaKey||e.ctrlKey)return;e.preventDefault();e.stopImmediatePropagation();agPickChoose(P.sel);return;}
  if(k==='Escape'){e.preventDefault();e.stopImmediatePropagation();agPickClose();}},true);
document.addEventListener('mousedown',function(e){var r=e.target.closest&&e.target.closest('#ag-pick .agp');if(r){e.preventDefault();agPickChoose(+r.dataset.i);return;}if(AG.pick.open&&e.target!==AG.pick.ta)agPickClose();});
document.addEventListener('focusout',function(e){if(AG.pick.open&&e.target===AG.pick.ta)setTimeout(function(){if(document.activeElement!==AG.pick.ta)agPickClose();},150);});
// ---- clicks ----
document.addEventListener('click',function(e){var bt=e.target.closest&&e.target.closest('[data-ag]');if(!bt)return;var a=bt.dataset.ag,id=bt.dataset.id,p=agSelected();
  if(a==='pick'){AG.sel=id;AG.confirmDel=false;AG.memAdd=false;AG.memEdit=0;renderAgents();return;}
  if(a==='new'){agFormOpen(null);return;}
  if(a==='sugyes'){var sg=agSugById(+id);if(sg)agFormOpen(null,sg);return;}
  if(a==='sugno'){bt.disabled=true;postJ('/api/personas/suggest/dismiss',{id:+id}).then(function(j){if(!j.ok){bt.disabled=false;toast(j.detail||j.error||'could not dismiss','#8a2b2e');return;}agSugDrop(+id);renderAgents();agAfter();}).catch(function(){bt.disabled=false;toast('Loom server not reachable','#8a2b2e');});return;}
  if(a==='suglook'){if(AG.looking)return;AG.looking=true;bt.disabled=true;bt.textContent='Looking, up to two minutes';
    postJ('/api/personas/suggest/run',{}).then(function(j){toast(agSugToast(j),j&&j.ok?undefined:'#8a2b2e');}).catch(function(){toast('Loom server not reachable','#8a2b2e');})
    .then(function(){AG.looking=false;var b=$('#ag-look');if(b){b.disabled=false;b.textContent='Look for suggestions';}agAfter();});return;}
  if(a==='edit'){var q=AG.list.find(function(x){return x.id===id;});if(q)agFormOpen(q);return;}
  if(a==='formcancel'){agFormClose();return;}
  if(a==='formsave'){agFormSave();return;}
  if(a==='formface'){agFormTry();return;}
  if(a==='msg'){var m=AG.list.find(function(x){return x.id===id;});if(m){if(composerOpen)closeComposer();openComposer({prompt:'@'+m.handle+' '});setTimeout(function(){var t=$('#cprompt');if(t){t.focus();t.setSelectionRange(t.value.length,t.value.length);}},30);}return;}
  if(a==='redraw'){bt.disabled=true;bt.textContent='Drawing, about a minute';postJ('/api/personas/avatar',{id:id}).then(function(j){bt.disabled=false;bt.textContent='Redraw face';if(!j.ok)toast(j.detail||'could not redraw','#8a2b2e');else agAfter();}).catch(function(){bt.disabled=false;bt.textContent='Redraw face';});return;}
  if(a==='del'){AG.confirmDel=true;renderAgents();return;}
  if(a==='delno'){AG.confirmDel=false;renderAgents();return;}
  if(a==='delyes'&&p){bt.disabled=true;AG.confirmDel=false;agPost('/api/personas/delete',{id:p.id},p.name+' deleted. Its chats stay as ordinary chats.');return;}
  if(a==='chat'){var sid=bt.dataset.sid,ag=bt.dataset.agent,c=chatAny(ag,sid);if(!c)return;openInBoard(sid,ag);if(!bt.dataset.run&&typeof startLaunch==='function')startLaunch(c,'resume');return;}
  if(a==='memadd'){AG.memAdd=!AG.memAdd;AG.memEdit=0;renderAgents();var t=$('#ag-memnew');if(t)t.focus();return;}
  if(a==='memcancel'){AG.memAdd=false;AG.memEdit=0;renderAgents();return;}
  if(a==='memsave'&&p){var t1=$('#ag-memnew');var tx=t1?t1.value.trim():'';if(!tx)return;AG.memAdd=false;agPost('/api/personas/memory/add',{id:p.id,text:tx});return;}
  if(a==='memedit'){AG.memEdit=+bt.dataset.mid;AG.memAdd=false;renderAgents();var t2=$('#ag-memtext');if(t2)t2.focus();return;}
  if(a==='memeditsave'&&p){var t3=$('#ag-memtext');var tx3=t3?t3.value.trim():'';if(!tx3)return;AG.memEdit=0;agPost('/api/personas/memory/edit',{id:p.id,memory_id:+bt.dataset.mid,text:tx3});return;}
  if(a==='memtidy'&&p){bt.disabled=true;bt.textContent='Tidying...';agPost('/api/personas/memory/review',{id:p.id}).then(function(j){if(j&&j.ok)toast(j.before===j.after?'Memory is already tidy':'Memory tidied: '+j.before+' lines down to '+j.after);agAfter();});return;}
  if(a==='memforget'&&p){bt.disabled=true;agPost('/api/personas/memory/forget',{id:p.id,memory_id:+bt.dataset.mid});return;}
  if(a==='shelf'){agSetShelf(bt.dataset.state);return;}
  if(a==='shelfagent'){agOpenAgent(id);return;}
  if(a==='shelftab'){var f=(DATA.personas||[])[0];agOpenTab(f?f.id:'');return;}
  if(a==='chip'){agOpenTab(id);return;}
  if(a==='prev'){var s0=bt.dataset.sid;var pc=s0&&(DATA.chats||[]).find(function(x){return x.session_id===s0;});if(pc)openInBoard(pc.session_id,pc.agent);else toast('That chat is not on the board','#8a2b2e');return;}
  if(a==='switch'){bt.disabled=true;postJ('/api/personas/switch',{session_id:bt.dataset.sid}).then(function(j){if(!j.ok){bt.disabled=false;toast(j.detail||j.error||'could not switch','#8a2b2e');return;}toast('Switched');agAfter();setTimeout(refresh,1500);agFollow(j);}).catch(function(){bt.disabled=false;toast('Loom server not reachable','#8a2b2e');});return;}
});
document.addEventListener('keydown',function(e){if(e.key==='Escape'&&AG.form&&!AG.pick.open){e.stopPropagation();agFormClose();}},true);
// Called once from the end of the page script, after the DOM helpers exist.
function agWire(){
  $('#ag-form').addEventListener('mousedown',function(e){if(e.target.id==='ag-form')agFormClose();});
  $('#ag-form').addEventListener('input',function(e){var f=AG.form;if(!f)return;
    if(e.target.id==='ag-f-handle')f.touched=true;
    if(e.target.id==='ag-f-name'&&!f.id&&!f.touched){var h=agHandleFrom(e.target.value);$('#ag-f-handle').value=h?'@'+h:'';}});
  setInterval(visOnly(function(){if(tab==='agents'&&!agBusyEdit())agLoad(true);}),10000);
}
`;
export const PERSONAS_VIEW_JS = PERSONAS_PURE_JS + PERSONAS_PAGE_JS;

