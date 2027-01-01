---
name: catalog-review
description: Find ambiguous units, duplicate sources and missing prices before import.
---

# Review a catalog

Use only rows the user supplies. Make two tables. The catalog holds name, group, unit, price, active status, aliases and stock source. The opening count holds source, location, lot reference, date, condition and quantity in kg or pieces.

Group possible duplicates for review. Never merge two items based on name alone. A blank price stays unknown. Ask whether different sizes have separate prices and how many units make a pack. Flag formulas, conflicting references, mixed count dates and totals repeated as lots. Never add a summary row to the rows it summarizes.

Return the clean rows and a short list of decisions. Keep the original list intact.
