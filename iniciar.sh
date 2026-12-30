#!/bin/bash
# Interactive owner entry point, from either a verified package or a trusted checkout.
set -eu
umask 077
cd "$(dirname "$0")"
export HC_DESKTOP=0
root=hc-lab-local
title='Hermes Commerce · Practice store'
default="$HOME/.hermes-comercio-demo"
if [[ ${1:-} == --desktop ]]; then
  export HC_DESKTOP=1
  root=hc-desktop
  title='Hermes Commerce Desktop · Private store'
  default="$HOME/.hermes-comercio"
  shift
fi
lab=${1:-"$default"}
if [[ $# -gt 1 || "$lab" != /* || "$lab" == / || "$lab" == */ || -L "$lab" ]]; then
  echo 'Run bash iniciar.sh [--desktop] [absolute private folder path without a trailing slash].' >&2
  exit 2
fi
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
run() {
  if [[ $HC_DESKTOP == 1 ]]; then
    bash installer/lab.sh --desktop "$@"
  else
    bash installer/lab.sh "$@"
  fi
}
fail() { printf '%s\n' "$1" >&2; exit 1; }
command -v python3 >/dev/null || fail 'Python 3.9 or later is required.'
export HC_HERMES_SRC HC_HERMES_PY HC_PG_BIN
HC_HERMES_SRC=$(python3 -IB installer/detect.py source)
HC_HERMES_PY=$(python3 -IB installer/detect.py python)
HC_PG_BIN=${HC_PG_BIN:-${PG_BIN:-}}
if [[ -z "$HC_PG_BIN" ]]; then
  for pg in "$PWD/.local-data/tools/postgresql-18.7/bin" /opt/homebrew/opt/postgresql@18/bin /usr/local/opt/postgresql@18/bin /usr/lib/postgresql/18/bin /Library/PostgreSQL/18/bin /Applications/Postgres.app/Contents/Versions/18/bin "$(dirname "$(command -v postgres || echo /missing/postgres)")"; do
    if [[ -x "$pg/postgres" && $("$pg/postgres" --version) == *" 18."* ]]; then HC_PG_BIN=$pg; break; fi
  done
fi
[[ -x "$HC_PG_BIN/postgres" ]] || fail 'PostgreSQL 18 is required. Set HC_PG_BIN to its bin directory.'
[[ $(node -v 2>/dev/null || true) == v26.* ]] || fail 'Node 26 is required. See installer/README.md.'
printf '\n%s\nPrivate folder %s\n' "$title" "$lab"
if [[ -e "$lab" && ! -f "$lab/work.id" ]]; then
  fail 'This folder already exists and has no store identifier. Choose a new folder.'
fi
if [[ -e "$lab/work.id" ]]; then
  expected=hermes-comercio-work-v1
  if [[ $HC_DESKTOP == 1 ]]; then expected=hermes-comercio-desktop-work-v1; fi
  [[ ! -L "$lab/work.id" && $(cat "$lab/work.id") == "$expected" ]] || fail 'This folder belongs to a different mode or has an unknown origin.'
fi
if [[ $HC_DESKTOP == 1 && -e "$lab/desktop-instance.id" && ! -f "$lab/$root/state.json" ]]; then
  fail 'Original store missing. Check the drive or restore a backup to a different path.'
fi
home_store="$lab/$root/home"
if [[ ! -f "$lab/$root/state.json" || ! -f "$home_store/.hermes/profiles/comercio/comercio.json" || ( $HC_DESKTOP == 1 && ! -f "$lab/desktop-instance.id" ) ]]; then
  action=setup
  if [[ -f installer/build/GO-LICENSE ]]; then
    action=setup-paquete
    echo 'Continue only if you verified the package independently.'
  else
    command -v go >/dev/null || fail 'Building from source requires Go. The compiled package includes the installer.'
  fi
  command -v npm >/dev/null || fail 'Preparing the engine requires npm.'
  if [[ $HC_DESKTOP == 1 ]]; then
    echo 'Setup will create a persistent store and a separate Hermes profile for your business.'
    echo 'Use a private account, encrypted storage and an external backup. Never delete or share the data folder.'
  else
    echo 'Setup will create a local practice store for fictional data and a separate Hermes profile.'
  fi
  read -r -p 'Type INSTALL to continue or press Enter to exit. ' choice || exit 0
  [[ "$choice" == INSTALL || "$choice" == INSTALAR ]] || exit 0
  if [[ -f source-manifest.json && ! -d "$lab/assets" && ! -d "$lab.npm/_cacache" ]]; then
    echo 'Use your local npm cache or download verified dependencies from registry.npmjs.org.'
    read -r -p 'Type DOWNLOAD to approve the download or press Enter to work offline. ' choice || exit 0
    case "$choice" in
      DOWNLOAD|DESCARGAR) run preparar-cache "$lab" --descargar ;;
      '') ;;
      *) exit 0 ;;
    esac
  fi
  echo 'Preparing your store…'
  run "$action" "$lab" >/dev/null || fail 'Setup incomplete. Review the warning and try again with the same folder.'
fi
while true; do
  printf '\n1  My business without AI\n2  My business with DeepSeek Flash chat\n3  DeepSeek Flash terminal chat\n'
  if [[ $HC_DESKTOP == 0 ]]; then
    echo '4  Practice a sale in a separate disposable store'
  else
    echo '4  Import an encrypted backup for review'
  fi
  printf '5  Check service status\n6  Stop the store and exit\n'
  if [[ $HC_DESKTOP == 1 ]]; then
    printf '7  Chat with an OpenAI subscription\n8  Backups and alerts\n9  Update from this verified release\n10 Return to the previous version\n'
  fi
  echo '0  Exit the menu without changing the service'
  read -r -p 'Choose an option. ' choice || exit 0
  case "$choice" in
    0|'') exit 0 ;;
    6) if run stop "$lab" >/dev/null; then echo 'Store stopped.'; exit 0; fi
       echo 'Could not stop the store. Keep the drive connected.'; continue ;;
    5) if run session-check "$lab" >/dev/null 2>&1; then
         echo 'Service available. Commerce profile connected.'
       else
         echo 'Service offline. Opening the dashboard will attempt to restart it.'
         run doctor "$lab" || true
       fi
       continue ;;
    1|2)
      if [[ ! -f "$HC_HERMES_SRC/apps/desktop/dist-webapp/index.html" ]]; then
        echo 'This Hermes installation lacks Webapp. You can use terminal chat.'
        continue
      fi
      action=panel-web
      if [[ "$choice" == 2 ]]; then action=panel-web-go; fi ;;
    3) action=chat-go ;;
    4) if [[ $HC_DESKTOP == 1 ]]; then action=import; else action=ensayo; fi ;;
    7|8|9|10)
      [[ $HC_DESKTOP == 1 ]] || continue
      case "$choice" in
        7) action=openai ;;
        8) action=cuidados ;;
        9) action=update ;;
        10) action=rollback ;;
      esac ;;
    *) continue ;;
  esac
  if ! run session-check "$lab" >/dev/null 2>&1; then
    echo 'Starting the local service…'
    run start "$lab" >/dev/null || fail 'Could not resume. Keep the folder and select option 5 for diagnostics.'
    run session-check "$lab" >/dev/null || fail 'Could not verify the session.'
  fi
  if [[ "$choice" == 2 || "$choice" == 3 ]]; then
    echo 'For a low request limit, type GO 6 when prompted.'
  fi
  case "$action" in
    openai) python3 -IB installer/openai_chat.py --desktop "$lab" || echo 'OpenAI session ended.' ;;
    cuidados) python3 -IB installer/cuidados.py "$lab" || echo 'Check backup and alert settings.' ;;
    *) run "$action" "$lab" || echo 'Session ended. You can select another option.' ;;
  esac
done
