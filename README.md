# ioBroker Ticketsystem

Privater ioBroker-Adapter für Aufgaben, Teilerfolge und eine Einkaufsliste. Tickets und Einkäufe werden in SQLite über `sql.0` gespeichert; Telegram bietet schnelle Status- und Zuordnungsaktionen.

## Voraussetzungen

- ioBroker mit JavaScript-Adapter
- `sql.0` mit SQLite als Datenbankinstanz
- Optional: `telegram.0` für Ticket-Benachrichtigungen und Schnellaktionen
- Node.js >= 18

## Tickets und Bereiche

Neue Tickets lassen sich schnell über die Admin-Oberfläche, den Adapter-State `create` oder die vorhandene Spracheingabe anlegen. Bereiche können in der Admin-Oberfläche verwaltet werden. Die Startbereiche sind **Smarthome** und **Webseite**; weitere Bereiche lassen sich hinzufügen.

Ein Ticket kann die Status **Offen**, **Zu vervollständigen**, **In Arbeit** und **Erledigt** haben. Die Ersteinschätzung kann kurz bleiben. Beschreibung, Teilerfolge und ein optionaler Ablaufplan werden erst bei der späteren Bearbeitung ergänzt. Teilerfolge lassen sich einzeln abhaken. Wird einem erledigten Ticket ein neuer Punkt hinzugefügt, wechselt es automatisch auf **Zu vervollständigen**.

## Direkter Webeditor

Der Editor läuft unabhängig von der ioBroker-Admin-Oberfläche direkt auf Port **8094**: `http://<ioBroker-IP>:8094/`. Der Port lässt sich in den Adaptereinstellungen ändern; ein Wechsel erfordert einen Adapterneustart. Optional kann dort ein Hostname oder eine IP-Adresse für den Telegram-Browserlink eingetragen werden. Bleibt das Feld leer, enthält die Telegram-Nachricht keinen Browserlink.

Die Editorseite bietet Status-, Bereichs- und Ownerfilter, Sortierung nach Fälligkeit, Priorität, Erstellungsdatum oder Titel sowie eine Suche. Fälligkeit wird über einen Datumspicker eingegeben. Bereiche und Owner werden als Vorschläge angeboten; neu gespeicherte Werte erscheinen automatisch in zukünftigen Auswahllisten. Auf schmalen Displays wird die Tabelle automatisch zu antippbaren Ticketkarten; die Bearbeitung öffnet sich als Vollbild mit Zurück-Navigation.

Der Editor benötigt keine Anmeldung und akzeptiert Verbindungen nur aus privaten IPv4-/IPv6-Netzen. Den Port nicht ins Internet weiterleiten.

## Benachrichtigungen und Kalender

Im Instanz-Reiter **Benachrichtigungen & Kalender** wird pro Person der Anzeigename (muss dem Owner bzw. Ersteller eines Tickets entsprechen), der Telegram-Benutzer, der Empfang neuer Tickets, Fälligkeitserinnerungen und Erledigungsnachrichten sowie der Zielkalender konfiguriert. Fälligkeitserinnerungen werden am Fälligkeitstag zur eingestellten Uhrzeit zugestellt; überfällige Tickets werden nicht täglich erneut gemeldet. Bei Erledigung wird der eingetragene Ersteller informiert.

Für Google Calendar müssen API-OAuth-Client-ID, Client-Secret und Refresh-Token sowie je Person die Kalender-ID angegeben werden. E-Mail-Adressen werden ausschließlich als Gäste zu den Kalendereinträgen eingeladen; es gibt keinen direkten E-Mail-Versand. Ticket-Ersteller müssen beim Anlegen angegeben werden. Bei älteren Tickets kann der Ersteller unbekannt sein und dann keine Erledigungsnachricht erhalten.

Der Reiter **Anleitung** in der Instanzkonfiguration enthält die Einrichtungsfolge und Links zu Google Cloud und OAuth 2.0 Playground. Zugangsdaten nur in den Instanzeinstellungen eintragen, nicht in Tickets, Logs oder GitHub.

## Einkaufsliste

Artikel haben die Status **Offen** und **Besorgt**. „Besorgt“ gilt sowohl für Artikel im Einkaufswagen als auch für bereits gekaufte Artikel. Die Admin-Oberfläche kann offene oder besorgte Artikel getrennt beziehungsweise gemeinsam anzeigen; die gewählte Ansicht bleibt im Browser gespeichert.

## Adapter-States und Daten

- `ticketsystem.0.create`: Ticket als Text oder JSON anlegen
- `ticketsystem.0.update_ticket`: Ticketdaten und Teilerfolge per JSON aktualisieren
- `ticketsystem.0.shopping_add`: Artikel zur Einkaufsliste hinzufügen
- `ticketsystem.0.tickets_json`: Tickets einschließlich Teilerfolgen als JSON
- `ticketsystem.0.shopping_json`: Einkaufsartikel als JSON

Die Tabellen `ts_tickets`, `ts_ticket_steps`, `ts_ticket_history` und `ts_shopping` werden bei Adapterstart angelegt beziehungsweise um die benötigten Ticketfelder erweitert. Statuswechsel und Änderungen an Teilerfolgen werden im Ticketverlauf festgehalten. Vorhandene Tickets und Einkaufsartikel bleiben bestehen.
