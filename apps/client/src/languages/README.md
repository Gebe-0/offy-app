# `src/languages/` — Internationalization (11 Locales)

Manages translations, locale detection, and pluralization for `en`, `ru`, `uk`, `es`, `de`, `it`, `fr`, `pl`, `tr`, `pt`, and `id`.

## Key Files

- `locales/*.json` — Nested translation dictionaries (`en.json` is the canonical source).
- `locale.ts` — `SUPPORTED_LOCALES`, system locale normalization (`ua` → `uk`), and fallback to `"en"`.
- `translator.ts` — Dot-key flattening, `{placeholder}` interpolation, and `Intl.PluralRules` lookup.
- `data.ts` & `options.tsx` — Locale registry and Settings language picker entries.

See [`../../docs/I18N.md`](../../docs/I18N.md) for rules on adding strings, plural forms, or new locales. Run `pnpm test src/languages` to verify parity across all registered locales.
