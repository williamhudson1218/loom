// Loom mobile PWA stylesheet (served at /m/app.css). Colors and spacing follow the approved
// prototype: light and dark palettes as custom properties, System/Light/Dark through a
// data-theme override. No backtick or dollar-brace inside (it is a template string).

import { LOADING_MARK_CSS } from '../logo.ts';

export const APP_CSS = String.raw`
:root {
  color-scheme: dark;
  --bg:#0d0f15; --surface:#161a24; --surface2:#1b1f2a; --border:#262a37; --text:#e6e6e6; --text2:#c4ccdc; --muted:#8b93a7;
  --accent:#79b1ff; --primary:#2563eb; --warn:#e8b84b; --warn-bg:#2a2312; --danger:#ff8086; --green:#7fd18b; --green-dot:#56d364;
  --glass:rgba(40,44,58,.6); --glass-bd:rgba(255,255,255,.12); --glass-sh:0 2px 14px rgba(0,0,0,.35); --bubble:#2563eb; --toast:#2b3040; --sheet:#161a24; --mac-card:#1f2433; --track-off:#3a3f4f;
  --st-discovery-fg:#5fafff; --st-discovery-bg:#15243a; --st-implementation-fg:#87d787; --st-implementation-bg:#16281b;
  --st-shipping-fg:#d787d7; --st-shipping-bg:#2a1a2c; --st-thread-fg:#ffaf5f; --st-thread-bg:#2d2113; --st-blocked-fg:#ff875f; --st-blocked-bg:#2e1a14;
  --mono:ui-monospace,SFMono-Regular,Menlo,monospace;
  --agent-bg:#241f3f; --agent-fg:#d6d0f5; --agent-label:#a79cf0; --agent-bd:#3b3366;
}
:root[data-theme="light"] {
  color-scheme: light;
  --bg:#f4f5f8; --surface:#ffffff; --surface2:#eceef3; --border:#dde1e8; --text:#11141c; --text2:#2c3445; --muted:#596273;
  --accent:#1d5fd6; --primary:#2563eb; --warn:#8a5a00; --warn-bg:#fdf1d6; --danger:#c0303b; --green:#1e7a33; --green-dot:#22a447;
  --glass:rgba(255,255,255,.62); --glass-bd:rgba(0,0,0,.08); --glass-sh:0 2px 14px rgba(0,0,0,.12); --bubble:#2563eb; --toast:#1b1f2a; --sheet:#ffffff; --mac-card:#e9ecf2; --track-off:#d5d8df;
  --st-discovery-fg:#1f5fbf; --st-discovery-bg:#e3edfc; --st-implementation-fg:#22743a; --st-implementation-bg:#e0f2e4;
  --st-shipping-fg:#86308f; --st-shipping-bg:#f4e5f6; --st-thread-fg:#9a4f00; --st-thread-bg:#fbecd9; --st-blocked-fg:#b4380c; --st-blocked-bg:#fde4da;
  --agent-bg:#ece9fb; --agent-fg:#2d2754; --agent-label:#5b4bc4; --agent-bd:#d3cdf3;
}
@media (prefers-color-scheme: light) {
  :root:not([data-theme]) {
    color-scheme: light;
    --bg:#f4f5f8; --surface:#ffffff; --surface2:#eceef3; --border:#dde1e8; --text:#11141c; --text2:#2c3445; --muted:#596273;
    --accent:#1d5fd6; --primary:#2563eb; --warn:#8a5a00; --warn-bg:#fdf1d6; --danger:#c0303b; --green:#1e7a33; --green-dot:#22a447;
    --glass:rgba(255,255,255,.62); --glass-bd:rgba(0,0,0,.08); --glass-sh:0 2px 14px rgba(0,0,0,.12); --bubble:#2563eb; --toast:#1b1f2a; --sheet:#ffffff; --mac-card:#e9ecf2; --track-off:#d5d8df;
    --st-discovery-fg:#1f5fbf; --st-discovery-bg:#e3edfc; --st-implementation-fg:#22743a; --st-implementation-bg:#e0f2e4;
    --st-shipping-fg:#86308f; --st-shipping-bg:#f4e5f6; --st-thread-fg:#9a4f00; --st-thread-bg:#fbecd9; --st-blocked-fg:#b4380c; --st-blocked-bg:#fde4da;
    --agent-bg:#ece9fb; --agent-fg:#2d2754; --agent-label:#5b4bc4; --agent-bd:#d3cdf3;
  }
}
* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
/* The page itself never scrolls (a leftover page scroll after the keyboard closed was the dead space); #app follows the visible viewport. */
html, body { margin: 0; height: 100%; overflow: hidden; background: var(--bg); color: var(--text); }
body { font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif; -webkit-text-size-adjust: 100%; overscroll-behavior: none; }
button { font: inherit; cursor: pointer; color: inherit; }
textarea, input { font: inherit; color: inherit; }
h1, h2, p { margin: 0; }
.mono { font-family: var(--mono); }
.muted { color: var(--muted); }
.t2 { color: var(--text2); }
.accent { color: var(--accent); }
.ico { display: inline-flex; vertical-align: middle; }

#app { position: fixed; top: 0; right: 0; bottom: 0; left: 0; display: flex; flex-direction: column; padding-top: env(safe-area-inset-top); overflow: hidden; }
#app.vv { bottom: auto; }
/* Keyboard up: the tab bar steps aside so the reply box sits right on the keyboard. */
#app.kb .composer { padding-bottom: 10px; }
#app.kb .tabbar { display: none; }
.scr { flex: 1; min-height: 0; display: flex; flex-direction: column; }
#screen { position: relative; }
/* A page pads its top by the floating row's height (set as --dtop by the shell) so nothing starts under it. */
.padtop { padding-top: calc(var(--dtop, 60px) + 8px); }
.scroll { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; -webkit-overflow-scrolling: touch; }
.chip { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; padding: 6px 10px; border-radius: 999px; background: var(--surface); border: 1px solid var(--border); color: var(--text2); white-space: nowrap; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--green-dot); flex: none; }
.dot.off { background: var(--warn); }
.dot.accent { background: var(--accent); }

.list { padding: 0 16px 16px; display: flex; flex-direction: column; gap: 20px; }
.grp { display: flex; flex-direction: column; gap: 8px; }
.grp > h2 { margin: 0 4px; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: .7px; }
.grp > h2.gh { display: flex; align-items: center; gap: 6px; margin: 0; padding: 4px; border-radius: 8px; cursor: pointer; }
.gh .caret { display: inline-block; width: 11px; font-size: 11px; }
.srow, .gh { -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; }
.grp.dropin > h2 { background: var(--surface2); box-shadow: inset 0 0 0 2px var(--accent); }
.grp.dropin > .card { box-shadow: 0 0 0 2px var(--accent); }
.grp.dropbefore { box-shadow: 0 -4px 0 -1px var(--accent); }
.grp.dropafter { box-shadow: 0 4px 0 -1px var(--accent); }
.dsrc { opacity: .35; }
.dghost { position: fixed; z-index: 60; pointer-events: none; margin: 0; background: var(--surface); border: 1px solid var(--border); border-radius: 14px; box-shadow: 0 10px 28px rgba(0,0,0,.28); opacity: .96; }
.gh.dghost { display: flex; align-items: center; gap: 6px; padding: 12px 14px; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: .7px; }
html.dragging, html.dragging body { overscroll-behavior: none; }
.mvlist { display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: 14px; overflow: hidden; }
.mvopt { display: flex; justify-content: space-between; align-items: center; min-height: 50px; padding: 0 16px; border: 0; background: var(--surface2); color: var(--text); font-size: 17px; text-align: left; }
.mvopt + .mvopt { border-top: 1px solid var(--border); }
.mvopt.on { color: var(--accent); font-weight: 600; }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; overflow: hidden; }
.nhome .cht { font-size: 24px; font-weight: 600; }
.nchips { display: flex; gap: 8px; min-width: 0; }
.nchip { flex: 0 1 auto; min-width: 0; max-width: 50%; height: 34px; padding: 0 12px; border-radius: 17px; border: 1px solid var(--border); background: var(--surface); color: var(--text); font-size: 14px; text-overflow: ellipsis; }
.nchip[disabled] { opacity: .45; }
.prow { cursor: default; }
.prow.bad .stopic { color: var(--danger); }
.prow .stail { white-space: pre-wrap; }
.gempty { padding: 12px 14px; color: var(--muted); font-size: 13.5px; }
.empty { padding: 28px 20px; text-align: center; color: var(--muted); font-size: 15px; line-height: 1.5; }

.orchcard { display: flex; align-items: center; margin-bottom: 14px; border-radius: 14px; border: 1px solid var(--accent); border-color: color-mix(in srgb, var(--accent) 38%, var(--border)); background: var(--surface); background: color-mix(in srgb, var(--accent) 9%, var(--surface)); overflow: hidden; }
.orchcard.off { opacity: .55; border-color: var(--border); background: var(--surface); }
.orchmain { display: flex; gap: 12px; align-items: center; flex: 1; min-width: 0; text-align: left; padding: 12px 14px; border: 0; background: transparent; color: inherit; font: inherit; }
.orchmain:active { background: var(--surface2); }
.orchglyph { flex: none; width: 30px; height: 30px; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 15px; color: var(--accent); background: var(--surface2); background: color-mix(in srgb, var(--accent) 18%, var(--surface)); }
.orchsub { display: block; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.obadge { margin-left: 8px; min-width: 18px; padding: 0 6px; border-radius: 9px; font-size: 12px; font-weight: 700; line-height: 18px; text-align: center; color: #fff; background: var(--primary); }
.orchvoice { flex: none; width: 40px; height: 40px; margin-right: 12px; border-radius: 50%; border: 0; display: flex; align-items: center; justify-content: center; color: var(--accent); background: var(--surface2); background: color-mix(in srgb, var(--accent) 18%, var(--surface)); }
.orchvoice:active { opacity: .7; }
.sbar { display: flex; gap: 8px; padding: 0 16px 8px; }
.sinput { flex: 1; min-width: 0; height: 44px; padding: 0 12px; border-radius: 10px; font-size: 16px; background: var(--surface); border: 1px solid var(--border); color: var(--text); outline: none; }
.sbar .btn { height: 44px; }
.sopts { display: flex; align-items: center; gap: 10px; padding: 0 16px 10px; }
.stog { height: 32px; padding: 0 12px; font-size: 14px; }
.stog[aria-checked="true"] { color: var(--accent); border-color: var(--accent); }
.shint { font-size: 13px; color: var(--muted); }
.snote { margin: 0 4px 10px; font-size: 13px; color: var(--warn); }
.stail.why { color: var(--text); }
.srow { display: flex; gap: 12px; align-items: flex-start; width: 100%; text-align: left; padding: 12px 14px; border: 0; background: transparent; }
.srow.kid.d1 { padding-left: 30px; }
.srow.kid.d2 { padding-left: 46px; }
.kidct { flex: none; margin-left: 6px; font-size: 11px; padding: 1px 7px; border-radius: 999px; background: var(--surface2); color: var(--text2); }
.kidct.turn { color: var(--warn); }
.srow + .srow, .swrap + .srow, .srow + .swrap, .swrap + .swrap { border-top: 1px solid var(--border); }
.swrap { position: relative; overflow: hidden; }
.swrap > .srow { position: relative; z-index: 1; background: var(--surface); touch-action: pan-y; }
.swrap > .srow:active { background: var(--surface2); }
.swx { position: absolute; top: 0; right: 0; bottom: 0; width: 76px; border: 0; background: var(--danger); color: #fff; font-size: 22px; display: flex; align-items: center; justify-content: center; }
.srow:active { background: var(--surface2); }
.glyph { flex: none; width: 30px; height: 30px; border-radius: 9px; display: flex; align-items: center; justify-content: center; font-family: var(--mono); font-weight: 700; font-size: 16px; }
.st-discovery { color: var(--st-discovery-fg); background: var(--st-discovery-bg); }
.st-implementation { color: var(--st-implementation-fg); background: var(--st-implementation-bg); }
.st-shipping { color: var(--st-shipping-fg); background: var(--st-shipping-bg); }
.st-thread { color: var(--st-thread-fg); background: var(--st-thread-bg); }
.st-blocked { color: var(--st-blocked-fg); background: var(--st-blocked-bg); }
.sbody { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.sline { display: flex; justify-content: space-between; gap: 8px; align-items: baseline; }
.udot { flex: none; align-self: center; width: 9px; height: 9px; margin-right: -2px; border-radius: 50%; background: var(--primary); }
.stopic { flex: 1; min-width: 0; font-size: 16px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sage { flex: none; font-size: 13px; color: var(--muted); }
.smeta { display: flex; gap: 8px; align-items: center; font-size: 13px; color: var(--muted); min-width: 0; }
.pill { font-family: var(--mono); font-size: 12px; padding: 1px 6px; border-radius: 6px; background: var(--surface2); color: var(--text2); flex: none; }
.stail { font-size: 14px; line-height: 1.4; color: var(--text2); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }
.stail .pfx { color: var(--muted); }

.dscr { position: relative; }
/* The floating row: glass buttons over the content, a fade so text passing under stays readable. */
.ftop { position: absolute; top: 0; left: 0; right: 0; z-index: 5; pointer-events: none; isolation: isolate; }
.ftop::before { content: ""; position: absolute; left: 0; right: 0; top: 0; bottom: -22px; z-index: -1; background: linear-gradient(to bottom, var(--bg) 0%, color-mix(in srgb, var(--bg) 62%, transparent) 55%, transparent 100%); -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px); -webkit-mask-image: linear-gradient(to bottom, #000 78%, transparent 100%); mask-image: linear-gradient(to bottom, #000 78%, transparent 100%); }
.fbar { display: flex; align-items: center; gap: 8px; padding: 6px 12px 8px; }
.fbar > * { pointer-events: auto; }
.glass { background: var(--glass); border: 1px solid var(--glass-bd); box-shadow: var(--glass-sh); -webkit-backdrop-filter: blur(16px) saturate(1.4); backdrop-filter: blur(16px) saturate(1.4); }
.gleft, .gpill { flex: none; display: flex; align-items: center; height: 44px; border-radius: 22px; }
.gleft { padding: 0 2px; }
.gpill { padding: 0 4px; }
.fbar .iconbtn { color: var(--text); }
.gpill .iconbtn { width: 40px; }
.gleft .iconbtn { width: 42px; }
.flabel { flex: 1; min-width: 0; display: flex; align-items: center; justify-content: center; gap: 6px; font-size: 13px; font-weight: 600; color: var(--text2); pointer-events: none; }
.flabel .ltext { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.face { flex: none; display: inline-flex; border-radius: 50%; overflow: hidden; }
.face svg { width: 100%; height: 100%; display: block; }
.face.fsm { width: 18px; height: 18px; }
.face.fmd { width: 32px; height: 32px; }
.apill { display: inline-flex; align-items: center; gap: 5px; font-family: inherit; max-width: 60%; }
.apill .aname { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.flabel .lagent { flex: none; color: var(--text); }
.agentpick { display: flex; flex-direction: column; margin-bottom: 8px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); overflow: hidden; }
.agentopt { display: flex; align-items: center; gap: 10px; min-height: 44px; padding: 6px 12px; border: 0; background: transparent; text-align: left; color: var(--text); }
.agentopt + .agentopt { border-top: 1px solid var(--border); }
.agentopt:active { background: var(--surface2); }
.aohandle { font-family: var(--mono); font-size: 15px; font-weight: 600; }
.aoarea { flex: 1; min-width: 0; text-align: right; font-size: 13px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agenthint { padding: 6px 12px 8px; font-size: 12px; }
.ldot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--muted); }
.iconbtn { width: 44px; height: 44px; border: 0; background: transparent; display: flex; align-items: center; justify-content: center; color: var(--accent); flex: none; }
.stagechip { flex: none; font-size: 11px; font-weight: 600; padding: 4px 8px; border-radius: 8px; }
.cinfo { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 14px; }
.cstat { font-weight: 600; }
.clinks { display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: 14px; overflow: hidden; max-height: 40vh; overflow-y: auto; }
.clhead { padding: 10px 14px 4px; font-size: 12px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: var(--muted); }
.clink { display: flex; align-items: center; gap: 10px; min-height: 48px; padding: 6px 14px; color: var(--text); text-decoration: none; font-size: 15px; }
.clink + .clink { border-top: 1px solid var(--border); }
.clink:active { background: var(--surface2, rgba(127,127,127,.12)); }
.clink .cll { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.clink .clgo { color: var(--muted); }
.cmeta { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 13px; }
.chome { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; padding: 24px; text-align: center; }
.chome .cht { font-size: 20px; font-weight: 700; }
.msgs { padding: 16px; display: flex; flex-direction: column; gap: 12px; }
.m-user { align-self: flex-end; max-width: 85%; padding: 10px 14px; border-radius: 18px 18px 4px 18px; font-size: 15px; line-height: 1.4; background: var(--bubble); color: #fff; white-space: pre-wrap; word-break: break-word; }
.m-agent { align-self: center; max-width: 85%; padding: 8px 14px 10px; border-radius: 14px; border: 1px solid var(--agent-bd); font-size: 14px; line-height: 1.4; background: var(--agent-bg); color: var(--agent-fg); white-space: pre-wrap; word-break: break-word; }
.m-from { font-size: 11px; font-weight: 600; letter-spacing: .02em; color: var(--agent-label); margin-bottom: 2px; }
.m-tool { display: flex; gap: 8px; font-family: var(--mono); font-size: 12.5px; line-height: 1.45; color: var(--muted); word-break: break-word; }
.m-think { display: block; width: 100%; text-align: left; border: 0; background: none; padding: 0; font: italic 13px/1.45 inherit; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.m-think.open { white-space: pre-wrap; word-break: break-word; }
.optmsgs { padding: 0 16px 12px; display: flex; flex-direction: column; gap: 12px; }
.m-user.sending { opacity: .6; }
.mtag { display: inline-block; vertical-align: 1px; margin-right: 7px; padding: 2px 7px; border-radius: 999px; font-size: 10.5px; font-weight: 700; line-height: 1.3; letter-spacing: .5px; text-transform: uppercase; background: rgba(255,255,255,.22); color: #fff; }
.optthumbs { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 6px; }
.optthumbs img { width: 56px; height: 56px; object-fit: cover; border-radius: 8px; }
.mlive { padding: 0 16px 16px; display: flex; flex-direction: column; gap: 4px; }
.mlive-a { display: flex; align-items: center; gap: 8px; font-size: 13.5px; color: var(--text2); font-family: var(--mono); }
.mlive-b { display: flex; gap: 8px; font-family: var(--mono); font-size: 12.5px; line-height: 1.45; color: var(--muted); padding-left: 18px; word-break: break-word; }
.mlive-dot { flex: none; width: 10px; height: 10px; border-radius: 50%; background: var(--green); animation: mlivepulse 1.2s ease-in-out infinite; }
@keyframes mlivepulse { 0%,100% { opacity: .35; transform: scale(.8); } 50% { opacity: 1; transform: scale(1); } }
@media (prefers-reduced-motion: reduce) { .mlive-dot { animation: none; } }
.msgs-top { display: flex; justify-content: center; padding: 12px 16px 0; }
.msgs-top:has(> .m-earlier[style*="none"]) { display: none; }
.pillwrap { position: sticky; bottom: 10px; height: 0; display: flex; justify-content: center; overflow: visible; }
.newpill { transform: translateY(-100%); min-height: 32px; padding: 0 14px; border-radius: 16px; font-size: 13px; font-weight: 600; color: #fff; background: var(--primary); border: 0; box-shadow: 0 2px 10px rgba(0,0,0,.25); }
.m-earlier { align-self: center; padding: 6px 14px; border-radius: 16px; font-size: 13px; color: var(--accent); background: var(--surface); border: 1px solid var(--border); }
.m-event { display: flex; align-items: center; gap: 10px; font-size: 12px; color: var(--muted); }
.m-event::before, .m-event::after { content: ''; flex: 1; border-top: 1px solid var(--border); }
.m-asst { font-size: 15px; line-height: 1.5; padding: 12px 14px; border-radius: 14px; overflow-wrap: anywhere; min-width: 0; background: var(--surface); border: 1px solid var(--border); }
/* Rendered markdown in agent replies (src/mobile/mdparse.ts). Paragraphs keep their single line breaks. */
.md > :first-child { margin-top: 0; }
.md > :last-child { margin-bottom: 0; }
.m-agent.md { white-space: normal; }
.md p { margin: 0 0 10px; white-space: pre-wrap; }
.md .md-h { margin: 14px 0 6px; font-weight: 700; line-height: 1.3; }
.md .md-h1 { font-size: 17px; }
.md .md-h2 { font-size: 16px; }
.md .md-h3 { font-size: 15px; }
.md ul, .md ol { margin: 0 0 10px; padding-left: 22px; }
.md li { margin: 3px 0; }
.md li > ul, .md li > ol { margin: 3px 0 0; }
.md code { font-family: var(--mono); font-size: .88em; padding: 1px 5px; border-radius: 5px; background: var(--surface2); word-break: break-word; }
.md pre { margin: 0 0 10px; padding: 10px 12px; border-radius: 10px; background: var(--surface2); font-family: var(--mono); font-size: 12.5px; line-height: 1.45; white-space: pre; overflow-x: auto; -webkit-overflow-scrolling: touch; }
.md blockquote { margin: 0 0 10px; padding: 2px 0 2px 12px; border-left: 3px solid var(--border); color: var(--text2); }
.md hr { border: 0; border-top: 1px solid var(--border); margin: 12px 0; }
.md strong { font-weight: 700; }
.md-tbl { margin: 0 0 10px; overflow-x: auto; -webkit-overflow-scrolling: touch; border: 1px solid var(--border); border-radius: 10px; }
.md table { border-collapse: collapse; font-size: 13px; line-height: 1.4; min-width: 100%; }
.md th, .md td { padding: 6px 10px; text-align: left; vertical-align: top; border-top: 1px solid var(--border); max-width: 260px; overflow-wrap: break-word; }
.md thead th { border-top: 0; background: var(--surface2); font-weight: 600; white-space: nowrap; }
.md .al-r { text-align: right; }
.md .al-c { text-align: center; }
.composer { padding: 2px 12px 8px; display: flex; flex-direction: column; gap: 10px; background: var(--bg); }
.quick { display: flex; gap: 8px; overflow-x: auto; }
.qbtn { flex: none; height: 36px; padding: 0 14px; border-radius: 18px; font-size: 14px; background: var(--surface); border: 1px solid var(--border); }
.crow { display: flex; flex-direction: column; gap: 4px; padding: 8px; border-radius: 24px; background: var(--surface); border: 1px solid var(--border); box-shadow: 0 2px 12px rgba(0,0,0,.1); }
/* The text has the box's full width; the buttons sit in a row under it, attach at the left and the rest at the right. */
.tbox { min-width: 0; position: relative; display: flex; }
.cacts { display: flex; align-items: center; gap: 6px; }
.cgap { flex: 1; }
/* One line while empty: the buttons join the row of the text, attach first. */
.crow.one { flex-direction: row; align-items: center; gap: 6px; padding: 6px; border-radius: 27px; }
.crow.one .tbox { flex: 1; }
.crow.one .cacts { display: contents; }
.crow.one .cgap { display: none; }
.crow.one .attachbtn { order: -1; }
.stopbtn { flex: none; width: 40px; height: 40px; border-radius: 20px; display: flex; align-items: center; justify-content: center; background: var(--surface2); border: 0; color: var(--danger); }
.sendbtn { flex: none; width: 40px; height: 40px; border-radius: 20px; border: 0; display: flex; align-items: center; justify-content: center; background: var(--text); color: var(--bg); }
.sendbtn[disabled], .btn[disabled], .qbtn[disabled], .stopbtn[disabled] { opacity: .45; }
.tinput { flex: 1; min-width: 0; resize: none; min-height: 40px; max-height: 140px; padding: 8px 8px; border-radius: 0; font-size: 16px; outline: none; background: transparent; border: 0; line-height: 20px; }
button.attachbtn { flex: none; width: 40px; height: 40px; padding: 0; border-radius: 20px; display: flex; align-items: center; justify-content: center; background: var(--surface2); border: 0; color: var(--text2); }
.attachbtn[disabled] { opacity: .45; }
button.micbtn { flex: none; width: 40px; height: 40px; padding: 0; border-radius: 20px; display: flex; align-items: center; justify-content: center; background: transparent; border: 0; color: var(--text2); position: relative; }
@media (prefers-reduced-motion: reduce) { .dpanel, .dbackdrop { transition: none; } }
.micbtn[disabled] { opacity: .45; }
.micbtn[data-state="rec"] { background: var(--danger); color: #fff; box-shadow: 0 0 0 calc(var(--lvl, 0) * 8px) rgba(217, 68, 58, .28); transition: box-shadow .08s linear; }
.micbtn[data-state="busy"] { opacity: .6; animation: micbusy 1s ease-in-out infinite; }
@keyframes micbusy { 50% { opacity: .3; } }
.filein { display: none; }
.thumbs { display: flex; gap: 8px; overflow-x: auto; padding-top: 6px; }
.thumbs:empty { display: none; }
.thumb { position: relative; flex: none; width: 56px; height: 56px; border-radius: 10px; border: 1px solid var(--border); }
.thumb img { width: 100%; height: 100%; object-fit: cover; border-radius: 9px; display: block; }
.thumb.up img { opacity: .45; }
.thumb.bad { border-color: var(--danger); }
.thumbx { position: absolute; top: -6px; right: -6px; width: 22px; height: 22px; border-radius: 11px; border: 1px solid var(--border); background: var(--surface2); color: var(--text); font-size: 15px; line-height: 1; padding: 0; display: flex; align-items: center; justify-content: center; }
.field:focus { border-color: var(--accent); }

/* The tab bar floats: a glass pill over the bottom of the page. Lists scroll under it (their last
   rows are padded clear of it by --tabh); a chat keeps its reply box above it. */
#app { --tabb: max(10px, calc(env(safe-area-inset-bottom) - 12px)); --tabh: calc(56px + var(--tabb) + 8px); }
.tabbar { position: absolute; z-index: 6; left: 50%; transform: translateX(-50%); bottom: var(--tabb); width: min(340px, calc(100% - 48px)); height: 56px; padding: 2px 6px; border-radius: 28px; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); align-items: center; background: var(--glass); border: 1px solid var(--glass-bd); box-shadow: var(--glass-sh); -webkit-backdrop-filter: blur(16px) saturate(1.4); backdrop-filter: blur(16px) saturate(1.4); }
#screen > .scr:not(.dscr) .scroll { padding-bottom: calc(var(--tabh) + 12px); }
.dscr { padding-bottom: var(--tabh); }
#app.kb .dscr { padding-bottom: 0; }
/* Messages fade out just above the reply box instead of meeting a hard edge. */
.dscr > .scroll { -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 14px), transparent 100%); mask-image: linear-gradient(to bottom, #000 calc(100% - 14px), transparent 100%); }
.tab { position: relative; border: 0; background: transparent; display: flex; align-items: center; justify-content: center; height: 50px; color: var(--muted); }
.tab::before { content: ""; position: absolute; left: 50%; top: 50%; width: 68px; height: 42px; margin: -21px 0 0 -34px; border-radius: 21px; background: transparent; }
.tab .ico { position: relative; }
.tab.on { color: var(--text); }
.tab.on::before { background: color-mix(in srgb, var(--text) 12%, transparent); }
.badge { position: absolute; top: 3px; left: calc(50% + 10px); min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px; background: var(--primary); color: #fff; font-size: 11px; font-weight: 700; display: flex; align-items: center; justify-content: center; }

.draft { min-width: 0; padding: 14px; border-radius: 16px; display: flex; flex-direction: column; gap: 10px; background: var(--surface); border: 1px solid var(--border); }
.draft .top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.draft .l { display: flex; align-items: center; gap: 8px; min-width: 0; }
.kind { flex: none; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .5px; padding: 3px 7px; border-radius: 6px; background: var(--surface2); color: var(--text2); }
.where { min-width: 0; font-size: 16px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ctx { font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }
/* The app a draft posts to, as its logo. */
.appico { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; color: var(--text); }
.appico .bi { width: 20px; height: 20px; margin: 0; }
a.where.lnk { color: var(--text); text-decoration: underline; text-decoration-color: var(--border); text-underline-offset: 3px; }
/* An email's headers, as a mail app shows them. */
.emhead { display: flex; flex-direction: column; gap: 3px; padding-bottom: 8px; border-bottom: 1px solid var(--border); font-size: 13px; }
.emrow { display: flex; gap: 8px; min-width: 0; color: var(--text2); }
.emrow b { flex: none; width: 38px; font-weight: 500; color: var(--muted); }
.emrow span { min-width: 0; overflow-wrap: anywhere; }
.emsubj { margin-top: 4px; font-size: 15px; font-weight: 600; color: var(--text); }
/* Slack text drawn the way Slack will draw it (src/slackmd.ts emits these classes). */
.dtext.slk { white-space: normal; }
.slk-gap { height: 8px; }
.slk-link { color: var(--accent); text-decoration: none; }
.slk-mention { color: var(--accent); background: color-mix(in srgb, var(--accent) 14%, transparent); border-radius: 4px; padding: 0 3px; }
.slk-code { font: 13px/1.4 ui-monospace, Menlo, monospace; background: var(--surface2); border: 1px solid var(--border); border-radius: 4px; padding: 1px 4px; }
.slk-pre { margin: 6px 0; font: 13px/1.5 ui-monospace, Menlo, monospace; background: var(--surface2); border: 1px solid var(--border); border-radius: 6px; padding: 8px; white-space: pre-wrap; overflow-wrap: anywhere; }
.slk-quote { margin: 6px 0; padding-left: 10px; border-left: 4px solid var(--border); color: var(--text2); }
.slk-list { margin: 4px 0; }
.slk-li { display: flex; gap: 8px; }
.slk-bul { flex: none; color: var(--muted); }
.slk-emoji-u { font-size: 1.15em; line-height: 1; }
.slk-epill { color: var(--muted); }
.ctx .openlnk { margin-left: 0; font-weight: 600; color: var(--accent); text-decoration: none; white-space: nowrap; }
.lnk { color: inherit; text-decoration: underline; text-underline-offset: 2px; word-break: break-all; }
.m-asst .lnk, .dtext .lnk { color: var(--accent); }
/* An in-app jump to another agent's chat (not an external link): accent, dotted, never broken mid-name. */
.agentlnk { color: var(--accent); font-weight: 600; text-decoration-style: dotted; word-break: normal; cursor: pointer; }
.warnband { display: flex; gap: 8px; align-items: flex-start; font-size: 13px; line-height: 1.4; padding: 8px 10px; border-radius: 10px; background: var(--warn-bg); color: var(--warn); }
.warnband.held { background: rgba(127,127,127,.12); color: var(--accent); }
.dtext { font-size: 15px; line-height: 1.5; white-space: pre-wrap; word-break: break-word; }
.dtext + .dtext, .morecue + .dtext { padding-top: 8px; border-top: 1px dashed var(--border); }
.edit { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--muted); }
.edit textarea { font-size: 15px; line-height: 1.5; padding: 10px; border-radius: 10px; resize: vertical; outline: none; background: var(--surface); border: 1px solid var(--border); min-height: 110px; }
.actions { display: flex; gap: 8px; justify-content: flex-end; align-items: center; }
.btn { height: 40px; padding: 0 14px; border-radius: 10px; font-size: 15px; background: var(--surface2); border: 1px solid var(--border); color: var(--text); }
.btn.pri { border: 0; background: var(--primary); color: #fff; font-weight: 600; padding: 0 16px; }
.btn.ghost { background: transparent; border: 0; color: var(--danger); }
.btn.dng { color: var(--danger); }
.btn.big.dng { font-weight: 600; }
.iconbtn.talkbtn[disabled] { opacity: .45; }
.iconbtn.more { font-size: 26px; line-height: 1; }
.dock { flex: none; display: flex; flex-direction: column; border-top: 1px solid var(--border); background: var(--bg); }
.dockbar { flex: none; height: 40px; padding: 0 14px; display: flex; align-items: center; justify-content: space-between; gap: 8px; border: 0; background: var(--warn-bg); color: var(--warn); font-size: 14px; font-weight: 600; }
.dockbar .chev { font-size: 12px; }
.dockbar.pulse { animation: dockpulse 1.2s ease-out 2; }
@keyframes dockpulse { 0%,100% { box-shadow: inset 0 0 0 0 transparent; } 40% { box-shadow: inset 0 0 0 2px var(--warn); } }
.docklist { max-height: 45vh; overflow-y: auto; -webkit-overflow-scrolling: touch; overscroll-behavior: contain; padding: 10px 12px; display: flex; flex-direction: column; gap: 10px; }
.draft.mini { flex: none; padding: 12px; gap: 8px; border-radius: 14px; }
.draft.mini .where { font-size: 15px; }
.draft.mini .dtext { font-size: 14px; }
.draft.is-sending { opacity: .75; }
.draft.is-sent, .draft.is-leaving { border-color: color-mix(in srgb, #2ea043 55%, var(--border)); }
.draft.is-leaving { animation: dleave .35s ease-in forwards; }
@keyframes dleave { to { opacity: 0; transform: translateX(28px) scale(.98); } }
.dstatus { display: flex; align-items: center; justify-content: flex-end; gap: 8px; min-height: 40px; font-size: 15px; font-weight: 600; color: var(--text2); }
.dspin { width: 18px; height: 18px; border-radius: 50%; border: 2px solid var(--border); border-top-color: var(--accent); animation: dspin .7s linear infinite; }
@keyframes dspin { to { transform: rotate(360deg); } }
.dcheck { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 50%; background: #2ea043; color: #fff; font-size: 14px; animation: dpop .25s ease-out; }
@keyframes dpop { from { transform: scale(.4); opacity: 0; } to { transform: scale(1); opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .draft.is-leaving, .dcheck { animation: none; } .dspin { animation-duration: 1.6s; } }
.morecue { align-self: flex-start; margin-top: -4px; padding: 4px 0; border: 0; background: transparent; font-size: 13px; font-weight: 600; color: var(--accent); }
.htext.open { display: block; -webkit-line-clamp: unset; }
.dtext.clamp { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; cursor: pointer; }
.draft.mini .actions { align-items: center; }
.draft.mini .actions .btn { height: 36px; }
.actions .openlnk { margin-right: auto; font-size: 14px; font-weight: 600; color: var(--accent); text-decoration: none; white-space: nowrap; }
.btn.big { height: 50px; border-radius: 14px; font-size: 17px; flex: 1; }
.btn.big.pri { font-weight: 600; }
.btn.link { background: transparent; border: 0; color: var(--accent); }
.done { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-radius: 14px; font-size: 14px; background: var(--surface); border: 1px solid var(--border); }
.done .dot { background: var(--green-dot); }

.setgrp { display: flex; flex-direction: column; gap: 8px; }
.setgrp > h2 { margin: 0 4px; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: .7px; color: var(--muted); }
.setgrp > .note { margin: 0 4px; font-size: 13px; line-height: 1.4; color: var(--muted); }
.trow { display: flex; align-items: center; gap: 12px; padding: 10px 14px; }
.trow + .trow { border-top: 1px solid var(--border); }
.trow .tx { flex: 1; min-width: 0; }
.trow .tx .a { font-size: 16px; }
.trow .tx .b { font-size: 13px; line-height: 1.35; color: var(--muted); }
.sw { flex: none; width: 51px; height: 31px; border-radius: 16px; border: 0; padding: 2px; display: flex; justify-content: flex-start; background: var(--track-off); }
.sw[aria-checked="true"] { background: #34c759; justify-content: flex-end; }
.sw i { width: 27px; height: 27px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,.3); }
.this { font-size: 12px; font-weight: 600; color: var(--green); margin-left: 4px; }
.small { height: 36px; padding: 0 12px; border-radius: 9px; font-size: 14px; background: var(--surface2); border: 1px solid var(--border); color: var(--danger); flex: none; }
.small.neutral { color: var(--text); }
.seg { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; padding: 3px; border-radius: 11px; background: var(--surface2); }
.seg button { height: 34px; border-radius: 8px; border: 0; font-size: 14px; background: transparent; color: var(--muted); }
.seg button[aria-pressed="true"] { background: var(--surface); color: var(--text); font-weight: 600; box-shadow: 0 1px 3px rgba(0,0,0,.18); }
.conn { padding: 12px 14px; display: flex; flex-direction: column; gap: 4px; font-size: 14px; }
.conn > div { display: flex; justify-content: space-between; gap: 12px; }
.conn .mono { font-size: 13px; word-break: break-all; text-align: right; }

.pair { flex: 1; min-height: 0; display: flex; flex-direction: column; padding: 8px 24px calc(20px + env(safe-area-inset-bottom)); gap: 18px; overflow-y: auto; }
.bars { display: flex; gap: 6px; }
.bars span { flex: 1; height: 4px; border-radius: 2px; background: var(--surface2); }
.bars span.on { background: var(--accent); }
.pair h1 { font-size: 28px; line-height: 1.2; font-weight: 700; }
.pair p { font-size: 16px; line-height: 1.5; color: var(--text2); }
.pair .fine { font-size: 13px; line-height: 1.45; color: var(--muted); }
.pair .stepn { font-size: 13px; font-weight: 600; color: var(--muted); }
.steps { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 10px; }
.steps li { display: flex; gap: 12px; align-items: center; padding: 12px 14px; border-radius: 12px; font-size: 15px; background: var(--surface); border: 1px solid var(--border); }
.steps .n { width: 28px; height: 28px; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-weight: 700; flex: none; background: var(--surface2); color: var(--accent); }
.field-l { display: flex; flex-direction: column; gap: 6px; font-size: 13px; color: var(--muted); }
.field { border-radius: 12px; outline: none; background: var(--surface); border: 1px solid var(--border); height: 48px; padding: 0 14px; font-size: 16px; width: 100%; }
.field.code { height: 64px; text-align: center; font-family: var(--mono); font-size: 30px; letter-spacing: 4px; border-radius: 14px; padding: 0 8px; }
.maccard { border-radius: 14px; padding: 16px; display: flex; flex-direction: column; gap: 10px; background: var(--mac-card); border: 1px solid var(--border); }
.maccard .k { font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: .6px; color: var(--muted); }
.maccard .q { font-size: 16px; font-weight: 600; }
.maccard ul { margin: 0; padding-left: 18px; font-size: 14px; line-height: 1.55; color: var(--text2); }
.err { font-size: 14px; color: var(--danger); }
.spacer { flex: 1; }
.col { display: flex; flex-direction: column; gap: 10px; }
.push-prev { border-radius: 14px; padding: 12px 14px; display: flex; gap: 12px; align-items: flex-start; background: var(--surface); border: 1px solid var(--border); }
.push-prev .app { flex: none; width: 36px; height: 36px; border-radius: 9px; background: #0f1118; display: flex; align-items: center; justify-content: center; color: #ffb238; font-weight: 800; font-size: 18px; }
.push-prev .t { display: flex; justify-content: space-between; font-size: 13px; color: var(--muted); }
.push-prev .h { font-size: 15px; font-weight: 600; }
.push-prev .bdy { font-size: 14px; line-height: 1.4; color: var(--text2); }
.waiting { font-size: 14px; display: flex; align-items: center; gap: 8px; color: var(--muted); }

/* The dim is a backdrop filter, not a background colour: iOS tints the status bar from coloured
   elements at the top edge and sometimes kept the grey after the sheet closed. */
.overlay { position: absolute; inset: 0; z-index: 40; background: transparent; -webkit-backdrop-filter: brightness(.5); backdrop-filter: brightness(.5); display: flex; flex-direction: column; justify-content: flex-end; }
.sheet { border-radius: 20px 20px 0 0; padding: 20px 20px calc(20px + env(safe-area-inset-bottom)); display: flex; flex-direction: column; gap: 14px; background: var(--sheet); color: var(--text); max-height: 90%; overflow-y: auto; }
/* A tall sheet scrolls; without this its fields shrink to their min-height instead (the New chat prompt box got crushed). */
.sheet > * { flex-shrink: 0; }
.sheet .ttl { font-size: 19px; font-weight: 700; }
.sheet .prev { font-size: 14px; line-height: 1.45; padding: 10px 12px; border-radius: 10px; max-height: 110px; overflow: hidden; background: var(--surface2); color: var(--text2); white-space: pre-wrap; }
.sheet .newm { font-size: 14px; line-height: 1.4; padding: 8px 10px; border-radius: 10px; background: var(--surface2); color: var(--text2); }
.sheet .wl { font-size: 13px; font-weight: 600; color: var(--warn); }
.sheet .ro { display: flex; gap: 10px; }
.toast { position: absolute; z-index: 50; pointer-events: none; left: 16px; right: 16px; top: calc(8px + env(safe-area-inset-top)); display: flex; align-items: center; gap: 12px; padding: 12px 14px; border-radius: 12px; font-size: 14px; box-shadow: 0 6px 24px rgba(0,0,0,.3); background: var(--toast); color: #fff; }
.toast span { flex: 1; }
.toast button { pointer-events: auto; border: 0; background: transparent; font-size: 14px; font-weight: 700; color: #9cc3ff; }
.center { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; padding: 24px; text-align: center; }
.center p { color: var(--muted); font-size: 15px; line-height: 1.5; }
.wake-actions { display: flex; flex-direction: column; align-items: stretch; gap: 10px; min-width: 200px; }

/* The chat list drawer: slides over the page from the left. Transform and opacity only; shut, it is
   hidden (and not tappable) once the slide-out has finished. */
.drawer { position: absolute; inset: 0; z-index: 25; visibility: hidden; transition: visibility 0s linear .26s; }
.drawer.open { visibility: visible; transition-delay: 0s; }
.dbackdrop { position: absolute; inset: 0; background: rgba(0,0,0,.5); opacity: 0; transition: opacity .24s ease; }
.drawer.open .dbackdrop { opacity: 1; }
.dpanel { position: absolute; top: 0; bottom: 0; left: 0; width: 86%; max-width: 380px; display: flex; flex-direction: column; padding-top: env(safe-area-inset-top); background: var(--bg); box-shadow: 4px 0 24px rgba(0,0,0,.35); transform: translateX(-102%); transition: transform .26s cubic-bezier(.2,.8,.2,1); will-change: transform; }
.drawer.open .dpanel { transform: translateX(0); }
.drawer.nomo, .drawer.nomo .dpanel, .drawer.nomo .dbackdrop { transition: none; }
.dpanel .scroll { padding-bottom: env(safe-area-inset-bottom); }
.dpanel-hd { flex: none; padding: 10px 16px 12px; display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
.dpanel-hd p { font-size: 13px; color: var(--muted); }

/* Outbox: the segmented control, a heading per originating chat, and the read-only history rows. */
.obseg { margin-bottom: 4px; }
.lrepo { display: flex; flex-direction: column; gap: 4px; margin: 4px 4px 0; }
.lrhead { display: flex; align-items: center; gap: 8px; }
.lrname { font-size: 17px; font-weight: 700; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lfeat { gap: 8px; }
.lfhead { display: flex; flex-direction: column; align-items: stretch; gap: 4px; padding: 0; border: 0; background: transparent; text-align: left; color: var(--text); }
.lfname { font-size: 16px; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; }
.lfmeta { display: flex; align-items: center; gap: 10px; font-size: 13px; color: var(--muted); }
.lchev { margin-left: auto; }
.lstat { font-variant-numeric: tabular-nums; font-size: 13px; white-space: nowrap; }
.ladd { color: #2ea043; }
.ldel { color: #e5534b; }
.lfiles { display: flex; flex-direction: column; border-top: 1px solid var(--border); padding-top: 6px; gap: 6px; }
.lfile { display: flex; align-items: baseline; gap: 10px; }
.lpath { flex: 1; min-width: 0; font-size: 12.5px; overflow-wrap: anywhere; color: var(--text2); }
.lsess { gap: 8px; border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); }
.lsess.ls-merged { border-color: color-mix(in srgb, #2ea043 55%, var(--border)); }
.lshead { display: flex; align-items: center; gap: 8px; }
.lsstage { flex: 1; min-width: 0; font-size: 16px; font-weight: 600; }
.lsdot { flex: none; width: 10px; height: 10px; border-radius: 50%; background: var(--muted); }
.ls-merged .lsdot { background: #2ea043; }
.lsdot.live { background: var(--accent); animation: lspulse 1.2s ease-in-out infinite alternate; }
@keyframes lspulse { from { opacity: 1; transform: scale(1); } to { opacity: .35; transform: scale(.8); } }
@media (prefers-reduced-motion: reduce) { .lsdot.live { animation: none; } }
.lsfeats { display: flex; flex-direction: column; border-top: 1px solid var(--border); }
.lsfeat { display: flex; align-items: baseline; gap: 10px; padding: 8px 0; color: var(--text); text-decoration: none; font-size: 15px; }
.lsfeat + .lsfeat { border-top: 1px solid var(--border); }
.lsname { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.lslinks { display: flex; gap: 18px; flex-wrap: wrap; }
.oline { margin: 0 4px; font-size: 13px; color: var(--muted); }
.ogrp { display: flex; flex-direction: column; gap: 8px; }
.ogh { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 4px 4px 0; padding: 0; border: 0; background: transparent; text-align: left; font-size: 13px; font-weight: 700; color: var(--text2); min-width: 0; }
.ogh.tap { cursor: pointer; }
.ogt { min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ogc { flex: none; font-size: 18px; color: var(--muted); }
.kindico { flex: none; display: inline-flex; color: var(--muted); }
.kindico.big { margin-top: 2px; }
.itrow { display: flex; align-items: center; gap: 10px; padding: 11px 14px; }
.itrow + .itrow { border-top: 1px solid var(--border); }
.itmain { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.ittitle { font-size: 15px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.itwhy { font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.itacts { flex: none; display: flex; gap: 6px; }
.itbtn { padding: 6px 10px; border-radius: 999px; border: 1px solid var(--border); background: transparent; color: var(--text2); font-size: 13px; font-weight: 600; text-decoration: none; }
.itbtn.q { color: var(--muted); }
.hlist .hrow + .hrow { border-top: 1px solid var(--border); }
.hrow { display: flex; gap: 12px; align-items: flex-start; padding: 12px 14px; }
.hbody { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.hbody .top { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
.hbody .where { font-size: 15px; }
.htext { font-size: 14px; line-height: 1.4; color: var(--text2); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }
.hfoot { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 13px; color: var(--muted); min-height: 18px; }
.hfoot .openlnk { font-weight: 600; color: var(--accent); text-decoration: none; }

.scroll.noover { overscroll-behavior-y: contain; }
.ptr { height: 0; overflow: hidden; display: flex; align-items: flex-end; justify-content: center; color: var(--muted); font-size: 13px; }
.ptr .ptrt { padding-bottom: 10px; opacity: 0; }
.ptr.on .ptrt { opacity: 1; }
.rsov { position: absolute; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; background: var(--bg); }
.rsbox { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 24px; text-align: center; }
.rstt { font-size: 20px; font-weight: 600; }
.rsspin { width: 28px; height: 28px; border-radius: 50%; border: 3px solid var(--border); border-top-color: var(--accent); animation: rsspin 0.9s linear infinite; }
@keyframes rsspin { to { transform: rotate(360deg); } }
.ldg { display: inline-flex; align-items: center; gap: 6px; }
` + LOADING_MARK_CSS;
