// The phone chat's markdown parser, as plain browser JS (like scrollfollow.ts) so it is testable
// without a DOM. Spliced into the PWA script ahead of the app (src/mobile/webapp.ts), which turns
// the block tree into elements with textContent only: nothing here ever becomes HTML, so the
// CSP and the no-innerHTML rule hold.
//
// Agent replies use a narrow dialect: paragraphs, headings, bullets (one level of nesting),
// numbered lists, fences, tables, quotes, rules, inline code, bold, italic and links. Anything
// else stays as text.
//
// mdBlocks(text) -> [{t:'p',text} | {t:'h',level,text} | {t:'pre',text} | {t:'hr'}
//   | {t:'quote',blocks} | {t:'list',ordered,start,items:[{text,sub:[list]|null}]}
//   | {t:'table',head:[cell],align:[l|c|r|''],rows:[[cell]]}]
// mdInline(text) -> [{t:'text'|'code'|'b'|'i',v} | {t:'a',v,href}]
export const MDPARSE_JS = String.raw`
var MD_LI=/^(\s*)(?:([-*+])|(\d+)[.)])\s+(.*)$/;
var MD_ROW=/^\s*\|.*\|\s*$/;
var MD_SEP=/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
function mdCells(line){var s=line.trim().replace(/^\|/,'').replace(/\|$/,'');var out=[],cur='',code=false;for(var i=0;i<s.length;i++){var c=s[i];if(c==='\\'&&s[i+1]==='|'){cur+='|';i++;continue;}if(c==='\x60')code=!code;if(c==='|'&&!code){out.push(cur.trim());cur='';continue;}cur+=c;}out.push(cur.trim());return out;}
function mdAlign(sep){return mdCells(sep).map(function(c){var l=c[0]===':',r=c[c.length-1]===':';return l&&r?'c':r?'r':l?'l':'';});}
function mdBlocks(md){
  var lines=String(md==null?'':md).replace(/\r\n/g,'\n').split('\n'),out=[],para=[],list=null;
  function flushPara(){if(para.length)out.push({t:'p',text:para.join('\n')});para=[];}
  function flushList(){if(list)out.push(list);list=null;}
  function flush(){flushPara();flushList();}
  for(var i=0;i<lines.length;i++){
    var line=lines[i];
    if(/^\s*(\x60{3,}|~{3,})/.test(line)){
      flush();var fence=line.trim().slice(0,3),body=[];
      for(i++;i<lines.length&&lines[i].trim().slice(0,3)!==fence;i++)body.push(lines[i]);
      out.push({t:'pre',text:body.join('\n')});continue;
    }
    if(MD_ROW.test(line)){
      flush();var rows=[];
      for(;i<lines.length&&MD_ROW.test(lines[i]);i++)rows.push(lines[i]);
      i--;
      if(rows.length>=2&&MD_SEP.test(rows[1]))out.push({t:'table',head:mdCells(rows[0]),align:mdAlign(rows[1]),rows:rows.slice(2).map(mdCells)});
      else out.push({t:'table',head:null,align:[],rows:rows.filter(function(r){return !MD_SEP.test(r);}).map(mdCells)});
      continue;
    }
    if(/^\s*>/.test(line)){
      flush();var q=[];
      for(;i<lines.length&&/^\s*>/.test(lines[i]);i++)q.push(lines[i].replace(/^\s*>\s?/,''));
      i--;out.push({t:'quote',blocks:mdBlocks(q.join('\n'))});continue;
    }
    var h=line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if(h){flush();out.push({t:'h',level:h[1].length,text:h[2]});continue;}
    if(/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)&&!para.length){flush();out.push({t:'hr'});continue;}
    var li=line.match(MD_LI);
    if(li){
      flushPara();
      var indent=li[1].replace(/\t/g,'  ').length,ordered=!li[2];
      if(list&&indent>=2&&list.items.length){
        var last=list.items[list.items.length-1];
        if(!last.sub||last.sub.ordered!==ordered){last.sub={t:'list',ordered:ordered,start:ordered?Number(li[3]):1,items:[]};}
        last.sub.items.push({text:li[4],sub:null});continue;
      }
      if(list&&list.ordered!==ordered)flushList();
      if(!list)list={t:'list',ordered:ordered,start:ordered?Number(li[3]):1,items:[]};
      list.items.push({text:li[4],sub:null});continue;
    }
    if(!line.trim()){
      // A blank line inside a list only ends it when the next line is not another item.
      if(list&&i+1<lines.length&&MD_LI.test(lines[i+1]))continue;
      flush();continue;
    }
    if(list&&/^\s{2,}\S/.test(line)){
      var it=list.items[list.items.length-1];
      if(it.sub&&it.sub.items.length)it.sub.items[it.sub.items.length-1].text+=' '+line.trim();
      else it.text+=' '+line.trim();
      continue;
    }
    flushList();para.push(line);
  }
  flush();return out;
}
// Inline spans. Code first (its contents are literal), then links, bold, italic. Bare URLs stay
// in text spans: the app's linked() makes those tappable.
function mdInline(s){
  s=String(s==null?'':s);var out=[];
  function text(v){if(!v)return;var p=out[out.length-1];if(p&&p.t==='text')p.v+=v;else out.push({t:'text',v:v});}
  var re=/\x60([^\x60]+)\x60|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|\*\*(?=\S)([\s\S]*?\S)\*\*|__(?=\S)([\s\S]*?\S)__|(^|[^\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])|(^|[^\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?!\w)/g;
  var i=0,m;
  while((m=re.exec(s))){
    var at=m.index,lead='';
    if(m[6]!==undefined)lead=m[6];else if(m[8]!==undefined)lead=m[8];
    text(s.slice(i,at)+lead);
    if(m[1]!==undefined)out.push({t:'code',v:m[1]});
    else if(m[2]!==undefined)out.push({t:'a',v:m[2],href:m[3]});
    else if(m[4]!==undefined)out.push({t:'b',v:m[4]});
    else if(m[5]!==undefined)out.push({t:'b',v:m[5]});
    else if(m[7]!==undefined)out.push({t:'i',v:m[7]});
    else out.push({t:'i',v:m[9]});
    i=at+m[0].length;
  }
  text(s.slice(i));return out;
}
`;
