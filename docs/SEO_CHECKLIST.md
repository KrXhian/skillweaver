# Skillweaver Google & GitHub SEO Checklist (`KrXhian/skillweaver`)

Shipping strong copy, structured data, and sitemaps in Git gives Google everything it needs to index Skillweaver cleanly. Complete the one-time 3-minute GitHub + Search Console steps below so Google indexes `https://skillweaver.ai/` right after pushing.

---

## 1. GitHub Repository "About" Metadata (Right Sidebar)

Open `https://github.com/KrXhian/skillweaver` -> click the gear icon next to **About** and paste:

- **Description**:
  `Local-first desktop Markdown editor, citation-weighted knowledge graph & multi-key BYOK AI workspace over plain .md folders (Rust + Tauri v2, zero Node.js, built-in MCP server).`
- **Website**:
  `https://skillweaver.ai/`
- **Topics** (GitHub allows up to 20):
  `skillweaver`, `markdown-editor`, `local-first`, `knowledge-graph`, `weighted-graph`, `obsidian-alternative`, `notion-alternative`, `pkm`, `notes-app`, `tauri`, `rust`, `byok`, `ai-assistant`, `mcp-server`, `model-context-protocol`, `wikilinks`, `block-editor`, `desktop-app`, `windows`, `second-brain`

---

## 2. Turn On GitHub Pages (`/docs`) + `skillweaver.ai`

1. Push your commits including `docs/` and `docs/CNAME` (`skillweaver.ai`) to `main`.
2. In your GitHub repo: **Settings** -> **Pages**:
   - **Source**: `Deploy from a branch`
   - **Branch**: `main`, folder: `/docs` -> **Save**
   - **Custom domain**: `skillweaver.ai` -> **Save**, then check **Enforce HTTPS** once GoDaddy DNS (`4` GitHub `A` records + `www` CNAME) propagates.
3. Verify `https://skillweaver.ai/` loads cleanly (plus `/sitemap.xml` and `/robots.txt`).

---

## 3. Submit to Google Search Console (Fastest Indexing)

Instead of waiting weeks for Google to stumble onto the domain:

1. Go to [Google Search Console](https://search.google.com/search-console) and add a **URL prefix** property:
   `https://skillweaver.ai/`
2. Choose **HTML tag** verification (or upload the tiny verification HTML file into `docs/` and push).
3. Once verified:
   - Open **Sitemaps** -> submit `sitemap.xml`
   - Open **URL Inspection** -> enter `https://skillweaver.ai/` -> click **Request Indexing**

*(Google also crawls `https://github.com/KrXhian/skillweaver`, so once both the GitHub repo and `https://skillweaver.ai/` link to each other with `SoftwareApplication` + `FAQPage` schema, searches for `"skillweaver markdown"` or `"skillweaver desktop"` differentiate clearly from `OSU-NLP-Group/SkillWeaver`.)*

---

## 4. High-Signal External Backlinks (How You Climb to Page 1 for `"skillweaver"`)

Search engines rank pages based on authority/backlinks in addition to page metadata:

1. Publish a tagged GitHub Release (`v0.1.0`+) attaching `skillweaver-windows-x64.exe` and `skillweaver-windows-arm64.exe` from `.github/workflows/release.yml`.
2. Submit Skillweaver to **AlternativeTo** (linking both GitHub + `https://skillweaver.ai/`).
3. Submit a concise PR to **awesome-tauri** and **awesome-mcp-servers** / MCP directories.
4. Post a showcase thread on **r/ObsidianMD**, **r/PKMS**, **r/LocalLLaMA**, or **Show HN** with a screenshot showing the Side/Fullscreen Citation-Weighted Knowledge Graph (`<--->` / `--->` strength colors, double-ring active page, 1-click AI cluster) + `--mcp` workflow.
