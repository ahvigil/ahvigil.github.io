# ahvigil.github.io

Personal site published at https://arthurvigil.com: a one-page homepage
(`index.html`, `style.css`) and the Mandelbrot viewer in `mandelbrot/`, which
has its own `mandelbrot/AGENTS.md`. Read that before working there.

## How it's published

- GitHub Pages builds `master` with Jekyll (the `github-pages` gem, see
  `Gemfile`) about a minute after a push. There is no other build step.
- Cloudflare sits in front (`CNAME`: arthurvigil.com) and can serve stale
  `.js` for up to 4 hours after a deploy. Check with a `?nocache=<random>`
  query before debugging "the change isn't live", or purge the cache.
- Every file is published unless `_config.yml` excludes it, and Jekyll turns
  `.md` files into pages. Add any new dev-only file or folder (docs, tests,
  tools, agent notes like this one) to the `exclude` list.

## Working here

- Commit tested changes straight to `master` and push; there are no pull
  requests or branches for routine work.
- Run one git command per shell call (no `git add ... && git commit ...`).
- Commit messages: Conventional Commits, `type(scope): summary` (e.g.
  `feat(mandelbrot): share button`, `fix(mandelbrot): ...`; types feat, fix,
  perf, test, docs, chore), then a body saying why, in plain sentences.
- Don't commit secrets or local settings (`.claude/settings.local.json`,
  `.env` and the like).
