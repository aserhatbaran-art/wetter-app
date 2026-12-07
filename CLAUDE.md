# Wetter-App (PWA)
Zweck: Schlanke, installierbare Wetter-Webapp für Android mit Tagesablauf, 7 und 15 Tagen; Daten von Open-Meteo (kostenlos, ohne API-Schlüssel).

## Befehle
- Starten (lokal): `python -m http.server 8080 --bind 127.0.0.1` → http://localhost:8080 (verifiziert; auch als `wetter` in `.claude/launch.json`)
- Installieren/Build/Tests/Linter: keine (reines HTML/CSS/JS, keine Abhängigkeiten)
- Icons neu erzeugen: PowerShell mit System.Drawing (Skript lag nur im Scratchpad, nicht im Repo)

## Struktur
- `index.html`: Markup, Content-Security-Policy, Such-Dialog
- `app.js`: Abruf (Open-Meteo Forecast + Geocoding, DWD-Warnungen), localStorage-Cache, GPS, Suche, Ziehen zum Aktualisieren, Hinweise (Warnungen, Niederschlag, Frost), Rendering der Ansichten
- `style.css`: Mobile-first, bewusst nur helles Design mit weißem Hintergrund (Nutzerwunsch), Farb-Tokens in `:root`
- `sw.js`: Service Worker, cacht nur die App-Hülle (stale-while-revalidate); API läuft immer übers Netz
- `manifest.webmanifest`, `icons/`: Installierbarkeit (192, 512, maskable 512)
- `img/hero.webp`: Hintergrund der Hero-Kachel (1080×608, WebP q88, aus `hero-background.png`; das PNG ist das Original, nicht im Repo)

## Konventionen
- UI-Texte und Kommentare auf Deutsch; Einheiten °C, km/h, mm; Locale `de-DE`
- Ein einziger Forecast-Aufruf (`forecast_days=16`, `past_days=1`, `timezone=auto`, `models=best_match,ecmwf_ifs`) liefert current/hourly/daily; `mergeModels()` nimmt heute+morgen von best_match, ab übermorgen ECMWF IFS (Wechsel nur um Mitternacht)
- Nicht zurück auf reines `best_match`: Es wechselt nach ~Tag 7 das Modell (ICON → andere) und erzeugte Ausreißer (Di −6 statt +6) und Mischtage
- Zeiten von Open-Meteo sind Ortszeit ohne Offset → „jetzt“ über `utc_offset_seconds` berechnen (`locNowKey`)
- DOM nur über `textContent`/`createElement`, nie `innerHTML` mit API- oder Nutzerdaten
- Koordinaten auf 2 Nachkommastellen runden (~1 km, Privatsphäre)

## Achtung
- Nach jeder Änderung an App-Dateien `CACHE` in `sw.js` hochzählen, sonst sehen installierte Geräte die alte Version. Neuer SW lädt mit `cache: 'reload'` (GitHub Pages hat `max-age=600`) und die App lädt bei `controllerchange` einmal neu
- Ändert sich Abruf/Modellwahl/Variablen: `DATA_V` in `app.js` erhöhen, damit gespeicherte Altdaten verworfen werden
- Neue externe Hosts müssen in die CSP (`connect-src`) in `index.html`
- Service Worker und GPS brauchen HTTPS (außer localhost); live über GitHub Pages: https://aserhatbaran-art.github.io/wetter-app/ (Push auf `main` = Deploy)
- Open-Meteo: kostenlos nur nicht-kommerziell; Namensnennung (CC BY 4.0) im Footer muss bleiben
- Tage 8–15 sind Trend, in der UI als `.trend` markiert
- Wettericons sind Inline-SVG aus `icon()` in `app.js` (keine Emojis); Farben über `.ic-*`-Klassen. `.wi` muss `fill/stroke: none` behalten, sonst greift der `button svg`-Stil
- Open-Meteo-Stundenwerte für Niederschlag gelten für die VORANGEHENDE Stunde (`summary()` rechnet damit)
- `svg.append()` gibt nichts zurück: SVG-Texte über `svText()` erzeugen
- Beim lokalen Testen cached der Service Worker alte Dateien: SW abmelden + Caches leeren oder hart neu laden
- Mehrere Modelle in einem Abruf: hourly/daily-Schlüssel tragen den Modellnamen (`_best_match`, `_ecmwf_ifs`), `current` nicht; `ecmwf_ifs` reicht 15 Tage (Regenwahrscheinlichkeit nur 14)
- Repo: https://github.com/aserhatbaran-art/wetter-app (öffentlich); Pages-Build dauert ca. 25 s
- DWD-Warnungen: WFS `maps.dwd.de/geoserver/dwd/ows`, Layer `dwd:Warnungen_Gemeinden`, `CQL_FILTER=INTERSECTS(THE_GEOM,POINT(lat lon))` (Reihenfolge lat lon!), CORS erlaubt, nur Deutschland; antwortet stark schwankend (1 bis über 10 s) → Warnungen werden nach der Vorhersage nachgereicht, eigener Timeout 25 s, nur benötigte Felder per `propertyName`. Quellenvermerk DWD im Footer muss bleiben
- `minutely_15` (precipitation/rain/snowfall) nur für den 2-h-Niederschlagshinweis; Werte gelten für die VORANGEHENDEN 15 min; echte 15-min-Daten nur über ICON-D2 (Mitteleuropa)
- Eigener Frosthinweis entfällt, wenn eine DWD-Frostwarnung aktiv ist oder der Auto-Check (`carNotice`, ab 15 Uhr für morgen früh, bis 9 Uhr für heute) erscheint
- `past_days=1`: daily/hourly beginnen gestern → Indizes nie fest annehmen, immer `todayIndex()`/`nowHourIndex()`; Modellwechsel in `mergeModels()` über `current.time`
- Pollen/Luft: `air-quality-api.open-meteo.com` (CAMS, Pollen nur Europa, max. 4 Tage, keine Hasel/Esche), parallel zur Vorhersage nachgereicht; Pollenklassen nach MeteoSchweiz (Birke, Gräser belegt, übrige Näherung); Quellenvermerk Copernicus im Footer muss bleiben
- `uv_index` liefert nur best_match (ECMWF IFS nicht) → ab übermorgen springt `mergeModels()` auf best_match zurück
- Anzieh-Berater ist regelbasiert (`wearAdvice`, Stufen `WEAR_TOPS` in 4°-Schritten), Kälteempfinden in `localStorage` `wx.feel` (±4°, muss mindestens eine Stufe verschieben)
- Kleidungs-/Auto-Icons: Inline-SVG aus `cicon()`/`CI` in `app.js` (24er-Raster), Farben über `.ci .f-*`/`.s-*` in `style.css`
- Hero-Kachel: dunkelblauer Schleier über dem Bild, weiße Schrift; überschreibt `--text`, `--akzent-text`, `--rahmen` lokal
