---
name: comercio-venta
description: Take payment by weight or piece
---

Check the shift and products. Review items, price, source, quantities and payments at checkout. Ask for approval if a price is missing. A photo cannot confirm a sale.

For manual sales use comercio_existencias for each item. Confirm exact product, quantity and unit without rounding. Ask the user to choose between matches. Use the panel for multiple sources, special prices or attached documents.

Use comercio_proponer with type sale and a payload containing items, cash, card, transfer and received. Each item requires product set to the returned ID, version and exactly one of grams or pieces. Convert 0.750 kg to 750 grams. All four payment fields take integer cents. cash is the cash portion of the sale. received is the physical amount handed over before change. For a verified MX$250 total paid with MX$100 cash and MX$150 transfer, given a MX$200 note, use cash 10000, card 0, transfer 15000 and received 20000. Ask for missing amounts. Never invent a transfer to balance the total.

Compare totalCentavos and cambioCentavos to the customer's expectations. Keep operationId. Show the draft and run comercio_simular before review. Explain that the transfer still needs verification. If a line changes in the panel, check the new decision reference before proceeding.

Check comercio_resumen. Use comercio_proponer to prepare changes and display the returned review view. Verify comercio_recibo with the original reference. Identify missing information or unavailable features and preserve the draft. Never run system commands.
