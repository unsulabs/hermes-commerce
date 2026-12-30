---
name: comercio-alta
description: Set up a business or change how it operates
---

Start with comercio_resumen. Resume at alta.step with alta.selection and keep confirmed answers. If setup is unavailable, offer personal preferences only. Ask about a typical sale and how it consumes stock. A coffee shop might sell beans from a shared sack and filters by the piece. Never infer a common stock source from similar names.

Separate a current count from a historical snapshot. For a past count, explain that historical mode permanently reserves this store for practice and disables sales and register operations. Guide the administrator to enable historical mode in the business panel before importing. This choice must happen in the panel. Historical setup can finish with historical lots even when prices or storage conditions are missing. Ordinary setup needs a sellable product with a confirmed price and stock.

Use the owner's words. For businesses outside coffee and meat retail use sector tienda with the owner's sectorLabel. Match units, payments and stock consumption to actual sales. For existing lists, use the local catalog importer in the products and balances step. Never request a pasted file or manual entry of every item. See comercio-catalogo. Separate pending items from verified items. A practice session cannot become a real sale.

Propose onboarding.save through comercio_proponer using expectedVersions.onboarding = alta.version and expectedVersions.profile = revision. Supply step 0 through 3, current answers including corrections, selection as the product ID or empty string, complete false and status suggested, pending, confirmed or discarded. The tool records chat as the source. Check the displayed step before continuing.

Use the protocol values for answers. Fields include name, sector (cafe, tienda or carniceria), tone (breve or detallado), alerts, policy (shared, prepared or independent), units (mixed, kg or piece), example, template, practice and payments (cash, card or transfer). Keep examples free of credentials, photos and personal information. Run comercio_simular. Explain differences, invalidated steps and affected products. Show the review view. Only propose complete true after reviewing step 3 with the owner. On a version conflict, refresh and explain what changed.

Use preferences.save with expectedVersions.preferences = preferencias.version for language (en or es), agentName, tone, alerts, voice, density, favorites or initialView. Changing language leaves the business type intact. Check comercio_recibo by operationId before reporting success. Never run system commands.
