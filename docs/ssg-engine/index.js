#!/usr/bin/env node
/**
 * LabMate Docs SSG — v0.1.0 (workflow-ready)
 *
 * Compiles Markdown (CommonMark) into a static documentation site with the
 * "LabMate Paperbot" UI (sidebar nav, on-page TOC, Ctrl+K search, i18n, dark mode).
 *
 * Designed for CI/CD workflows:
 *   - Configure via CLI flags or ssg.config.json (auto-detected when present)
 *   - Exit codes: 0 = OK · 1 = no sources / build error · 2 = invalid configuration
 *   - --dry-run, --quiet, sitemap.xml, automatic asset copying, stdin input
 *
 * See: node index.js --help
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import MarkdownIt from 'markdown-it';
import hljs from 'highlight.js';
import { renderDocPage, renderBookIndex, escapeHtml } from './template.js';

export const VERSION = '0.1.0';

const DEFAULT_CONFIG_NAMES = ['ssg.config.json', 'labmate.ssg.json'];
const KNOWN_CONFIG_KEYS = new Set([
  'inputs', 'out', 'ignore', 'siteName', 'repoUrl', 'homeHref',
  'siteUrl', 'lang', 'assets', 'sitemap', 'copyAssets', 'quiet', 'index'
]);

export class SsgError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.name = 'SsgError';
    this.code = code;
  }
}

function createLogger(quiet = false) {
  return {
    info: (...args) => { if (!quiet) console.log(...args); },
    warn: (...args) => console.warn('[SSG:warn]', ...args),
    error: (...args) => console.error('[SSG:ERROR]', ...args)
  };
}

/* ══════════════════════ Helpers ══════════════════════ */

const toPosix = (p) => p.split(path.sep).join('/');

function toArray(value, fallback = []) {
  if (value == null || value === '') return fallback;
  if (Array.isArray(value)) return value.map(s => String(s).trim()).filter(Boolean);
  return String(value).split(',').map(s => s.trim()).filter(Boolean);
}

function slugify(text) {
  return String(text)
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

function extractTitle(markdownSource, fallbackName) {
  const match = markdownSource.match(/^\s*#\s+(.+)$/m);
  if (match) {
    return match[1]
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_~]+/g, '')
      .trim();
  }
  return fallbackName;
}

function extractSummary(markdownSource) {
  const withoutTitle = markdownSource.replace(/^\s*#\s+.+$/m, '');
  const lines = withoutTitle.split(/\r?\n/);
  const para = [];
  let inFence = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^(`{3,}|~{3,})/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (!line) { if (para.length) break; continue; }
    if (/^(#{1,6}\s|[-*+]\s|\d+\.\s|>|\||<|---)/.test(line)) {
      if (para.length) break;
      continue;
    }
    para.push(line);
  }
  return para.join(' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_~]+/g, '')
    .trim();
}

function listDirSafe(absDir, log) {
  try {
    return fs.readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    log.warn(`Cannot read directory ${absDir}: ${err.message}`);
    return [];
  }
}

/** Collect local link/image targets (skips http, data:, mailto:, and absolute paths). */
function extractLocalRefs(markdownSource) {
  const refs = new Set();
  const re = /\[[^\]]*\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/g;
  let m;
  while ((m = re.exec(markdownSource))) {
    const target = m[1];
    if (/^(https?:|data:|mailto:|tel:|#|\/)/i.test(target)) continue;
    refs.add(target);
  }
  return refs;
}

/* ══════════════════════ Source collection ══════════════════════ */

/**
 * Collect Markdown files plus their companion assets:
 * - DIRECTORY input: preserves the source tree; every non-.md file (images,
 *   PDFs, …) is copied to the output with the same layout → relative links never break.
 * - SINGLE-FILE input: emits that file directly (or to the exact --out *.html name);
 *   locally referenced assets inside the Markdown are copied alongside.
 */
function collectMarkdownFiles(targetPaths, rootDir, cfg = {}) {
  const log = cfg.log || createLogger(false);
  const singleOutFile = cfg.singleOutFile || null;
  const copyAssets = cfg.copyAssets !== false;
  const ignoreNames = new Set(
    toArray(cfg.ignore, ['node_modules', 'dist', 'ssg-engine']).map(s => s.toLowerCase())
  );
  const absOutDir = cfg.absOutDir ? path.resolve(cfg.absOutDir) : null;

  const results = [];
  const seen = new Set();
  const assetsOut = new Map(); // absPath -> outRel
  const watchDirs = [];

  const addAsset = (absFile, relOut) => {
    if (!assetsOut.has(absFile)) assetsOut.set(absFile, relOut);
  };

  // relSrc is display-only in logs; sources outside rootDir (stdin, /tmp) → basename
  const displayRel = (absFile) => {
    const rel = toPosix(path.relative(rootDir, absFile));
    return rel.startsWith('..') ? path.basename(absFile) : rel;
  };

  function walkDir(absDir, rootSrcDir) {
    watchDirs.push(absDir);
    for (const entry of listDirSafe(absDir, log)) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (ignoreNames.has(entry.name.toLowerCase())) continue;
        if (absOutDir && path.resolve(full) === absOutDir) continue; // never walk into the output directory
        walkDir(full, rootSrcDir);
      } else if (entry.isFile()) {
        if (entry.name.toLowerCase().endsWith('.md')) {
          if (seen.has(full)) continue;
          seen.add(full);
          const relFromSrc = path.relative(rootSrcDir, full);
          const parsed = path.parse(relFromSrc);
          const outRelHtml = toPosix(path.join(parsed.dir, `${parsed.name.toLowerCase()}.html`));
          results.push({
            absPath: full,
            relSrc: displayRel(full),
            outRelHtml,
            slug: outRelHtml.replace(/\.html$/i, '')
          });
        } else if (copyAssets) {
          addAsset(full, toPosix(path.relative(rootSrcDir, full)));
        }
      }
    }
  }

  function addSingleFile(resolved) {
    if (seen.has(resolved)) return;
    seen.add(resolved);
    watchDirs.push(path.dirname(resolved));

    const parsed = path.parse(resolved);
    const isReadme = parsed.name.toLowerCase() === 'readme';
    const parentName = path.basename(parsed.dir).toLowerCase();
    const defaultName = (isReadme && parentName && parentName !== path.basename(rootDir).toLowerCase())
      ? `${parentName}.html`
      : `${parsed.name.toLowerCase()}.html`;
    const outRelHtml = singleOutFile ? path.basename(singleOutFile) : defaultName;
    results.push({
      absPath: resolved,
      relSrc: displayRel(resolved),
      outRelHtml,
      slug: outRelHtml.replace(/\.html$/i, '')
    });

    // Copy locally referenced assets (only files actually used by this page)
    if (copyAssets) {
      let raw = '';
      try { raw = fs.readFileSync(resolved, 'utf8'); } catch { return; }
      for (const ref of extractLocalRefs(raw)) {
        const clean = ref.split('#')[0];
        if (!clean || clean.toLowerCase().endsWith('.md')) continue;
        const target = path.resolve(path.dirname(resolved), clean);
        try {
          if (fs.statSync(target).isFile()) {
            addAsset(target, toPosix(path.relative(path.dirname(resolved), target)));
          }
        } catch { /* missing — skip */ }
      }
    }
  }

  for (const p of targetPaths) {
    const resolved = path.resolve(rootDir, String(p).trim());
    if (!fs.existsSync(resolved)) {
      log.warn(`Source not found: ${p}`);
      continue;
    }
    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      walkDir(resolved, resolved);
    } else if (stat.isFile() && resolved.toLowerCase().endsWith('.md')) {
      addSingleFile(resolved);
    } else if (stat.isFile()) {
      log.warn(`Source is not a .md file, skipped: ${p}`);
    }
  }

  return { files: results, assetsOut, watchDirs };
}

/** Copy an entire --assets directory (CNAME, robots.txt, favicon, …) into the output root. */
function collectAssetDir(rootDirAbs, currentDir, out) {
  out.watchDirs.push(currentDir);
  for (const entry of listDirSafe(currentDir, out.log)) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectAssetDir(rootDirAbs, full, out);
    } else if (entry.isFile()) {
      out.assetsOut.set(full, toPosix(path.relative(rootDirAbs, full)));
    }
  }
}

/* ══════════════════════ Markdown → HTML ══════════════════════ */

export function createCommonMarkParser(options = {}) {
  const toc = [];
  const md = new MarkdownIt('commonmark', {
    html: true,
    linkify: true,
    typographer: false
  });

  md.enable(['table', 'strikethrough']);

  md.renderer.rules.table_open = () => '<div class="table-wrap"><table>\n';
  md.renderer.rules.table_close = () => '</table></div>\n';

  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    const lang = (token.info || '').trim().split(/\s+/)[0] || 'text';
    let highlighted;
    if (lang && hljs.getLanguage(lang)) {
      highlighted = hljs.highlight(token.content, { language: lang }).value;
    } else {
      highlighted = escapeHtml(token.content);
    }
    return `<div class="code-wrap"><div class="code-header"><span class="win-dots"><i></i><i></i><i></i></span><span class="code-lang">${escapeHtml(lang)}</span><button type="button" class="copy-btn" data-copy>Copy</button></div><div class="code-scroll"><pre><code class="language-${escapeHtml(lang)}">${highlighted}</code></pre></div></div>\n`;
  };

  const usedIds = new Map();
  md.renderer.rules.heading_open = (tokens, idx) => {
    const token = tokens[idx];
    const level = Number(token.tag.slice(1));
    const inline = tokens[idx + 1];
    const rawText = inline ? inline.content : '';
    let id = slugify(rawText) || `section-${idx}`;
    if (usedIds.has(id)) {
      const count = usedIds.get(id) + 1;
      usedIds.set(id, count);
      id = `${id}-${count}`;
    } else {
      usedIds.set(id, 1);
    }
    if (level === 2 || level === 3) {
      toc.push({ level, id, text: rawText });
    }
    return `<${token.tag} id="${escapeHtml(id)}">`;
  };

  md.renderer.rules.heading_close = (tokens, idx) => {
    const token = tokens[idx];
    const level = Number(token.tag.slice(1));
    if (level === 2 || level === 3) {
      const lastToc = toc[toc.length - 1];
      const anchor = lastToc ? `<a class="h-anchor" href="#${escapeHtml(lastToc.id)}" aria-label="Anchor">#</a>` : '';
      return `${anchor}</${token.tag}>\n`;
    }
    if (level === 1) {
      return `</${token.tag}><svg class="h1-squig" viewBox="0 0 240 10" preserveAspectRatio="none" aria-hidden="true"><path d="M2 6 Q 14 1 26 6 T 50 6 T 74 6 T 98 6 T 122 6 T 146 6 T 170 6 T 194 6 T 218 6 T 238 6" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>\n`;
    }
    return `</${token.tag}>\n`;
  };

  const defaultLinkOpen = md.renderer.rules.link_open || ((tokens, idx, opts, env, self) => self.renderToken(tokens, idx, opts));
  md.renderer.rules.link_open = (tokens, idx, opts, env, self) => {
    const hrefIdx = tokens[idx].attrIndex('href');
    if (hrefIdx >= 0) {
      let href = tokens[idx].attrs[hrefIdx][1];
      if (!/^(https?:|mailto:|tel:|data:)/i.test(href) && !href.startsWith('#')) {
        if (options.rewriteLink) {
          href = options.rewriteLink(href);
        } else {
          href = href.replace(/\.md(#.*)?$/i, '.html$1').toLowerCase();
        }
        tokens[idx].attrs[hrefIdx][1] = href;
      }
    }
    return defaultLinkOpen(tokens, idx, opts, env, self);
  };

  return { md, toc };
}

export function renderMarkdown(markdownSource, options = {}) {
  const { md, toc } = createCommonMarkParser(options);
  const html = md.render(markdownSource);
  return { html, toc };
}

/* ══════════════════════ Build ══════════════════════ */

function normalizeOptions(raw = {}) {
  const rootDir = path.resolve(raw.rootDir || process.cwd());

  const outRaw = raw.outTarget ?? raw.out;
  const outStr = (outRaw == null || String(outRaw).trim() === '') ? 'docs' : String(outRaw);
  const outTarget = path.isAbsolute(outStr) ? path.resolve(outStr) : path.resolve(rootDir, outStr);

  const resolveFromRoot = (p) => (path.isAbsolute(p) ? path.resolve(p) : path.resolve(rootDir, p));

  const inputs = toArray(raw.inputs ?? raw.src, ['docs/src']).map(resolveFromRoot);
  const assetsDirs = toArray(raw.assets, []).map(resolveFromRoot);

  const ignoreArr = toArray(raw.ignore, []);
  const ignore = ignoreArr.length > 0 ? ignoreArr : ['node_modules', 'dist', 'ssg-engine'];

  return {
    rootDir,
    inputs,
    outTarget,
    assetsDirs,
    ignore,
    siteName: String(raw.siteName || 'LabMate').slice(0, 40),
    repoUrl: String(raw.repoUrl || 'https://github.com/ScorpioNov2/labmate'),
    homeHref: String(raw.homeHref || '../index.html'),
    siteUrl: String(raw.siteUrl || '').trim(),
    lang: String(raw.lang || 'vi'),
    index: !!raw.index,
    sitemap: raw.sitemap !== false,
    copyAssets: raw.copyAssets !== false,
    quiet: !!raw.quiet,
    dryRun: !!raw.dryRun
  };
}

/**
 * Build the documentation site. Never calls process.exit — throws SsgError
 * (with .code) on failure, so it is safe to use both as a library and inside CI.
 *
 * @returns {{ pages:number, assets:number, sitemap:boolean, outDir:string, ms:number, watchDirs:string[], sources:string[] }}
 */
export function buildDocsSite(rawOptions = {}) {
  const opts = normalizeOptions(rawOptions);
  const log = createLogger(opts.quiet);
  const startedAt = Date.now();

  const isSingleOutHtml = opts.outTarget.toLowerCase().endsWith('.html');
  const outDir = isSingleOutHtml ? path.dirname(opts.outTarget) : opts.outTarget;

  const collected = collectMarkdownFiles(opts.inputs, opts.rootDir, {
    log,
    ignore: opts.ignore,
    absOutDir: outDir,
    copyAssets: opts.copyAssets,
    singleOutFile: isSingleOutHtml ? path.basename(opts.outTarget) : null
  });
  const { files, assetsOut, watchDirs } = collected;

  if (files.length === 0) {
    throw new SsgError('No .md files found to compile!', 1);
  }
  if (isSingleOutHtml && files.length > 1) {
    throw new SsgError(
      `--out points to a single .html file but ${files.length} .md sources were found — use exactly one source, or point --out to a directory.`,
      2
    );
  }

  for (const ad of opts.assetsDirs) {
    let stat = null;
    try { stat = fs.statSync(ad); } catch { /* warned below */ }
    if (!stat || !stat.isDirectory()) {
      log.warn(`--assets: directory not found: ${ad}`);
      continue;
    }
    collectAssetDir(ad, ad, { log, assetsOut, watchDirs });
  }

  if (!opts.dryRun) fs.mkdirSync(outDir, { recursive: true });

  const absToOutMap = new Map();
  for (const f of files) absToOutMap.set(f.absPath, f.outRelHtml);

  const prepared = files.map(f => {
    const rawMd = fs.readFileSync(f.absPath, 'utf8');
    return { ...f, rawMd, title: extractTitle(rawMd, path.parse(f.absPath).name) };
  });

  const searchIndex = [];
  const renderedList = [];

  for (const item of prepared) {
    const currentOutAbs = path.join(outDir, item.outRelHtml);
    const currentOutDir = path.dirname(currentOutAbs);

    const { html, toc } = renderMarkdown(item.rawMd, {
      rewriteLink: (href) => {
        const parts = String(href).split('#');
        const rawPath = parts[0] || '';
        const hash = parts.length > 1 ? `#${parts.slice(1).join('#')}` : '';

        let decoded = rawPath;
        try { decoded = decodeURI(rawPath); } catch { /* keep as-is */ }

        const targetAbs = path.resolve(path.dirname(item.absPath), decoded);
        if (absToOutMap.has(targetAbs)) {
          const targetOutAbs = path.join(outDir, absToOutMap.get(targetAbs));
          const relLink = toPosix(path.relative(currentOutDir, targetOutAbs));
          return relLink + hash;
        }
        if (/\.md$/i.test(rawPath)) {
          const fixed = rawPath.replace(/([^/]+)\.md$/i, (m, base) => `${base.toLowerCase()}.html`);
          return fixed + hash;
        }
        return rawPath + hash;
      }
    });

    searchIndex.push({
      title: item.title,
      section: item.title,
      snippet: item.relSrc,
      href: item.outRelHtml
    });
    for (const h of toc) {
      searchIndex.push({
        title: item.title,
        section: h.text,
        snippet: `${item.outRelHtml}#${h.id}`,
        href: `${item.outRelHtml}#${h.id}`
      });
    }

    renderedList.push({ item, html, toc, currentOutAbs, currentOutDir });
  }

  // 1) Copy assets first
  let assetsCopied = 0;
  for (const [absSrc, relOut] of assetsOut) {
    const dest = path.join(outDir, relOut);
    if (path.resolve(dest) === path.resolve(absSrc)) continue;
    if (opts.dryRun) {
      log.info(`[dry] asset   ${relOut}`);
    } else {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(absSrc, dest);
    }
    assetsCopied++;
  }

  const hasExplicitIndex = renderedList.some(r => r.item.outRelHtml.toLowerCase() === 'index.html');
  const generateBookIndex = opts.index && !isSingleOutHtml && !hasExplicitIndex;

  // 2) Write the HTML pages
  let pagesWritten = 0;
  for (const { item, html, toc, currentOutAbs, currentOutDir } of renderedList) {
    const depth = item.outRelHtml.split('/').length - 1;
    const prefix = depth > 0 ? '../'.repeat(depth) : '';

    const navItems = [
      ...(generateBookIndex ? [{ slug: 'index', dir: '', title: 'Mục lục', i18nKey: 'index_nav', href: prefix + 'index.html' }] : []),
      ...prepared.map(nav => {
        const navAbs = path.join(outDir, nav.outRelHtml);
        const d = toPosix(path.dirname(nav.outRelHtml));
        return {
          slug: nav.slug,
          dir: d === '.' ? '' : d,
          title: nav.title,
          href: toPosix(path.relative(currentOutDir, navAbs))
        };
      })
    ];

    const pageHomeHref = prefix + opts.homeHref;
    const pageSearchIndex = searchIndex.map(s => ({ ...s, href: prefix + s.href }));

    const fullHtml = renderDocPage({
      title: item.title,
      description: `${item.title} — ${opts.siteName} Documentation`,
      contentHtml: html,
      navItems,
      tocItems: toc,
      searchIndex: pageSearchIndex,
      currentSlug: item.slug,
      homeHref: pageHomeHref,
      repoUrl: opts.repoUrl,
      siteName: opts.siteName,
      lang: opts.lang
    });

    if (opts.dryRun) {
      log.info(`[dry] page    ${item.outRelHtml}`);
    } else {
      fs.mkdirSync(currentOutDir, { recursive: true });
      fs.writeFileSync(currentOutAbs, fullHtml, 'utf8');
      log.info(`[SSG] ${item.relSrc}  -->  ${toPosix(path.relative(opts.rootDir, currentOutAbs))}`);
    }
    pagesWritten++;
  }

  // 2b) Optional Book Table of Contents index.html (--index)
  if (generateBookIndex) {
    const chapters = renderedList.map(({ item, toc }, idx) => {
      const d = toPosix(path.dirname(item.outRelHtml));
      return {
        num: String(idx + 1).padStart(2, '0'),
        id: `chapter-${item.slug}`,
        dir: d === '.' ? '' : d,
        title: item.title,
        href: item.outRelHtml,
        summary: extractSummary(item.rawMd),
        sections: toc
          .filter(h => h.level === 2 || h.level === 3)
          .map(h => ({ level: h.level, text: h.text, href: `${item.outRelHtml}#${h.id}` }))
      };
    });

    const tocItems = chapters.map(ch => ({
      level: 2,
      id: ch.id,
      text: `${ch.num}. ${ch.title}`
    }));

    const rootNavItems = [
      { slug: 'index', dir: '', title: 'Mục lục', i18nKey: 'index_nav', href: 'index.html' },
      ...prepared.map(nav => {
        const d = toPosix(path.dirname(nav.outRelHtml));
        return {
          slug: nav.slug,
          dir: d === '.' ? '' : d,
          title: nav.title,
          href: nav.outRelHtml
        };
      })
    ];

    const fullIndexHtml = renderDocPage({
      title: `${opts.siteName} Docs`,
      description: `${opts.siteName} Documentation — Table of Contents`,
      contentHtml: renderBookIndex({ siteName: opts.siteName, chapters }),
      navItems: rootNavItems,
      tocItems,
      searchIndex,
      currentSlug: 'index',
      homeHref: opts.homeHref,
      repoUrl: opts.repoUrl,
      siteName: opts.siteName,
      lang: opts.lang
    });

    const indexOutAbs = path.join(outDir, 'index.html');
    if (opts.dryRun) {
      log.info('[dry] index   index.html');
    } else {
      fs.writeFileSync(indexOutAbs, fullIndexHtml, 'utf8');
      log.info(`[SSG] [INDEX]        -->  ${toPosix(path.relative(opts.rootDir, indexOutAbs))}`);
    }
    pagesWritten++;
  }

  // 3) sitemap.xml (only when --site-url is set)
  let sitemapWritten = false;
  if (opts.sitemap && opts.siteUrl) {
    const base = opts.siteUrl.replace(/\/+$/, '');
    const pageList = [
      ...(generateBookIndex ? [{ outRelHtml: 'index.html', mtime: new Date().toISOString() }] : []),
      ...files.map(f => {
        let lastmod = new Date().toISOString();
        try { lastmod = fs.statSync(f.absPath).mtime.toISOString(); } catch { /* fall back to "now" */ }
        return { outRelHtml: f.outRelHtml, mtime: lastmod };
      })
    ];
    const urls = pageList.map(p => {
      const loc = [base, ...p.outRelHtml.split('/').map(encodeURIComponent)].join('/');
      return `  <url><loc>${escapeHtml(loc)}</loc><lastmod>${p.mtime}</lastmod></url>`;
    });
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
    if (opts.dryRun) {
      log.info('[dry] page    sitemap.xml');
    } else {
      fs.writeFileSync(path.join(outDir, 'sitemap.xml'), xml, 'utf8');
    }
    sitemapWritten = true;
    log.info(`[SSG] sitemap.xml  -->  ${urls.length} URL`);
  }

  return {
    pages: pagesWritten,
    assets: assetsCopied,
    sitemap: sitemapWritten,
    outDir,
    ms: Date.now() - startedAt,
    watchDirs,
    sources: files.map(f => f.absPath)
  };
}

/* ══════════════════════ CLI ══════════════════════ */
const CLI_VALUE_OPTS = {
  '--src': 'inputs', '-s': 'inputs',
  '--out': 'out', '-o': 'out',
  '--config': 'config', '-c': 'config',
  '--ignore': 'ignore',
  '--site-name': 'siteName',
  '--repo-url': 'repoUrl',
  '--home-href': 'homeHref',
  '--site-url': 'siteUrl',
  '--lang': 'lang',
  '--assets': 'assets'
};
const CLI_BOOL_FLAGS = {
  '--watch': 'watch', '-w': 'watch',
  '--quiet': 'quiet', '-q': 'quiet',
  '--dry-run': 'dryRun',
  '--index': 'index',
  '--no-sitemap': 'noSitemap',
  '--no-copy-assets': 'noCopyAssets',
  '--help': 'help', '-h': 'help',
  '--version': 'version', '-v': 'version'
};

function parseArgs(argv) {
  const out = { values: {}, flags: {}, positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (CLI_VALUE_OPTS[a]) {
      const v = argv[++i];
      if (v == null || (v.startsWith('-') && v !== '-')) {
        console.error(`[SSG:ERROR] ${a} expects a value (e.g. ${a} docs/src). See --help.`);
        process.exit(2);
      }
      const key = CLI_VALUE_OPTS[a];
      (out.values[key] ??= []).push(v);
    } else if (CLI_BOOL_FLAGS[a]) {
      out.flags[CLI_BOOL_FLAGS[a]] = true;
    } else if (a.startsWith('-') && a !== '-') {
      console.error(`[SSG:ERROR] Unknown option: ${a}. See --help.`);
      process.exit(2);
    } else {
      out.positional.push(a);
    }
  }
  return out;
}

function printHelp() {
  console.log(`
LabMate Docs SSG v${VERSION} — Markdown → static docs site (Paperbot UI)

USAGE
  node docs/ssg-engine/index.js [sources...] [options]

SOURCES & OUTPUT
  -s, --src <path,...>    Source directories or .md files (default: docs/src).
                          The flag is repeatable; values can also be comma-separated.
  -o, --out <target>      Output directory; or an .html path to build exactly one file
                          (default: docs)
      --index             Generate a ruled-notebook Table of Contents at <out>/index.html
  -                       Read Markdown from stdin: cat x.md | node index.js - -o out.html

CONFIGURATION
  -c, --config <file>     Load a JSON config; ssg.config.json is auto-detected when omitted
      --ignore <a,b>      Directories skipped while scanning (default: node_modules,dist,ssg-engine)
      --site-name <name>  Site name shown in the brand & <title> (default: LabMate)
      --repo-url <url>    GitHub link in the top bar
      --home-href <path>  "Home" link target (default: ../index.html)
      --lang <vi|en|ru>   Default page language (default: vi)

PUBLISHING / WORKFLOWS
      --site-url <url>    Site root URL → also generates sitemap.xml
      --no-sitemap        Do not generate sitemap.xml
      --assets <dir,...>  Static asset directories copied into the output root
                          (CNAME, robots.txt, favicon, …)
      --no-copy-assets    Do not copy images/files attached to the sources
      --dry-run           Print the build plan without writing files (CI safety check)
  -q, --quiet             Silent — only warnings and errors
  -w, --watch             Watch for changes and rebuild continuously (local dev)
  -v, --version           Print version
  -h, --help              This help

EXIT CODES (use as workflow conditions)
  0 = success · 1 = no sources / build error · 2 = invalid configuration

EXAMPLES
  node docs/ssg-engine/index.js --src docs/src --out _site/docs --index --site-url https://scorpionov2.github.io/labmate/
  node docs/ssg-engine/index.js docs/src/guide.md -o docs/guide.html
  cat CHANGELOG.md | node docs/ssg-engine/index.js - -o docs/changelog.html
  node docs/ssg-engine/index.js --dry-run -q && echo "BUILD OK"
`);
}

function findDefaultConfig(rootDir) {
  for (const name of DEFAULT_CONFIG_NAMES) {
    const p = path.join(rootDir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function loadConfigFile(file, log) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new SsgError(`Cannot read config file: ${file} (${err.message})`, 2);
  }
  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch (err) {
    throw new SsgError(`Invalid JSON config (${file}): ${err.message}`, 2);
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new SsgError(`Config must be a JSON object (${file}).`, 2);
  }
  for (const k of Object.keys(cfg)) {
    if (!KNOWN_CONFIG_KEYS.has(k)) log.warn(`Config ignores unknown key: "${k}"`);
  }
  return cfg;
}

/** Merge DEFAULTS ← config file ← CLI flags. Returns raw options for buildDocsSite. */
function buildRunOptions({ cli, configPath, rootDir }) {
  const log = createLogger(!!cli.flags.quiet);
  const cfg = configPath ? loadConfigFile(configPath, log) : {};
  const v = cli.values;
  const first = (key) => (v[key] && v[key].length ? v[key][0] : undefined);
  const list = (key) => (v[key] ? v[key].flatMap(s => String(s).split(',')) : []);

  const inputs = [
    ...(cfg.inputs !== undefined ? toArray(cfg.inputs, []) : []),
    ...list('inputs'),
    ...cli.positional
  ].map(s => s.trim()).filter(Boolean);
  if (inputs.length === 0) inputs.push('docs/src');

  const hasCfgIgnore = cfg.ignore !== undefined;
  const hasCliIgnore = v.ignore && v.ignore.length > 0;
  const ignore = (hasCfgIgnore || hasCliIgnore)
    ? [
        ...(hasCfgIgnore ? toArray(cfg.ignore, []) : []),
        ...list('ignore')
      ]
    : ['node_modules', 'dist', 'ssg-engine'];

  return {
    rootDir,
    inputs,
    out: first('out') ?? cfg.out,
    ignore,
    assets: [
      ...(cfg.assets !== undefined ? toArray(cfg.assets, []) : []),
      ...list('assets')
    ],
    siteName: first('siteName') ?? cfg.siteName,
    repoUrl: first('repoUrl') ?? cfg.repoUrl,
    homeHref: first('homeHref') ?? cfg.homeHref,
    siteUrl: first('siteUrl') ?? cfg.siteUrl,
    lang: first('lang') ?? cfg.lang,
    index: !!(cli.flags.index || cfg.index),
    sitemap: cli.flags.noSitemap ? false : (cfg.sitemap !== false),
    copyAssets: cli.flags.noCopyAssets ? false : (cfg.copyAssets !== false),
    quiet: !!(cli.flags.quiet || cfg.quiet),
    dryRun: !!cli.flags.dryRun
  };
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', c => { buf += c; });
    process.stdin.on('end', () => resolve(buf));
    process.stdin.on('error', reject);
  });
}

/* ══════════════════════ Watch mode (dev) ══════════════════════ */

function runWatch({ cli, configPath, rootDir }) {
  const log = createLogger(false);
  const watchers = new Map();
  let outDirCurrent = null;
  let building = false;
  let timer = null;

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(rebuild, 200);
  }

  function syncWatchers(dirs) {
    const want = new Set(dirs.map(d => path.resolve(d)));
    if (configPath) want.add(path.resolve(path.dirname(configPath)));
    for (const [dir, w] of [...watchers]) {
      if (!want.has(dir)) {
        try { w.close(); } catch { /* already closed */ }
        watchers.delete(dir);
      }
    }
    for (const dir of want) {
      if (watchers.has(dir)) continue;
      try {
        const w = fs.watch(dir, (_evt, filename) => {
          if (filename && outDirCurrent) {
            const changed = path.resolve(dir, filename);
            if (changed === outDirCurrent || changed.startsWith(outDirCurrent + path.sep)) return;
          }
          schedule();
        });
        w.on('error', () => {
          try { w.close(); } catch { /* already closed */ }
          watchers.delete(dir);
        });
        watchers.set(dir, w);
      } catch (err) {
        log.warn(`Cannot watch ${dir}: ${err.message}`);
      }
    }
  }

  function rebuild() {
    if (building) { schedule(); return; }
    building = true;
    try {
      const runOpts = buildRunOptions({ cli, configPath, rootDir });
      const res = buildDocsSite(runOpts);
      outDirCurrent = path.resolve(res.outDir);
      console.log(`[SSG] ✔ rebuild ${res.pages} pages · ${res.assets} assets (${res.ms}ms)`);
      const extraDirs = toArray(runOpts.assets, []).map(a => path.resolve(rootDir, a));
      syncWatchers([...res.watchDirs, ...extraDirs]);
    } catch (err) {
      if (err instanceof SsgError) log.error(err.message);
      else log.error(`Unexpected error: ${(err && err.stack) || err}`);
    } finally {
      building = false;
    }
  }

  let initialDirs = [];
  try {
    const runOpts = buildRunOptions({ cli, configPath, rootDir });
    const res = buildDocsSite(runOpts);
    outDirCurrent = path.resolve(res.outDir);
    initialDirs = [...res.watchDirs, ...toArray(runOpts.assets, []).map(a => path.resolve(rootDir, a))];
  } catch (err) {
    log.error(err.message || String(err));
    const fallback = buildRunOptions({ cli, configPath, rootDir }).inputs
      .map(p => path.resolve(rootDir, p))
      .filter(p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } });
    initialDirs = fallback;
  }
  syncWatchers(initialDirs);
  console.log(`[SSG] 👀 Watch mode — watching ${watchers.size} directories. Press Ctrl+C to exit.`);
  process.on('SIGINT', () => {
    for (const [, w] of watchers) { try { w.close(); } catch { /* already closed */ } }
    console.log('\n[SSG] Watch mode exited.');
    process.exit(0);
  });
}

/* ══════════════════════ main ══════════════════════ */

async function main() {
  const cli = parseArgs(process.argv.slice(2));
  if (cli.flags.help) { printHelp(); return; }
  if (cli.flags.version) { console.log(VERSION); return; }

  const rootDir = process.cwd();
  let configPath = null;
  if (cli.values.config && cli.values.config[0]) {
    configPath = path.resolve(rootDir, cli.values.config[0]);
    if (!fs.existsSync(configPath)) throw new SsgError(`Config file not found: ${configPath}`, 2);
  } else {
    configPath = findDefaultConfig(rootDir);
  }
  if (configPath) console.log(`[SSG] Config: ${configPath}`);

  let opts = buildRunOptions({ cli, configPath, rootDir });

  // Source "-" = read Markdown from stdin (handy for pipelines & workflows)
  if (opts.inputs.includes('-')) {
    if (process.stdin.isTTY) throw new SsgError('Source "-" expects piped stdin data (e.g. cat file.md | node index.js -).', 2);
    const data = await readStdin();
    if (!data.trim()) throw new SsgError('stdin is empty — nothing to compile.', 2);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'labmate-ssg-'));
    const tmpMd = path.join(tmpDir, 'stdin.md');
    fs.writeFileSync(tmpMd, data, 'utf8');
    opts.inputs = opts.inputs.map(p => (p === '-' ? tmpMd : p));
    if (opts.out == null) opts.out = 'stdin.html';
    if (cli.flags.watch) {
      console.error('[SSG:warn] --watch is not supported with stdin input — ignoring watch.');
      cli.flags.watch = false;
    }
  }

  if (cli.flags.watch) {
    runWatch({ cli, configPath, rootDir });
    return;
  }

  const res = buildDocsSite(opts);
  if (!opts.quiet) {
    const rel = toPosix(path.relative(rootDir, res.outDir)) || res.outDir;
    console.log(`[SSG] ✔ Done: ${res.pages} pages · ${res.assets} assets${res.sitemap ? ' · sitemap.xml' : ''} → ${rel} (${res.ms}ms)`);
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch(err => {
    if (err instanceof SsgError) {
      console.error(`[SSG:ERROR] ${err.message}`);
      process.exit(err.code ?? 1);
    }
    console.error('[SSG:ERROR] Unexpected error:', err);
    process.exit(1);
  });
}
