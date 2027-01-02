# LabMate Docs SSG

This guide explains how to install, configure, and run **LabMate Docs SSG** — a Node.js static-site generator (SSG) that compiles **Markdown (CommonMark)** into a documentation site with the **LabMate Paperbot** UI (sidebar navigation, on-page TOC, `Ctrl+K` search, VI/EN/RU i18n, dark mode, syntax highlighting, and `<meta name="generator">` metadata) — both locally for development and inside **CI/CD workflows** (GitHub Actions, GitLab CI, or plain shell scripts).

---

## 1. Repository Layout

The static web surfaces of LabMate are organized across three directories:

```text
labmate/
├── landing-page/
│   └── index.html          # Main landing page & interactive Paperbot demo
├── chatbox/
│   └── index.html          # Zero-build Paper-style Web UI
└── docs/
    ├── src/                # Markdown documentation sources
    └── ssg-engine/         # Static-site generator engine
```

- **`landing-page/index.html`**: The main entry page (`https://scorpionov2.github.io/labmate/`).
- **`chatbox/index.html`**: The live web chat interface (`https://scorpionov2.github.io/labmate/chatbox/`).
- **`docs/src/` & `docs/ssg-engine/`**: Markdown sources and the SSG engine, compiled into whatever target directory you specify via `--out` (defaulting to `docs/`, e.g. `https://scorpionov2.github.io/labmate/docs/`).

---

## 2. Quick Start

Run from the repository root:

```bash
npm install --prefix docs/ssg-engine
node docs/ssg-engine/index.js --index           # builds docs/src → docs/ + index.html
node docs/ssg-engine/index.js --index --watch   # dev: watch & rebuild on change
```

---

## 3. CLI Reference

| Flag | Description | Default |
|---|---|---|
| `-s, --src <a,b>` | Sources: directories or `.md` files (repeatable flag, comma-separated values) | `docs/src` |
| `-o, --out <target>` | Output: a directory, or an `*.html` path to build a single file (fails fast if given multiple sources) | `docs` |
| `--index` | Generate a ruled-notebook Table of Contents (`I. -> A. -> 1.` with margin summaries) at `<out>/index.html` when no explicit `index.md` exists | `false` |
| `-` | Read Markdown from stdin | — |
| `-c, --config <file>` | Load a JSON config (`ssg.config.json` is auto-detected when omitted) | — |
| `--ignore <a,b>` | Directories skipped while scanning (the output directory is also auto-excluded) | `node_modules,dist,ssg-engine` |
| `--site-name` | Site name shown in the brand & `<title>` | `LabMate` |
| `--repo-url` | GitHub link in the top bar | `https://github.com/ScorpioNov2/labmate/` |
| `--home-href` | "Home" link target | `../index.html` |
| `--lang <vi\|en\|ru>` | Default page language | `vi` |
| `--site-url <url>` | Site root URL → also generates `sitemap.xml` | — |
| `--no-sitemap` | Disable the sitemap | — |
| `--assets <dir,...>` | Asset directories copied into the output root (`CNAME`, `robots.txt`, …) | — |
| `--no-copy-assets` | Do not copy images/files attached to sources | — |
| `-w, --watch` | Watch for changes & rebuild continuously | — |
| `--dry-run` | Print the build plan without writing files | — |
| `-q, --quiet` | Warnings & errors only | — |
| `-v, --version` / `-h, --help` | Version / help | — |

---

## 4. Configuration — `ssg.config.json`

The config file is auto-detected from the working directory (or set explicitly via `--config`). **CLI flags override the config file.** All paths are resolved from the directory the command runs in.

```json
{
  "inputs": ["docs/src"],
  "out": "docs",
  "index": true,
  "ignore": ["node_modules", "dist", "ssg-engine"],
  "siteName": "LabMate",
  "repoUrl": "https://github.com/ScorpioNov2/labmate/",
  "homeHref": "../index.html",
  "siteUrl": "https://scorpionov2.github.io/labmate/docs/",
  "lang": "vi",
  "assets": ["docs/public"],
  "sitemap": true,
  "copyAssets": true
}
```

---

## 5. Notebook Index (`--index`), Link Rewriting & Asset Handling

- **Ruled-notebook Table of Contents (`--index`):** When enabled in directory mode (and no `index.md` is already present), the engine generates `<out>/index.html` styled as a lined notebook sheet with left-margin chapter summaries and a three-level outline (`I. Chapter` → `A. H2 Section` → `1. H3 Subsection`), plus an **Index** entry pinned to the top of the sidebar across all pages.
- **Smart `.md` link rewriting:** Relative links ending in `.md` are automatically rewritten to `.html` — only the file name is lower-cased (directory subpaths stay intact), percent-encoded names are supported, and non-file schemes (`mailto:`, `tel:`, `data:`) are left untouched.
- **Directory mode:** The output directory is automatically excluded from source scanning, and every non-`.md` file inside `docs/src/` (images, PDFs, …) is copied to your `--out` directory **preserving its relative layout**.
- **Single-file / stdin mode:** The engine scans the Markdown for local links and images and copies **only the referenced files**.
- `--assets <dir>` copies an entire directory (`CNAME`, `robots.txt`, favicon, …) into the output root.

---

## 6. Sitemap

Whenever `--site-url` (or `siteUrl` in the config) is provided, the engine generates a `sitemap.xml` inside the output directory (including `index.html` when `--index` is active) — `lastmod` is taken from each source file's mtime.

---

## 7. Deploying to GitHub Pages (CI/CD)

Configure `.github/workflows/deploy-chatbox.yml` on branch `web-pages` to assemble `landing-page/`, `chatbox/`, and compile `docs/src/` directly into `_site/docs/`:

```yaml
- run: npm install
  working-directory: docs/ssg-engine
- run: |
    mkdir -p _site/chatbox
    cp -r landing-page/* _site/
    cp -r chatbox/* _site/chatbox/
    node docs/ssg-engine/index.js \
      --src docs/src \
      --out _site/docs \
      --index \
      --home-href ../index.html \
      --site-url https://scorpionov2.github.io/labmate/docs/
- uses: actions/configure-pages@v5
- uses: actions/upload-pages-artifact@v3
  with: { path: "_site" }
- uses: actions/deploy-pages@v4
```

> **Note:** Enable **Settings → Pages → Source: GitHub Actions** once, allow the `web-pages` branch under **Settings → Environments → github-pages**, and add `_site/` (or any custom `--out` folder) to `.gitignore`.

---

## 8. Exit Codes (Workflow Conditions)

| Code | Meaning |
|---|---|
| `0` | Build succeeded |
| `1` | No `.md` sources found / build error |
| `2` | Invalid configuration (broken JSON, missing flag value, `--out *.html` with multiple sources, …) |

---

## 9. Using as a Library

```js
import { buildDocsSite, renderMarkdown } from './docs/ssg-engine/index.js';

const res = buildDocsSite({
  rootDir: process.cwd(),
  inputs: ['docs/src'],
  out: 'docs',
  index: true,
  siteName: 'LabMate'
});
// res = { pages, assets, sitemap, outDir, ms, watchDirs, sources }
```

`buildDocsSite()` **never** calls `process.exit` — failures are thrown as `SsgError` (with `.code`) for you to handle cleanly in custom scripts.

---

## 10. More Examples

```bash
# Build a single file (with its referenced images)
node docs/ssg-engine/index.js docs/src/guide.md -o docs/guide.html

# Changelog generated from a pipeline
cat CHANGELOG.md | node docs/ssg-engine/index.js - -o docs/changelog.html

# Build check inside a PR (writes nothing)
node docs/ssg-engine/index.js --dry-run -q && echo "BUILD OK"
```
