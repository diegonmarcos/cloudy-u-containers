<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex">
<title>403 — Border Fence</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:#0a0a0f;color:#c0c0c0;font-family:'Courier New',monospace;min-height:100vh;display:flex;align-items:flex-start;justify-content:center;overflow-x:hidden;position:relative;padding:1rem 0}
.stars{position:fixed;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:0}
.star{position:absolute;border-radius:50%;background:#fff;animation:twinkle var(--d,3s) ease-in-out infinite alternate}
@keyframes twinkle{0%{opacity:.1}100%{opacity:.8}}
.container{position:relative;z-index:1;text-align:center;padding:2rem 1rem;max-width:640px;width:100%}
.code{font-size:clamp(5rem,15vw,10rem);font-weight:bold;background:linear-gradient(135deg,#ff6b6b,#845ef7,#339af0);-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;line-height:1;animation:glitch 4s ease-in-out infinite}
@keyframes glitch{0%,90%,100%{transform:translate(0)}92%{transform:translate(-3px,1px)}94%{transform:translate(3px,-1px)}96%{transform:translate(-1px,2px)}98%{transform:translate(2px,-2px)}}
.ascii{color:#339af0;font-size:clamp(.45rem,1.2vw,.8rem);line-height:1.2;margin:1.5rem 0;opacity:.7;white-space:pre;overflow-x:auto}
.msg{font-size:1.05rem;color:#868e96;margin:1rem 0;line-height:1.6}
.msg em{color:#ff6b6b;font-style:normal}
.msg b{color:#51cf66;font-weight:normal}
a{color:#339af0;text-decoration:none;border-bottom:1px dashed #339af0;transition:color .2s}
a:hover{color:#845ef7;border-color:#845ef7}
.panel{margin-top:1.5rem;text-align:left;font-size:.75rem;padding:1rem;border:1px solid #1a1a2e;border-radius:4px;background:#0d0d15;line-height:1.7}
.head{display:flex;align-items:center;gap:.5rem;margin-bottom:.75rem}
.dot{width:10px;height:10px;border-radius:50%;flex-shrink:0}
.dot.red{background:#ff6b6b}.dot.green{background:#51cf66}.dot.blue{background:#339af0}.dot.yellow{background:#fcc419}
.name{color:#c0c0c0;font-weight:bold}
.tag{color:#868e96;margin-left:auto;font-size:.7rem}
.kv{display:grid;grid-template-columns:7.5rem 1fr;gap:.15rem .75rem;word-break:break-all}
.kv span:nth-child(odd){color:#495057}
.kv .v{color:#339af0}.kv .bad{color:#ff6b6b}
.ok{color:#51cf66}.warn{color:#fcc419}.err{color:#ff6b6b}.dim{color:#495057}
.log>div:not(.head){padding-left:4.2rem;text-indent:-4.2rem}
ul{list-style:none}
li{padding-left:1.1rem;text-indent:-1.1rem;margin:.2rem 0}
li::before{content:"› ";color:#845ef7}
.chips{display:flex;flex-wrap:wrap;gap:.3rem;margin:.4rem 0 .2rem}
.chip{border:1px solid #1a1a2e;border-radius:3px;padding:.05rem .35rem;font-size:.65rem;color:#868e96;background:#08080d}
.chip.ok{color:#51cf66;border-color:#51cf6640}
.chip.no{color:#ff6b6b;border-color:#ff6b6b40}
.map{width:100%;height:auto;display:block;margin:.25rem 0 .5rem}
.map path{fill:none;stroke-linecap:round;stroke-width:.72;stroke-dasharray:0 1}
.maps{display:grid;grid-template-columns:1fr;gap:.5rem}
@media(min-width:620px){.maps{grid-template-columns:3fr 2fr;align-items:center}}
.cap{font-size:.62rem;color:#495057;text-align:center;margin-top:-.25rem}
.map .land{stroke:#2a2a40}
.map .ok{stroke:#51cf66}
.legend{display:flex;gap:1rem;flex-wrap:wrap;font-size:.65rem;color:#868e96}
.legend i{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:.35rem;vertical-align:middle}
.btns{display:flex;gap:.5rem;flex-wrap:wrap;margin-top:.5rem}
.btn{font-family:'Courier New',monospace;font-size:.75rem;padding:.45rem .8rem;border:1px solid;border-radius:3px;border-bottom-style:solid}
.btn.go{color:#51cf66;border-color:#51cf66}.btn.go:hover{background:#51cf661a}
.btn.alt{color:#339af0;border-color:#339af0}.btn.alt:hover{background:#339af01a}
.prompt{margin-top:2rem;font-size:.9rem;color:#495057}
.prompt span{color:#51cf66;animation:blink 1s step-end infinite}
@keyframes blink{0%,50%{opacity:1}51%,100%{opacity:0}}
.foot{margin-top:1.25rem;font-size:.65rem;color:#495057}
h2{font-size:.8rem;color:#c0c0c0;margin:0 0 .5rem;font-weight:bold}
</style>
</head>
<body>
<div class="stars" id="stars"></div>
<div class="container">
<div class="code">403</div>
<pre class="ascii">
  .   *    .  #===#===#===#  .    *
 *   |   |   |   |   |   |   |  .
.  --+---+---+-[ X ]-+---+---+-- *
 *   |   |   |   |   |   |   |
  .  #===#===#===#===#===#===#  .
</pre>
<p class="msg">
You've reached the <em>border fence</em>.<br>
This door only opens from <b>Europe</b> and the <b>United States</b>.
</p>

<div class="panel">
<div class="head"><span class="dot red"></span><span class="name">your request</span><span class="tag">refused &middot; HTTP 403</span></div>
<div class="kv">
<span>requested</span><span class="v" id="req-url">https://{http.request.host}{geo_uri}</span>
<span>your address</span><span class="v">{client_ip}</span>
<span>country</span><span class="bad">outside the allowed list, or unknown</span>
<span>checked at</span><span class="v">{time.now.http}</span>
</div>
</div>

<div class="panel log">
<div class="head"><span class="dot blue"></span><span class="name">route trace</span><span class="tag">what happened, step by step</span></div>
<div><span class="ok">[OK]</span>&nbsp;&nbsp; DNS &mdash; the name resolved to our public edge</div>
<div><span class="ok">[OK]</span>&nbsp;&nbsp; TLS &mdash; encrypted connection to our edge proxy (Caddy)</div>
<div><span class="ok">[OK]</span>&nbsp;&nbsp; GEO &mdash; your IP looked up in an offline country database on the edge itself; nothing was sent anywhere</div>
<div><span class="err">[ERR]</span>&nbsp; FENCE &mdash; that country is not on the list, so the request stopped here, before any sign-in page or app</div>
</div>

<div class="panel">
<div class="head"><span class="dot green"></span><span class="name">where the door opens</span><span class="tag">allowed countries in green</span></div>
<div class="maps"><div><svg class="map" viewBox="-1 -1 182 73" role="img" aria-label="World map: allowed countries highlighted"><path class="land" d="M45.5 1h12.1M60.5 1h2.1M64.5 1h12.1M78.5 1h0.1M42 2h12.1M57 2h24.1M137 2h2.1M34.5 3h0.1M39.5 3h0.1M41.5 3h0.1M47.5 3h3.1M53.5 3h26.1M29 4h0.1M32 4h1.1M36 4h0.1M39 4h2.1M44 4h0.1M60 4h20.1M120 4h3.1M137 4h9.1M159 4h2.1M28.5 5h3.1M43.5 5h0.1M62.5 5h17.1M117.5 5h1.1M133.5 5h11.1M28 6h1.1M31 6h4.1M37 6h0.1M40 6h1.1M45 6h7.1M63 6h15.1M116 6h1.1M125 6h1.1M129 6h25.1M160 6h4.1M24.5 7h0.1M26.5 7h0.1M31.5 7h8.1M42.5 7h1.1M47.5 7h2.1M51.5 7h4.1M63.5 7h15.1M124.5 7h1.1M127.5 7h42.1M175.5 7h0.1M2 8h5.1M20 8h84.1M111 8h1.1M114 8h1.1M127 8h0.1M0.5 9h0.1M5.5 9h0.1M20.5 9h84.1M107.5 9h2.1M20 10h25.1M47 10h2.1M54 10h3.1M65 10h4.1M106 10h73.1M20.5 11h22.1M51.5 11h2.1M65.5 11h3.1M105.5 11h65.1M172.5 11h5.1M21 12h21.1M52 12h3.1M105 12h62.1M171 12h1.1M24.5 13h19.1M51.5 13h7.1M104.5 13h55.1M169.5 13h1.1M25 14h21.1M52 14h7.1M104 14h54.1M168 14h3.1M23.5 15h0.1M25.5 15h23.1M50.5 15h10.1M102.5 15h57.1M168.5 15h1.1M27 16h22.1M51 16h11.1M102 16h3.1M108 16h53.1M169 16h0.1M26.5 17h0.1M28.5 17h28.1M61.5 17h0.1M109.5 17h50.1M161.5 17h0.1M47 18h10.1M61 18h2.1M110 18h49.1M161 18h0.1M48.5 19h6.1M56.5 19h1.1M59.5 19h0.1M109.5 19h4.1M117.5 19h41.1M49 20h2.1M57 20h0.1M110 20h3.1M116 20h41.1M161 20h1.1M48.5 21h0.1M103.5 21h0.1M107.5 21h0.1M111.5 21h2.1M116.5 21h38.1M160.5 21h0.1M104 22h10.1M117 22h32.1M151 22h2.1M160 22h0.1M103.5 23h11.1M117.5 23h31.1M152.5 23h1.1M91 24h4.1M109 24h41.1M154 24h0.1M158 24h2.1M86.5 25h8.1M108.5 25h41.1M155.5 25h1.1M32 26h1.1M86 26h11.1M100 26h2.1M108 26h42.1M32.5 27h0.1M34.5 27h3.1M85.5 27h28.1M115.5 27h35.1M33 28h0.1M35 28h5.1M84 28h30.1M116 28h34.1M35.5 29h5.1M83.5 29h23.1M108.5 29h6.1M119.5 29h30.1M35 30h0.1M37 30h4.1M83 30h24.1M110 30h8.1M124 30h24.1M37.5 31h3.1M50.5 31h0.1M82.5 31h25.1M110.5 31h9.1M125.5 31h9.1M136.5 31h10.1M38 32h3.1M45 32h1.1M52 32h0.1M82 32h26.1M111 32h7.1M127 32h6.1M137 32h6.1M145 32h0.1M39.5 33h6.1M51.5 33h0.1M56.5 33h0.1M82.5 33h26.1M111.5 33h6.1M127.5 33h4.1M137.5 33h5.1M150.5 33h0.1M42 34h3.1M47 34h0.1M82 34h27.1M112 34h4.1M127 34h3.1M139 34h5.1M150 34h0.1M44.5 35h3.1M82.5 35h28.1M112.5 35h1.1M127.5 35h2.1M139.5 35h5.1M150.5 35h1.1M47 36h1.1M54 36h1.1M82 36h29.1M128 36h1.1M142 36h2.1M47.5 37h0.1M52.5 37h6.1M83.5 37h31.1M128.5 37h1.1M139.5 37h0.1M142.5 37h0.1M149.5 37h0.1M151.5 37h0.1M51 38h9.1M84 38h31.1M130 38h0.1M140 38h0.1M152 38h1.1M51.5 39h9.1M62.5 39h0.1M85.5 39h5.1M92.5 39h21.1M140.5 39h0.1M148.5 39h0.1M152.5 39h0.1M52 40h10.1M95 40h18.1M139 40h0.1M141 40h0.1M147 40h1.1M51.5 41h13.1M95.5 41h17.1M139.5 41h2.1M146.5 41h2.1M50 42h14.1M95 42h16.1M140 42h1.1M145 42h3.1M150 42h0.1M154 42h0.1M50.5 43h17.1M95.5 43h15.1M140.5 43h1.1M145.5 43h2.1M150.5 43h0.1M156.5 43h0.1M158.5 43h1.1M50 44h20.1M96 44h13.1M142 44h0.1M150 44h1.1M158 44h4.1M49.5 45h22.1M96.5 45h12.1M143.5 45h0.1M159.5 45h5.1M167.5 45h0.1M51 46h21.1M97 46h12.1M146 46h1.1M159 46h2.1M163 46h1.1M51.5 47h20.1M97.5 47h12.1M164.5 47h0.1M52 48h19.1M97 48h13.1M157 48h1.1M161 48h0.1M52.5 49h18.1M96.5 49h13.1M114.5 49h0.1M153.5 49h0.1M155.5 49h2.1M161.5 49h0.1M53 50h17.1M96 50h14.1M113 50h1.1M153 50h5.1M161 50h1.1M55.5 51h14.1M96.5 51h11.1M112.5 51h2.1M151.5 51h11.1M55 52h14.1M97 52h10.1M113 52h1.1M150 52h14.1M55.5 53h13.1M97.5 53h10.1M112.5 53h1.1M147.5 53h17.1M55 54h11.1M98 54h9.1M112 54h1.1M147 54h18.1M55.5 55h10.1M97.5 55h8.1M147.5 55h19.1M55 56h10.1M98 56h8.1M148 56h18.1M54.5 57h10.1M99.5 57h5.1M148.5 57h18.1M55 58h9.1M100 58h4.1M148 58h6.1M157 58h9.1M54.5 59h8.1M99.5 59h1.1M148.5 59h1.1M159.5 59h6.1M54 60h7.1M160 60h5.1M177 60h0.1M53.5 61h7.1M160.5 61h1.1M163.5 61h0.1M177.5 61h1.1M54 62h4.1M178 62h0.1M53.5 63h4.1M163.5 63h0.1M176.5 63h0.1M54 64h3.1M175 64h1.1M53.5 65h2.1M173.5 65h1.1M53 66h4.1M52.5 67h3.1M53 68h2.1M53.5 69h2.1"/><path class="ok" d="M98 2h0.1M100 2h3.1M97.5 3h1.1M101.5 3h0.1M9.5 7h9.1M100.5 7h4.1M8 8h11.1M6.5 9h13.1M10 10h9.1M79 10h2.1M95 10h5.1M102 10h3.1M7.5 11h12.1M93.5 11h5.1M101.5 11h3.1M7 12h6.1M15 12h0.1M19 12h1.1M93 12h6.1M102 12h0.1M11.5 13h1.1M23.5 13h0.1M87.5 13h0.1M96.5 13h1.1M102.5 13h1.1M10 14h0.1M24 14h0.1M88 14h0.1M95 14h2.1M101 14h2.1M85.5 15h1.1M89.5 15h0.1M94.5 15h7.1M86 16h0.1M88 16h2.1M93 16h8.1M106 16h1.1M90.5 17h18.1M28 18h18.1M88 18h21.1M28.5 19h19.1M55.5 19h0.1M89.5 19h15.1M28 20h20.1M52 20h3.1M90 20h6.1M98 20h6.1M28.5 21h19.1M49.5 21h5.1M85.5 21h6.1M94.5 21h0.1M96.5 21h1.1M100.5 21h2.1M28 22h24.1M86 22h4.1M98 22h0.1M100 22h2.1M29.5 23h22.1M86.5 23h3.1M96.5 23h1.1M101.5 23h0.1M30 24h22.1M31.5 25h19.1M34 26h15.1M38.5 27h6.1M47.5 27h1.1M41 28h0.1M49 28h0.1M49.5 29h0.1M63 40h1.1"/></svg><div class="cap">world</div></div><div><svg class="map" viewBox="-1 -1 84.3529 46.7059" role="img" aria-label="Europe: allowed countries highlighted"><path class="land" d="M0 0h2.1M0.5 1h81.1M0 2h0.1M0.5 3h0.1M65.5 3h2.1M0 4h53.1M56 4h7.1M75 4h7.1M0.5 5h48.1M57.5 5h7.1M77.5 5h3.1M0 6h48.1M58 6h5.1M68 6h0.1M78 6h3.1M0.5 7h46.1M58.5 7h6.1M70.5 7h7.1M0 8h46.1M55 8h9.1M71 8h5.1M65.5 9h5.1M74.5 9h7.1M66 10h16.1M66.5 11h15.1M65 12h17.1M63.5 13h18.1M65 14h17.1M62.5 15h19.1M62 16h20.1M62.5 17h19.1M63 18h19.1M62.5 19h19.1M55 20h1.1M61 20h21.1M60.5 21h21.1M58 22h24.1M57.5 23h24.1M62 24h3.1M70 24h12.1M71.5 25h10.1M75 26h7.1M76.5 27h5.1M77 28h5.1M74.5 29h7.1M74 30h8.1M68.5 31h2.1M74.5 31h7.1M69 32h1.1M74 32h8.1M76.5 33h5.1M78 34h4.1M78.5 35h3.1M61 36h1.1M67 36h5.1M79 36h3.1M63.5 37h18.1M61 38h21.1M61.5 39h20.1M62 40h20.1M40.5 41h0.1M62.5 41h19.1M31 42h10.1M64 42h0.1M68 42h1.1M72 42h10.1M22.5 43h0.1M28.5 43h13.1M69.5 43h0.1M72.5 43h9.1M22 44h19.1M72 44h10.1"/><path class="ok" d="M56 2h0.1M58 2h0.1M60 2h5.1M50.5 3h14.1M54 4h1.1M49.5 5h7.1M49 6h8.1M47.5 7h10.1M47 8h7.1M4.5 9h7.1M42.5 9h12.1M58.5 9h6.1M7 10h0.1M40 10h1.1M43 10h9.1M56 10h9.1M38.5 11h11.1M54.5 11h11.1M36 12h13.1M55 12h9.1M35.5 13h14.1M55.5 13h7.1M28 14h0.1M37 14h14.1M56 14h2.1M35.5 15h15.1M57.5 15h4.1M22 16h0.1M24 16h1.1M37 16h2.1M43 16h6.1M56 16h0.1M58 16h3.1M23.5 17h3.1M41.5 17h0.1M43.5 17h5.1M51.5 17h0.1M55.5 17h0.1M58.5 17h3.1M23 18h3.1M40 18h1.1M45 18h4.1M55 18h7.1M24.5 19h2.1M39.5 19h1.1M43.5 19h0.1M45.5 19h0.1M54.5 19h7.1M20 20h2.1M24 20h3.1M40 20h1.1M44 20h0.1M57 20h3.1M18.5 21h3.1M26.5 21h2.1M40.5 21h1.1M43.5 21h2.1M47.5 21h12.1M19 22h3.1M25 22h4.1M37 22h20.1M18.5 23h3.1M25.5 23h5.1M35.5 23h21.1M18 24h1.1M25 24h5.1M35 24h26.1M66 24h3.1M24.5 25h3.1M31.5 25h39.1M31 26h43.1M28.5 27h47.1M25 28h51.1M26.5 29h47.1M28 30h37.1M67 30h4.1M28.5 31h16.1M46.5 31h17.1M28 32h15.1M47 32h16.1M28.5 33h10.1M41.5 33h2.1M47.5 33h15.1M19 34h14.1M42 34h3.1M50 34h12.1M19.5 35h13.1M40.5 35h0.1M43.5 35h3.1M52.5 35h9.1M20 36h12.1M45 36h3.1M53 36h7.1M19.5 37h10.1M39.5 37h1.1M47.5 37h3.1M52.5 37h4.1M19 38h10.1M33 38h0.1M40 38h0.1M53 38h3.1M18.5 39h11.1M48.5 39h0.1M54.5 39h1.1M19 40h9.1M45 40h3.1M55 40h1.1M19.5 41h7.1M46.5 41h0.1M55.5 41h0.1M59.5 41h0.1M23 42h0.1M57.5 43h0.1"/></svg><div class="cap">Europe, zoomed</div></div></div>
<div class="legend"><span><i style="background:#51cf66"></i>allowed</span><span><i style="background:#2a2a40"></i>fenced</span></div>
</div>

<div class="panel">
<h2>How the fence works</h2>
<ul>
<li>Every request to a private service is matched by its <b class="ok">IP address</b> to a country, using the DB-IP Lite country database. The database is pinned, checked by checksum and refreshed monthly; the lookup runs offline on the edge.</li>
<li><span class="ok">Allowed:</span> the EU-27, Iceland, Liechtenstein and Norway, the UK and the Crown dependencies, Switzerland, the other European countries and territories, and the United States.</li>
<li><span class="err">Not allowed:</span> every other country. Russia and Belarus are excluded on purpose (sanctioned, high abuse), and so are Turkey, Georgia, Armenia and Azerbaijan (transcontinental).</li>
<li><span class="warn">Unknown address</span> (the database cannot place it): refused. The fence fails closed.</li>
<li><span class="ok">Always exempt:</span> our own WireGuard mesh and tunnel addresses, wherever you are.</li>
</ul>
<div class="chips">
<span class="chip ok">EU-27</span><span class="chip ok">IS LI NO</span><span class="chip ok">GB GG JE IM</span><span class="chip ok">CH</span><span class="chip ok">AD AL AX BA FO GI MC MD ME MK RS SJ SM UA VA XK</span><span class="chip ok">US</span><span class="chip no">RU BY</span><span class="chip no">TR GE AM AZ</span>
</div>
</div>

<div class="panel">
<h2>What is fenced, what is open</h2>
<ul>
<li><span class="err">Fenced:</span> sign-in (auth, account, sso), the private apps (c3-pvt, nexus, suite, maps) and the MCP endpoints.</li>
<li><span class="ok">Open worldwide:</span> the public pages &mdash; <a href="https://linktree.diegonmarcos.com">linktree</a>, <a href="https://diegonmarcos.com">diegonmarcos.com</a>, <a href="https://www.diegonmarcos.com">www</a>, <a href="https://search.diegonmarcos.com">search</a> &mdash; and the VPN and Matrix protocol endpoints.</li>
<li><span class="warn">Travelling or on a VPN?</span> Pick a VPN exit in an allowed country, or connect through the WireGuard tunnel, then reload.</li>
</ul>
<div class="btns">
<a class="btn go" href="https://linktree.diegonmarcos.com">open linktree.diegonmarcos.com</a>
<a class="btn alt" href="https://search.diegonmarcos.com">search</a>
<a class="btn alt" href="https://diegonmarcos.com">home</a>
</div>
</div>

<p class="prompt">visitor@edge:~$ <a href="https://linktree.diegonmarcos.com">cd /linktree</a><span>_</span></p>
<p class="foot">IP geolocation by <a href="https://db-ip.com">DB-IP</a>, CC BY 4.0 &middot; map data: Natural Earth via world-atlas (ISC)</p>
</div>
<script>
(function(){
var u=document.getElementById('req-url');if(u&&location.protocol!=='file:')u.textContent=location.href;
var s=document.getElementById('stars'),w=window.innerWidth,h=Math.max(window.innerHeight,document.body.scrollHeight);
for(var i=0;i<80;i++){var d=document.createElement('div');d.className='star';var z=Math.random()*2+1;
d.style.cssText='width:'+z+'px;height:'+z+'px;top:'+Math.random()*h+'px;left:'+Math.random()*w+'px;--d:'+(Math.random()*4+2)+'s';s.appendChild(d);}
})();
</script>
</body>
</html>
