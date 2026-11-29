// The phone chat's scroll rules, as plain browser JS (like src/grouping.ts) so they are testable
// without a DOM. Spliced into the PWA script ahead of the app (src/mobile/webapp.ts).
//
// Why scrolling used to hang: every poll that changed anything rebuilt the whole message list
// and set scrollTop, often while iOS was still running the momentum of a flick, which stops the
// gesture dead; a reader scrolling up kept getting caught. Now:
//   - follow (stick to the bottom) ends the moment the reader scrolls away from the bottom, and
//     comes back only when they scroll back down or tap the "new messages" pill;
//   - nothing sets scrollTop while a finger is down or the list moved in the last IDLE_MS
//     (momentum); such a repaint waits until the list is idle;
//   - a poll only touches the messages that changed (firstChange), so a new line appends.
export const SCROLLFOLLOW_JS = `
var FOLLOW_IDLE_MS=300,FOLLOW_NEAR_PX=24;
function nearBottom(scrollHeight,scrollTop,clientHeight){return scrollHeight-scrollTop-clientHeight<FOLLOW_NEAR_PX;}
// A finger on the list, or the list still moving from one: no programmatic scroll now.
function scrollBusy(touching,lastScrollAt,now){return !!touching||now-lastScrollAt<FOLLOW_IDLE_MS;}
// A scroll event the page caused (it set scrollTop to want) is not the reader moving.
function ownScroll(want,scrollTop){return want!==null&&Math.abs(want-scrollTop)<2;}
// The follow flag after a scroll event the reader made.
function followAfterScroll(scrollHeight,scrollTop,clientHeight){return nearBottom(scrollHeight,scrollTop,clientHeight);}
// Where scrollTop goes after a repaint: 'anchor' (older messages were put above: keep what is on
// screen where it is), 'bottom' (first paint, or following), else 'keep'.
function afterPaint(first,follow,prepended){if(prepended)return 'anchor';if(first||follow)return 'bottom';return 'keep';}
// The first index where the new message keys differ from the rendered ones; -1 when the same.
function firstChange(oldKeys,newKeys){var n=Math.min(oldKeys.length,newKeys.length);for(var i=0;i<n;i++)if(oldKeys[i]!==newKeys[i])return i;return oldKeys.length===newKeys.length?-1:n;}
// The chat's outbox dock memory {open, seen:[draft ids]}. Collapsed by default; a draft not seen
// before never opens it, it only flags 'fresh' (the bar pulses). Returns {mem, fresh, changed}.
function dockTake(mem,ids){var seen=Array.isArray(mem&&mem.seen)?mem.seen:[];var open=!!(mem&&mem.open);var fresh=ids.some(function(id){return seen.indexOf(id)<0;});var changed=fresh||ids.length!==seen.length;return {mem:{open:open,seen:changed?ids.slice():seen},fresh:fresh,changed:changed};}
// Pull to refresh on the Sessions list: only from the very top, and the pull is damped so it
// takes a long drag (PULL_AT px of finger) to arm. pullDist maps the finger's travel to the
// indicator's travel (0 when not at the top or pulling up); pullArmed is true past the threshold.
var PULL_AT=90;
function pullDist(dy,scrollTop){if(scrollTop>0||dy<=0)return 0;return Math.min(dy*0.5,PULL_AT*0.9);}
function pullArmed(dy,scrollTop){return scrollTop<=0&&dy>=PULL_AT;}
// Unread: the chat has a turn newer than the last one this device showed, and it isn't still
// working (a working chat's turn is not a response yet). Saved chats never flag. 'at' and 'seen' are
// both the server's last_active_at, so the phone's clock never enters into it.
function chatUnread(group,at,seen){return group!=='working'&&group!=='saved'&&(at||0)>(seen||0);}
// The seen map after this device shows a chat at 'at' (never moves backward). Returns null when unchanged.
function seenAfter(map,key,at){var m=map||{};if(!key||!(at>(m[key]||0)))return null;var o={};Object.keys(m).forEach(function(k){o[k]=m[k];});o[key]=at;return o;}
// First run on a device: everything already on the board counts as seen, so the list doesn't open all blue.
function seenSeed(rows){var o={};(rows||[]).forEach(function(r){if(r&&r.key)o[r.key]=r.last_active_at||0;});return o;}
`;
