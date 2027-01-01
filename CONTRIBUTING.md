# Contributing

Use a dedicated development checkout and sample records. Keep interface text, instructions and public documentation in English. Preserve existing command aliases, API fields, migration history and customer-entered names. Include a focused regression check with behavioral changes.

## Build and check

From the project root with the prerequisites in [the installer guide](installer/README.md):

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
(cd installer && go test ./...)
python3 -IB scripts/comercio-contract.py
bash scripts/check-recovery.sh
"$(python3 -IB installer/detect.py python)" -B tests/hermes/mobile/probe.py "$(python3 -IB installer/detect.py source)"
```

The mobile probe checks command behavior with simulated choices. Physical-device acceptance is separate. The source manifest describes the distributed snapshot and will differ after intentional edits.

## Release criteria

Recovery acceptance uses distinct source and destination PostgreSQL clusters on one computer. The recovery check starts disposable local clusters, verifies encrypted backup integrity, compares receipts and attachments, and checks that old credentials fail. Put the checkout on a volume different from the system temporary directory to exercise a separate backup volume. The diagnostic reports whether that separation was physical at the filesystem level or simulated. Set HC_PG_BIN to the PostgreSQL 18 binary directory if needed.

Before recommending live use, document a clean install by an independent operator, update and rollback with retained receipts, representative workloads and human reconciliation of any live migration. Verify authenticated operator identity, camera capture and duplicate-payment protection on supported mobile clients. Publish signed artifacts only after the corresponding checks pass.
