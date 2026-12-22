# Vendored Third-Party Assets

- `prism.min.js`: Unmodified minified bundle of **PrismJS 1.29.0** (MIT License) for offline syntax highlighting inside Skillweaver's single-executable build.
- `katex/`: Offline bundle of **KaTeX 0.16.22** (MIT License) for lazy-loaded mathematical typesetting (`katex.min.js`, `.woff2`-trimmed `katex.min.css`, and `.woff2`-only fonts under `fonts/`).
- `mermaid/`: Offline bundle of **Mermaid 11.4.1** (MIT License) for lazy-loaded diagram rendering (`mermaid.min.js`).

Do not hand-edit vendored bundles. To regenerate or update them, run from the repository root:

```powershell
.\scripts\update-prism.ps1
.\scripts\update-katex.ps1
.\scripts\update-mermaid.ps1
```
