---
name: stock-count
description: Trace shortages and avoid double counting shared stock.
---

# Reconcile stock

Group the supplied counts by source, lot, condition, location and date. Keep whole items separate from weight. Convert grams to kilograms exactly and report the original units too.

Compute expected stock from opening quantity plus receipts and moves in, less sales, moves out and recorded waste. A move between shelves cancels out at store level. Calculate counted minus expected for each row. If inputs are incomplete, say which balance cannot be calculated.

If 13 boxes were expected and 12 counted, report a one-box shortage. Ask about transfers and recounts before recommending any adjustment. Distinguish a historical snapshot from today's count.
