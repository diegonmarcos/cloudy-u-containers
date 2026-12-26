// ╔══════════════════════════════════════════════════════════════════╗
// ║                                                                  ║
// ║   GENERATED FILE — DO NOT EDIT                                   ║
// ║                                                                  ║
// ║   Source : user-comm_chat-mattermost/src/code/arm64/cloud-chat-ui/webapp/src/ui/styles.ts
// ║   Engine : 1_cicd/src/scripts/cloud-ship-container-engine.sh
// ║   Rebuild: ./9_others/build.sh
// ║                                                                  ║
// ║   Manual edits will be overwritten on next build.                ║
// ║                                                                  ║
// ╚══════════════════════════════════════════════════════════════════╝

// The look of the approved mock (slack-style-folder-system.html): its palette, row heights, pills, sheet and details table. The
// left sidebar is restyled and the stock channel list hidden (the folder list draws every channel of every category).

export const CSS = `
:root{--sidebar-bg:#1a1d21!important;--sidebar-header-bg:#1a1d21!important;--sidebar-teambar-bg:#1a1d21!important;--sidebar-text:#d1d2d3!important;--sidebar-text-rgb:209,210,211!important;--sidebar-header-text-color:#fff!important;--sidebar-unread-text:#fff!important;--sidebar-text-active-border:#1164a3!important;
--c3-side:#1a1d21;--c3-side2:#222529;--c3-text:#d1d2d3;--c3-bright:#fff;--c3-muted:#9a9b9d;--c3-faint:#6e6f72;--c3-line:#2f3135;--c3-mention:#cd2553;--c3-err:#e8465b;--c3-warn:#e8a33d;--c3-ok:#2bac76;--c3-info:#4a9fd8;--c3-active:#1164a3}
#SidebarContainer{background:var(--c3-side)!important;display:flex;flex-direction:column}
#SidebarContainer #sidebar-left,#SidebarContainer #lhsNavigator{display:none!important}
@media (min-width:769px){#SidebarContainer{min-width:310px!important}}
@media (max-width:768px){#SidebarContainer{width:min(310px,100vw)!important;min-width:min(310px,100vw)!important;max-width:min(310px,100vw)!important}#SidebarContainer:not(.move--right){transform:translate3d(-100%,0,0)!important}}
#SidebarContainer .sidebar--left__icons{order:10;flex:1 1 0;min-height:0;display:flex;flex-direction:column;align-items:stretch;padding:0;margin:0;overflow:hidden}
.c3-side{flex:1 1 0;min-height:0;display:flex;flex-direction:column;background:var(--c3-side);color:var(--c3-text);font-size:13px;line-height:1.3;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}
.c3-side button,.c3-sheet button,.c3-det button,.c3-poll button{font:inherit;color:inherit;background:none;border:0;cursor:pointer}
.c3-totals{font-size:9.5px;color:var(--c3-muted);text-align:right;padding:2px 10px}.c3-totals b{color:var(--c3-bright)}
.c3-tools{display:flex;gap:5px;padding:3px 10px;align-items:center}
.c3-side .c3-jump{flex:1;text-align:left;background:var(--c3-side2);border:1px solid var(--c3-line);border-radius:6px;padding:3px 7px;color:var(--c3-muted);font-size:11.5px;white-space:nowrap;overflow:hidden}
.c3-side .c3-tools button:not(.c3-jump){width:24px;height:22px;border-radius:5px;background:var(--c3-side2);font-size:11px;padding:0}
.c3-chips{display:flex;gap:4px;padding:2px 10px 5px;overflow-x:auto;scrollbar-width:none;flex:none}
.c3-side .c3-chip{font-size:10px;padding:1px 7px;border-radius:9px;background:var(--c3-side2);white-space:nowrap;border:1px solid var(--c3-line)}
.c3-chip i{font-style:normal;color:var(--c3-muted);margin-left:3px}
.c3-side .c3-chip.c3-on{background:#e8e8e8;color:#111;border-color:#e8e8e8;font-weight:700}.c3-chip.c3-on i{color:#444}
.c3-colh{display:flex;font-size:8.5px;letter-spacing:.05em;color:var(--c3-faint);text-transform:uppercase;padding:2px 8px 2px 10px;border-bottom:1px solid var(--c3-line)}
.c3-colh .c1{flex:1}.c3-colh .c2{width:30px;text-align:right}.c3-colh .c3{width:40px;text-align:right}.c3-colh .c4{width:32px;text-align:right}
.c3-list{flex:1 1 0;min-height:0;overflow-y:auto;padding:1px 0 4px}
.c3-row{display:flex;align-items:center;height:21px;padding-right:8px;cursor:pointer;flex:none}
.c3-row:hover{background:var(--c3-side2)}
.c3-car{width:11px;flex:none;text-align:center;font-size:8px;color:var(--c3-muted)}
.c3-sym{width:12px;flex:none;text-align:center;color:var(--c3-faint);font-size:12px}
.c3-nm{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-left:3px}
.c3-sev,.c3-nosev{width:6px;height:6px;border-radius:3px;flex:none;margin:0 4px 0 2px}.c3-nosev{height:auto;font-size:9px;color:var(--c3-faint);text-align:center}
.c3-sev-error{background:var(--c3-err)}.c3-sev-warn{background:var(--c3-warn)}.c3-sev-ok{background:var(--c3-ok)}.c3-sev-info{background:var(--c3-info)}.c3-sev-quiet{background:#4a4c50}
.c3-cnt{width:30px;text-align:right;font-size:10px;color:var(--c3-muted);flex:none}
.c3-unr{width:40px;text-align:right;flex:none}
.c3-age{width:32px;text-align:right;font-size:9.5px;color:var(--c3-faint);font-variant-numeric:tabular-nums;flex:none}
.c3-pill{display:inline-block;background:#3a3d42;color:var(--c3-bright);font-weight:700;font-size:9.5px;border-radius:8px;padding:0 5px;line-height:14px;min-width:14px;text-align:center}
.c3-pill.c3-alert{background:var(--c3-mention)}
.c3-fold .c3-nm{font-size:12px;color:var(--c3-muted);font-weight:700}.c3-fold.c3-un .c3-nm{color:var(--c3-bright)}
.c3-path{font-weight:400;color:var(--c3-faint);font-size:9.5px;margin-left:4px}
.c3-ch .c3-nm{font-size:12.5px;color:var(--c3-muted)}.c3-ch.c3-un .c3-nm,.c3-ch.c3-un .c3-sym{color:var(--c3-bright);font-weight:700}
.c3-row.c3-active{background:var(--c3-active);border-radius:4px;margin-right:4px}.c3-active .c3-nm,.c3-active .c3-sym,.c3-active .c3-age,.c3-active .c3-cnt{color:#fff!important}
.c3-ch.c3-mute{opacity:.5}
.c3-prev{height:13px;font-size:9.5px;color:var(--c3-faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-right:10px;margin-top:-3px}
.c3-foot{font-size:9px;color:var(--c3-faint);padding:2px 10px;border-top:1px solid var(--c3-line);display:flex;justify-content:space-between}
.c3-tabbar{display:none;height:40px;border-top:1px solid var(--c3-line);justify-content:space-around;align-items:center;font-size:9px;color:var(--c3-muted)}
.c3-tabbar b{display:block;font-size:14px;font-weight:400}.c3-tabbar .c3-on{color:var(--c3-bright)}
.c3-overlay{position:fixed;inset:0;z-index:2000;background:rgba(0,0,0,.6);-webkit-touch-callout:none;user-select:none}
.c3-sheet{position:absolute;left:0;right:0;bottom:0;max-height:80vh;display:flex;flex-direction:column;background:var(--c3-side2);color:var(--c3-bright);border-radius:12px 12px 0 0;padding:4px 0 10px;font-size:13px}
.c3-scroll{overflow-y:auto}
.c3-grab{width:32px;height:3px;background:#5a5c60;border-radius:3px;margin:3px auto 7px}
.c3-sh-head{display:flex;gap:8px;align-items:center;padding:0 14px 6px}
.c3-tile{width:28px;height:28px;border-radius:6px;background:#2f3136;display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:700;flex:none}
.c3-sh-title{font-weight:900;font-size:13.5px}.c3-sh-sub{font-size:10px;color:var(--c3-muted)}
.c3-state{display:flex;flex-wrap:wrap;gap:4px;padding:0 14px 6px}.c3-state span{background:#2f3136;color:var(--c3-text);border-radius:4px;padding:0 6px;font-size:10px}
.c3-stats{display:grid;grid-template-columns:repeat(4,1fr);gap:1px;background:var(--c3-line);margin:0 14px 6px;border-radius:6px;overflow:hidden}
.c3-stats div{background:#1d2024;padding:4px 5px;text-align:center;font-size:9px;color:var(--c3-muted)}.c3-stats b{display:block;font-size:12px;color:var(--c3-bright)}
.c3-acts+.c3-acts{border-top:6px solid #3a3d42}
.c3-acts.c3-grid{display:grid;grid-template-columns:1fr 1fr}
.c3-sheet .c3-act{display:flex;gap:8px;align-items:center;width:100%;padding:7px 14px;font-size:12.5px;text-align:left;border-top:1px solid var(--c3-line)}
.c3-grid .c3-act:nth-child(odd){border-right:1px solid var(--c3-line)}
.c3-act:hover{background:#2f3136!important}.c3-ico{width:14px;text-align:center;color:var(--c3-muted);font-size:12px}
.c3-sheet .c3-destructive,.c3-destructive,.c3-destructive .c3-ico{color:var(--c3-err)!important}
@media (min-width:769px){.c3-overlay{background:rgba(0,0,0,.25)}.c3-sheet{right:auto;bottom:auto;width:310px;border-radius:10px;box-shadow:0 8px 32px rgba(0,0,0,.5)}.c3-grab{display:none}}
@media (max-width:768px){.c3-tabbar{display:flex}.c3-row{height:26px}}
.c3-det{height:100%;overflow-y:auto;background:var(--c3-side);color:var(--c3-text);padding-bottom:12px;font-size:12px}
.c3-det h2{margin:6px 12px 0;font-size:16px;color:var(--c3-bright);font-weight:900}
.c3-detpath{margin:0 12px 6px;font-size:10.5px;color:var(--c3-muted)}
.c3-btns{display:flex;gap:5px;padding:0 12px 6px}.c3-det .c3-btns button{flex:1;border:1px solid var(--c3-line);border-radius:6px;padding:3px 0;font-size:9.5px}.c3-btns b{display:block;font-size:12px;font-weight:400}
.c3-tabs{display:flex;gap:12px;padding:0 12px;border-bottom:1px solid var(--c3-line);overflow-x:auto}
.c3-det .c3-tabs button{padding:5px 0;color:var(--c3-muted);font-size:11.5px;white-space:nowrap}.c3-det .c3-tabs button.c3-on{color:var(--c3-bright);font-weight:700;border-bottom:2px solid var(--c3-bright)}
.c3-kv{margin:6px 10px 0;border:1px solid var(--c3-line);border-radius:7px;overflow:hidden;font-size:11px}
.c3-kvrow{display:flex;border-bottom:1px solid var(--c3-line);cursor:pointer}
.c3-kvrow .k{width:78px;flex:none;padding:3px 7px;color:var(--c3-muted);background:#1d2024;font-weight:700;font-size:10px}
.c3-kvrow .v{flex:1;padding:3px 7px;word-break:break-word;white-space:pre-wrap}.c3-link,.c3-kvrow a{color:#1d9bd1}
.c3-chart{margin:6px 10px 0;border:1px solid var(--c3-line);border-radius:7px;padding:5px 7px;font-size:9.5px;color:var(--c3-muted)}
.c3-bars{display:flex;align-items:flex-end;gap:2px;height:40px;margin-top:3px}.c3-bars span{flex:1;background:#3a3d42;border-radius:1px 1px 0 0}.c3-bars span.e{background:var(--c3-err)}
.c3-poll{max-width:420px;border:1px solid rgba(var(--center-channel-color-rgb),.16);border-radius:8px;padding:8px 10px;margin:4px 0}
.c3-q{font-weight:700}.c3-muted{display:block;font-size:11px;opacity:.64}
.c3-poll .c3-opt{display:flex;gap:8px;width:100%;text-align:left;padding:5px 0;align-items:flex-start}.c3-poll .c3-opt:disabled{cursor:default}
.c3-mark{width:34px;flex:none;font-size:11px;font-weight:700;text-align:center}
.c3-circle{display:inline-block;width:16px;height:16px;border:2px solid var(--button-bg);border-radius:8px;line-height:12px;font-size:11px}.c3-circle.c3-square{border-radius:4px}.c3-ticked{background:var(--button-bg);color:var(--button-color)}
.c3-optbody{flex:1;min-width:0}.c3-optbody>span{display:block}.c3-track{height:4px;border-radius:2px;background:rgba(var(--center-channel-color-rgb),.08);margin-top:3px}.c3-track span{display:block;height:4px;border-radius:2px;background:var(--button-bg)}
.c3-check{width:14px;color:var(--button-bg);font-weight:700}
.c3-poll .c3-vote{background:var(--button-bg);color:var(--button-color);border-radius:4px;padding:4px 14px;font-weight:600}
.c3-poll .c3-add{color:var(--link-color);font-weight:600;padding:4px 0}
/* #2082 the group rail and the All feed */
body.c3-railed #app-content{padding-left:76px}
.c3-rail{position:fixed;width:76px;z-index:4;overflow-y:auto;background:var(--c3-side);color:var(--c3-text);display:flex;flex-direction:column;align-items:stretch;font-size:10px;border-right:1px solid var(--c3-line)}
.c3-rail-name{text-align:center;padding:6px 4px;font-weight:700;color:var(--c3-muted)}
.c3-rail button{position:relative;background:none;border:0;color:inherit;padding:6px 3px;margin:2px 4px;border-radius:10px;display:flex;flex-direction:column;align-items:center;gap:3px;flex:none}
.c3-rail button.c3-on{background:var(--c3-active);color:#fff}.c3-rail .g{font-size:17px}.c3-rail .d{position:absolute;top:6px;left:12px;width:9px;height:9px;border-radius:5px;background:var(--c3-mention)}.c3-rail .c3-pill{position:absolute;top:4px;left:8px}
.c3-feed{position:fixed;z-index:4;display:flex;flex-direction:column;background:var(--center-channel-bg);color:var(--center-channel-color)}
.c3-feed-list{flex:1;overflow-y:auto;display:flex;flex-direction:column;padding:8px 12px}.c3-fp{padding:6px 0}.c3-fp>button{background:none;border:0;padding:0;font-size:11px;color:inherit;opacity:.75;text-align:left}.c3-feed-hint{text-align:center;opacity:.64;margin:8px}
/* #2405 the full pages */
.c3-page{position:fixed;inset:0;z-index:1040;display:flex;flex-direction:column;background:var(--c3-side);color:var(--c3-text);font-size:13px}
@media (min-width:769px){.c3-page{left:auto;width:420px;box-shadow:-8px 0 32px rgba(0,0,0,.45)}}
.c3-page button,.c3-servers-icon{font:inherit;color:inherit;background:none;border:0;cursor:pointer}
.c3-ph{display:flex;gap:10px;align-items:center;padding:10px 12px;border-bottom:1px solid var(--c3-line);color:var(--c3-bright)}
.c3-pb{flex:1;overflow-y:auto;padding:8px 12px 24px}
.c3-pb h3{color:var(--c3-bright);font-size:13px;margin:16px 0 6px;display:flex;justify-content:space-between}
.c3-pb .c3-kv{margin:0 0 8px}.c3-pb .c3-kvrow{cursor:default}
.c3-page .c3-srow{display:flex;gap:10px;align-items:center;width:100%;text-align:left;padding:8px 0;border-bottom:1px solid var(--c3-line)}
.c3-srow>span:nth-child(2){flex:1;min-width:0}.c3-srow b,.c3-srow i{display:block}.c3-srow i,.c3-tag{font-style:normal;font-size:10.5px;color:var(--c3-muted)}
.c3-dot{width:9px;height:9px;border-radius:5px;flex:none;background:#6e6f72}.c3-dot.c3-up{background:var(--c3-ok)}.c3-dot.c3-down{background:var(--c3-err)}
.c3-page .c3-primary{display:inline-block;background:var(--c3-active);color:#fff;border-radius:6px;padding:6px 14px;margin:8px 8px 0 0}
.c3-field{display:block;margin-top:8px;font-size:11px;color:var(--c3-muted)}.c3-field input,.c3-field select{display:block;width:100%;margin-top:2px;background:var(--c3-side2);color:var(--c3-bright);border:1px solid var(--c3-line);border-radius:6px;padding:6px 8px;font-size:13px}
.c3-check-row{display:flex;gap:8px;align-items:center;margin-top:10px}.c3-err{color:var(--c3-err);margin-top:6px}
.c3-me{display:flex;gap:10px;align-items:center;margin-bottom:8px}.c3-me img{width:44px;height:44px;border-radius:8px}.c3-me b,.c3-me i{display:block}.c3-me b{color:var(--c3-bright);font-size:15px}
.c3-page .c3-item{display:block;width:100%;text-align:left;padding:8px 0;border-bottom:1px solid var(--c3-line)}
.c3-page .c3-btns{padding:0}.c3-page .c3-btns button{flex:1;border:1px solid var(--c3-line);border-radius:6px;padding:4px 0}
.c3-page .c3-bar{display:grid;grid-template-columns:minmax(90px,40%) 1fr 34px;gap:8px;align-items:center;width:100%;text-align:left;padding:3px 0}
.c3-bar .l{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-weight:700;color:var(--c3-bright)}.c3-bar.c3-child .l{font-weight:400;color:var(--c3-text);padding-left:12px}
.c3-bar .t{height:9px}.c3-bar .t span{display:block;height:9px;border-radius:0 4px 4px 0;background:var(--c3-info)}.c3-bar .n{text-align:right;font-variant-numeric:tabular-nums}
.c3-table{width:100%;font-size:12px}.c3-table td,.c3-table th{padding:3px 6px;border-bottom:1px solid var(--c3-line);text-align:left}
.c3-totals{display:flex;justify-content:space-between;align-items:center}
.c3-servers{flex:none;max-height:30vh;overflow-y:auto;border-bottom:1px solid var(--c3-line);padding:3px 6px}
.c3-srv{display:flex;align-items:center;border-radius:6px}.c3-srv.c3-on{background:var(--c3-side2)}
.c3-side .c3-srv button{display:flex;align-items:center;gap:6px;min-height:28px;padding:0 6px}.c3-side .c3-srv button:first-child{flex:1;min-width:0;text-align:left}
.c3-srv b{color:var(--c3-bright);font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.c3-srv i{margin-left:auto;font-style:normal;font-size:9.5px;color:var(--c3-muted);white-space:nowrap}
.c3-acct{list-style:none;display:block;padding:6px 14px;border-top:1px solid rgba(127,127,127,.3);text-align:left;white-space:normal;min-width:260px;max-width:100vw}
.c3-acct h3{font-size:12px;text-transform:uppercase;margin:8px 0 4px;color:inherit}.c3-acct button{font:inherit;color:inherit;background:none;border:0;cursor:pointer}
.c3-acct .c3-srow{display:flex;gap:8px;align-items:center;width:100%;text-align:left;padding:4px 0}.c3-acct .c3-srow i{display:block;font-size:11px;opacity:.7}.c3-acct .c3-tag{margin-left:auto}
.c3-acct .c3-bar{display:grid;grid-template-columns:minmax(90px,40%) 1fr 34px;gap:8px;align-items:center;width:100%;text-align:left;padding:3px 0}
.c3-acct .c3-bar .l,.c3-acct .c3-bar.c3-child .l{color:inherit}
/* #2457 the free-edition notice of the menus and the header */
.MenuStartTrial,[id$="editionMenuItem"],.globalHeader-leftControls-productBranding-freeEdition{display:none!important}
/* the poll and check list components replace the bridge's button attachment */
.post:has(.c3-poll) .attachment__list,.post:has(.c3-poll) .attachment{display:none!important}
`;
