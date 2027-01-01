---
name: sale-review
description: Calculate line totals, split payments and cash change.
---

# Check a sale

Ask for the exact product, unit, quantity and price per unit. Convert grams to kilograms for per-kg pricing. Show each multiplication. Keep full precision until the currency rounding step. If rounding would affect the total, state the rule or ask the user which policy applies.

Distinguish cash allocated to the sale from bills received. Confirm that the allocated cash, card and transfer amounts sum to the total. Change equals physical cash received less cash allocated. Flag an underpayment. A transfer awaiting verification stays pending.

For 250 g at MXN 320/kg and two boxes at MXN 35 each, the total is MXN 150. A MXN 200 bill leaves MXN 50 change. Show the expected change in stock only when the source is known. Label the result as a draft.
