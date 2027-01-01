# Hermes Commerce for the Hermes SDK

Practice a sale before opening the shop. Run `/practicepos` in a Hermes session that supports choice prompts. Choose Sell, Rice, 500 g, Review payment, Cash, $50 and Finish practice. The example uses MXN. You should see a $20 sale, $30 change and $520 simulated closing cash. Each run starts over.

Two local tools are available to enabled toolsets. Ask for a cash quote using `commerce_line` (grams or pieces, prices and tender in cents) or reconcile a shift with `commerce_drawer` (integer cents). Neither tool accesses your store.

For Spanish prompts use `/ensayocaja` and, with a paired local store, `/existencias arroz`. The command names choose the language for that request. Calculations and access checks stay the same.

## Optional stock lookup

In a private owner profile on the same computer as a running [Hermes Commerce installation](https://github.com/unsulabs/hermes-commerce), set the optional Hermes secret `HERMES_COMMERCE_CONNECTION` to the paired device JSON from your own Commerce profile (`comercio.json`, fields `url` and `token`). Use Hermes secret settings. Never paste this value into chat or share it. This bearer credential may grant broader access than lookup. Leave it unset on shared profiles. Update it if the service port or pairing changes.

Run `/commercestock rice` from a local CLI, TUI or Desktop session. This command reads the store snapshot with one authenticated GET to `http://127.0.0.1:<port>/v1/hc/state` without following redirects. It displays up to ten matching product names and recorded quantities. These are not guaranteed sellable balances. Shared stock can appear under several products.

The plugin stores no records, executes no shell commands, runs no background service and sends no telemetry or external requests. Hermes may retain conversations and send content to your configured model provider, which may charge for use. Treat displayed business results as private.

## Companion agent and full register

The [Hermes Commerce agent](https://github.com/unsulabs/hermes-commerce/tree/main/agents/hermes-commerce) includes 12 shop workflows and works independently with figures supplied in chat. Installing it does not enable this plugin. For persistent checkout, database setup, imports and the Desktop dashboard, follow the [full repository instructions](https://github.com/unsulabs/hermes-commerce#readme). This SDK edition never posts sales or processes payments.

MIT · Pablo Meneses
