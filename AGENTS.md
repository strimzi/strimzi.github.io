# AGENTS.md

This repository is the source for the `strimzi.io` website.
It is a Jekyll site built with Ruby and Bundler, with content split across Markdown, Liquid/HTML includes, YAML data, and SCSS partials.

## Scope and Priority

- Prefer changing source files in `_layouts/`, `_includes/`, `_sass/`, `_data/`, root `*.md` pages, and `_posts/`.
- Treat `_site/` as generated output; do not edit it directly.
- Treat `AGENTS.md`, `_site/`, `.jekyll-cache/`, `.bundle/`, `vendor/`, and other local build artifacts as non-page or generated content unless the task is specifically about agent instructions.
- Avoid touching `.functions/`; it is tooling infrastructure, not site source.
- Archived release docs under `docs/` may be imported/generated snapshots. Only edit them when the task is explicitly about those archived docs.

## Toolchain

- Ruby version: `3.2.3` from `.ruby-version`.
- Bundler lockfile expects Bundler `4.0.2` from `Gemfile.lock`.
- Core gems: `jekyll ~> 4.4`, `jekyll-feed`, `jekyll-paginate-v2`, `webrick`.
- Netlify build command: `bundle install && bundle exec jekyll build` from `netlify.toml`.

## Build Commands

- Install dependencies: `bundle install`
- Serve locally: `bundle exec jekyll serve`
- Production-style build: `bundle exec jekyll build`
- Netlify-equivalent build: `bundle install && bundle exec jekyll build`
- Container-based local serve: `docker run --rm -v ${PWD}:/srv/jekyll -p 4000:4000 -it jekyll/jekyll jekyll serve`
- Docker fallback for mismatched host Ruby/Bundler: `docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/work" -w /work ruby:3.2 bash -lc "gem install bundler:4.0.2 && bundle _4.0.2_ install && bundle _4.0.2_ exec jekyll build"`

## Lint and Test Reality

- No dedicated lint configuration was found (`.rubocop.yml`, `.editorconfig`, `.prettierrc*`, `eslint*`, `stylelint*`, and markdownlint config are absent).
- No automated test suite was found for this repository.
- No single-test runner exists because there is no test framework configured here.
- The practical validation step is a clean Jekyll build plus targeted manual review in the browser.

## Validation Commands

- Fastest repo-native validation: `bundle exec jekyll build`
- Extra Jekyll diagnostics if available in the environment: `bundle exec jekyll doctor`
- Manual review workflow: run `bundle exec jekyll serve`, then open `http://localhost:4000`
- Validate a changed page or post by opening its rendered URL in the local server
- If you change `_config.yml`, restart `jekyll serve`; config changes are not hot-reloaded
- If local Ruby is incompatible, run validation in Docker with Ruby 3.2 and Bundler 4.0.2 instead of changing the host environment

## Single-Test Equivalent

Because there is no unit/integration test harness here, use one of these focused checks instead:

- For a single page/post change: `bundle exec jekyll serve` and manually open that one page
- For include/layout/SCSS changes: `bundle exec jekyll build` and inspect the affected pages locally
- For navigation or shared template changes: smoke-test homepage, docs page, blog page, and the changed page
- For post metadata changes: verify the post renders, appears in the blog feed, and resolves author data from `_data/authors.yml`

## Environment Notes

- If Bundler fails because the expected version is missing, install the lockfile version: `gem install bundler:4.0.2`
- On macOS, system Ruby may be too old; prefer the repository Ruby version from `.ruby-version`
- The repository README notes that `webrick` is required; it is already present in `Gemfile`
- A verified container fallback for this repo is `ruby:3.2` with `bundler 4.0.2`; this worked for both `jekyll build` and `jekyll doctor`

## Repository Layout

- `_layouts/`: top-level page skeletons such as `base.html`, `default.html`, `post.html`
- `_includes/`: reusable HTML/Liquid fragments grouped by feature area
- `_sass/`: SCSS partials for core styles, layout styles, and include-specific styles
- `assets/css/main.scss`: the SCSS entrypoint with YAML front matter and ordered imports
- `_data/`: YAML-backed structured data such as authors and release metadata
- `_posts/`: blog posts named `YYYY-MM-DD-title.md`
- root `*.md`: top-level pages with front matter and layout selection
- `documentation.md` and `documentation-archive.md`: source pages for `/docs/` and `/docs/archive/`
- `docs/`: versioned guides, including imported release snapshots
- `llms.txt`: short public documentation index copied unchanged by Jekyll to `/llms.txt`

## Cursor and Copilot Rules

- No `.cursorrules` file was found.
- No `.cursor/rules/` directory was found.
- No `.github/copilot-instructions.md` file was found.
- There are therefore no repository-local Cursor or Copilot instructions to merge beyond this file.

## Content Conventions

- Use YAML front matter at the top of Markdown pages and posts.
- Keep front matter minimal and explicit; common keys include `layout`, `title`, `date`, `author`, `permalink`, and `description`.
- Root pages typically define only layout/title/permalink when needed.
- Posts live in `_posts/` and use `layout: post`.
- Post filenames must use the Jekyll date prefix convention.
- If adding a new author, add the author key to `_data/authors.yml` before using it in a post.
- Enable Mermaid only when needed by adding `mermaid: true` to post front matter.
- Use Markdown for article/page content; use HTML includes/layouts only for shared or structured presentation.

## Liquid and HTML Style

- Follow the existing Liquid style: concise tags, minimal logic, and direct template expressions.
- Reuse includes instead of duplicating page fragments.
- Keep layout files responsible for structure; keep page content in Markdown where possible.
- Match existing indentation: two spaces for nested HTML/Liquid markup.
- Preserve the current whitespace style around Liquid tags unless you are refactoring an entire block.
- Prefer existing site variables such as `site.baseurl`, `site.github_url`, and data-file lookups.
- When inserting links/assets, prefer existing `site.baseurl` or `relative_url` patterns used nearby.
- Do not introduce a JS framework or build step for small UI tweaks.

## SCSS and Styling Style

- Add styles as partials under `_sass/` and load them from `assets/css/main.scss` with `@use`.
- Preserve the existing grouping in `assets/css/main.scss`: core first, then project overrides/includes.
- Follow the repository's current SCSS style, not a generic formatter.
- Existing code uses nested selectors sparingly; keep nesting shallow.
- Existing code uses class-based styling heavily; prefer classes over element+depth-specific selectors.
- Reuse project color variables from `_sass/project-colors.scss` and existing core color variables.
- Preserve mobile behavior; many rules include explicit `@media` blocks around `768px` and `480px`.
- Match existing spacing and brace style, even where it is slightly inconsistent.

## Imports, Types, and Data Shapes

- There are no TypeScript or strongly typed modules in this repository.
- "Imports" in this repo mostly mean SCSS `@use`/`@forward` statements and Liquid `{% include %}` usage.
- Keep SCSS module loading centralized in `assets/css/main.scss` unless a new entrypoint is truly required.
- Keep data structures simple and YAML-friendly.
- When extending `_data/*.yml`, preserve existing key naming and indentation.
- For author keys and similar identifiers, use lowercase snake_case to match existing data.

## Naming Conventions

- Blog posts: `YYYY-MM-DD-kebab-case-title.md`
- Markdown pages: descriptive kebab-case filenames when not constrained by existing routes
- Author identifiers in `_data/authors.yml`: lowercase snake_case
- CSS classes: existing code uses kebab-case and BEM-like double-underscore names; follow the local pattern in the file you edit
- SCSS partial filenames: descriptive kebab-case or existing folder convention
- Includes/layouts: descriptive kebab-case file names tied to page sections or reusable bands

## JavaScript Conventions

- JavaScript is minimal and mostly inline in layouts/includes.
- Keep JS small, framework-free, and close to the markup it serves.
- Prefer `const`/`let` over `var` in new code, even though older code still uses `var`.
- Guard DOM queries when adding new behavior so missing elements fail safely.
- Avoid adding global event handlers when a scoped listener is sufficient.
- If a script grows beyond a small interaction, move it to a dedicated asset file rather than expanding inline blocks indefinitely.

## Error Handling and Safety

- For Liquid, prefer defensive lookups when data may be absent.
- For author or release lookups, confirm the referenced `_data` key exists before relying on it.
- For JS, handle null DOM nodes before reading properties or attaching listeners.
- For links to external assets/CDNs, preserve integrity/crossorigin attributes when already present.
- For config changes, assume they affect the whole site and rebuild before declaring success.

## Editing Guidance for Common Tasks

- New blog post: create `_posts/YYYY-MM-DD-title.md`, set `layout: post`, set `author`, then verify local rendering
- New author: update `_data/authors.yml` first, then reference the new key from the post
- New reusable section: add an include under `_includes/`, then wire it into the relevant layout/page
- Style tweak for one component: prefer the nearest existing partial under `_sass/includes/` or `_sass/layouts/`
- Site-wide style tweak: update shared partials carefully and smoke-test multiple page types
- Versioned guide edits: confirm the file is source-of-truth and not generated/imported before changing it
- `llms.txt` edits: follow the [llmstxt.org format](https://llmstxt.org/#format), keep stable guides first, and list archived docs, in-development docs, and AsciiDoc sources under `Optional`. Recheck the index links when documentation URLs change.

## Things to Avoid

- Do not edit `_site/`
- Do not treat `AGENTS.md` as site content; `_config.yml` excludes it from generated output
- Do not add unrelated tooling or formatters unless the task explicitly asks for them
- Do not introduce TypeScript, npm tooling, or a separate frontend pipeline for small changes
- Do not rename routes, permalinks, or front matter keys casually; they affect published URLs and templates
- Do not assume hot reload will pick up `_config.yml` changes

## Recommended Completion Checklist

- Run `bundle exec jekyll build`
- If possible, run `bundle exec jekyll serve` and inspect the affected page(s)
- Check desktop and mobile rendering for layout or SCSS changes
- Verify any new author/data keys resolve correctly
- Confirm no generated output or environment-local files were accidentally edited
