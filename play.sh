#!/bin/sh
# RoadDesigner playtest: serves the ready-built app on http://localhost:8080
# Needs Python 3 or Node.js. Ctrl+C to stop.
cd "$(dirname "$0")/dist" || { echo "Unzip the whole download first, then run ./play.sh from the extracted folder."; exit 1; }
(
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    if curl -s -o /dev/null http://localhost:8080/ 2>/dev/null; then break; fi
    sleep 0.5
  done
  (command -v open >/dev/null && open http://localhost:8080) || (command -v xdg-open >/dev/null && xdg-open http://localhost:8080)
) >/dev/null 2>&1 &
if command -v python3 >/dev/null && python3 --version >/dev/null 2>&1; then exec python3 -m http.server 8080; fi
exec npx --yes serve -l 8080 .
