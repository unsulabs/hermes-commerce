# Contributing

Use a dedicated development checkout and sample records. Keep interface text, instructions and public documentation in English. Preserve existing command aliases, API fields, migration history and customer-entered names. Include a focused regression check with behavioral changes.

## Build and check

From the project root with the prerequisites in [the installer guide](installer/README.md):

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
(cd installer && go test ./...)
python3 -IB scripts/comercio-contract.py
"$(python3 -IB installer/detect.py python)" -B tests/hermes/mobile/probe.py "$(python3 -IB installer/detect.py source)"
```

The mobile probe checks command behavior with simulated choices. Physical-device acceptance is separate. The source manifest describes the distributed snapshot and will differ after intentional edits.

## Release criteria

Before recommending live use, document a clean install by an independent operator, an encrypted restore on a second computer, update and rollback with retained receipts, representative workloads and human reconciliation of any live migration. Verify authenticated operator identity, camera capture and duplicate-payment protection on supported mobile clients. Publish signed artifacts only after the corresponding checks pass.
