# Klick — Pebble Camera Remote with Live Viewfinder (iOS & Android)

Ferngesteuerter Kamera-Auslöser für iPhone (iOS Safari PWA) und Android direkt von deiner Pebble Smartwatch — **mit Live-Kamera-Vorschau auf der Uhr**, **3-Sekunden-Countdown** (umschaltbar: `3s` / `5s` / `10s` / `Sofort`), **Front-/Rückkamera-Umschaltung** und **Ende-zu-Ende-Verschlüsselung (ChaCha20 + HMAC-SHA256)**.

## Architektur

Da es aktuell keine funktionierende iOS-Kamera-App im Pebble App Store gibt (alle aktuellen Store-Apps wie *Shutter Remote* oder *OW Camera Remote* sind Android-only, alte iOS-Companion-Apps aus 2013–2016 sind aus dem App Store verschwunden, und Pebble Core hat keinen nativen Kamerazugriff), kombiniert **Klick**:

1. **Multi-Platform Pebble Watchapp (`build/klick.pbw`)** — unterstützt alle 7 Pebble-Plattformen (`gabbro`, `emery`, `chalk`, `basalt`, `flint`, `diorite`, `aplite`) mit:
   - Direktem Framebuffer-Blitter für **Live-Kamera-Vorschau**:
     - `FARB` (`PAL4`: 16-Farben-adaptive Pebble-64-Color-Palette + Floyd-Steinberg-Dithering, 2.064 Bytes)
     - `GRAU` (`GRAY2`: 4-Stufen-Graustufen, 1.024 Bytes)
     - `S/W` (`BW1`: 1-Bit-Dithering, 512 / 648 Bytes, superschnell auf allen Modellen)
     - `AUS` (reiner Auslöser ohne Vorschau-Traffic)
   - **3s-Countdown** (Standard) mit haptischem Takt (`3`, `2`, `1`), Fortschrittsring, Auslöseblitz und Doppel-Vibration.
   - Priorisierter AppMessage-Queue (Auslösebefehle unterbrechen laufende Vorschau-Chunks sofort).
2. **PebbleKit JS Bridge (`src/pkjs/`) & gebündelte Einstellungen (`src/config.html`)** — Pebble Manifest v2:
   - Ende-zu-Ende-verschlüsseltes MQTT 3.1.1 über WebSocket (`wss://broker.emqx.io:8084/mqtt` mit automatischem Failover auf `wss://broker.hivemq.com:8884/mqtt`).
   - 1-Tipp-Start der Safari-Kamera über `Pebble.openUrl` inkl. geheimem Schlüssel im URL-Fragment (`#k=...`, verlässt das Gerät nie im Klartext).
3. **Zero-Install iOS Safari Kamera-PWA (`web/`)** — statische HTTPS-Web-App (z. B. GitHub Pages):
   - Live-Kamera über `getUserMedia()`, Front-/Rückkamera-Umschaltung, Screen Wake Lock.
   - Synchronisierter Countdown-Overlay + Auslöseblitz + optionaler Ton.
   - Hands-free Multi-Shot-Galerie für die aktuelle Sitzung + **1-Tipp „In Apple Fotos sichern“** über das native iOS Share Sheet (`navigator.share({ files })`, gespeicherte Fotos werden danach automatisch geleert).

## Steuerung auf der Pebble

| Taste | Funktion |
|---|---|
| **OBEN** | Countdown wechseln: `3s` → `5s` → `10s` → `Sofort (0s)` |
| **MITTE** | Foto auslösen (startet Countdown) / laufenden Countdown abbrechen |
| **UNTEN** | Rückkamera ↔ Frontkamera umschalten |
| **MITTE / UNTEN lang** | Live-Vorschau wechseln: `Farbe` → `Grau` → `S/W` → `Aus` |
| **ZURÜCK** | Laufenden Countdown abbrechen oder App beenden |

## Build & Tests

```bash
# Watchapp für alle 7 Pebble-Plattformen bauen (erzeugt build/klick.pbw)
pebble build

# Unit- & Live-E2EE-MQTT-Integrationstests ausführen
node test/protocol.test.cjs
```

## Einrichtung auf dem iPhone

1. `web/` über HTTPS bereitstellen (z. B. GitHub Pages unter `https://<user>.github.io/klick/`).
2. `build/klick.pbw` in der **Pebble Core** iOS-App sideloaden / installieren.
3. In der Pebble-App die **Klick-Einstellungen** öffnen und auf **„Kamera in Safari öffnen“** tippen.
4. Optional in Safari über **Teilen → Zum Home-Bildschirm** ablegen — danach reicht beim Fotografieren 1 Tipp auf das Icon.
