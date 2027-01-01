# Hermes Commerce

Run a local inventory and checkout system from Hermes. Sell by weight or by item, track shared stock, receive deliveries and reconcile the cash drawer. The desktop panel handles review and confirmation. The agent can explain totals and prepare changes.

**Public preview · MIT · English (default) · [Español](README.es.md)**

Choose **Panel language → Español** at the top of the Commerce panel, even before setup. The panel remembers the choice on this device. For assistant replies, choose **Settings → My preferences → Response language**, then review and confirm. The standalone agent also understands “Háblame en español”. See [how to contribute another language](CONTRIBUTING.md#adding-a-language).

Use sample data while evaluating this build. Encrypted recovery passed between independent database clusters on one Mac using a separate storage volume. Physical replacement hardware was not tested. Live mobile checkout and independent first-time setup still need validation. No stable binary is included.

## Start here

If you use Hermes, open a trusted copy of this repository and ask:

> Read .hermes.md. Check my local prerequisites and guide me through a practice store. Keep my existing profiles and business data intact. Start with the dashboard alone.

For manual setup, install Hermes Agent with its Python environment, Python 3.9 or newer, PostgreSQL 18, Node.js 26 with npm, and Go 1.24 or newer. Start with a private folder outside this checkout. The primary desktop target is Apple silicon. See the [installation guide](installer/README.md) for paths, platform limits and recovery steps.

```sh
bash start.sh
```

Choose **1** to use the dashboard without a model. Choose **4** for a disposable checkout exercise. Use the same command and directory to resume. Choose **6** to stop the practice store before disconnecting its disk.

To evaluate the persistent desktop workflow separately, run `bash start.sh --desktop` with a new store. Keep live records out of the preview. The technical profile name is `comercio` for compatibility. Using an existing store requires a verified backup, a recovery plan and review of the migration.

## What to try

| Workflow | Where to start |
| --- | --- |
| Set up a shop | Describe a typical sale and choose how products consume stock. |
| Import inventory | Download the catalog and stock templates. Review the preview and reconcile opening balances before accepting. |
| Sell by weight or piece | Review prices, quantities, cash, card and transfers. Confirm in the panel and retain the receipt reference. |
| Manage operations | Review deliveries, orders, recipes, waste, supplier payments and customer balances. |
| Close the day | Compare counted cash with expected cash and inspect outstanding payments. |
| Try the phone | Follow [Mobile practice](MOBILE.md) to open the interactive register in the official Hermes app. |

Amounts are in Mexican pesos. The API uses integer cents, grams and whole items. The business day follows Mexico City time. Both languages preserve imported names, existing identifiers and original document contents.

## Privacy and costs

The database runs locally. Model chat is optional and may send business context to the selected provider. Review that choice with the owner first. The supported chat options are DeepSeek V4.1 Flash through OpenCode Go and a supported OpenAI subscription. Mobile practice uses interactive commands without a model key.

Read [security and reporting](SECURITY.md) before connecting devices. See [contributing](CONTRIBUTING.md) for build and verification steps. This source snapshot includes a [file manifest](source-manifest.json), a [dependency inventory](sbom.json) and [third-party notices](THIRD_PARTY_NOTICES.md). The [MIT license](LICENSE) covers the project's own code. Hermes Agent and other dependencies are separate projects.
