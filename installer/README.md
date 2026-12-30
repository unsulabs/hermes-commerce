# Hermes Commerce Desktop

## Install on an Apple silicon Mac

Use a verified Mac release on macOS 13 or later. Keep the installer in its complete release folder. You need Hermes Agent 1.x and its compiled Desktop app in the standard location, Python 3.9 or later, Node 26 with npm, and PostgreSQL 18 on internal storage. Open Hermes Desktop once before installing Commerce.

1. Double-click **InstalarComercio.app**. It prepares a private store in `~/.hermes-comercio` or resumes that installation. The profile ID is `comercio`. If you already have a profile with that ID, check which store it belongs to before proceeding.
2. Leave chat unchecked to use the dashboard locally without AI. To enable DeepSeek V4.1 Flash, select the OpenCode Go option. Hermes uses its configured key without copying the key into the profile. Chat can send business information to the provider and incur charges. The terminal session limits described below apply only to the terminal launcher.
3. In Hermes Desktop, select **My business → Open Commerce**. Alternatively, select the **comercio** profile, open a conversation and choose **My business** beside the message box to keep chat and the dashboard together.
4. Complete the four setup steps and save your progress before leaving. Review and confirm agent proposals in the dashboard. On subsequent days, open Hermes. Allow the private service in macOS System Settings under Login Items so it can start at sign-in.

The app filename, internal profile ID, command names and data paths retain their original spelling for compatibility with existing stores.

## Set up your store

Enter the business name, what you sell, how you take payments and how you track stock. You can describe your business type in your own words. Import products first, then stock. Keep a separate copy of each source file. The first worksheet of each CSV or XLSX file can contain up to 2,000 data rows. The file size limit is 2 MB. Use values instead of formulas.

### Product catalog

Download the catalog template in the products and opening balances step or use this example.

```csv
name,group,unit,price,active,alias,source
Pencil,Stationery,piece,5,yes,,
Brown rice,Grains,kg,34.50,yes,Bulk rice,Rice sack
```

Leave unknown prices blank. Separate multiple aliases with `|`. Drag the file into the catalog importer, review the rows and confirm once. Select the same file to resume after an interruption. Matching entries are retained. Review differences and remaining issues even after your first item becomes available for sale.

### Opening inventory

Download the stock template, fill it in and choose it in the stock importer. Check weights, piece counts, dates and locations before confirming.

```csv
source,group,kilograms,pieces,date,condition,location,reference
Rice sack,,12.350,,2026-04-15,ambient,Warehouse,A-01
Rice sack,,3.500,,2026-04-15,ambient,Counter,A-02
Pencil,Stationery,,24,2026-04-15,ambient,Counter,B-01
```

For weight-based inventory, specify the physical source and a distinct reference for each lot. Count a shared source only once. For pieces, specify the product name and group. Group pieces by location and condition under the same reference per product. Use one date per source and up to 100 rows per opening. Keep each source together when splitting large files. To resume, select the same file. Existing openings are preserved.

For live operations, use verified counts with a confirmed location and condition (`ambient`, `fresh`, `chilled` or `frozen`). At least one product needs a price, a source and available stock to finish.

**Historical inventory** is for studying an earlier snapshot. Select the historical practice option before entering balances and confirm activation. This permanently dedicates the store to practice. Sales and register opening are disabled. Use a separate store for live operations. Weight-based lots may have an unknown condition and an unconfirmed location. Choose individual lots instead of source totals. Check the totals in the final step and confirm the exercise even if some prices are missing. Never treat historical quantities as a current count.

## Backups, alerts and moving a store

Open **My business → Settings → Connection and recovery → Backups and alerts** to create local backups, configure a second drive or manage notices without sending data to chat. For automatic backups, choose an empty private folder on another drive that supports owner-only permissions. Keep keys and receipts in a separate private folder, outside the installation and on a different volume from the backups. Keep secure copies of the key and receipts off this computer. Losing them can prevent recovery. Never share a key in chat.

For restoration, import or version changes, use the administrative launcher below. Before maintenance on the Mac app installation, disable automatic startup with the following command from the verified release folder.

```bash
python3 -IB installer/native_service.py uninstall "$HOME/.hermes-comercio"
```

When maintenance is complete, stop the store and reinstall its service and profile from the matching release. The installer retains local customizations and reports conflicts. Never operate two stores against the same starting balances.

### Administrative launcher

Use your own unprivileged account and encrypted persistent storage. The installer recognizes macOS ARM64 and Linux x86-64. The graphical web view requires the compiled Hermes Webapp. Building from source also requires Go 1.24 or later. Set `HC_PG_BIN` to the absolute path to the PostgreSQL 18 bin directory if auto-detection fails. For nonstandard Hermes locations, set `HC_HERMES_SRC` and `HC_HERMES_PY` to the installed source directory and its Python executable. The installer creates a separate PostgreSQL cluster using a private Unix socket.

From a verified release folder in a private terminal, run

```bash
bash iniciar.sh --desktop
```

The default folder is `$HOME/.hermes-comercio`. To choose a different destination use `bash iniciar.sh --desktop "$HOME/my-store"`. Use a short, new path on persistent storage. The folder contains the profile, identity, database, files and engines. Keep it private and outside Git. Never move it while active. Desktop uses its own credentials and the database purpose `production`. A practice store cannot be converted into a live store. The local installation signature and the publisher signature have distinct purposes. Verify the publisher independently before executing the installer.

Review the path, then type `INSTALL`. Type `DOWNLOAD` to fetch verified npm dependencies if needed, or press Enter to use a complete local cache. Repeat the original command and path to reopen or resume after a power failure. If store files are missing or the identity has changed, check the drive before doing anything else. Do not replace individual files manually.

| Option | Action |
|---|---|
| 1 | Open the owner dashboard without AI. Webapp has file and terminal access. Follow the private window instructions below. |
| 2, 3 | Use DeepSeek V4.1 Flash with the web dashboard or in a terminal. The provider may receive store information. Type `SHARE DATA` and choose a request limit such as `GO 6`. |
| 4 | Review an authorized encrypted `live-1` backup. Provide the `age` executable, absolute paths to private input and identity files, and an independently obtained SHA-256. Keep the report and reconcile stock, amounts and documents before activation. |
| 5, 6 | Check status or stop the store. Close the private browser window first and press Enter in the terminal. |
| 7 | Authorize terminal chat with the ChatGPT subscription configured in Hermes. Type `OPENAI` to approve up to six model requests. |
| 8 | Manage backups, recovery and alerts without a model. |
| 9, 10 | Update from a later verified release or restore the retained compatible version. Close registers first. Keep the original installer. Schema or dependency changes may need an approved migration with a separate signed fallback. |
| 0 | Exit the menu without changing the service state. |

### Recovery controls in option 8

- **1–4** configure automatic backups, pause or resume them, or make a local backup. Type `ENABLE` to create the first encrypted backup. Full backups run every ten minutes while the service is active. Monitor free space on both volumes and check status after a disconnection.
- **5** restores from an external drive using the receipt, backup folder and key file. **6** reviews an import or local backup. Moving a business requires an empty destination and a stopped source store. Type `SOURCE STOPPED` only after stopping it. Checkout pauses during review. Type `REVIEW` to prepare a separate database. Reconcile balances and record the reference before typing `ENABLE`. Reconnect the other operators and check backup settings after recovery.
- **7–9** enable, read or pause private owner alerts. Enable the routine in **My business → Pending**, choose 7 and type `ALERTS`. The service checks every 15 minutes, starting on its next maintenance cycle. It reads locally without a model or external messages, even when the panel is closed. Approval is tied to the installed identity. Enable alerts again after recovery or relinking.

## Separate practice environment

The following instructions use fictional data and the database purpose `test`. Keep this environment separate from Desktop. Use `bash iniciar.sh` for the interactive launcher. The default location is `$HOME/.hermes-comercio-demo`. Repeat the same command and path to resume. The launcher can use a complete npm cache or request authorization to download dependencies.

For direct setup, select **one** of the following alternatives. Use a short private path with no more than 63 bytes after resolving parent symlinks. A compiled release includes the three installer executables.

```bash
lab="$HOME/commerce-lab"
# Verified binary package
bash installer/lab.sh setup-paquete "$lab"
# Or build from trusted source with Go installed
bash installer/lab.sh setup "$lab"
```

If a verified export lacks dependencies, run `bash installer/lab.sh preparar-cache "$lab" --descargar` with owner approval, then repeat the matching setup command. This checks the manifest, paths and integrity of platform-specific packages fetched over HTTPS from `registry.npmjs.org`. Development checkouts without a release manifest require an existing complete cache. Set `HC_NPM_CACHE` to its location.

Use the same verified package and path to resume an interrupted setup. The following commands check the service and open an isolated terminal session.

```bash
bash installer/lab.sh doctor "$lab"
bash installer/lab.sh session-check "$lab"
bash installer/lab.sh session "$lab"
```

Replace `doctor` with `stop` or `start` to stop or resume. `uninstall` stops the service, revokes local access and retains the store, profile and backups.

### Private web dashboard

From a private owner terminal, run `bash installer/lab.sh panel-web "$lab"`. This requires Hermes with `apps/desktop/dist-webapp/index.html`. Use a private OS account and a browser window without extensions. Avoid tunnels, port forwarding and screen recordings.

1. Type `OWNER` to open a temporary session. Never share these links with cashiers, mobile users or chat.
2. Open the single-use link immediately on this computer. Once Hermes loads, open the second address in the same tab.
3. Enable **Desktop**, press Escape and select **My business**. Confirmed store changes persist even when chat is disabled.
4. Close the private window and press Enter in the terminal to stop the dashboard and discard its temporary profile. Stop the store separately if needed.

### Practice sale 042

Close checkout sessions and run `bash installer/lab.sh ensayo "$lab"` while the lab service is running. This creates a separate temporary database, port, administrator and profile with 12 kg of coffee, 18 packs of filters and $500 starting cash. The exercise simulates a $250 sale, records 750 g and two packs, discards the response and checks the original receipt before retrying confirmation. Expect one sale, 11.250 kg, 16 packs, $600 in cash and a $150 transfer awaiting verification.

The exercise restores a backup, compares the receipt and image, checks credential rotation, shuts down the temporary store and compares the original store with its starting state. Each run leaves a private `ensayo-042-*.json` report in the lab folder. The exercise excludes camera capture, OCR, mobile clients and real payments.

### Chat limits and experimental Desktop tools

For terminal chat run `bash installer/lab.sh chat-go "$lab"`. For the macOS test build use `bash installer/lab.sh escritorio-go "$lab"`. The relay looks for a single `OPENCODE_GO_API_KEY` in the Hermes environment files. Use `HC_GO_PROFILE` to narrow the search. Keep credentials out of chat and the terminal. The relay holds the key in memory and supplies temporary authorization without changing the profile.

The provider receives instructions, messages, tool definitions and results included in chat. Type `GO` or choose a limit from 1 to 24, for example `GO 6`. Retries count. One question may trigger several requests. The relay requests at most 2,048 output tokens per call and reports available usage at exit. Missing usage measurements do not indicate zero cost. Check your plan, data policies and overage charges before authorizing chat. Manual controls remain available if your quota runs out.

The experimental macOS test build requires Electron and Playwright. The launcher restricts networking to loopback with the macOS sandbox and disables the internal Chromium sandbox to avoid nesting conflicts. Use only trusted code, fictional data and the signed dashboard. Do not open external files or links. Close the test window before other maintenance.

- Use `bash installer/lab.sh panel "$lab"` to test controls without a model.
- For a trusted local test server already running on loopback, `bash installer/lab.sh escritorio "$lab"` queries `/v1/models` and `/v1/chat/completions`. This optional lab feature requires no private server credentials. A local service could still forward data.
- Choose 1 to work or 2 to run a check and close. Type `TRIAL` to confirm. Chat verification expects “Commerce ready”. A recorded `local_test_passed` only indicates a previous success for that version. Closing discards temporary chat history and retains confirmed practice changes.

### Local reminders and login services

Run `python3 -IB installer/rutina.py alta "$lab"` to register a paused local owner summary in the profile scheduler. Replace `alta` with `estado` (status), `activar` (enable), `ejecutar` (run), `pausar` (pause) or `retirar` (remove). Enable the routine in Pending for daily summaries. The 15-minute schedule requires that profile’s scheduler to be running.

Use one of these commands to generate a private service definition for your platform.

```bash
bash installer/lab.sh login-config "$lab" launchd
bash installer/lab.sh login-config "$lab" systemd
```

These commands only write new files. They do not register a service or overwrite existing files. Each definition invokes the verified executable with `serve`, an instance identifier and local paths. The process runs in the foreground and shuts down the services on SIGTERM.

## Developer verification

In the development checkout, `npm run test:install` exercises a disposable installation after `npm ci --ignore-scripts` and `npm run build`. It builds the executables, prepares private runtime dependencies offline, signs releases with an ephemeral key and serves a test package over loopback. It exercises repeated installation, the Hermes summary tool, idempotent opening, update and rollback, retained memory, altered dependency rejection, removal and reinstallation with a new credential. An isolated installation check does not certify a live rollout.

To inspect a separate lab release after the build, keep the working directory private and share only the release subfolder on loopback. Never distribute the signing key.

```bash
umask 077
work=$(mktemp -d /tmp/hc-trial.XXXXXX)
python3 -IB installer/engine.py "$work/engine" --cache "$HC_NPM_CACHE"
installer/build/lab-release --generate "$work/editor"
installer/build/lab-release --root "$PWD" --engine "$work/engine" \
  --key "$work/editor/firmante.key" --version 0.1.0-lab.1 --out "$work/release"
```

Use the independent verifier before executing package code. Supply the expected port and URL separately. Redirects and unexpected origins are rejected.

```bash
installer/build/verify-lab --url "$RELEASE_URL" --origin "http://127.0.0.1:$EXPECTED_PORT" \
  --version 0.1.0-lab.1 --pub "$work/editor/editor.pub" --out "$work/verified"
cli="$work/verified/hermes-comercio"
root="$work/hc-lab-trial"
"$cli" plan --root "$root" --engine "$work/engine"
"$cli" install --root "$root" --engine "$work/engine" --bundle "$work/verified" \
  --pub "$work/editor/editor.pub" --version 0.1.0-lab.1
```

Save the JSON `instance_id` as `ID`. Pass `--root "$root" --instance "$ID"` for subsequent commands. Use `doctor`, `start`, `stop`, `rollback` or `uninstall`. For `update`, supply the same release, publisher, engine and version arguments as for installation, using the new release. Exit codes are 0 for success, 2 for operator action, 3 for a blocked action and 4 for recovery. Read `checks` for capability details.

### Recover a lab store

Close Hermes sessions and other maintenance tools. Keep the installation identifier, backups and access to the private folder. Stop the writer while keeping PostgreSQL available.

```bash
bash installer/lab.sh maintenance "$lab"
root="$lab/hc-lab-local"
```

From `$root/engines/<version>`, run `HOME="$root/home" node --require ./scripts/offline.cjs apps/api/dist/commerce-recovery.js <action> <absolute-path.json>` using a private mode-0600 parameter file. Use the physical absolute path to `root` in the terminal and file. Set `instance` to the installation ID and keep `HC_PG_BIN` exported.

1. For `snapshot`, retain `id`, the summary and `expectedDigest` separately. For a snapshot of a restored database also provide `activeName` from `Recovery.Name` in `state.json`.
2. For `restore`, include `id`, `expectedDigest` and `incident`. Keep the returned `name` and `generation`. Reconcile activity after the snapshot, stock, payments, sales and images.
3. For `acknowledge`, include `name`, `generation`, `adminId`, the reconciliation `reference` and `prepareActivation` set to true. Keep credentials and the exclusive `recovered-target.json` descriptor private.
4. From the source root run `bash installer/lab.sh activate-recovery "$lab"`. This backs up the source, checks revision, identity and permissions, blocks new source connections, activates the restored documents and database, and rotates the profile credential. Check `bash installer/lab.sh session-check "$lab"` before reopening Hermes.

To return to the source, run `maintenance` then `rollback-recovery`. The original credentials are restored. Rollback requires the restored database and documents to remain unchanged after activation. If they changed, preserve the restored target, reconcile differences and run `bash installer/lab.sh resume-service "$lab"`. The same command cancels maintenance before a switch or resumes the persisted choice after an interruption. The lab keeps both targets and supports one recovery level.

### Schema transition 020 to 021

Archiving ticket dates requires a separate compatible fallback signed before migration. All three releases must use the same trusted publisher key. Use a verified new coordinator as `cli` and the publisher’s compiled bundles and engines.

```bash
"$cli" update --root "$root" --instance "$ID" --pub "$pub" \
  --bundle "$new" --engine "$new_engine" --version 0.1.0-lab.21 \
  --fallback "$fallback" --fallback-engine "$fallback_engine" --fallback-version 0.1.0-lab.22
"$cli" session-check --root "$root" --instance "$ID"
```

The fallback retains previous behavior except where media, authorization and checkout require archived-ticket restrictions. Those modules and the migration list must match the new release. The installer verifies signatures, engine digests and exact database history. The npm lockfile and SQL permissions must remain unchanged.

The service stops the writer and backs up files and data before transactional migration. If interrupted, use `start` with the new coordinator. At 20 migrations it selects the original engine. With 021 applied it uses the compatible fallback. Other histories block automatic restart. A later `rollback` preserves all 21 migrations, files and subsequent sales. Reinstall only the active version recorded in `state.json`. The 020-only engine cannot start after 021.

Other compatible profile or engine changes require the same schema, permissions and dependency lockfile. Code rollback preserves operations. The installer creates a backup and checks its catalog without automatically restoring data. Keep the system tools, Python runtime and Hermes installation available. A laboratory key, loopback URL or synthetic trial does not establish publisher approval or commercial readiness.
