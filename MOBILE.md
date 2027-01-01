# Mobile practice in Hermes Agent

The mobile preview uses the official app's native choices. It opens a separate sample store with a read-only snapshot. Each practice receipt is temporary. No real register, customer or operator credentials are copied.

## Prerequisites

Use a dedicated owner account on a trusted computer with Hermes Agent and Tailscale. Install Tailscale and the official Hermes Agent app on the phone. Sign in to the same private network on both devices. Enable private HTTPS for Serve only after reviewing the certificate notice. The device DNS name appears in public certificate logs. Keep Funnel disabled.

Do not use a shared gateway. Access to a Hermes gateway may grant control over the host. Limit network access to the owner. Never forward a router port. If port 9120 or the default HTTPS route is already in use, stop and choose a separate test computer.

## Connect

1. From this checkout, run `python3 -IB scripts/mobile-preview.py --check`. Inspect `tailscale serve status` for existing routes. The check leaves the network unchanged.
2. Run `python3 -IB scripts/mobile-preview.py`. Choose a unique temporary password in the private terminal and keep this process running. The plugin runs in a temporary profile. It uses no AI account.
3. In a second terminal, run `tailscale serve 9120` in the foreground. Check that the output says **tailnet only** and points to port 9120 on loopback. Stop immediately if the address or visibility differs.
4. In Hermes Agent select **Connect Self-Hosted Server**, then **Gateway address**. Enter the private HTTPS address printed by the helper, including port 443. Use the username `commerce` and the temporary password. Leave password saving off for this exercise.
5. Start a session. Send `/commerce` to view the sample catalog, historical lots or register exercise. Send `/practicepos` for direct access to practice checkout. Try 500 g of rice at MX$40 per kilogram. A MX$50 bill should produce MX$30 in change. Only finish the exercise when the total is correct.
6. Stop Serve first with Control-C and check its status. Then stop the preview process with Control-C. Closing the gateway discards its temporary profile. Remove the test connection from your phone.

## Spanish commands

Use `/comercio` for the historical sample menu, `/ensayocaja` for practice and `/pruebacaja` for the choice test. The Spanish counterpart of `/mobilepos` is `/cajamovil`. Both require the same verified operator binding for live use. Command language is local to that invocation.

## Limits

The practice selector has been demonstrated on iPhone. Android, camera capture and the English build still require device acceptance. A selected label cannot prove operator identity. The live register command requires a trusted device binding and must stay unavailable without it. Do not connect this preview to a live database.
