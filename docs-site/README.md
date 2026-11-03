# SessionTether documentation website

This site uses VitePress's default theme, local full-text search, Markdown pages,
syntax highlighting, copy buttons, responsive navigation, and light/dark mode.
The theme adds a small SessionTether color and typography override.

## Development

From `docs-site/`:

```sh
corepack enable
yarn install --immutable
yarn dev
```

## Production build

```sh
yarn build
yarn preview
```

VitePress reads `content/` and emits static HTML and assets to `dist/`.
Configure navigation in `content/.vitepress/config.ts`. Edit the guide and API
reference Markdown files in `content/guide/` and `content/reference/`.

Docs describe the current v0.1.0 source, rather than the README's proposed API.
Update API pages and implementation status whenever the library contract changes.
The site is an independent Yarn project and does not change the library's Yarn
workspace dependencies.

## GitHub Pages deployment

In the repository's **Settings > Pages**, set **Build and deployment > Source**
to **GitHub Actions** before the first deployment.

`.github/workflows/deploy-docs.yml` builds and deploys the site when changes to
`docs-site/`, shared `assets/`, the Yarn configuration, or the workflow are pushed
to `main`. You can also run **Deploy docs to GitHub Pages** manually from the
Actions tab; deployment runs only from `main`.

The workflow installs only the docs dependencies using the committed lockfile
and publishes `docs-site/dist`. It takes the site's base path from GitHub Pages
and passes it as `DOCS_BASE`, supporting both repository URLs and custom domains.
Local builds default to `/`. The deployment's URL appears in the `github-pages`
environment after a successful run. No additional deployment secret is needed.

## Shared branding

The docs and example client both serve `assets/sessiontether-logo.png`
from the repository's shared assets directory. Their colors, font stacks, and
corner radius come from `assets/sessiontether-theme.css`. Update that file to keep
both interfaces consistent. Build from the repository checkout so these shared
assets are available; do not copy `docs-site/` on its own for source builds.

The palette uses navy surfaces, teal accents, and an off-white background. The
primary button color is a darker teal for readable white labels. The docs include
matching dark-mode colors; logos use a white silhouette on dark surfaces.

The package is `session-tether`, the exported class is `SessionTether`, and the
API reference is available at `/reference/session-tether`.
