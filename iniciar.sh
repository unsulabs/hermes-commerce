#!/bin/bash
# Interactive owner entry point, from either a verified package or a trusted checkout.
set -eu
umask 077
cd "$(dirname "$0")"
language=en
if [[ ${1:-} == --lang ]]; then
  case "${2:-}" in
    en|es) language=$2; shift 2 ;;
    *) echo 'Usage / Uso: bash start.sh --lang en|es [--desktop] [folder]' >&2; exit 2 ;;
  esac
fi
message() {
  case "$language" in
    es) printf '%s' "$2" ;;
    *) printf '%s' "$1" ;;
  esac
}
export HC_DESKTOP=0
root=hc-lab-local
title="$(message 'Hermes Commerce · Practice store' 'Hermes Comercio · tienda de ensayo')"
default="$HOME/.hermes-comercio-demo"
if [[ ${1:-} == --desktop ]]; then
  export HC_DESKTOP=1
  root=hc-desktop
  title="$(message 'Hermes Commerce Desktop · Private store' 'Hermes Comercio Desktop · tienda privada')"
  default="$HOME/.hermes-comercio"
  shift
fi
lab=${1:-"$default"}
if [[ $# -gt 1 || "$lab" != /* || "$lab" == / || "$lab" == */ || -L "$lab" ]]; then
  echo "$(message 'Run bash start.sh [--lang en|es] [--desktop] [absolute private folder path without a trailing slash].' 'Usa bash start.sh [--lang en|es] [--desktop] [carpeta privada absoluta sin barra final].')" >&2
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
command -v python3 >/dev/null || fail "$(message 'Python 3.9 or later is required.' 'Falta Python 3.9 o posterior.')"
export HC_HERMES_SRC HC_HERMES_PY HC_PG_BIN
HC_HERMES_SRC=$(python3 -IB installer/detect.py source)
HC_HERMES_PY=$(python3 -IB installer/detect.py python)
HC_PG_BIN=${HC_PG_BIN:-${PG_BIN:-}}
if [[ -z "$HC_PG_BIN" ]]; then
  for pg in "$PWD/.local-data/tools/postgresql-18.7/bin" /opt/homebrew/opt/postgresql@18/bin /usr/local/opt/postgresql@18/bin /usr/lib/postgresql/18/bin /Library/PostgreSQL/18/bin /Applications/Postgres.app/Contents/Versions/18/bin "$(dirname "$(command -v postgres || echo /missing/postgres)")"; do
    if [[ -x "$pg/postgres" && $("$pg/postgres" --version) == *" 18."* ]]; then HC_PG_BIN=$pg; break; fi
  done
fi
[[ -x "$HC_PG_BIN/postgres" ]] || fail "$(message 'PostgreSQL 18 is required. Set HC_PG_BIN to its bin directory.' 'Falta PostgreSQL 18. Indica el directorio bin con HC_PG_BIN.')"
[[ $(node -v 2>/dev/null || true) == v26.* ]] || fail "$(message 'Node 26 is required. See installer/README.md.' 'Se necesita Node 26. Consulta installer/README.md.')"
printf '\n%s\n%s %s\n' "$title" "$(message 'Private folder' 'Carpeta privada')" "$lab"
if [[ -e "$lab" && ! -f "$lab/work.id" ]]; then
  fail "$(message 'This folder already exists and has no store identifier. Choose a new folder.' 'Esta carpeta ya existe y no identifica una tienda. Elige una carpeta nueva.')"
fi
if [[ -e "$lab/work.id" ]]; then
  expected=hermes-comercio-work-v1
  if [[ $HC_DESKTOP == 1 ]]; then expected=hermes-comercio-desktop-work-v1; fi
  [[ ! -L "$lab/work.id" && $(cat "$lab/work.id") == "$expected" ]] || fail "$(message 'This folder belongs to a different mode or has an unknown origin.' 'Carpeta de otra modalidad o de origen desconocido.')"
fi
if [[ $HC_DESKTOP == 1 && -e "$lab/desktop-instance.id" && ! -f "$lab/$root/state.json" ]]; then
  fail "$(message 'Original store missing. Check the drive or restore a backup to a different path.' 'Falta la tienda original. Comprueba el disco o recupera una copia en otra ruta.')"
fi
home_store="$lab/$root/home"
if [[ ! -f "$lab/$root/state.json" || ! -f "$home_store/.hermes/profiles/comercio/comercio.json" || ( $HC_DESKTOP == 1 && ! -f "$lab/desktop-instance.id" ) ]]; then
  action=setup
  if [[ -f installer/build/GO-LICENSE ]]; then
    action=setup-paquete
    echo "$(message 'Continue only if you verified the package independently.' 'Continúa solo si verificaste el paquete por un canal independiente.')"
  else
    command -v go >/dev/null || fail "$(message 'Building from source requires Go. The compiled package includes the installer.' 'Se necesita Go para las fuentes. El paquete compilado ya incluye el instalador.')"
  fi
  command -v npm >/dev/null || fail "$(message 'Preparing the engine requires npm.' 'Se necesita npm para preparar el motor.')"
  if [[ $HC_DESKTOP == 1 ]]; then
    echo "$(message 'Setup will create a persistent store and a separate Hermes profile for your business.' 'Se preparará una tienda persistente para la operación del negocio con un perfil separado de Hermes.')"
    echo "$(message 'Use a private account, encrypted storage and an external backup. Never delete or share the data folder.' 'Usa una cuenta privada, un disco cifrado y una copia externa. No borres ni compartas la carpeta de datos.')"
  else
    echo "$(message 'Setup will create a local practice store for fictional data and a separate Hermes profile.' 'Se preparará una tienda local para datos ficticios y un perfil separado de Hermes.')"
  fi
  read -r -p "$(message 'Type INSTALL to continue or press Enter to exit. ' 'Escribe INSTALAR para continuar o pulsa Intro para salir. ')" choice || exit 0
  [[ "$choice" == INSTALL || "$choice" == INSTALAR ]] || exit 0
  if [[ -f source-manifest.json && ! -d "$lab/assets" && ! -d "$lab.npm/_cacache" ]]; then
    echo "$(message 'Use your local npm cache or download verified dependencies from registry.npmjs.org.' 'Puedes usar la caché local de npm o descargar las dependencias verificadas de registry.npmjs.org.')"
    read -r -p "$(message 'Type DOWNLOAD to approve the download or press Enter to work offline. ' 'Escribe DESCARGAR para autorizar la descarga o pulsa Intro para trabajar sin red. ')" choice || exit 0
    case "$choice" in
      DOWNLOAD|DESCARGAR) run preparar-cache "$lab" --descargar ;;
      '') ;;
      *) exit 0 ;;
    esac
  fi
  echo "$(message 'Preparing your store…' 'Preparando la tienda…')"
  run "$action" "$lab" >/dev/null || fail "$(message 'Setup incomplete. Review the warning and try again with the same folder.' 'Preparación incompleta. Revisa el aviso y vuelve a usar la misma carpeta.')"
fi
while true; do
  printf '%b' "$(message '\n1  My business without AI\n2  My business with DeepSeek Flash chat\n3  DeepSeek Flash terminal chat\n' '\n1  Mi negocio sin IA\n2  Mi negocio con chat de DeepSeek Flash\n3  Chat de DeepSeek Flash en terminal\n')"
  if [[ $HC_DESKTOP == 0 ]]; then
    echo "$(message '4  Practice a sale in a separate disposable store' '4  Practicar una venta en otra tienda desechable')"
  else
    echo "$(message '4  Import an encrypted backup for review' '4  Importar una copia cifrada para revisión')"
  fi
  printf '%b' "$(message '5  Check service status\n6  Stop the store and exit\n' '5  Consultar el estado del servicio\n6  Detener la tienda y salir\n')"
  if [[ $HC_DESKTOP == 1 ]]; then
    printf '%b' "$(message '7  Chat with an OpenAI subscription\n8  Backups and alerts\n9  Update from this verified release\n10 Return to the previous version\n' '7  Chat con suscripción de OpenAI\n8  Copias y avisos\n9  Actualizar desde esta entrega verificada\n10 Volver a la versión anterior\n')"
  fi
  echo "$(message '0  Exit the menu without changing the service' '0  Salir del menú y conservar el servicio')"
  read -r -p "$(message 'Choose an option. ' 'Elige una opción. ')" choice || exit 0
  case "$choice" in
    0|'') exit 0 ;;
    6) if run stop "$lab" >/dev/null; then echo "$(message 'Store stopped.' 'Tienda detenida.')"; exit 0; fi
       echo "$(message 'Could not stop the store. Keep the drive connected.' 'No se pudo detener la tienda. Mantén conectado el almacenamiento.')"; continue ;;
    5) if run session-check "$lab" >/dev/null 2>&1; then
         echo "$(message 'Service available. Commerce profile connected.' 'Servicio disponible. Perfil de Comercio conectado.')"
       else
         echo "$(message 'Service offline. Opening the dashboard will attempt to restart it.' 'Servicio sin conexión. Al abrir el panel se intentará reanudar.')"
         run doctor "$lab" || true
       fi
       continue ;;
    1|2)
      if [[ ! -f "$HC_HERMES_SRC/apps/desktop/dist-webapp/index.html" ]]; then
        echo "$(message 'This Hermes installation lacks Webapp. You can use terminal chat.' 'Tu Hermes no incluye Webapp. Puedes usar el chat en terminal.')"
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
    echo "$(message 'Starting the local service…' 'Iniciando el servicio local…')"
    run start "$lab" >/dev/null || fail "$(message 'Could not resume. Keep the folder and select option 5 for diagnostics.' 'No se pudo reanudar. Conserva la carpeta y consulta el diagnóstico con la opción 5.')"
    run session-check "$lab" >/dev/null || fail "$(message 'Could not verify the session.' 'No se pudo comprobar la sesión.')"
  fi
  if [[ "$choice" == 2 || "$choice" == 3 ]]; then
    echo "$(message 'For a low request limit, type GO 6 when prompted.' 'Para empezar con un límite bajo, escribe GO 6 cuando se solicite autorización.')"
  fi
  case "$action" in
    openai) python3 -IB installer/openai_chat.py --desktop "$lab" || echo "$(message 'OpenAI session ended.' 'Sesión de OpenAI terminada.')" ;;
    cuidados) python3 -IB installer/cuidados.py "$lab" || echo "$(message 'Check backup and alert settings.' 'Revisa la configuración de copias y avisos.')" ;;
    *) run "$action" "$lab" || echo "$(message 'Session ended. You can select another option.' 'La sesión terminó. Puedes volver a elegir una opción.')" ;;
  esac
done
