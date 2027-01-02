export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderBookIndex({ siteName = 'LabMate', chapters = [] }) {
  const folderSvg = '<svg class="ico nb-dir-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 19a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1"/><path d="M3 10h18l-1.6 7.4A2 2 0 0 1 17.45 19H5a2 2 0 0 1-2-2z"/></svg>';
  const toRoman = (n) => {
    const map = [[1000,'M'],[900,'CM'],[500,'D'],[400,'CD'],[100,'C'],[90,'XC'],[50,'L'],[40,'XL'],[10,'X'],[9,'IX'],[5,'V'],[4,'IV'],[1,'I']];
    let res = '';
    for (const [val, sym] of map) { while (n >= val) { res += sym; n -= val; } }
    return res || String(n);
  };
  const toAlpha = (n) => {
    let res = '';
    while (n > 0) { n--; res = String.fromCharCode(65 + (n % 26)) + res; n = Math.floor(n / 26); }
    return res;
  };
  const formatMarker = (depth, idx) => {
    if (depth === 0) return `${toRoman(idx)}.`;
    if (depth === 1) return `${toAlpha(idx)}.`;
    if (depth === 2) return `${idx}.`;
    return `${toAlpha(idx).toLowerCase()})`;
  };
  const cleanTitle = (t) => String(t).replace(/`([^`]+)`/g, '$1').replace(/^\d+\.\s+/, '').trim();

  const root = { files: [], dirs: new Map() };
  for (const ch of chapters) {
    const parts = ch.dir ? ch.dir.split('/').filter(Boolean) : [];
    let node = root;
    for (const part of parts) {
      if (!node.dirs.has(part)) node.dirs.set(part, { files: [], dirs: new Map() });
      node = node.dirs.get(part);
    }
    node.files.push(ch);
  }

  function renderSectionsTree(sections, baseDepth) {
    if (!sections || sections.length === 0) return '';
    let lv2Count = 0;
    let lv3Count = 0;
    let html = '<ol class="nb-tree">';
    for (const s of sections) {
      const label = cleanTitle(s.text);
      if (s.level === 2) {
        if (lv3Count > 0) { html += '</ol>'; lv3Count = 0; }
        if (lv2Count > 0) html += '</li>';
        lv2Count++;
        const mark = formatMarker(baseDepth, lv2Count);
        html += `<li class="nb-lv2"><span class="nb-mark">${mark}</span> <a href="${escapeHtml(s.href)}">${escapeHtml(label)}</a>`;
      } else if (s.level === 3) {
        if (lv3Count === 0) html += '<ol class="nb-sub">';
        lv3Count++;
        const mark = formatMarker(baseDepth + 1, lv3Count);
        html += `<li class="nb-lv3"><span class="nb-mark">${mark}</span> <a href="${escapeHtml(s.href)}">${escapeHtml(label)}</a></li>`;
      }
    }
    if (lv3Count > 0) html += '</ol>';
    if (lv2Count > 0) html += '</li>';
    html += '</ol>';
    return html;
  }

  function renderNode(node, depth) {
    let counter = 0;
    const blocks = [];

    // 1. Render các file ở cấp hiện tại
    for (const ch of node.files) {
      counter++;
      const mark = formatMarker(depth, counter);
      const secHtml = renderSectionsTree(ch.sections, depth + 1);
      if (depth === 0) {
        blocks.push(`<section class="nb-sec" id="${escapeHtml(ch.id)}">
          ${ch.summary ? `<aside class="nb-margin">- ${escapeHtml(ch.summary)}</aside>` : ''}
          <div class="nb-main">
            <h2 class="nb-h1"><span class="nb-roman">${mark}</span> <a href="${escapeHtml(ch.href)}">${escapeHtml(cleanTitle(ch.title))}</a></h2>
            ${secHtml}
          </div>
        </section>`);
      } else {
        blocks.push(`<li class="nb-lv2" id="${escapeHtml(ch.id)}">
          <span class="nb-mark">${mark}</span> <a href="${escapeHtml(ch.href)}"><strong>${escapeHtml(cleanTitle(ch.title))}</strong></a>
          ${secHtml}
        </li>`);
      }
    }

    for (const [dirName, childNode] of node.dirs.entries()) {
      counter++;
      const mark = formatMarker(depth, counter);
      const inner = renderNode(childNode, depth + 1);
      if (depth === 0) {
        blocks.push(`<section class="nb-sec">
          <div class="nb-main">
            <h2 class="nb-h1"><span class="nb-roman">${mark}</span> ${folderSvg} ${escapeHtml(dirName)}/</h2>
            <ol class="nb-tree">${inner}</ol>
          </div>
        </section>`);
      } else {
        blocks.push(`<li class="nb-lv2">
          <span class="nb-mark">${mark}</span> ${folderSvg} <strong>${escapeHtml(dirName)}/</strong>
          <ol class="nb-sub">${inner}</ol>
        </li>`);
      }
    }

    return blocks.join('\n');
  }

  const bodyHtml = renderNode(root, 0);

  return `<div class="nb-sheet">
    <h1 class="nb-title">${escapeHtml(siteName)} — <span data-i18n="index_title">Mục lục tài liệu</span></h1>
    <p class="nb-intro" data-i18n="index_intro">Sổ tay hướng dẫn đầy đủ — chọn một chương bên dưới hoặc nhảy thẳng tới đề mục bạn cần tra cứu.</p>
    ${bodyHtml}
  </div>`;
}

export function renderDocPage({
  title = 'Documentation',
  description = '',
  contentHtml = '',
  navItems = [],
  tocItems = [],
  searchIndex = [],
  currentSlug = '',
  homeHref = '../index.html',
  repoUrl = 'https://github.com/ScorpioNov2/labmate',
  siteName = 'LabMate',
  lang = 'vi'
}) {
  const metaDescription = description || `${siteName} Documentation`;
  const renderNavItem = (item) => {
    const active = item.slug === currentSlug ? ' active' : '';
    const i18nAttr = item.i18nKey ? ` data-i18n="${escapeHtml(item.i18nKey)}"` : '';
    return `<a class="doc-nav-item${active}" href="${escapeHtml(item.href)}">
      <svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>
      <span class="dni-txt"${i18nAttr}>${escapeHtml(item.title)}</span>
    </a>`;
  };

  function buildNavTree(items) {
    const root = { files: [], dirs: new Map() };
    for (const item of items) {
      const parts = item.dir ? item.dir.split('/').filter(Boolean) : [];
      let node = root;
      for (const part of parts) {
        if (!node.dirs.has(part)) node.dirs.set(part, { files: [], dirs: new Map() });
        node = node.dirs.get(part);
      }
      node.files.push(item);
    }
    const containsActive = (node) =>
      node.files.some(f => f.slug === currentSlug) ||
      [...node.dirs.values()].some(containsActive);

    const renderNode = (node) => [
      ...node.files.map(renderNavItem),
      ...[...node.dirs.entries()].map(([name, child]) =>
        `<details class="doc-nav-group"${containsActive(child) ? ' open' : ''}>
          <summary class="doc-nav-folder">
            <svg class="ico ico-folder-closed" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
            <svg class="ico ico-folder-open" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M5 19a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1"/><path d="M3 10h18l-1.6 7.4A2 2 0 0 1 17.45 19H5a2 2 0 0 1-2-2z"/></svg>
            <span class="dni-txt">${escapeHtml(name)}</span>
          </summary>
          <div class="doc-nav-children">${renderNode(child).join('\n')}</div>
        </details>`
      )
    ];
    return renderNode(root).join('\n');
  }

  const navLinksHtml = buildNavTree(navItems);

  const tocHtml = tocItems.length > 0
    ? `<aside class="doc-toc" aria-label="On this page">
        <div class="toc-card">
          <div class="toc-head">
            <svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>
            <span data-i18n="toc_title">Mục lục</span>
          </div>
          <ul class="toc-list">
            ${tocItems.map(h => `<li class="toc-lv-${h.level}"><a href="#${escapeHtml(h.id)}">${escapeHtml(h.text)}</a></li>`).join('\n')}
          </ul>
        </div>
      </aside>`
    : '';

  const safeSearchJson = JSON.stringify(searchIndex).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="${escapeHtml(lang)}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#F6F0E1" id="meta-theme-color">
<title>${escapeHtml(title)} — ${escapeHtml(siteName)} Docs</title>
<meta name="description" content="${escapeHtml(metaDescription)}">
<meta name="generator" content="labmate-docs-ssg 2">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Cline x1='32' y1='21' x2='32' y2='11' stroke='%2326201A' stroke-width='4' stroke-linecap='round'/%3E%3Ccircle cx='32' cy='8' r='5' fill='%23FFC838' stroke='%2326201A' stroke-width='3'/%3E%3Crect x='8' y='21' width='48' height='34' rx='10' fill='%23FFFDF4' stroke='%2326201A' stroke-width='4'/%3E%3Ccircle cx='24' cy='35' r='4' fill='%2326201A'/%3E%3Ccircle cx='40' cy='35' r='4' fill='%2326201A'/%3E%3Cpath d='M26 44 q6 5 12 0' fill='none' stroke='%2326201A' stroke-width='3.5' stroke-linecap='round'/%3E%3C/svg%3E">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Fraunces:ital,wght@0,600;0,900;1,600;1,900&family=JetBrains+Mono:wght@400;600&family=Caveat:wght@600;700&family=Patrick+Hand&family=Space+Grotesk:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
:root{
    --sidebar-w: 256px;
    --toc-w: 216px;

    --bg:      #F6F0E1;
    --paper:   #FFFDF4;
    --paper2:  #EFE7D2;
    --ink:     #26201A;
    --ink-soft:#83776A;
    --line:    #26201A;
    --shadow:  #26201A;
    --brand:   #E8552F;
    --blue:    #2E5BFF;
    --sun:     #FFC838;
    --danger:  #D7263D;
    --ok:      #178A4C;
    --note:    #FFE08A;
    --note-ink:#26201A;
    --code-bg: #362F28;
    --code-ink:#F2EDE0;
    --code-dim:#8F887A;
    --dot:     rgba(38,32,26,.16);
    --scrim:   rgba(38,32,26,.38);
    --sel-bg:  #E8552F;
    --sel-ink: #FFFDF4;
    --font-ui: 'Space Grotesk', ui-sans-serif, system-ui, 'Segoe UI', sans-serif;
    --font-display: 'Fraunces', Georgia, 'Times New Roman', serif;
    --font-hand: 'Patrick Hand', 'Segoe Script', cursive;
    --font-mono: 'JetBrains Mono', ui-monospace, Consolas, monospace;
}
body.dark{
    --bg:      #1F261E;
    --paper:   #2A3128;
    --paper2:  #232A22;
    --ink:     #F1ECE0;
    --ink-soft:#A0A898;
    --line:    #EFEAD9;
    --shadow:  #10160F;
    --brand:   #FF6A45;
    --blue:    #8FB0FF;
    --sun:     #8b6e25;
    --danger:  #FF5C6C;
    --ok:      #37D077;
    --note:    #333827;
    --note-ink:#EBE8D8;
    --code-bg: #222C23;
    --code-ink:#EDE9DC;
    --code-dim:#79806F;
    --sel-bg:  #FF6A45;
    --sel-ink: #FFFDF4;
    --dot:     rgba(239,234,217,.13);
    --scrim:   rgba(0,0,0,.5);
}

*{ box-sizing:border-box; }
html{ scroll-behavior:smooth; }

::-webkit-scrollbar{ width:6px; height:6px; }
::-webkit-scrollbar-button{ display:none; width:0; height:0; }
::-webkit-scrollbar-track{ background:transparent; }
::-webkit-scrollbar-corner{ background:transparent; }
::-webkit-scrollbar-thumb{ background:var(--ink-soft); border-radius:0; }
::-webkit-scrollbar-thumb:hover{ background:var(--sun); }
.code-scroll::-webkit-scrollbar-thumb{ background:var(--code-dim); }
.code-scroll::-webkit-scrollbar-thumb:hover{ background:var(--sun); }
@supports not selector(::-webkit-scrollbar){
    html, body, #doc-sidebar, .code-scroll, .table-wrap{ scrollbar-width:thin; scrollbar-color:var(--ink-soft) transparent; }
}

body{
    margin:0; padding:62px 0 0;
    min-height:100vh; min-height:100dvh;
    font-family:var(--font-ui);
    font-size:15.5px;
    line-height:1.7;
    color:var(--ink);
    background-color:var(--bg);
    background-image:radial-gradient(var(--dot) 1.1px, transparent 1.25px);
    background-size:22px 22px;
    transition:background-color .25s, color .25s;
    overflow-x:hidden;
}
::selection{ background:var(--sel-bg); color:var(--sel-ink); }
svg.ico{ width:1em; height:1em; vertical-align:middle; overflow:visible; flex-shrink:0; }

#read-bar{
    position:fixed; top:60px; left:0; height:3px; width:0%; z-index:110;
    background:linear-gradient(90deg, var(--sun), var(--brand));
    transition:width .08s linear; pointer-events:none;
}

/* ═══ TOPBAR FIXED ═══ */
#topbar{
    position:fixed; top:0; left:0; right:0; height:62px; z-index:100;
    display:flex; align-items:center; gap:10px;
    padding:10px 20px;
    background:var(--paper);
    border-bottom:2.5px solid var(--line);
}
#brand-wrap{ display:flex; align-items:center; gap:8px; text-decoration:none; color:inherit; }
#brand-wrap .spark{ width:20px; height:20px; color:var(--sun); transform:rotate(-8deg); }
#brand{
    font-family:var(--font-display);
    font-weight:900; font-style:italic;
    font-size:22px; line-height:1;
    color:var(--brand);
    position:relative; padding-bottom:7px; white-space:nowrap;
}
#brand .squig{ position:absolute; left:0; bottom:0; width:100%; height:7px; color:var(--brand); }
.doc-badge{
    font-family:var(--font-mono); font-size:10.5px; font-weight:700;
    background:var(--sun); color:var(--note-ink);
    border:2px solid var(--line); border-radius:6px;
    padding:2px 7px; transform:rotate(-2deg);
}

.icon-btn{
    height:36px; padding:0 12px;
    border:2.5px solid var(--line); border-radius:10px;
    background:var(--paper); color:var(--ink);
    cursor:pointer; text-decoration:none;
    display:inline-flex; align-items:center; justify-content:center; gap:7px;
    box-shadow:3px 3px 0 var(--shadow);
    font-family:var(--font-ui); font-size:13px; font-weight:700;
    transition:transform .12s, box-shadow .12s, background .15s;
    flex-shrink:0;
}
.icon-btn svg{ width:16px; height:16px; }
.icon-btn:hover{ transform:translate(-1px,-1px); box-shadow:4px 4px 0 var(--shadow); }
.icon-btn:active{ transform:translate(2px,2px); box-shadow:0 0 0 var(--shadow); }
.icon-btn.sq{ width:36px; padding:0; }

.lang-btns{ display:flex; gap:4px; }
.lbtn{
    height:36px; min-width:34px; padding:0 7px;
    border:2.5px solid var(--line); border-radius:10px;
    background:var(--paper); color:var(--ink);
    font-family:var(--font-ui); font-size:11.5px; font-weight:700; letter-spacing:.04em;
    cursor:pointer; box-shadow:3px 3px 0 var(--shadow);
    transition:transform .12s, box-shadow .12s, background .15s;
}
.lbtn:hover{ transform:translate(-1px,-1px); box-shadow:4px 4px 0 var(--shadow); }
.lbtn:active{ transform:translate(2px,2px); box-shadow:0 0 0 var(--shadow); }
.lbtn.on{ background:var(--sun); color:var(--note-ink); }

#menu-toggle{ display:none; }
.top-actions{ margin-left:auto; display:flex; align-items:center; gap:8px; }

.search-trigger{
    background:var(--paper2); color:var(--ink-soft);
    min-width:185px; justify-content:space-between;
}
.kbd-hint{
    font-family:var(--font-mono); font-size:10px;
    background:var(--paper); color:var(--ink);
    border:1.5px solid var(--line); border-radius:5px;
    padding:1px 5px;
}

/* ═══ FULL-WIDTH LAYOUT ═══ */
.doc-layout{
    display:flex; align-items:stretch;
    width:100%; min-height:calc(100vh - 62px);
    position:relative;
}

#doc-sidebar{
    width:var(--sidebar-w); min-width:var(--sidebar-w);
    background:var(--paper2);
    border-right:2.5px solid var(--line);
    padding:18px 14px 28px;
    position:sticky; top:62px; height:calc(100vh - 62px);
    overflow-y:auto; flex-shrink:0;
    display:flex; flex-direction:column; gap:14px;
    z-index:80;
}
.side-sticker{
    display:flex; align-items:center; justify-content:center; gap:7px;
    background:var(--paper); border:2.5px solid var(--line); border-radius:9px;
    padding:6px 12px; box-shadow:3px 3px 0 var(--shadow);
    font-weight:700; font-size:12px; letter-spacing:.05em; text-transform:uppercase;
    transform:rotate(-1.1deg);
}
.side-sticker svg{ width:14px; height:14px; color:var(--brand); }

.doc-nav-group{ margin-top:2px; min-width:0; }
.doc-nav-folder{
    display:flex; align-items:center; gap:7px;
    padding:7px 9px; border-radius:9px;
    font-family:var(--font-mono); font-size:12px; font-weight:700;
    color:var(--ink); cursor:pointer; list-style:none; user-select:none;
    transition:background .15s;
}
.doc-nav-folder::-webkit-details-marker{ display:none; }
.doc-nav-folder:hover{ background:rgba(38,32,26,.06); }
body.dark .doc-nav-folder:hover{ background:rgba(255,255,255,.06); }
.doc-nav-folder svg{ width:14px; height:14px; color:var(--brand); flex-shrink:0; }
.doc-nav-folder .ico-folder-open{ display:none; }
.doc-nav-group[open] > .doc-nav-folder .ico-folder-closed{ display:none; }
.doc-nav-group[open] > .doc-nav-folder .ico-folder-open{ display:inline-block; }
.doc-nav-folder .dni-txt{ overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.doc-nav-folder::after{
    content:''; margin-left:auto; flex-shrink:0; width:6px; height:6px;
    border-right:2px solid var(--ink-soft); border-bottom:2px solid var(--ink-soft);
    transform:rotate(-45deg); transition:transform .18s;
}
.doc-nav-group[open] > .doc-nav-folder::after{ transform:rotate(45deg); }

.doc-nav-children{
    display:flex; flex-direction:column; gap:5px;
    margin:4px 0 4px 9px; padding-left:9px;
    border-left:2px dashed rgba(38,32,26,.25);
}
body.dark .doc-nav-children{ border-left-color:rgba(239,234,217,.22); }
.doc-nav-children .doc-nav-children{ margin-left:6px; padding-left:7px; }

.nb-dir-ico{ color:var(--brand); vertical-align:-.12em; margin-right:3px; }

#sidebar-resizer{
    width:7px; margin:0 -4px 0 -3px;
    cursor:col-resize; z-index:85; flex-shrink:0;
    position:relative; touch-action:none;
}
#sidebar-resizer::after{
    content:''; position:absolute; top:50%; left:50%;
    transform:translate(-50%,-50%);
    width:3px; height:36px; border-radius:3px;
    background:var(--brand); opacity:0;
    transition:opacity .15s;
}
#sidebar-resizer:hover::after,
#sidebar-resizer.dragging::after{ opacity:.85; }
body.resizing-sidebar{ cursor:col-resize !important; user-select:none !important; }
body.resizing-sidebar *{ transition:none !important; }
@media (max-width:860px){ #sidebar-resizer{ display:none; } }

.doc-nav-list{ display:flex; flex-direction:column; gap:7px; }
.doc-nav-item{
    display:flex; align-items:center; gap:8px;
    padding:9px 11px;
    background:var(--paper);
border:2px solid var(--paper);
    border-radius:10px;
    text-decoration:none; color:var(--ink);
    font-size:13.5px; font-weight:600;
    transition:border-color .15s, box-shadow .15s, transform .12s, background .15s;
}
.doc-nav-item svg{ width:15px; height:15px; color:var(--ink-soft); }
.doc-nav-item .dni-txt{ overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.doc-nav-item:hover{ border-color:var(--line); box-shadow:2px 2px 0 var(--shadow); }
.doc-nav-item.active{
    background:var(--sun); color:var(--note-ink);
    border-color:var(--line); box-shadow:3px 3px 0 var(--shadow);
    transform:rotate(-.4deg);
}
.doc-nav-item.active svg{ color:var(--note-ink); }

.side-note{
    margin-top:auto;
    background:var(--note); color:var(--note-ink);
    border:2px solid var(--line); border-radius:4px 14px 4px 14px;
    box-shadow:3px 3px 0 var(--shadow);
    padding:10px 12px; position:relative;
    font-family:var(--font-hand); font-size:15.5px; line-height:1.35;
    transform:rotate(-1.5deg);
}
.side-note::before{
    content:''; position:absolute; top:-8px; left:50%;
    transform:translateX(-50%) rotate(2deg);
    width:48px; height:14px; background:rgba(255,255,255,.55);
    border-left:1.5px dashed rgba(38,32,26,.28); border-right:1.5px dashed rgba(38,32,26,.28);
}

.doc-main-wrap{
    flex:1; min-width:0;
    padding:24px 28px 56px;
    display:flex; gap:24px; align-items:flex-start;
    position:relative; overflow:clip;
}

.rand-doodle{
    position:absolute; pointer-events:none; z-index:5;
    animation:doodlebob var(--ddur, 6s) ease-in-out infinite alternate;
}
@keyframes doodlebob{
    0%{ transform:translateY(0) rotate(var(--drot, 0deg)); }
    100%{ transform:translateY(-8px) rotate(calc(var(--drot, 0deg) + 6deg)); }
}
.rand-mote{
    position:absolute; border-radius:50%; pointer-events:none; z-index:4;
    animation:doodlebob var(--ddur, 8s) ease-in-out infinite alternate;
}

.doc-paper{
    flex:1; min-width:0; z-index:2;
    background:var(--paper);
    border:2.5px solid var(--line);
    border-radius:6px 20px 20px 20px;
    box-shadow:6px 6px 0 var(--shadow);
    padding:30px 38px 44px 46px;
    position:relative;
}
.doc-paper::before{
    content:''; position:absolute; left:22px; top:18px; bottom:18px; width:2.5px;
    background:var(--brand); opacity:.42; border-radius:2px;
}
.doc-paper::after{
    content:''; position:absolute; top:-11px; left:50%;
    transform:translateX(-50%) rotate(-1.4deg);
    width:92px; height:20px; background:rgba(255,255,255,.55);
    border-left:1.5px dashed rgba(38,32,26,.28); border-right:1.5px dashed rgba(38,32,26,.28);
}

.md-body{ min-width:0; position:relative; z-index:2; }
.md-body h1, .md-body h2, .md-body h3, .md-body h4{
    font-family:var(--font-display); font-weight:900; color:var(--ink);
    line-height:1.25; scroll-margin-top:84px;
}
.md-body h1{ font-style:italic; font-size:clamp(28px, 3.4vw, 40px); margin:0 0 8px; }
.h1-squig{ display:block; width:240px; max-width:65%; height:10px; margin:0 0 22px; color:var(--brand); }
.md-body h2{
    font-size:23px; margin:34px 0 14px; padding-bottom:7px;
    border-bottom:2.5px dashed var(--line);
    position:relative; padding-left:20px;
}
.md-body h2::before{
    content:''; position:absolute; left:0; top:8px; width:10px; height:10px;
    background:var(--sun); border:2px solid var(--line);
    transform:rotate(45deg);
}
.md-body h3{ font-size:18.5px; margin:24px 0 10px; }
.md-body h4{ font-size:16px; margin:18px 0 8px; }
.h-anchor{
    color:var(--brand); text-decoration:none; opacity:.4; margin-left:8px;
    font-family:var(--font-mono); font-size:.8em; border-bottom:none !important;
    float:right;
}
.md-body h2:hover .h-anchor, .md-body h3:hover .h-anchor{ opacity:1; }
.md-body p{ margin:0 0 15px; }
.md-body strong{ font-weight:700; color:var(--ink); }
.md-body a:not(.h-anchor){
    color:var(--blue); font-weight:600; text-decoration:none;
    border-bottom:2px dashed var(--blue); padding-bottom:1px;
    overflow-wrap:anywhere; transition:color .15s, border-color .15s;
}
.md-body a:not(.h-anchor):hover{
    color:var(--brand); border-bottom-color:var(--brand);
}
.md-body ul, .md-body ol{ padding-left:24px; margin:0 0 16px; }
.md-body li{ margin-bottom:6px; }
.md-body li > ul, .md-body li > ol{ margin-top:6px; margin-bottom:6px; }
.md-body hr{ border:none; border-top:2.5px dashed var(--ink-soft); margin:28px 0; opacity:.5; }
.md-body blockquote{
    margin:18px 0; padding:13px 18px;
    background:var(--note); color:var(--note-ink);
    border:2px solid var(--line); border-left:6px solid var(--brand);
    border-radius:4px 15px 4px 15px; box-shadow:3px 3px 0 var(--shadow);
}
.md-body blockquote p:last-child{ margin-bottom:0; }
.md-body :not(pre) > code{
    font-family:var(--font-mono); font-size:.87em; font-weight:600;
    color:var(--note-ink); background:transparent;
    padding:2px 8px; margin:0 1px; border:none; border-radius:0;
    display:inline-block; max-width:100%; vertical-align:baseline;
    overflow-wrap:break-word; box-sizing:border-box;
    background-image:linear-gradient(94deg, transparent 2px, var(--sun) 4px, var(--sun) calc(100% - 4px), transparent calc(100% - 2px)), linear-gradient(88deg, transparent 3px, rgba(255,200,56,.6) 5px, rgba(255,200,56,.6) calc(100% - 3px), transparent calc(100% - 1px));
    clip-path:polygon(3px 1px, calc(100% - 2px) 0px, calc(100% - 5px) 32%, 100% 54%, calc(100% - 4px) 80%, calc(100% - 1px) 100%, 2px calc(100% - 1px), 5px 68%, 0px 45%, 4px 20%);
}
body.dark .md-body :not(pre) > code{
    background-image:linear-gradient(94deg, transparent 2px, var(--sun) 4px, var(--sun) calc(100% - 4px), transparent calc(100% - 2px)), linear-gradient(88deg, transparent 3px, rgba(139,110,37,.55) 5px, rgba(139,110,37,.55) calc(100% - 3px), transparent calc(100% - 1px));
}
.code-wrap{
    margin:18px 0; border:2.5px solid var(--line); border-radius:13px;
    box-shadow:5px 5px 0 var(--shadow); overflow:hidden; background:var(--code-bg);
}
.code-header{
    display:flex; align-items:center; gap:9px; padding:8px 14px;
    background:rgba(0,0,0,.22); border-bottom:1.5px dashed #4A4437;
}
.win-dots{ display:inline-flex; gap:5px; align-items:center; }
.win-dots i{ width:10px; height:10px; border-radius:50%; border:1.5px solid #151B15; display:inline-block; }
.win-dots i:nth-child(1){ background:var(--danger); }
.win-dots i:nth-child(2){ background:#FFC838; }
.win-dots i:nth-child(3){ background:var(--ok); }
.code-lang{
    background:var(--sun); color:var(--note-ink); border:1.8px solid #151B15; border-radius:6px;
    padding:1px 8px; font-family:var(--font-mono); font-size:10px; font-weight:700;
    text-transform:uppercase; letter-spacing:.07em;
}
.copy-btn{
    margin-left:auto; display:inline-flex; align-items:center; gap:5px;
    background:var(--paper); color:var(--ink); border:2px solid #151B15; border-radius:7px;
    box-shadow:2px 2px 0 #151B15; padding:2px 10px;
    font-family:var(--font-mono); font-size:11px; font-weight:700;
    cursor:pointer; transition:background .15s, transform .1s, box-shadow .1s;
}
.copy-btn:hover{ background:var(--sun); color:var(--note-ink); transform:translate(-1px,-1px); box-shadow:3px 3px 0 #151B15; }
.copy-btn:active{ transform:translate(1px,1px); box-shadow:none; }
.copy-btn.ok{ background:var(--ok); color:#FFFDF4; }
.code-scroll{ overflow-x:auto; margin:0 16px; background:transparent; }
.code-scroll::-webkit-scrollbar{ height:6px; }
.code-scroll::-webkit-scrollbar-button{ display:none; width:0; height:0; }
.code-scroll::-webkit-scrollbar-track{ background:transparent; }
.code-scroll::-webkit-scrollbar-thumb{ background:#4A4437; border-radius:0; }
.code-scroll::-webkit-scrollbar-thumb:hover{ background:var(--sun); }
.code-scroll pre{ margin:0; padding:14px 0; font-family:var(--font-mono); font-size:13.2px; line-height:1.58; color:var(--code-ink); }

.hljs-keyword, .hljs-selector-tag, .hljs-built_in{ color:#FF8B6A; font-weight:600; }
.hljs-string, .hljs-attr, .hljs-template-variable{ color:#98E39B; }
.hljs-number, .hljs-literal, .hljs-symbol{ color:#FFD35C; }
.hljs-title, .hljs-function, .hljs-section{ color:#8FB0FF; font-weight:600; }
.hljs-comment, .hljs-quote{ color:#8F887A; font-style:italic; }
.hljs-variable, .hljs-params{ color:#F5B87A; }

.table-wrap{ overflow-x:auto; margin:18px 0; border:2.5px solid var(--line); border-radius:12px; box-shadow:4px 4px 0 var(--shadow); }
.md-body table{ border-collapse:collapse; width:100%; font-size:14px; }
.md-body th{ background:var(--sun); color:var(--note-ink); font-weight:700; text-align:left; padding:10px 14px; border-bottom:2.5px solid var(--line); border-right:2px solid var(--line); }
.md-body td{ padding:9px 14px; border-bottom:1.5px dashed rgba(38,32,26,.28); border-right:1.5px dashed rgba(38,32,26,.28); } body.dark .md-body td{ border-bottom-color:rgba(239,234,217,.22); border-right-color:rgba(239,234,217,.22); }
.md-body th:last-child, .md-body td:last-child{ border-right:none; }
.md-body tr:last-child td{ border-bottom:none; }

.doc-toc{ width:var(--toc-w); min-width:var(--toc-w); position:sticky; top:86px; align-self:flex-start; max-height:calc(100vh - 106px); overflow-y:auto; padding:0 6px 6px 0; flex-shrink:0; z-index:6; }
.toc-card{ background:var(--paper); border:2.5px solid var(--line); border-radius:14px; box-shadow:4px 4px 0 var(--shadow); padding:14px; }
.toc-head{ display:flex; align-items:center; gap:6px; font-family:var(--font-hand); font-size:18px; font-weight:700; color:var(--ink); margin-bottom:9px; padding-bottom:6px; border-bottom:2px dashed var(--line); }
.toc-head svg{ width:15px; height:15px; color:var(--brand); }
.toc-list{ list-style:none; padding:0; margin:0; display:flex; flex-direction:column; gap:6px; }
.toc-list a{ text-decoration:none; color:var(--ink-soft); font-size:12.5px; line-height:1.38; display:block; transition:color .14s, transform .14s; }
.toc-list a:hover{ color:var(--brand); transform:translateX(2px); }
.toc-lv-3{ padding-left:11px; border-left:2px dashed var(--paper2); }

#search-modal{ position:fixed; inset:0; z-index:200; background:var(--scrim); backdrop-filter:blur(3px); display:none; align-items:flex-start; justify-content:center; padding:84px 16px 20px; }
#search-modal.open{ display:flex; }
.search-box{ width:100%; max-width:560px; background:var(--paper); border:2.5px solid var(--line); border-radius:16px; box-shadow:7px 7px 0 var(--shadow); overflow:hidden; }
.search-input-row{ display:flex; align-items:center; gap:10px; padding:12px 16px; background:var(--paper2); border-bottom:2.5px solid var(--line); }
.search-input-row svg{ width:18px; height:18px; color:var(--brand); }
#search-inp{ flex:1; border:none; outline:none; background:transparent; font-family:var(--font-ui); font-size:15px; font-weight:600; color:var(--ink); }
.search-results{ max-height:340px; overflow-y:auto; padding:10px; display:flex; flex-direction:column; gap:6px; }
.sr-item{ display:block; padding:9px 12px; border-radius:10px; border:2px solid transparent; text-decoration:none; color:var(--ink); background:var(--paper2); }
.sr-item:hover{ border-color:var(--line); background:var(--sun); color:var(--note-ink); }
.sr-title{ font-weight:700; font-size:13.5px; }
.sr-sub{ font-family:var(--font-mono); font-size:11px; opacity:.75; margin-top:2px; }

#sidebar-scrim{ display:none; position:fixed; inset:0; z-index:75; background:var(--scrim); }

/* ═══ RULED NOTEBOOK OUTLINE INDEX (docs/index.html) ═══ */
.doc-paper:has(.nb-sheet){
    padding-left:205px;
    background-image:repeating-linear-gradient(
        to bottom,
        transparent 0px,
        transparent 31px,
        rgba(46, 91, 255, .14) 31px,
        rgba(46, 91, 255, .14) 32px
    );
    background-position:0 18px;
}
body.dark .doc-paper:has(.nb-sheet){
    background-image:repeating-linear-gradient(
        to bottom,
        transparent 0px,
        transparent 31px,
        rgba(143, 176, 255, .11) 31px,
        rgba(143, 176, 255, .11) 32px
    );
}
.doc-paper:has(.nb-sheet)::before{ left:182px; }

.nb-sheet{ position:relative; }
.nb-title{ text-align:center; margin-bottom:6px !important; }
.nb-intro{
    text-align:center; font-family:var(--font-hand); font-size:18px;
    color:var(--ink-soft); margin:0 0 28px !important;
}

.nb-sec{ position:relative; margin:0 0 28px; }
.nb-margin{
    position:absolute; left:-188px; top:4px; width:162px;
    font-family:var(--font-hand); font-size:15px; line-height:1.35;
    color:var(--ink-soft); transform:rotate(-1.2deg);
}
.nb-h1{
    font-family:var(--font-hand) !important; font-size:25px !important; font-weight:700 !important;
    border-bottom:none !important; padding-left:0 !important; margin:0 0 6px !important;
}
.nb-h1::before{ display:none !important; }
.nb-roman{ color:var(--brand); margin-right:6px; font-family:var(--font-display); font-size:21px; }
.nb-h1 a{
    color:var(--ink) !important; border-bottom:2px solid transparent !important;
}
.nb-h1 a:hover{
    color:var(--brand) !important; border-bottom-color:var(--brand) !important;
}

.nb-tree, .nb-sub{ list-style:none !important; margin:0 !important; }
.nb-tree{ padding-left:22px !important; }
.nb-sub{ padding-left:24px !important; margin:4px 0 8px !important; }
.nb-lv2{ margin:6px 0 !important; font-family:var(--font-hand); font-size:19.5px; line-height:1.5; }
.nb-lv3{ margin:3px 0 !important; font-family:var(--font-hand); font-size:17.5px; line-height:1.48; color:var(--ink-soft); }
.nb-mark{ font-weight:700; color:var(--ink); margin-right:5px; }
.nb-tree a{
    color:var(--ink) !important; border-bottom:1.5px dashed rgba(46,91,255,.45) !important;
    padding-bottom:0 !important;
}
.nb-tree a:hover{
    color:var(--blue) !important; border-bottom-style:solid !important;
}

@media (max-width:1180px){
    .doc-toc{ display:none; }
    .doc-main-wrap{ padding:20px 22px 48px; }
}
@media (max-width:860px){
    #menu-toggle{ display:inline-flex; }
    #doc-sidebar{
        position:fixed; top:62px; left:0; bottom:0;
        transform:translateX(-105%);
        transition:transform .25s cubic-bezier(.2,.9,.25,1);
    }
    #doc-sidebar.open{ transform:translateX(0); }
    #sidebar-scrim.open{ display:block; }
    .doc-main-wrap{ padding:16px 14px 44px; }
    .doc-paper{ padding:24px 20px 32px 30px; }
    .doc-paper::before{ left:13px; }
}
@media (max-width:760px){
    .doc-paper:has(.nb-sheet){ padding-left:30px; }
    .doc-paper:has(.nb-sheet)::before{ left:13px; }
    .nb-margin{
        position:static; width:auto; transform:none;
        margin:0 0 8px; padding:6px 10px;
        background:var(--note); color:var(--note-ink);
        border:1.5px dashed var(--line); border-radius:8px;
    }
}
@media (max-width:620px){
    .search-trigger{ min-width:auto; padding:0 10px; }
    .search-trigger .st-txt, .kbd-hint{ display:none; }
    .btn-txt{ display:none; }
}
html[lang='ru']{ --font-hand: 'Comic Sans MS', 'Comic Neue', cursive; } html[lang='ru'] .side-note{ font-size:13.5px; line-height:1.42; } html[lang='ru'] .toc-head{ font-size:15.5px; } </style>
</head>
<body>
<div id="read-bar" aria-hidden="true"></div>
<div id="sidebar-scrim"></div>

<header id="topbar">
    <button class="icon-btn sq" id="menu-toggle" aria-label="Menu">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
    </button>

    <a id="brand-wrap" href="${escapeHtml(homeHref)}">
        <svg class="spark ico" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l2.4 7.6L22 12l-7.6 2.4L12 22l-2.4-7.6L2 12l7.6-2.4L12 2z"/></svg>
        <span id="brand">${escapeHtml(siteName)}
            <svg class="squig" viewBox="0 0 64 8" preserveAspectRatio="none" aria-hidden="true">
                <path d="M2 5 Q 8 2 14 5 T 26 5 T 38 5 T 50 5 T 62 5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/>
            </svg>
        </span>
        <span class="doc-badge">DOCS</span>
    </a>

    <div class="top-actions">
        <button class="icon-btn search-trigger" id="open-search" type="button">
            <span style="display:inline-flex;align-items:center;gap:6px">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
                <span class="st-txt" data-i18n="search_btn">Tìm tài liệu…</span>
            </span>
            <span class="kbd-hint">Ctrl K</span>
        </button>

        <div class="lang-btns" role="group" aria-label="Language">
            <button class="lbtn" data-lang="vi" type="button">VI</button>
            <button class="lbtn" data-lang="en" type="button">EN</button>
            <button class="lbtn" data-lang="ru" type="button">RU</button>
        </div>

        <a class="icon-btn" href="${escapeHtml(homeHref)}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>
            <span class="btn-txt" data-i18n="nav_home">Trang chủ</span>
        </a>

        <a class="icon-btn" href="${escapeHtml(repoUrl)}" target="_blank" rel="noopener">
            <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.096 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>
            <span class="btn-txt">GitHub</span>
        </a>

        <button class="icon-btn sq" id="theme-btn" aria-label="Toggle theme">
            <svg id="theme-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
        </button>
    </div>
</header>

<div class="doc-layout">
    <aside id="doc-sidebar" aria-label="Documentation Navigation">
        <div class="side-sticker">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
            <span data-i18n="side_title">Sổ tay Paperbot</span>
        </div>

        <nav class="doc-nav-list">
            ${navLinksHtml}
        </nav>

        <div class="side-note" data-i18n-html="side_tip">
            Mẹo: Nhấn <b>Ctrl + K</b> bất cứ lúc nào để tìm nhanh lệnh hoặc hướng dẫn nhé!
        </div>
    </aside>
    <div id="sidebar-resizer" role="separator" aria-orientation="vertical" aria-label="Resize sidebar"></div>

    <div class="doc-main-wrap" id="doodle-stage">
        <main class="doc-paper">
            <article class="md-body">
                ${contentHtml}
            </article>
        </main>

        ${tocHtml}
    </div>
</div>

<div id="search-modal" role="dialog" aria-modal="true" aria-label="Search docs">
    <div class="search-box">
        <div class="search-input-row">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            <input id="search-inp" type="text" data-i18n-ph="search_ph" placeholder="Gõ từ khóa (vd: proxy, run_psql, PyInstaller)..." autocomplete="off">
            <button class="copy-btn" id="close-search" type="button">ESC</button>
        </div>
        <div class="search-results" id="search-results"></div>
    </div>
</div>

<script>
(function(){
    var I18N = {
        vi: {
            search_btn: 'Tìm tài liệu…',
            nav_home: 'Trang chủ',
            side_title: 'Sổ tay Paperbot',
            side_tip: 'Mẹo: Nhấn <b>Ctrl + K</b> bất cứ lúc nào để tìm nhanh lệnh hoặc hướng dẫn nhé!',
            toc_title: 'Mục lục',
            search_ph: 'Gõ từ khóa (vd: proxy, run_psql, PyInstaller)...',
            search_empty: 'Không tìm thấy kết quả phù hợp.',
            copy: 'Copy',
            copied: 'Đã chép!',
            index_nav: 'Mục lục',
            index_title: 'Mục lục tài liệu',
            index_intro: 'Sổ tay hướng dẫn đầy đủ — chọn một chương bên dưới hoặc nhảy thẳng tới đề mục bạn cần tra cứu.',
            index_read: 'Mở chương'
        },
        en: {
            search_btn: 'Search docs…',
            nav_home: 'Home',
            side_title: 'Paperbot Manual',
            side_tip: 'Tip: Press <b>Ctrl + K</b> anytime to quickly search commands or guides!',
            toc_title: 'On this page',
            search_ph: 'Type keyword (e.g. proxy, run_psql, PyInstaller)...',
            search_empty: 'No matching results found.',
            copy: 'Copy',
            copied: 'Copied!',
            index_nav: 'Index',
            index_title: 'Documentation Index',
            index_intro: 'Complete field manual — pick a chapter below or jump directly to the section you need.',
            index_read: 'Open chapter'
        },
        ru: {
            search_btn: 'Поиск по справке…',
            nav_home: 'Главная',
            side_title: 'Справочник Paperbot',
            side_tip: 'Совет: Нажмите <b>Ctrl + K</b> в любой момент для быстрого поиска!',
            toc_title: 'Содержание',
            search_ph: 'Введите запрос (напр. proxy, run_psql, PyInstaller)...',
            search_empty: 'Ничего не найдено.',
            copy: 'Copy',
            copied: 'Скопировано!',
            index_nav: 'Оглавление',
            index_title: 'Оглавление документации',
            index_intro: 'Полный справочник — выберите главу ниже или перейдите сразу к нужному разделу.',
            index_read: 'Открыть главу'
        }
    };
    var LANG = 'vi';
    function applyLang(l){
        if(!I18N[l]) return;
        LANG = l;
        document.documentElement.lang = l;
        try{ localStorage.setItem('lm-landing-lang', l); }catch(e){}
        var d = I18N[l];
        document.querySelectorAll('[data-i18n]').forEach(function(el){
            var k = el.getAttribute('data-i18n');
            if(d[k]) el.textContent = d[k];
        });
        document.querySelectorAll('[data-i18n-html]').forEach(function(el){
            var k = el.getAttribute('data-i18n-html');
            if(d[k]) el.innerHTML = d[k];
        });
        document.querySelectorAll('[data-i18n-ph]').forEach(function(el){
            var k = el.getAttribute('data-i18n-ph');
            if(d[k]) el.setAttribute('placeholder', d[k]);
        });
        document.querySelectorAll('.lbtn').forEach(function(b){
            b.classList.toggle('on', b.getAttribute('data-lang') === l);
        });
        document.querySelectorAll('.copy-btn[data-copy]').forEach(function(b){
            b.textContent = d.copy;
        });
    }
    var saved = null;
    try{ saved = localStorage.getItem('lm-landing-lang'); }catch(e){}
    if(I18N[saved]) applyLang(saved);
    else {
        var navL = String(navigator.language || '').slice(0,2).toLowerCase();
        applyLang(I18N[navL] ? navL : 'vi');
    }
    document.querySelectorAll('.lbtn').forEach(function(b){
        b.addEventListener('click', function(){ applyLang(b.getAttribute('data-lang')); });
    });

    /* Dark / Light Theme */
    var body = document.body;
    var themeBtn = document.getElementById('theme-btn');
    var themeIco = document.getElementById('theme-ico');
    function setTheme(dark){
        body.classList.toggle('dark', dark);
        document.getElementById('meta-theme-color').setAttribute('content', dark ? '#1F261E' : '#F6F0E1');
        if(themeIco){
            themeIco.innerHTML = dark
                ? '<circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>'
                : '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
        }
        try{ localStorage.setItem('lm-landing-theme', dark ? 'dark' : 'light'); }catch(e){}
    }
    try{ if(localStorage.getItem('lm-landing-theme') === 'dark') setTheme(true); }catch(e){}
    if(themeBtn) themeBtn.addEventListener('click', function(){ setTheme(!body.classList.contains('dark')); });

    /* Random multi-color SVG doodles & motes (sparse; ~90% hug the margins so text stays clear) */
    var stage = document.getElementById('doodle-stage');
    if(stage && !window.matchMedia('(prefers-reduced-motion: reduce)').matches){
        var SVGS = [
            '<svg width="36" height="36" viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="8" width="36" height="32" rx="6" stroke-dasharray="5 4"/><polyline points="15 20 21 25 15 30"/><line x1="25" y1="30" x2="33" y2="30"/></svg>',
            '<svg width="32" height="32" viewBox="0 0 40 40" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><path d="M20 4 L23 15 L34 18 L23 21 L20 32 L17 21 L6 18 L17 15 Z"/></svg>',
            '<svg width="34" height="34" viewBox="0 0 44 44" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><ellipse cx="22" cy="11" rx="13" ry="5"/><path d="M9 11v22c0 2.8 5.8 5 13 5s13-2.2 13-5V11"/><path d="M9 22c0 2.8 5.8 5 13 5s13-2.2 13-5"/></svg>',
            '<svg width="40" height="22" viewBox="0 0 60 28" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M4 16 Q 14 4 24 16 T 44 16 T 56 10"/></svg>',
            '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10z"/><polyline points="9 11.5 11.2 13.7 15.5 9.5"/></svg>',
            '<svg width="36" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>',
            '<svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>'
        ];
        var COLORS = ['var(--brand)', 'var(--blue)', 'var(--ok)', 'var(--sun)', 'var(--danger)'];
        for(var i = 0; i < 7; i++){
            var el = document.createElement('div');
            el.className = 'rand-doodle';
            el.setAttribute('aria-hidden', 'true');
            var col = COLORS[Math.floor(Math.random() * COLORS.length)];
            var sidePick = Math.random();
            var topPct, leftPct;
            if(sidePick < 0.45){
                leftPct = (0.3 + Math.random() * 2.4).toFixed(1) + '%';
                topPct = (4 + Math.random() * 90).toFixed(1) + '%';
            } else if(sidePick < 0.90){
                leftPct = (81 + Math.random() * 16.5).toFixed(1) + '%';
                topPct = (5 + Math.random() * 88).toFixed(1) + '%';
            } else {
                leftPct = (20 + Math.random() * 50).toFixed(1) + '%';
                topPct = (Math.random() < 0.5 ? (0.4 + Math.random() * 1.6) : (95.5 + Math.random() * 2.5)).toFixed(1) + '%';
            }
            var scale = (0.8 + Math.random() * 0.35).toFixed(2);
            el.style.color = col;
            el.style.opacity = col === 'var(--sun)' ? '0.72' : '0.42';
            el.style.top = topPct;
            el.style.left = leftPct;
            el.style.zIndex = '5';
            el.style.setProperty('--drot', Math.floor(Math.random() * 44 - 22) + 'deg');
            el.style.setProperty('--ddur', (4.5 + Math.random() * 3.5).toFixed(1) + 's');
            el.innerHTML = '<div style="transform:scale(' + scale + ')">' + SVGS[Math.floor(Math.random() * SVGS.length)] + '</div>';
            stage.appendChild(el);
        }
        for(var m = 0; m < 8; m++){
            var dot = document.createElement('div');
            dot.className = 'rand-mote';
            dot.setAttribute('aria-hidden', 'true');
            var sz = 6 + Math.floor(Math.random() * 6);
            var mc = COLORS[Math.floor(Math.random() * COLORS.length)];
            var mLeft = (Math.random() < 0.5 ? (0.5 + Math.random() * 3.5) : (80 + Math.random() * 18)).toFixed(1) + '%';
            dot.style.cssText = 'width:'+sz+'px;height:'+sz+'px;background:'+mc+';opacity:0.38;z-index:4;top:'+(4+Math.random()*92).toFixed(1)+'%;left:'+mLeft+';--drot:0deg;--ddur:'+(5+Math.random()*5).toFixed(1)+'s;';
            stage.appendChild(dot);
        }
    }

    /* Read progress & Copy button */
    var bar = document.getElementById('read-bar');
    window.addEventListener('scroll', function(){
        if(!bar) return;
        var h = document.documentElement;
        var max = (h.scrollHeight - h.clientHeight) || 1;
        bar.style.width = Math.min(100, Math.max(0, (window.scrollY / max) * 100)).toFixed(1) + '%';
    }, { passive:true });

    document.querySelectorAll('.copy-btn[data-copy]').forEach(function(b){
        b.addEventListener('click', function(){
            var code = b.closest('.code-wrap').querySelector('code').innerText;
            navigator.clipboard.writeText(code).then(function(){
                b.textContent = I18N[LANG].copied;
                setTimeout(function(){ b.textContent = I18N[LANG].copy; }, 1400);
            });
        });
    });

    /* Mobile Drawer & Search Modal (Ctrl+K) */
    var sidebar = document.getElementById('doc-sidebar');
    var scrim = document.getElementById('sidebar-scrim');
    var toggle = document.getElementById('menu-toggle');
    function toggleMenu(open){
        if(!sidebar || !scrim) return;
        sidebar.classList.toggle('open', open);
        scrim.classList.toggle('open', open);
    }
    if(toggle) toggle.addEventListener('click', function(){ toggleMenu(!sidebar.classList.contains('open')); });
    if(scrim) scrim.addEventListener('click', function(){ toggleMenu(false); });

    var INDEX = ${safeSearchJson};
    var modal = document.getElementById('search-modal');
    var inp = document.getElementById('search-inp');
    var res = document.getElementById('search-results');
    function renderResults(q){
        if(!res) return;
        var term = (q || '').trim().toLowerCase();
        var list = term ? INDEX.filter(function(x){
            return (x.title + ' ' + x.section + ' ' + x.snippet).toLowerCase().indexOf(term) > -1;
        }).slice(0, 14) : INDEX.slice(0, 10);
        res.innerHTML = list.length ? list.map(function(it){
            return '<a class="sr-item" href="' + it.href + '"><div class="sr-title">' + it.section + '</div><div class="sr-sub">' + it.title + ' · ' + it.snippet + '</div></a>';
        }).join('') : '<div style="padding:16px;text-align:center;color:var(--ink-soft)">' + I18N[LANG].search_empty + '</div>';
    }
    function openSearch(){
        if(!modal) return;
        modal.classList.add('open');
        renderResults('');
        setTimeout(function(){ if(inp) inp.focus(); }, 30);
    }
    function closeSearch(){ if(modal) modal.classList.remove('open'); }
    var openBtn = document.getElementById('open-search');
    var closeBtn = document.getElementById('close-search');
    if(openBtn) openBtn.addEventListener('click', openSearch);
    if(closeBtn) closeBtn.addEventListener('click', closeSearch);
    if(modal) modal.addEventListener('click', function(e){ if(e.target === modal) closeSearch(); });
    if(inp) inp.addEventListener('input', function(){ renderResults(inp.value); });
    document.addEventListener('keydown', function(e){
        if((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k'){ e.preventDefault(); openSearch(); }
        if(e.key === 'Escape') closeSearch();
    });

    /* Sidebar (Throttle + requestAnimationFrame, 200px - 460px) */
    var resizer = document.getElementById('sidebar-resizer');
    var MIN_W = 200, MAX_W = 460;
    function applySidebarWidth(px){
        var w = Math.max(MIN_W, Math.min(MAX_W, Math.round(px)));
        if(sidebar){
            sidebar.style.width = w + 'px';
            sidebar.style.minWidth = w + 'px';
        }
        return w;
    }
    try{
        var savedW = Number(localStorage.getItem('lm-docs-sidebar-w'));
        if(savedW >= MIN_W && savedW <= MAX_W) applySidebarWidth(savedW);
    }catch(e){}

    if(resizer && sidebar){
        var isDragging = false, rafId = 0, pendingX = 0;
        function flushResize(){
            rafId = 0;
            if(isDragging) applySidebarWidth(pendingX);
        }
        resizer.addEventListener('pointerdown', function(e){
            if(window.innerWidth <= 860) return;
            e.preventDefault();
            isDragging = true;
            pendingX = e.clientX;
            resizer.classList.add('dragging');
            document.body.classList.add('resizing-sidebar');
            resizer.setPointerCapture(e.pointerId);
        });
        resizer.addEventListener('pointermove', function(e){
            if(!isDragging) return;
            pendingX = e.clientX;
            if(!rafId) rafId = requestAnimationFrame(flushResize);
        });
        function stopDrag(e){
            if(!isDragging) return;
            isDragging = false;
            if(rafId){ cancelAnimationFrame(rafId); rafId = 0; }
            var finalW = applySidebarWidth(e && e.clientX ? e.clientX : pendingX);
            resizer.classList.remove('dragging');
            document.body.classList.remove('resizing-sidebar');
            try{ localStorage.setItem('lm-docs-sidebar-w', String(finalW)); }catch(err){}
        }
        resizer.addEventListener('pointerup', stopDrag);
        resizer.addEventListener('pointercancel', stopDrag);
    }
})();
</script>
</body>
</html>`;
}
