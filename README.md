# Hermes Commerce

English · [Español](README.es.md)

**What sold today? What’s left on the shelf? How much cash should be in the drawer?**

Hermes Commerce helps you answer those questions as you run your business. Use the dashboard to receive goods, take orders, ring up sales and close a shift. With optional chat, you can ask Hermes about your records or have it prepare a change for you to review.

[Find your business](#find-your-business) · [Follow a sale](#follow-a-sale-from-shelf-to-close) · [Try it with Hermes](#try-it-with-hermes) · [Explore mobile checkout](MOBILE.md)

> [!IMPORTANT]
> **Public preview · English and Spanish · MIT**
>
> Use sample data to evaluate the workflows. Desktop has the broadest feature set. The official Hermes mobile app supports a practice register and a read-only sample catalog through a private connection. Live mobile sales and independent first-time setup still need validation.

## Choose your language

English is the default. In **My business**, choose **Panel language → Español** before or after setup. The panel remembers your choice on this device. Changing languages preserves your products, prices, balances and documents.

For Spanish replies, choose **Settings → My preferences → Response language**, select **Español**, then review and confirm. In the standalone chat agent, say “Háblame en español”. Some Hermes menus, maintenance tools and technical diagnostics remain in English.

The examples below use the full project. The standalone chat agent works with figures you provide. The separate SDK plugin adds practice checkout and, when paired with a local store, stock lookup with `/commercestock rice` or `/existencias arroz`.

## Find your business

Start with **how you sell and what comes off the shelf**. During setup, describe a typical sale in your own words. If the coffee shop and butcher shop examples don’t fit, choose **Other business type** and enter your own description.

| Where you work | A question you might ask | What to do in Hermes Commerce |
| --- | --- | --- |
| 🥩 Butcher shop or fish market | “How much of today’s delivery became sellable cuts?” | Receive a lot by weight. Record the cuts you produced, their weight and any waste. Review how much of the lot’s cost you’ve recovered. |
| ☕ Coffee shop or roastery | “Can I sell beans by weight and filters by the box on one receipt?” | Weigh the beans, enter the number of boxes and take one payment. Track the remaining beans and boxes separately. |
| 🥖 Bakery or small food producer | “Did this batch yield what the recipe called for?” | Save the recipe and expected yield. Record the ingredients used, finished weight and loss. Keep earlier recipe versions for reference. |
| 🌾 Bulk grocer, spice shop or pet food store | “Are we counting the same sack twice?” | Link products that draw from the same supply. Count each physical lot once and track what moves from storage to the counter. |
| 🔩 Hardware or craft store | “We sell screws by weight and drill bits individually. What needs restocking?” | Count each product in its own unit. Set minimum stock levels by location and review low-stock alerts. |
| 💐 Florist or gift shop | “Which pickup orders are ready, and which have been paid?” | Follow an order from preparation to delivery. Send it to the register and check payment separately. |
| 🧴 Salon, repair shop or studio | “How many bottles of shampoo did we sell this week?” | Track retail items such as shampoo bottles, spare parts or art supplies. Link sales to customer records and set follow-up reminders. |

**Is it a fit?** The current release handles goods sold by kilogram, gram or whole item. A sealed pack can count as one item. It uses Mexican pesos (MXN) and Mexico City business dates. For service businesses, it covers products and supplies. You’ll still need a separate tool for appointments, billable hours or payroll.

## Follow a sale from shelf to close

Imagine you run a coffee counter. All amounts below are in Mexican pesos. You open with **\$500** in the drawer, **5 kg** of coffee and **12 boxes** of filters. Your first customer buys 250 g of coffee and two boxes.

| On the receipt | Quantity | Price | Line total |
| --- | ---: | ---: | ---: |
| Coffee beans | 0.250 kg | \$320/kg | \$80 |
| Paper filters | 2 boxes | \$35/box | \$70 |
| **Total** | | | **\$150** |

The customer hands you **\$200**. The register shows **\$50 change**. Review the quantities, stock source and payment, then confirm the sale in the panel.

| Coffee left | Filter boxes left | Expected cash in the drawer |
| ---: | ---: | ---: |
| **4.750 kg** | **10** | **\$650** |

That’s the expected count if nothing else moved. If you count \$630 at closing, you have a **\$20 shortfall** to investigate. Open the receipt, check the payment method and review any withdrawals or cash payments to suppliers before closing the shift.

## What happens between opening and closing?

Select a task to see how it works.

<details>
<summary><strong>📦 Receive deliveries and keep track of supplier payments</strong></summary>

Record the supplier, delivery reference, quantities, cost and destination. If you pay only part of an invoice, record the payment and check the remaining supplier balance. Review purchases and payments separately when you reconcile the drawer.

</details>

<details>
<summary><strong>⚖️ Count stock, move it between locations and explain differences</strong></summary>

Record a physical count by lot or item. If the system shows 13 boxes and you find 12, review the difference before adjusting the balance. If the missing box went to the display shelf, record a transfer between locations. For production, account for input, output and waste.

</details>

<details>
<summary><strong>🧾 Handle mixed payments, receipts and corrections</strong></summary>

Split a sale across cash, card and bank transfer. Keep a reported transfer pending until you verify it. Review a scanned receipt before using its line items. If checkout is interrupted, look up the original receipt reference before trying again. Flag a questionable sale or review a correction in the panel.

</details>

<details>
<summary><strong>🤝 Manage customers, orders and your team</strong></summary>

Save customer details, permission to contact and a reminder. Link an existing sale to the right customer. Track an order through preparation, delivery and checkout. Use the administrator panel to assign registers, manage operators and revoke access. Keep the owner account private.

</details>

<details>
<summary><strong>📊 Review the week and plan the next order</strong></summary>

Choose a date range to see net sales, payment methods, quantities sold and outstanding debt. Filter by product to find the relevant receipts. If you search for coffee, sales totals include the entire receipt, even when it also includes filter boxes. Quantity totals include only the matching lines. Download the line items as a CSV for a closer look.

</details>

## What can I ask Hermes?

With chat enabled, try these requests using names from your sample catalog.

| Ask Hermes | What to check |
| --- | --- |
| “How much whole-bean coffee is available?” | The matching product, unit and stock source. |
| “Prepare a sale for 250 g of coffee and two boxes of filters. The customer handed me MXN 200 in cash.” | The proposed receipt, stock impact and change before you confirm. |
| “The connection dropped. Did this sale go through?” | Give Hermes the original receipt reference so it can check the result before you retry. |
| “Show me last week’s sales and outstanding debt.” | The date range, recorded totals and any missing information. |

**You decide what gets recorded.** Hermes can look up records, prepare a draft and simulate its effect. Review and confirm changes in the dashboard. You can also use the dashboard without paying for model calls.

## Try it with Hermes

Open a trusted copy of this repository in Hermes Agent and paste this request. Replace the example with a sale you make every day.

> Read `.hermes.md` and check what my computer needs. Guide me through a practice store using fictional data. I run a hardware store. I sell screws by weight and drill bits by the piece. Help me set up both products, receive stock, make one practice sale and check my closing balance. Start with the dashboard only and preserve my existing profiles.

### Already have a spreadsheet?

1. **Import your catalog first.** Use the [catalog template](installer/README.md#product-catalog) for names, groups, units and prices. Leave unknown prices blank.
2. **Import stock separately.** Use the [opening inventory template](installer/README.md#opening-inventory) for quantities, lots, dates, locations and storage conditions. A product list alone can’t tell you what’s on hand.
3. **Review the preview.** Check mismatches and totals before confirming. CSV and XLSX imports support up to 2,000 data rows on the first sheet and 2 MB per file.

> [!TIP]
> Exploring an old inventory count? Use a separate **historical practice store**. That choice permanently disables sales and register opening for that store. Use a regular sample store if you want to practice checkout.

### Try the register on your phone

Follow the [private mobile setup guide](MOBILE.md) to connect the official Hermes Agent app. Inside the app, send `/commerce` to explore sample products and lots, or `/practicepos` to ring up a fictional sale. Try 500 g of rice at MXN 40/kg, take MXN 50 and check that the change is MXN 30. The exercise leaves your desktop store untouched. For Spanish prompts use `/comercio` and `/ensayocaja`.

<details>
<summary><strong>Install from source or start the dashboard manually</strong></summary>

The primary desktop target is an Apple silicon Mac. You’ll need Hermes Agent with its Python environment, Python 3.9 or newer, PostgreSQL 18, Node.js 26 with npm, and Go 1.24 or newer. See the [installation guide](installer/README.md) for paths, platform limits and recovery steps. This repository contains source code. No stable binary is included.

From the project folder, start a practice store with a new private data folder outside the checkout.

```sh
bash start.sh
```

- For Spanish launcher menus, use `bash start.sh --lang es`. This choice is independent of the panel language.
- Choose **1** for the dashboard without a model or **4** for a disposable checkout exercise.
- Resume with the same command and folder. Choose **6** to stop the store before disconnecting its disk.
- To evaluate persistent desktop workflows separately, use `bash start.sh --desktop` with a new store and fictional records. The profile ID remains `comercio` for compatibility.

</details>

## Your data and costs

- **Local storage.** The database runs on your computer. Keep private data outside the repository. Read the [security guide](SECURITY.md) before connecting devices.
- **Optional AI.** Chat may send business context to your chosen provider. Review the data and costs first. Supported options include DeepSeek V4.1 Flash through OpenCode Go and a supported OpenAI subscription. Mobile practice needs no model key.
- **Recovery.** Encrypted recovery passed between two independent databases on one Mac using a separate storage volume. Replacement hardware remains untested. Follow the [backup and recovery guide](installer/README.md#backups-alerts-and-moving-a-store) before considering a migration.

---

[Contribute](CONTRIBUTING.md) · [Add a language](CONTRIBUTING.md#adding-a-language) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Dependency inventory](sbom.json) · [Source manifest](source-manifest.json)

Hermes Agent and other dependencies are separate projects. The MIT license covers this project’s own code.
