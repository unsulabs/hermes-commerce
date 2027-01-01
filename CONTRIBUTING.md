# Contributing

Use a dedicated development checkout and sample records. Keep English as the default and provide translations in the relevant language catalogs. Preserve existing command aliases, API fields, migration history and customer-entered names. Include a focused regression check with behavioral changes.

## Build and check

From the project root with the prerequisites in [the installer guide](installer/README.md):

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
(cd installer && go test ./...)
python3 -IB scripts/comercio-contract.py
bash scripts/check-recovery.sh
"$(python3 -IB installer/detect.py python)" -B tests/hermes/mobile/probe.py "$(python3 -IB installer/detect.py source)"
```

The mobile probe checks command behavior with simulated choices. Physical-device acceptance is separate. The source manifest describes the distributed snapshot and will differ after intentional edits.

## Adding a language

1. Choose a short language code and native label. In `plugins/hermes-comercio/desktop/plugin.js`, register the locale in `panelLocales` and supply a message table alongside `spanishMessages`. Desktop installs this file by itself. Use `tr` for fixed phrases and `localizedLabels` for static label collections. Missing translations fall back to English. Keep the language selector available before setup.
2. Preserve spaces, placeholder numbers and meaning, especially in prompts about payments, permissions, missing stock and historical data. Keep wire values, document contents, identifiers, user text and amounts unchanged. Changing the UI locale does not change currency, timezone or business rules.
3. Add the language to the command catalogs in `mobile.py`, `practice.py` and both copies of `quote.py`. Register local command names with `_in_language` so concurrent users can work in different languages. Keep the original commands available. Extend the launcher language cases, profile instructions and quick start.
4. The saved assistant language is separate. Extend the response language options and the preferences validator in `apps/api/src/onboarding.js` together with any affected database constraints. No schema changes are needed for English and Spanish.
5. Exercise first setup, product import, checkout and reconciliation with fictional records. Include a native speaker's review when available. Run `node --test tests/hermes/languages.test.mjs` and the mobile probe above. Document any untranslated surfaces.

## Release criteria

Recovery acceptance uses distinct source and destination PostgreSQL clusters on one computer. The recovery check starts disposable local clusters, verifies encrypted backup integrity, compares receipts and attachments, and checks that old credentials fail. Put the checkout on a volume different from the system temporary directory to exercise a separate backup volume. The diagnostic reports whether that separation was physical at the filesystem level or simulated. Set HC_PG_BIN to the PostgreSQL 18 binary directory if needed.

Before recommending live use, document a clean install by an independent operator, update and rollback with retained receipts, representative workloads and human reconciliation of any live migration. Verify authenticated operator identity, camera capture and duplicate-payment protection on supported mobile clients. Publish signed artifacts only after the corresponding checks pass.
