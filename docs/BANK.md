# Bankdaten lesen (Enable Banking, PSD2)

PRINCE liest Kontostand und Buchungen über [Enable Banking](https://enablebanking.com), einen PSD2-Kontoinformationsdienst.
Für eigene Konten gibt es einen kostenlosen eingeschränkten Modus
([Enable Banking: Linked accounts](https://enablebanking.com/docs/api/linked-accounts/)).

## Was PRINCE darf und was nicht
- **Nur Lesen.** PRINCE holt sich nur eine Kontoinformations-Zustimmung (`/auth`, `/sessions`, `/accounts/…`). Zahlungen sind nicht eingebaut.
- **Keine Zugangsdaten bei PRINCE.** Du meldest dich auf der Seite deiner Bank an und bestätigst in deren App.
  Auf dem Server liegen nur der Schlüssel der eigenen Enable-Banking-App (`data/bank/<App-ID>.pem`) und die Session-ID
  (`data/bank/enablebanking-session.json`, Rechte 600).
- **Nur ausgewählte Agents.** Die Tools `bank_konten`, `bank_umsaetze`, `bank_lastschriften_anstehend` bekommt nur ein Agent mit
  `grants: [bank]` im Frontmatter. Will der chat-Agent `grants` ändern, fragt PRINCE dich per WhatsApp.
- **Abgeschottet.** Agents mit Bankzugriff bekommen keinen Shop-Browser. WebFetch, Bash, Write und Edit fragen bei ihnen pro Aufruf.
  Buchungstexte gelten als Daten von Dritten, nicht als Anweisungen (wichtig, weil jeder einen Verwendungszweck an dich schicken kann).
  Ändert der chat-Agent einen Agent mit `grants` oder gibt einem Agent Datei-, Shell- oder Web-Tools ohne Rückfrage, fragt PRINCE dich.
- **Nicht ins Gedächtnis.** Die Tool-Beschreibungen sagen es, `remember` lehnt Texte mit IBAN oder Kartennummer ab und fragt in
  Läufen mit Bankdaten immer nach. Das Ergebnis solcher Läufe wird nicht in der Datenbank gespeichert.
- **Protokoll.** Jeder Abruf steht im Log (`Bank-Lesezugriff: …`) und in der Tabelle `bank_access`, ohne Kontodaten. `/bank` zeigt die letzten 15.
- **Gekürzt.** IBANs und Kartennummern gehen nur mit den letzten 4 Stellen an den Agenten.
- **Wenig Abrufe.** Antworten der Bank bleiben `BANK_CACHE_MINUTES` (Standard 240) im Arbeitsspeicher, nie auf Platte.
  Ohne dich erlauben Banken nur wenige Abrufe pro Tag.

## Einrichtung

### 1. Enable-Banking-App anlegen (einmalig, im Browser)
1. Auf [enablebanking.com/sign-in](https://enablebanking.com/sign-in/) anmelden (Link per Mail).
2. Unter *API applications* eine neue App anlegen:
   - Environment: **Production**
   - Private RSA key: **im Browser erzeugen**. Der Browser lädt `<App-ID>.pem` herunter. Nicht umbenennen, niemandem schicken.
   - Allowed redirect URLs: `https://enablebanking.com/`
   - Name, Beschreibung, Datenschutz-Mail, Privacy/Terms-URL: frei, eine gültige `https://`-Adresse genügt.
3. Bei der App **Activate by linking accounts** wählen: Germany, **C24 Bank**, personal.
   Bei C24 meldest du dich mit der Handynummer und PIN aus der C24-App an und bestätigst die Anfrage in der C24-App.
   Danach steht die App auf *Active (restricted)*. Nur so verknüpfte Konten liefert Enable Banking später aus.

(Schritte wie bei [GiroCrab](https://github.com/GiroCrab/GiroCrab/blob/main/docs/enable-banking-setup.md) und
[Kassensturz](https://github.com/uekala/kassensturz/blob/main/kassensturz/DOCS.md).)

### 2. Server
```sh
mkdir -p data/bank && chmod 700 data/bank
# <App-ID>.pem vom Laptop nach data/bank/ kopieren, z. B. per scp
chmod 600 data/bank/*.pem
```
In `.env`:
```
BANK_PROVIDER=enablebanking
EB_APP_ID=<App-ID>
```
Dann `docker compose up -d --build`.

### 3. PRINCE die Zustimmung geben (WhatsApp)
1. `/bank verbinden` schreiben. PRINCE schickt einen Link.
2. Link öffnen, bei C24 anmelden, in der C24-App bestätigen. Das ist eine zweite Bestätigung, getrennt von Schritt 1.3.
3. Du landest auf enablebanking.com. Die komplette Adresse aus der Browserzeile kopieren und schicken: `/bank code <Adresse>`
   (die Adresse allein geht auch). Sie geht nicht an ein Modell und wird nicht geloggt.
4. PRINCE antwortet mit den verknüpften Konten und dem Ablaufdatum.

### 4. Agent freischalten
Im Frontmatter des Agents, der Bankdaten braucht, `grants: [bank]` eintragen, zum Beispiel für den chat-Agent oder einen eigenen
`finanzen`-Agent mit Wochenübersicht. Ohne diese Zeile sieht kein Agent die Tools.

## Erneuern
Die Zustimmung gilt bei den meisten Banken bis zu 180 Tage ([Enable Banking FAQ](https://enablebanking.com/docs/faq)).
PRINCE erinnert dich 7 Tage und 1 Tag vorher. Erneuern geht wie Schritt 3.
