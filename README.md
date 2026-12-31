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

## Einkaufsliste

Artikel haben die Status **Offen** und **Besorgt**. „Besorgt“ gilt sowohl für Artikel im Einkaufswagen als auch für bereits gekaufte Artikel. Die Admin-Oberfläche kann offene oder besorgte Artikel getrennt beziehungsweise gemeinsam anzeigen; die gewählte Ansicht bleibt im Browser gespeichert.

## Adapter-States und Daten

- `ticketsystem.0.create`: Ticket als Text oder JSON anlegen
- `ticketsystem.0.update_ticket`: Ticketdaten und Teilerfolge per JSON aktualisieren
- `ticketsystem.0.shopping_add`: Artikel zur Einkaufsliste hinzufügen
- `ticketsystem.0.tickets_json`: Tickets einschließlich Teilerfolgen als JSON
- `ticketsystem.0.shopping_json`: Einkaufsartikel als JSON

Die Tabellen `ts_tickets`, `ts_ticket_steps`, `ts_ticket_history` und `ts_shopping` werden bei Adapterstart angelegt beziehungsweise um die benötigten Ticketfelder erweitert. Statuswechsel und Änderungen an Teilerfolgen werden im Ticketverlauf festgehalten. Vorhandene Tickets und Einkaufsartikel bleiben bestehen.
