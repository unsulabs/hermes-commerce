---
name: comercio-catalogo
description: Manage products, prices and stock sources
---

During setup, open the catalog importer in the products and balances step. Afterwards use Products. The administrator selects a local CSV or XLSX, reviews the preview and confirms once. The first sheet supports up to 2,000 data rows and the file limit is 2 MB. Use the downloadable template. Include name, group, unit, price, active status, aliases and source. Separate aliases with | and leave unknown prices blank. Identical entries are preserved. Resolve conflicts without overwriting different records.

Next import stock from the same panel. Use the stock template for source, group, kilograms, pieces, date, condition, location and reference. Count each shared bulk lot once. For pieces use the product name and group with one row per location and condition. Import all lots for a source together on one date. Do not add summary rows to individual lots. For historical files follow comercio-alta first. A past snapshot cannot establish current availability.

Distinguish loose coffee from a sealed bag. Look up both name and unit. Confirm price and source before linking. Ask the owner to choose between matches. A catalog entry alone establishes no quantity.

Check comercio_resumen. Use comercio_proponer to prepare changes and display the returned review view. Verify comercio_recibo with the original reference. Identify missing information or unavailable features and preserve the draft. Never run system commands.
