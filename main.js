'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const net = require('net');
const utils = require('@iobroker/adapter-core');

class Ticketsystem extends utils.Adapter {
    constructor(options) {
        super({
            ...options,
            name: 'ticketsystem',
        });
        this.sqlInstance = 'sql.0';
        this.telegramInstance = 'telegram.0';
        this.webUrl = '';
        this.pendingDateInput = {}; // merkt sich pro User, für welches Ticket ein Freitext-Datum erwartet wird
        this.overdueTimer = null;
        this.webServer = null;
        this.calendarAccessToken = '';
        this.calendarTokenExpiresAt = 0;
        this.calendarConfigWarningLogged = false;
        this.scheduledWorkRunning = false;
        this.notificationWarnings = new Set();
        this.ticketStatuses = ['open', 'to_complete', 'in_progress', 'done'];

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async onReady() {
        this.log.info('Ticketsystem v0.5.0 (SQLite3 via ' + this.sqlInstance + ' + Telegram + Kalender + Web) gestartet.');

        await this.ensureObjects();
        await this.initDatabase();

        this.subscribeStates('create');
        this.subscribeStates('update_ticket');
        this.subscribeStates('shopping_add');
        this.subscribeForeignStates('0_userdata.0.Einkaufsliste.hinzufuegen');
        this.subscribeForeignStates(`${this.telegramInstance}.communicate.request`);

        await this.refreshAllStates();
        this.scheduleOverdueCheck();
        try {
            await this.startWebServer();
        } catch (e) {
            this.log.error('Direkter Webeditor konnte nicht gestartet werden: ' + e.message);
        }
    }

    async ensureObjects() {
        const states = [
            { id: 'create', name: 'Neues Ticket anlegen (Text oder JSON)', type: 'string', role: 'json', read: true, write: true, def: '' },
            { id: 'update_ticket', name: 'Ticket per REST-API/JSON aktualisieren', type: 'string', role: 'json', read: true, write: true, def: '' },
            { id: 'shopping_add', name: 'Neuer Einkaufslisten-Eintrag', type: 'string', role: 'text', read: true, write: true, def: '' },
            { id: 'tickets_json', name: 'Alle Tickets aus SQL (JSON)', type: 'string', role: 'json', read: true, write: false, def: '[]' },
            { id: 'areas_json', name: 'Verfügbare Ticketbereiche (JSON)', type: 'string', role: 'json', read: true, write: false, def: '["Smarthome","Webseite"]' },
            { id: 'shopping_json', name: 'Einkaufsliste aus SQL (JSON)', type: 'string', role: 'json', read: true, write: false, def: '[]' },
            { id: 'open_count', name: 'Anzahl offener Tickets', type: 'number', role: 'value', read: true, write: false, def: 0 },
            { id: 'shopping_count', name: 'Anzahl offener Einkaufs-Einträge', type: 'number', role: 'value', read: true, write: false, def: 0 },
            { id: 'last_ticket', name: 'Zuletzt erstelltes Ticket', type: 'string', role: 'text', read: true, write: false, def: '' },
            { id: 'last_shopping', name: 'Zuletzt hinzugefügter Einkauf', type: 'string', role: 'text', read: true, write: false, def: '' }
        ];

        for (const s of states) {
            await this.setObjectNotExistsAsync(s.id, {
                type: 'state',
                common: {
                    name: s.name,
                    type: s.type,
                    role: s.role,
                    read: s.read,
                    write: s.write,
                    def: s.def
                },
                native: {}
            });
        }
    }

    querySql(sql) {
        return new Promise((resolve, reject) => {
            this.sendTo(this.sqlInstance, 'query', sql, (res) => {
                if (res && res.error) {
                    reject(new Error(res.error));
                } else {
                    resolve(res && res.result ? res.result : []);
                }
            });
        });
    }

    async startWebServer() {
        const port = Number(this.config.editorPort || 8094);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
            throw new Error('Der Webeditor-Port muss zwischen 1024 und 65535 liegen.');
        }
        const editorHost = String(this.config.editorHost || '').trim();
        let editorUrl = '';
        if (editorHost) {
            let parsedHost;
            try {
                parsedHost = new URL(`http://${editorHost}`);
            } catch (e) {
                throw new Error('Der Direkteditor-Host muss eine gültige IP-Adresse oder ein Hostname ohne Port sein.');
            }
            if (!parsedHost.hostname || parsedHost.username || parsedHost.password || parsedHost.port || parsedHost.pathname !== '/' || parsedHost.search || parsedHost.hash) {
                throw new Error('Der Direkteditor-Host muss eine gültige IP-Adresse oder ein Hostname ohne Port sein.');
            }
            editorUrl = `http://${parsedHost.hostname}:${port}/`;
        }
        this.webEditorHtml = await fs.promises.readFile(path.join(__dirname, 'admin', 'edit.html'));
        const server = http.createServer((req, res) => {
            this.handleWebRequest(req, res).catch((e) => {
                this.log.error('Webeditor-Anfrage fehlgeschlagen: ' + e.message);
                if (!res.headersSent) this.sendWebJson(res, e.statusCode || 500, { error: e.message });
                else res.destroy();
            });
        });

        await new Promise((resolve, reject) => {
            const onError = (error) => {
                server.removeListener('listening', onListening);
                reject(error);
            };
            const onListening = () => {
                server.removeListener('error', onError);
                resolve();
            };
            server.once('error', onError);
            server.once('listening', onListening);
            server.listen(port, '0.0.0.0');
        });
        server.on('error', (e) => this.log.error('Webeditor-Serverfehler: ' + e.message));
        this.webServer = server;
        this.webUrl = editorUrl;
        this.log.info(`Direkter Webeditor erreichbar auf Port ${port} (im Heimnetz: http://<ioBroker-IP>:${port}/).`);
    }

    sendWebJson(res, status, value) {
        res.writeHead(status, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff'
        });
        res.end(JSON.stringify(value));
    }

    async readWebJson(req) {
        const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (contentType !== 'application/json') {
            const error = new Error('Content-Type muss application/json sein.');
            error.statusCode = 415;
            throw error;
        }

        return new Promise((resolve, reject) => {
            const chunks = [];
            let size = 0;
            let tooLarge = false;
            req.on('data', (chunk) => {
                size += Buffer.byteLength(chunk);
                if (size > 65536) {
                    tooLarge = true;
                    chunks.length = 0;
                    return;
                }
                if (!tooLarge) chunks.push(chunk);
            });
            req.on('end', () => {
                if (tooLarge) {
                    const error = new Error('Anfrage ist zu groß (maximal 64 KB).');
                    error.statusCode = 413;
                    reject(error);
                    return;
                }
                try {
                    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('JSON muss ein Objekt sein.');
                    resolve(value);
                } catch (e) {
                    const error = new Error('Ungültiger JSON-Anfrageinhalt.');
                    error.statusCode = 400;
                    reject(error);
                }
            });
            req.on('error', reject);
        });
    }

    async handleWebRequest(req, res) {
        const url = new URL(req.url, 'http://localhost');
        if (!this.isPrivateClient(req.socket.remoteAddress)) {
            this.sendWebJson(res, 403, { error: 'Der Direkteditor ist nur aus einem privaten Netzwerk erreichbar.' });
            return;
        }
        if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
            res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
                'X-Frame-Options': 'DENY',
                'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
            });
            res.end(this.webEditorHtml);
            return;
        }

        if (req.method === 'GET' && url.pathname === '/api/tickets') {
            this.sendWebJson(res, 200, { tickets: await this.getTicketsWithDetails() });
            return;
        }
        if (req.method === 'GET' && url.pathname === '/api/areas') {
            this.sendWebJson(res, 200, { areas: await this.getAvailableAreas() });
            return;
        }
        if (req.method === 'GET' && url.pathname === '/api/owners') {
            const rows = await this.querySql("SELECT DISTINCT owner FROM ts_tickets WHERE TRIM(owner) != '' ORDER BY owner COLLATE NOCASE");
            this.sendWebJson(res, 200, { owners: rows.map((row) => row.owner).filter(Boolean) });
            return;
        }

        if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') {
            const origin = req.headers.origin;
            if (origin) {
                let originUrl;
                try {
                    originUrl = new URL(origin);
                } catch (e) {
                    originUrl = null;
                }
                if (!originUrl || originUrl.protocol !== 'http:' || originUrl.host.toLowerCase() !== String(req.headers.host || '').toLowerCase()) {
                    this.sendWebJson(res, 403, { error: 'Ursprungsadresse stimmt nicht mit dem Webeditor überein.' });
                    return;
                }
            }
        }

        if (req.method === 'POST' && url.pathname === '/api/tickets') {
            const body = await this.readWebJson(req);
            const title = String(body.title || '').trim();
            if (!title) {
                const error = new Error('Der Ticket-Titel darf nicht leer sein.');
                error.statusCode = 400;
                throw error;
            }
            const ticket = await this.createTicket(JSON.stringify({
                text: title,
                area: String(body.area || ''),
                owner: String(body.owner || ''),
                created_by: String(body.created_by || ''),
                priority: String(body.priority || 'normal'),
                source: 'Webeditor'
            }));
            if (!ticket) throw new Error('Ticket konnte nicht angelegt werden.');
            this.sendWebJson(res, 201, { ok: true, ticket });
            return;
        }

        const ticketMatch = url.pathname.match(/^\/api\/tickets\/(\d+)$/);
        if (ticketMatch && req.method === 'PUT') {
            const body = await this.readWebJson(req);
            await this.updateTicketRecord({ ...body, id: Number(ticketMatch[1]) });
            await this.refreshAllStates();
            const ticket = (await this.getTicketsWithDetails()).find((item) => Number(item.id) === Number(ticketMatch[1]));
            this.sendWebJson(res, 200, { ok: true, ticket });
            return;
        }
        if (ticketMatch && req.method === 'DELETE') {
            await this.deleteTicket(Number(ticketMatch[1]));
            await this.refreshAllStates();
            this.sendWebJson(res, 200, { ok: true });
            return;
        }

        this.sendWebJson(res, 404, { error: 'Endpunkt nicht gefunden.' });
    }

    isPrivateClient(address) {
        if (!address) return false;
        const normalized = address.replace(/^::ffff:/i, '').toLowerCase();
        if (normalized === '::1' || normalized.startsWith('fc') || normalized.startsWith('fd') || /^fe[89ab]/.test(normalized)) return true;
        if (!net.isIPv4(normalized)) return false;
        const octets = normalized.split('.').map(Number);
        return octets[0] === 10 || octets[0] === 127 ||
            (octets[0] === 192 && octets[1] === 168) ||
            (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31);
    }

    getConfiguredAreas() {
        const configured = Array.isArray(this.config.areas) ? this.config.areas : ['Smarthome', 'Webseite'];
        return [...new Set(configured.map((area) => String(area).trim()).filter(Boolean))];
    }

    async getAvailableAreas() {
        const assigned = await this.querySql("SELECT DISTINCT area FROM ts_tickets WHERE TRIM(area) != '' ORDER BY area COLLATE NOCASE");
        return [...new Set([...this.getConfiguredAreas(), ...assigned.map((row) => String(row.area || '').trim()).filter(Boolean)])];
    }

    async getTicketsWithDetails() {
        const tickets = await this.querySql('SELECT * FROM ts_tickets ORDER BY id DESC');
        const steps = await this.querySql('SELECT * FROM ts_ticket_steps ORDER BY id ASC');
        const history = await this.querySql('SELECT * FROM ts_ticket_history ORDER BY id DESC');
        const stepsByTicket = new Map();
        const historyByTicket = new Map();
        for (const step of steps) {
            const items = stepsByTicket.get(Number(step.ticket_id)) || [];
            items.push(step);
            stepsByTicket.set(Number(step.ticket_id), items);
        }
        for (const event of history) {
            const items = historyByTicket.get(Number(event.ticket_id)) || [];
            items.push(event);
            historyByTicket.set(Number(event.ticket_id), items);
        }
        for (const ticket of tickets) {
            ticket.steps = stepsByTicket.get(Number(ticket.id)) || [];
            ticket.history = historyByTicket.get(Number(ticket.id)) || [];
        }
        return tickets;
    }

    esc(val) {
        return String(val ?? '').replace(/'/g, "''");
    }

    ticketStatusLabel(status) {
        return ({ open: 'Offen', to_complete: 'Zu vervollständigen', in_progress: 'In Arbeit', done: 'Erledigt' })[status] || status;
    }

    getNotificationUsers() {
        return Array.isArray(this.config.notificationUsers) ? this.config.notificationUsers
            .filter((user) => user && typeof user === 'object' && String(user.name || '').trim())
            .map((user) => ({
                name: String(user.name).trim(),
                telegramUser: String(user.telegramUser || '').trim(),
                notifyOnNewTicket: user.notifyOnNewTicket !== false,
                notifyOnDue: user.notifyOnDue !== false,
                notifyOnCompletion: user.notifyOnCompletion !== false,
                createCalendarEvent: Boolean(user.createCalendarEvent),
                calendarId: String(user.calendarId || '').trim(),
                email: String(user.email || '').trim()
            })) : [];
    }

    getNotificationUser(name) {
        const normalized = String(name || '').trim().toLocaleLowerCase('de-DE');
        return normalized ? this.getNotificationUsers().find((user) => user.name.toLocaleLowerCase('de-DE') === normalized) : null;
    }

    warnNotificationSetup(key, message) {
        if (this.notificationWarnings.has(key)) return;
        this.notificationWarnings.add(key);
        this.log.warn(message);
    }

    getLocalDateTime(timeZone, date = new Date()) {
        const parts = new Intl.DateTimeFormat('en-GB', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23'
        }).formatToParts(date);
        const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
        return {
            date: `${values.year}-${values.month}-${values.day}`,
            time: `${values.hour}:${values.minute}`
        };
    }

    sendPrivateTelegram(user, text) {
        if (!user.telegramUser) return Promise.resolve(false);
        return new Promise((resolve, reject) => {
            this.sendTo(this.telegramInstance, 'send', { text, user: user.telegramUser }, (result) => {
                if (result && result.error) {
                    reject(new Error(String(result.error)));
                    return;
                }
                resolve(typeof result === 'number' ? result > 0 : true);
            });
        });
    }

    async getGoogleAccessToken() {
        if (this.calendarAccessToken && Date.now() < this.calendarTokenExpiresAt - 60000) return this.calendarAccessToken;
        const { calendarClientId, calendarClientSecret, calendarRefreshToken } = this.config;
        if (!calendarClientId || !calendarClientSecret || !calendarRefreshToken) {
            throw new Error('Google Calendar ist aktiviert, aber OAuth-Client-ID, Client-Secret oder Refresh-Token fehlt.');
        }
        const response = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id: calendarClientId,
                client_secret: calendarClientSecret,
                refresh_token: calendarRefreshToken,
                grant_type: 'refresh_token'
            })
        });
        const result = await response.json();
        if (!response.ok || !result.access_token) {
            throw new Error(`Google OAuth konnte kein Zugriffstoken ausstellen (HTTP ${response.status}${result.error ? `, ${result.error}` : ''}).`);
        }
        this.calendarAccessToken = result.access_token;
        this.calendarTokenExpiresAt = Date.now() + Number(result.expires_in || 3600) * 1000;
        return this.calendarAccessToken;
    }

    async googleCalendarRequest(url, method, body) {
        const accessToken = await this.getGoogleAccessToken();
        const response = await fetch(url, {
            method,
            headers: {
                Authorization: `Bearer ${accessToken}`,
                ...(body ? { 'Content-Type': 'application/json' } : {})
            },
            ...(body ? { body: JSON.stringify(body) } : {})
        });
        if (response.status === 404) return null;
        if (!response.ok) throw new Error(`Google Calendar API-Anfrage fehlgeschlagen (HTTP ${response.status}).`);
        return response.status === 204 ? {} : response.json();
    }

    async syncCalendarEvents() {
        if (!this.config.calendarEnabled) return;
        const credentialsReady = this.config.calendarClientId && this.config.calendarClientSecret && this.config.calendarRefreshToken;
        if (!credentialsReady) {
            if (!this.calendarConfigWarningLogged) {
                this.log.warn('Google Calendar ist aktiviert, aber OAuth-Zugangsdaten fehlen. Kalender-Synchronisierung pausiert.');
                this.calendarConfigWarningLogged = true;
            }
            return;
        }
        this.calendarConfigWarningLogged = false;
        const tickets = await this.querySql('SELECT id, ticket_code, title, status, owner, due_date, area, description, calendar_id, calendar_event_id, calendar_event_hash FROM ts_tickets ORDER BY id');
        const timeZone = String(this.config.calendarTimezone || 'Europe/Berlin').trim();
        const eventTime = String(this.config.calendarEventTime || '09:00');
        if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(eventTime)) throw new Error('Kalender-Uhrzeit muss im Format HH:MM angegeben werden.');
        new Intl.DateTimeFormat('en', { timeZone });

        for (const ticket of tickets) {
            const user = this.getNotificationUser(ticket.owner);
            if (user && user.createCalendarEvent && !user.calendarId) {
                this.warnNotificationSetup(`calendar:${user.name}`, `Für ${user.name} ist ein Kalendereintrag aktiviert, aber keine Google-Kalender-ID eingetragen.`);
            }
            const shouldHaveEvent = user && user.createCalendarEvent && user.calendarId && ticket.due_date;
            const eventId = `e${Number(ticket.id).toString(16)}`;
            const oldCalendarId = String(ticket.calendar_id || '');
            const oldEventId = String(ticket.calendar_event_id || '');
            const desiredCalendarId = shouldHaveEvent ? user.calendarId : '';
            if (oldCalendarId && oldEventId && oldCalendarId !== desiredCalendarId) {
                await this.googleCalendarRequest(
                    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(oldCalendarId)}/events/${oldEventId}`,
                    'DELETE'
                );
                await this.querySql(`UPDATE ts_tickets SET calendar_id='', calendar_event_id='', calendar_event_hash='' WHERE id=${Number(ticket.id)}`);
                ticket.calendar_id = '';
                ticket.calendar_event_id = '';
                ticket.calendar_event_hash = '';
            }
            if (!shouldHaveEvent) {
                if (ticket.calendar_id && ticket.calendar_event_id) {
                    await this.googleCalendarRequest(
                        `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(ticket.calendar_id)}/events/${ticket.calendar_event_id}`,
                        'DELETE'
                    );
                    await this.querySql(`UPDATE ts_tickets SET calendar_id='', calendar_event_id='', calendar_event_hash='' WHERE id=${Number(ticket.id)}`);
                }
                continue;
            }

            if (!/^\d{4}-\d{2}-\d{2}$/.test(ticket.due_date) || Number.isNaN(Date.parse(`${ticket.due_date}T12:00:00Z`))) {
                throw new Error(`Ticket ${ticket.ticket_code || ticket.id} hat ein ungültiges Fälligkeitsdatum.`);
            }
            if (user.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(user.email)) {
                throw new Error(`Die E-Mail-Adresse der Person „${user.name}“ ist ungültig.`);
            }
            const startDateTime = `${ticket.due_date}T${eventTime}:00`;
            const [hour, minute] = eventTime.split(':').map(Number);
            const endTotalMinutes = hour * 60 + minute + 30;
            const endDay = new Date(`${ticket.due_date}T12:00:00Z`);
            if (endTotalMinutes >= 1440) endDay.setUTCDate(endDay.getUTCDate() + 1);
            const endDate = endDay.toISOString().slice(0, 10);
            const endTime = `${String(Math.floor(endTotalMinutes / 60) % 24).padStart(2, '0')}:${String(endTotalMinutes % 60).padStart(2, '0')}:00`;
            const event = {
                id: eventId,
                summary: `${ticket.ticket_code || `T-${ticket.id}`} – ${ticket.title}`,
                description: [
                    `Status: ${this.ticketStatusLabel(ticket.status)}`,
                    `Bereich: ${ticket.area || 'Nicht zugeordnet'}`,
                    `Zuständig: ${ticket.owner || 'Nicht zugeordnet'}`,
                    ticket.description || ''
                ].filter(Boolean).join('\n'),
                start: { dateTime: startDateTime, timeZone },
                end: { dateTime: `${endDate}T${endTime}`, timeZone },
                attendees: user.email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(user.email) ? [{ email: user.email }] : []
            };
            const eventHash = JSON.stringify(event);
            if (ticket.calendar_id === user.calendarId && ticket.calendar_event_id === eventId && ticket.calendar_event_hash === eventHash) continue;

            const baseUrl = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(user.calendarId)}/events`;
            const existing = await this.googleCalendarRequest(`${baseUrl}/${eventId}`, 'GET');
            if (existing) {
                delete event.id;
                await this.googleCalendarRequest(`${baseUrl}/${eventId}?sendUpdates=all`, 'PATCH', event);
            } else {
                await this.googleCalendarRequest(`${baseUrl}?sendUpdates=all`, 'POST', event);
            }
            await this.querySql(
                `UPDATE ts_tickets SET calendar_id='${this.esc(user.calendarId)}', calendar_event_id='${eventId}', calendar_event_hash='${this.esc(eventHash)}' WHERE id=${Number(ticket.id)}`
            );
        }
    }

    async processDueNotifications() {
        const timeZone = String(this.config.calendarTimezone || 'Europe/Berlin').trim();
        const now = this.getLocalDateTime(timeZone);
        const reminderTime = String(this.config.dueReminderTime || '09:00');
        if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(reminderTime)) throw new Error('Erinnerungszeit muss im Format HH:MM angegeben werden.');
        if (now.time < reminderTime) return;
        const tickets = await this.querySql(
            `SELECT id, ticket_code, title, owner, due_date, last_due_notification FROM ts_tickets WHERE status != 'done' AND due_date != '' AND due_date <= '${now.date}'`
        );
        for (const ticket of tickets) {
            const reminderKey = JSON.stringify([ticket.due_date, ticket.owner || '']);
            if (ticket.last_due_notification === reminderKey) continue;
            const user = this.getNotificationUser(ticket.owner);
            if (!user) {
                if (ticket.owner) this.warnNotificationSetup(`owner:${ticket.owner}`, `Für den Owner „${ticket.owner}“ fehlt eine Personenzuordnung in den Instanzeinstellungen.`);
                continue;
            }
            if (!user.notifyOnDue) continue;
            if (!user.telegramUser) {
                this.warnNotificationSetup(`telegram:${user.name}`, `Für ${user.name} ist keine Telegram-Zielperson eingetragen; Fälligkeitserinnerungen werden nicht zugestellt.`);
                continue;
            }
            const label = ticket.ticket_code || `T-${ticket.id}`;
            const reminder = ticket.due_date < now.date ? `⚠️ Aufgabe überfällig: ${label} – ${ticket.title}\nFällig: ${ticket.due_date}` : `⏰ Aufgabe fällig: ${label} – ${ticket.title}\nFällig: ${ticket.due_date}`;
            if (await this.sendPrivateTelegram(user, reminder)) {
                await this.querySql(`UPDATE ts_tickets SET last_due_notification='${this.esc(reminderKey)}' WHERE id=${Number(ticket.id)}`);
            }
        }
    }

    async processCompletionNotifications() {
        const tickets = await this.querySql(
            "SELECT id, ticket_code, title, created_by FROM ts_tickets WHERE status='done' AND created_by != '' AND completion_notification_sent_at = ''"
        );
        for (const ticket of tickets) {
            const user = this.getNotificationUser(ticket.created_by);
            if (!user) {
                this.warnNotificationSetup(`creator:${ticket.created_by}`, `Für Ersteller „${ticket.created_by}“ fehlt eine Personenzuordnung; Erledigungsnachricht nicht zugestellt.`);
                continue;
            }
            if (!user.notifyOnCompletion) continue;
            if (!user.telegramUser) {
                this.warnNotificationSetup(`telegram:${user.name}`, `Für ${user.name} ist keine Telegram-Zielperson eingetragen; Erledigungsnachrichten werden nicht zugestellt.`);
                continue;
            }
            const label = ticket.ticket_code || `T-${ticket.id}`;
            if (await this.sendPrivateTelegram(user, `✅ Aufgabe erledigt: ${label} – ${ticket.title}`)) {
                await this.querySql(`UPDATE ts_tickets SET completion_notification_sent_at='${new Date().toISOString()}' WHERE id=${Number(ticket.id)}`);
            }
        }
    }

    async runScheduledWork() {
        if (this.scheduledWorkRunning) return;
        this.scheduledWorkRunning = true;
        try {
            try {
                await this.processDueNotifications();
                await this.processCompletionNotifications();
            } catch (e) {
                this.log.error('Benachrichtigungs-Check fehlgeschlagen: ' + e.message);
            }
            try {
                await this.syncCalendarEvents();
            } catch (e) {
                this.log.error('Google-Kalender-Synchronisierung fehlgeschlagen: ' + e.message);
            }
        } finally {
            this.scheduledWorkRunning = false;
        }
    }

    async updateTicketRecord(data) {
        const id = Number(data.id);
        if (!Number.isInteger(id) || id <= 0) throw new Error('Ungültige Ticket-ID.');

        const rows = await this.querySql(`SELECT id, status, due_date FROM ts_tickets WHERE id=${id}`);
        if (!rows.length) throw new Error(`Ticket ${id} wurde nicht gefunden.`);

        const now = new Date().toISOString();
        const sets = [`updated_at='${now}'`];
        let requestedStatus = data.status;
        if (data.status !== undefined) {
            if (!this.ticketStatuses.includes(data.status)) throw new Error('Ungültiger Ticketstatus.');
        }
        if (data.title !== undefined && !String(data.title).trim()) throw new Error('Der Ticket-Titel darf nicht leer sein.');
        if (data.priority !== undefined && !['low', 'normal', 'high'].includes(data.priority)) {
            throw new Error('Ungültige Priorität.');
        }
        for (const field of ['title', 'owner', 'due_date', 'priority', 'area', 'description']) {
            if (data[field] !== undefined) sets.push(`${field}='${this.esc(data[field])}'`);
        }
        if (data.due_date !== undefined && String(data.due_date) !== String(rows[0].due_date || '')) {
            sets.push("last_due_notification=''");
        }
        if (requestedStatus !== undefined && requestedStatus !== 'done') {
            sets.push("completion_notification_sent_at=''");
        }

        const addedSteps = [];
        const removedSteps = [];
        const stepEvents = [];
        if (Array.isArray(data.steps)) {
            const existing = await this.querySql(`SELECT id, title, done FROM ts_ticket_steps WHERE ticket_id=${id}`);
            const existingSteps = new Map(existing.map((step) => [Number(step.id), step]));
            for (const step of data.steps) {
                const stepId = Number(step.id);
                if (Number.isInteger(stepId) && existingSteps.has(stepId) && step.deleted) {
                    removedSteps.push(existingSteps.get(stepId).title);
                    await this.querySql(`DELETE FROM ts_ticket_steps WHERE id=${stepId} AND ticket_id=${id}`);
                    continue;
                }
                const title = String(step.title || '').trim();
                if (!title) continue;
                if (Number.isInteger(stepId) && existingSteps.has(stepId)) {
                    const existingStep = existingSteps.get(stepId);
                    const oldDone = Number(existingStep.done) === 1;
                    const newDone = Boolean(step.done);
                    await this.querySql(
                        `UPDATE ts_ticket_steps SET title='${this.esc(title)}', done=${newDone ? 1 : 0}, completed_at=${newDone ? (oldDone ? 'completed_at' : `'${now}'`) : 'NULL'} WHERE id=${stepId} AND ticket_id=${id}`
                    );
                    if (existingStep.title !== title) stepEvents.push({ event: 'Punkt geändert', details: `${existingStep.title} → ${title}` });
                    if (oldDone !== newDone) stepEvents.push({ event: newDone ? 'Punkt erledigt' : 'Punkt wieder geöffnet', details: title });
                } else {
                    await this.querySql(
                        `INSERT INTO ts_ticket_steps (ticket_id, title, done, created_at) VALUES (${id}, '${this.esc(title)}', 0, '${now}')`
                    );
                    addedSteps.push(title);
                }
            }
        }

        if (addedSteps.length && rows[0].status === 'done') requestedStatus = 'to_complete';
        if (requestedStatus !== undefined) sets.push(`status='${this.esc(requestedStatus)}'`);
        await this.querySql(`UPDATE ts_tickets SET ${sets.join(', ')} WHERE id=${id}`);

        if (requestedStatus !== undefined && requestedStatus !== rows[0].status) {
            await this.recordTicketHistory(id, 'Status geändert', `${this.ticketStatusLabel(rows[0].status)} → ${this.ticketStatusLabel(requestedStatus)}`);
        }
        for (const title of addedSteps) await this.recordTicketHistory(id, 'Punkt hinzugefügt', title);
        for (const title of removedSteps) await this.recordTicketHistory(id, 'Punkt entfernt', title);
        for (const event of stepEvents) await this.recordTicketHistory(id, event.event, event.details);
    }

    async recordTicketHistory(ticketId, event, details) {
        await this.querySql(
            `INSERT INTO ts_ticket_history (ticket_id, event, details, created_at) VALUES (${Number(ticketId)}, '${this.esc(event)}', '${this.esc(details)}', '${new Date().toISOString()}')`
        );
    }

    async deleteTicket(id) {
        const ticketId = Number(id);
        if (!Number.isInteger(ticketId) || ticketId <= 0) throw new Error('Ungültige Ticket-ID.');
        const ticket = await this.querySql(`SELECT id, calendar_id, calendar_event_id FROM ts_tickets WHERE id=${ticketId}`);
        if (!ticket.length) throw new Error(`Ticket ${ticketId} wurde nicht gefunden.`);
        if (ticket[0].calendar_id && ticket[0].calendar_event_id) {
            await this.googleCalendarRequest(
                `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(ticket[0].calendar_id)}/events/${ticket[0].calendar_event_id}`,
                'DELETE'
            );
        }
        await this.querySql(`DELETE FROM ts_ticket_steps WHERE ticket_id=${ticketId}`);
        await this.querySql(`DELETE FROM ts_ticket_history WHERE ticket_id=${ticketId}`);
        await this.querySql(`DELETE FROM ts_tickets WHERE id=${ticketId}`);
    }

    async initDatabase() {
        try {
            await this.querySql(`
                CREATE TABLE IF NOT EXISTS ts_tickets (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ticket_code TEXT,
                    title TEXT NOT NULL,
                    status TEXT DEFAULT 'open',
                    priority TEXT DEFAULT 'normal',
                    source TEXT DEFAULT 'Rüdiger',
                    created_by TEXT DEFAULT '',
                    owner TEXT DEFAULT '',
                    due_date TEXT DEFAULT '',
                    area TEXT DEFAULT '',
                    description TEXT DEFAULT '',
                    last_due_notification TEXT DEFAULT '',
                    completion_notification_sent_at TEXT DEFAULT '',
                    calendar_id TEXT DEFAULT '',
                    calendar_event_id TEXT DEFAULT '',
                    calendar_event_hash TEXT DEFAULT '',
                    created_at TEXT,
                    updated_at TEXT
                )
            `);
            const columns = await this.querySql('PRAGMA table_info(ts_tickets)');
            const columnNames = columns.map((column) => column.name);
            if (!columnNames.includes('created_by')) await this.querySql("ALTER TABLE ts_tickets ADD COLUMN created_by TEXT DEFAULT ''");
            if (!columnNames.includes('owner')) await this.querySql("ALTER TABLE ts_tickets ADD COLUMN owner TEXT DEFAULT ''");
            if (!columnNames.includes('due_date')) await this.querySql("ALTER TABLE ts_tickets ADD COLUMN due_date TEXT DEFAULT ''");
            if (!columnNames.includes('area')) await this.querySql("ALTER TABLE ts_tickets ADD COLUMN area TEXT DEFAULT ''");
            if (!columnNames.includes('description')) await this.querySql("ALTER TABLE ts_tickets ADD COLUMN description TEXT DEFAULT ''");
            if (!columnNames.includes('last_due_notification')) await this.querySql("ALTER TABLE ts_tickets ADD COLUMN last_due_notification TEXT DEFAULT ''");
            if (!columnNames.includes('completion_notification_sent_at')) await this.querySql("ALTER TABLE ts_tickets ADD COLUMN completion_notification_sent_at TEXT DEFAULT ''");
            if (!columnNames.includes('calendar_id')) await this.querySql("ALTER TABLE ts_tickets ADD COLUMN calendar_id TEXT DEFAULT ''");
            if (!columnNames.includes('calendar_event_id')) await this.querySql("ALTER TABLE ts_tickets ADD COLUMN calendar_event_id TEXT DEFAULT ''");
            if (!columnNames.includes('calendar_event_hash')) await this.querySql("ALTER TABLE ts_tickets ADD COLUMN calendar_event_hash TEXT DEFAULT ''");
            for (const user of this.getNotificationUsers()) {
                await this.querySql(
                    `UPDATE ts_tickets SET created_by='${this.esc(user.name)}' WHERE created_by='' AND status != 'done' AND LOWER(source)=LOWER('${this.esc(user.name)}')`
                );
            }

            await this.querySql(`
                CREATE TABLE IF NOT EXISTS ts_shopping (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    item TEXT NOT NULL,
                    done INTEGER DEFAULT 0,
                    source TEXT DEFAULT 'voice',
                    created_at TEXT
                )
            `);
            await this.querySql(`
                CREATE TABLE IF NOT EXISTS ts_ticket_steps (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ticket_id INTEGER NOT NULL,
                    title TEXT NOT NULL,
                    done INTEGER DEFAULT 0,
                    created_at TEXT,
                    completed_at TEXT
                )
            `);
            await this.querySql(`
                CREATE TABLE IF NOT EXISTS ts_ticket_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ticket_id INTEGER NOT NULL,
                    event TEXT NOT NULL,
                    details TEXT DEFAULT '',
                    created_at TEXT
                )
            `);
            this.log.info('SQLite3-Tabellen für Tickets, Teilerfolge, Verlauf und Einkaufsliste sind bereit.');
        } catch (e) {
            this.log.error('SQL-Initialisierung fehlgeschlagen: ' + e.message);
        }
    }

    async writeCentralLog(msg, type = 'sys') {
        try {
            const idLog = '0_userdata.0.Status.Nachrichten_Log';
            const st = await this.getForeignStateAsync(idLog);
            if (!st) return;
            const now = new Date();
            const d = String(now.getDate()).padStart(2, '0') + '.' + String(now.getMonth() + 1).padStart(2, '0') + '.';
            const t = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
            const color = type === 'error' ? '#ff4444' : type === 'success' ? '#2ecc71' : '#3498db';
            const icon = type === 'error' ? '❌' : type === 'success' ? '✅' : '🎫';
            const line = `<span style="color: ${color}">[${d} ${t}] ${icon} <b>Ticketsystem</b>: ${msg}</span>`;
            const lines = String(st.val || '').split('<br>').filter(Boolean);
            lines.unshift(line);
            await this.setForeignStateAsync(idLog, lines.slice(0, 500).join('<br>'), true);
        } catch (e) {
            // Zentrales Log optional
        }
    }

    async onStateChange(id, state) {
        if (!state) return;

        // WICHTIG: Telegram-Rückkanal MUSS VOR state.ack abgefangen werden, da telegram.0 ack: true setzt!
        if (id === `${this.telegramInstance}.communicate.request` && state.val) {
            await this.handleTelegramRequest(String(state.val).trim());
            return;
        }

        if (state.ack) return;

        // Neues Ticket anlegen
        if (id.endsWith('.create') && state.val) {
            await this.createTicket(state.val);
            await this.setStateAsync('create', '', true);
            return;
        }

        // Ticket per REST-API / JSON aktualisieren
        if (id.endsWith('.update_ticket') && state.val) {
            try {
                const u = JSON.parse(state.val);
                if (u && u.id) {
                    await this.updateTicketRecord(u);
                    await this.refreshAllStates();
                    await this.writeCentralLog(`Ticket #${u.id} per API aktualisiert (Owner: ${u.owner || '-'}, Fällig: ${u.due_date || '-'})`, 'sys');
                }
            } catch (e) {
                this.log.error('update_ticket Fehler: ' + e.message);
            }
            await this.setStateAsync('update_ticket', '', true);
            return;
        }

        // Einkaufsliste
        if ((id.endsWith('.shopping_add') || id === '0_userdata.0.Einkaufsliste.hinzufuegen') && state.val) {
            await this.addShoppingItem(state.val, id.includes('Einkaufsliste') ? 'voice' : 'admin');
            await this.setForeignStateAsync(id, '', true);
        }
    }

    async createTicket(rawVal) {
        let title = '';
        let source = 'Rüdiger';
        let createdBy = '';
        let owner = '';
        let dueDate = '';
        let area = '';
        let priority = this.config.defaultPriority || 'normal';

        try {
            const parsed = JSON.parse(rawVal);
            title = String(parsed.text || parsed.title || '').trim();
            const rawSource = String(parsed.user || parsed.source || 'Rüdiger').trim();
            source = rawSource.toLowerCase() === 'smartwatch' ? 'Rüdiger' : rawSource;
            const rawCreator = String(parsed.created_by || parsed.user || '').trim();
            createdBy = rawCreator.toLowerCase() === 'smartwatch' ? 'Rüdiger' : rawCreator;
            if (!createdBy && parsed.source && !['admin', 'webeditor'].includes(String(parsed.source).toLowerCase())) {
                createdBy = String(parsed.source).trim();
            }
            owner = String(parsed.owner || '').trim();
            dueDate = String(parsed.due_date || '').trim();
            area = String(parsed.area || '').trim();
            priority = parsed.priority || priority;
        } catch (e) {
            title = String(rawVal).trim();
        }

        if (!title) return null;
        if (!['low', 'normal', 'high'].includes(priority)) priority = this.config.defaultPriority || 'normal';

        const now = new Date().toISOString();
        try {
            const rows = await this.querySql('SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM ts_tickets');
            const nextId = rows && rows[0] ? Number(rows[0].next_id) : 1;
            const code = 'T-' + String(nextId).padStart(4, '0');

            await this.querySql(`
                INSERT INTO ts_tickets (ticket_code, title, status, priority, source, created_by, owner, due_date, area, created_at, updated_at)
                VALUES ('${this.esc(code)}', '${this.esc(title)}', 'open', '${this.esc(priority)}', '${this.esc(source)}', '${this.esc(createdBy)}', '${this.esc(owner)}', '${this.esc(dueDate)}', '${this.esc(area)}', '${now}', '${now}')
            `);

            await this.setStateAsync('last_ticket', `${code}: ${title}`, true);
            const inserted = await this.querySql(`SELECT * FROM ts_tickets WHERE ticket_code='${this.esc(code)}' ORDER BY id DESC LIMIT 1`);
            if (inserted && inserted[0]) {
                await this.recordTicketHistory(inserted[0].id, 'Ticket erstellt', title);
            }
            await this.refreshAllStates();
            await this.writeCentralLog(`Neues Ticket ${code} erstellt: "${title}" (${source})`, 'success');
            this.log.info(`SQL-Ticket erstellt: ${code} – "${title}" (${source})`);
            if (inserted && inserted[0]) {
                const configuredUsers = this.getNotificationUsers();
                if (!configuredUsers.length) {
                    this.sendTicketCard(inserted[0], '🆕 Neues Ticket');
                } else {
                    for (const user of configuredUsers.filter((item) => item.notifyOnNewTicket && item.telegramUser)) {
                        this.sendTicketCard(inserted[0], '🆕 Neues Ticket', user.telegramUser);
                    }
                }
            }
            return inserted && inserted[0] ? inserted[0] : null;
        } catch (e) {
            this.log.error('Fehler beim Anlegen des Tickets: ' + e.message);
            await this.writeCentralLog(`Fehler beim Anlegen von "${title}": ${e.message}`, 'error');
            return null;
        }
    }

    sendTicketCard(t, prefix = '🎫', telegramUser = '') {
        const owner = t.owner || 'nicht zugeordnet';
        const due = t.due_date || 'kein Datum';
        const statusMap = { open: 'Offen', to_complete: 'Zu vervollständigen', in_progress: 'In Arbeit', done: 'Erledigt' };
        const statusTxt = statusMap[t.status] || t.status;
        const htmlEscape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        })[char]);

        const text =
            `${prefix} <b>${htmlEscape(t.ticket_code || 'T-' + t.id)}</b> – ${htmlEscape(t.title)}\n` +
            `📂 Bereich: <b>${htmlEscape(t.area || 'Nicht zugeordnet')}</b>\n` +
            `👤 Owner: <b>${htmlEscape(owner)}</b>\n` +
            `📅 Fällig: <b>${htmlEscape(due)}</b>\n` +
            `📌 Status: <b>${htmlEscape(statusTxt)}</b> | Quelle: ${htmlEscape(t.source || '-')}` +
            (this.webUrl ? `\n🌐 <a href="${htmlEscape(this.webUrl)}">Im Browser öffnen &amp; bearbeiten</a>` : '');

        this.sendTo(this.telegramInstance, 'send', {
            text,
            parse_mode: 'HTML',
            ...(telegramUser ? { user: telegramUser } : {}),
            reply_markup: {
                inline_keyboard: [
                    [
                        { text: '👤 Rüdiger', callback_data: `tko|${t.id}|Rüdiger` },
                        { text: '👤 Bettina', callback_data: `tko|${t.id}|Bettina` },
                        { text: '👤 Luke',    callback_data: `tko|${t.id}|Luke` }
                    ],
                    [
                        { text: 'Heute',    callback_data: `tkd|${t.id}|0` },
                        { text: 'Morgen',   callback_data: `tkd|${t.id}|1` },
                        { text: '+3 Tage',  callback_data: `tkd|${t.id}|3` },
                        { text: '+7 Tage',  callback_data: `tkd|${t.id}|7` },
                        { text: '✍️ Datum', callback_data: `tkdf|${t.id}` }
                    ],
                    [
                        { text: '🟡 In Arbeit', callback_data: `tks|${t.id}|in_progress` },
                        { text: '📝 Vervollständigen', callback_data: `tks|${t.id}|to_complete` },
                        { text: '✅ Erledigt',  callback_data: `tks|${t.id}|done` },
                        { text: '🔴 Offen',     callback_data: `tks|${t.id}|open` }
                    ]
                ]
            }
        });
    }

    async handleTelegramRequest(raw) {
        let user = 'default';
        let cmd = raw;
        const closeBracket = raw.indexOf(']');
        if (raw.startsWith('[') && closeBracket > 0) {
            user = raw.slice(1, closeBracket).trim();
            cmd = raw.slice(closeBracket + 1).trim();
        }

        // Alle offenen Tickets abrufen
        if (/^\/tickets\b/i.test(cmd)) {
            const rows = await this.querySql("SELECT * FROM ts_tickets WHERE status != 'done' ORDER BY id DESC");
            if (!rows.length) {
                this.sendTo(this.telegramInstance, 'send', { text: '✅ Keine offenen Tickets vorhanden.' });
                return;
            }
            rows.forEach((t, idx) => {
                setTimeout(() => this.sendTicketCard(t, '📋'), idx * 800);
            });
            return;
        }

        // Freitext-Datum abfangen
        if (this.pendingDateInput[user]) {
            const matchDate = cmd.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/) || cmd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
            if (matchDate) {
                const ticketId = this.pendingDateInput[user];
                delete this.pendingDateInput[user];
                const isoDate = cmd.includes('.')
                    ? `${matchDate[3]}-${matchDate[2].padStart(2, '0')}-${matchDate[1].padStart(2, '0')}`
                    : cmd;
                const now = new Date().toISOString();
                await this.querySql(`UPDATE ts_tickets SET due_date='${isoDate}', updated_at='${now}' WHERE id=${Number(ticketId)}`);
                await this.refreshAllStates();
                const rows = await this.querySql(`SELECT * FROM ts_tickets WHERE id=${Number(ticketId)}`);
                if (rows[0]) this.sendTicketCard(rows[0], '📅 Datum gesetzt:');
                return;
            }
        }

        // Owner setzen
        const mOwner = cmd.match(/^tko\|(\d+)\|(.+)$/);
        if (mOwner) {
            const ticketId = Number(mOwner[1]);
            const owner = mOwner[2].trim();
            await this.querySql(`UPDATE ts_tickets SET owner='${this.esc(owner)}', updated_at='${new Date().toISOString()}' WHERE id=${ticketId}`);
            await this.refreshAllStates();
            const rows = await this.querySql(`SELECT * FROM ts_tickets WHERE id=${ticketId}`);
            if (rows[0]) this.sendTicketCard(rows[0], '👤 Owner aktualisiert:');
            return;
        }

        // Schnell-Datum setzen
        const mDays = cmd.match(/^tkd\|(\d+)\|(\d+)$/);
        if (mDays) {
            const ticketId = Number(mDays[1]);
            const addDays = Number(mDays[2]);
            const d = new Date();
            d.setDate(d.getDate() + addDays);
            const isoDate = d.toISOString().slice(0, 10);
            await this.querySql(`UPDATE ts_tickets SET due_date='${isoDate}', updated_at='${new Date().toISOString()}' WHERE id=${ticketId}`);
            await this.refreshAllStates();
            const rows = await this.querySql(`SELECT * FROM ts_tickets WHERE id=${ticketId}`);
            if (rows[0]) this.sendTicketCard(rows[0], '📅 Datum aktualisiert:');
            return;
        }

        // Freitext-Datum anfordern
        const mAskDate = cmd.match(/^tkdf\|(\d+)$/);
        if (mAskDate) {
            const ticketId = Number(mAskDate[1]);
            this.pendingDateInput[user] = ticketId;
            this.sendTo(this.telegramInstance, 'send', {
                text: `✍️ Bitte sende jetzt das Fälligkeitsdatum für Ticket <b>#${ticketId}</b> im Format <code>TT.MM.JJJJ</code> (z. B. <code>15.01.2027</code>):`,
                parse_mode: 'HTML'
            });
            return;
        }

        // Status setzen
        const mStatus = cmd.match(/^tks\|(\d+)\|(open|to_complete|in_progress|done)$/);
        if (mStatus) {
            const ticketId = Number(mStatus[1]);
            const status = mStatus[2];
            const previous = await this.querySql(`SELECT status FROM ts_tickets WHERE id=${ticketId}`);
            const resetCompletion = previous[0] && previous[0].status !== status && status !== 'done' ? ", completion_notification_sent_at=''" : '';
            await this.querySql(`UPDATE ts_tickets SET status='${status}'${resetCompletion}, updated_at='${new Date().toISOString()}' WHERE id=${ticketId}`);
            if (previous[0] && previous[0].status !== status) {
                await this.recordTicketHistory(ticketId, 'Status geändert', `${this.ticketStatusLabel(previous[0].status)} → ${this.ticketStatusLabel(status)}`);
            }
            await this.refreshAllStates();
            const rows = await this.querySql(`SELECT * FROM ts_tickets WHERE id=${ticketId}`);
            if (rows[0]) this.sendTicketCard(rows[0], '📌 Status aktualisiert:');
            return;
        }
    }

    scheduleOverdueCheck() {
        this.overdueTimer = setInterval(() => this.runScheduledWork(), 60 * 1000);
        this.runScheduledWork();
    }

    async addShoppingItem(rawVal, defaultSource = 'voice') {
        let item = String(rawVal || '').trim();
        let source = defaultSource;
        try {
            const parsed = JSON.parse(rawVal);
            if (parsed && parsed.text) {
                item = String(parsed.text).trim();
                source = parsed.source || defaultSource;
            }
        } catch (e) {}

        if (!item) return;

        const now = new Date().toISOString();
        try {
            await this.querySql(`
                INSERT INTO ts_shopping (item, done, source, created_at)
                VALUES ('${this.esc(item)}', 0, '${this.esc(source)}', '${now}')
            `);
            await this.setStateAsync('last_shopping', item, true);
            await this.refreshAllStates();
            await this.writeCentralLog(`Einkaufsliste + "${item}"`, 'success');
            this.log.info(`SQL-Einkauf hinzugefügt: "${item}"`);
        } catch (e) {
            this.log.error('Fehler bei Einkaufsliste: ' + e.message);
            await this.writeCentralLog(`Einkaufslisten-Fehler: ${e.message}`, 'error');
        }
    }

    async refreshAllStates() {
        try {
            const tickets = await this.getTicketsWithDetails();
            const shopping = await this.querySql('SELECT * FROM ts_shopping ORDER BY done ASC, id DESC');

            await this.setStateAsync('tickets_json', JSON.stringify(tickets), true);
            const areas = Array.isArray(this.config.areas) ? this.config.areas.filter((area) => typeof area === 'string') : ['Smarthome', 'Webseite'];
            await this.setStateAsync('areas_json', JSON.stringify(areas), true);
            await this.setStateAsync('shopping_json', JSON.stringify(shopping), true);
            await this.setStateAsync('open_count', tickets.filter((t) => t.status !== 'done').length, true);
            await this.setStateAsync('shopping_count', shopping.filter((s) => Number(s.done) === 0).length, true);
        } catch (e) {
            this.log.error('SQL-Aktualisierung fehlgeschlagen: ' + e.message);
        }
    }

    async onMessage(obj) {
        if (!obj || !obj.command) return;
        const msg = obj.message || {};

        try {
            if (obj.command === 'updateTicketStatus') {
                if (!this.ticketStatuses.includes(msg.status)) throw new Error('Ungültiger Ticketstatus.');
                const id = Number(msg.id);
                if (!Number.isInteger(id) || id <= 0) throw new Error('Ungültige Ticket-ID.');
                const previous = await this.querySql(`SELECT status FROM ts_tickets WHERE id=${id}`);
                if (!previous.length) throw new Error(`Ticket ${id} wurde nicht gefunden.`);
                const now = new Date().toISOString();
                const resetCompletion = previous[0].status !== msg.status && msg.status !== 'done' ? ", completion_notification_sent_at=''" : '';
                await this.querySql(`UPDATE ts_tickets SET status='${this.esc(msg.status)}'${resetCompletion}, updated_at='${now}' WHERE id=${id}`);
                if (previous[0].status !== msg.status) {
                    await this.recordTicketHistory(id, 'Status geändert', `${this.ticketStatusLabel(previous[0].status)} → ${this.ticketStatusLabel(msg.status)}`);
                }
                await this.refreshAllStates();
                if (obj.callback) this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
            } else if (obj.command === 'updateTicket') {
                await this.updateTicketRecord(msg);
                await this.refreshAllStates();
                if (obj.callback) this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
            } else if (obj.command === 'addTicketStep') {
                const id = Number(msg.id);
                const title = String(msg.title || '').trim();
                if (!Number.isInteger(id) || id <= 0 || !title) throw new Error('Ticket und Teilerfolg müssen angegeben werden.');
                const ticket = await this.querySql(`SELECT status FROM ts_tickets WHERE id=${id}`);
                if (!ticket.length) throw new Error(`Ticket ${id} wurde nicht gefunden.`);
                await this.querySql(
                    `INSERT INTO ts_ticket_steps (ticket_id, title, done, created_at) VALUES (${id}, '${this.esc(title)}', 0, '${new Date().toISOString()}')`
                );
                if (ticket[0].status === 'done') {
                    await this.querySql(`UPDATE ts_tickets SET status='to_complete', completion_notification_sent_at='', updated_at='${new Date().toISOString()}' WHERE id=${id}`);
                    await this.recordTicketHistory(id, 'Status geändert', 'Erledigt → Zu vervollständigen');
                }
                await this.recordTicketHistory(id, 'Punkt hinzugefügt', title);
                await this.refreshAllStates();
                if (obj.callback) this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
            } else if (obj.command === 'toggleTicketStep') {
                const stepId = Number(msg.stepId);
                if (!Number.isInteger(stepId) || stepId <= 0) throw new Error('Ungültige Teilerfolg-ID.');
                const done = msg.done ? 1 : 0;
                const existing = await this.querySql(`SELECT ticket_id, title, done FROM ts_ticket_steps WHERE id=${stepId}`);
                if (!existing.length) throw new Error(`Teilerfolg ${stepId} wurde nicht gefunden.`);
                await this.querySql(
                    `UPDATE ts_ticket_steps SET done=${done}, completed_at=${done ? `'${new Date().toISOString()}'` : 'NULL'} WHERE id=${stepId}`
                );
                if (Number(existing[0].done) !== done) {
                    await this.recordTicketHistory(existing[0].ticket_id, done ? 'Punkt erledigt' : 'Punkt wieder geöffnet', existing[0].title);
                }
                await this.refreshAllStates();
                if (obj.callback) this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
            } else if (obj.command === 'deleteTicketStep') {
                const stepId = Number(msg.stepId);
                if (!Number.isInteger(stepId) || stepId <= 0) throw new Error('Ungültige Teilerfolg-ID.');
                const existing = await this.querySql(`SELECT ticket_id, title FROM ts_ticket_steps WHERE id=${stepId}`);
                if (!existing.length) throw new Error(`Teilerfolg ${stepId} wurde nicht gefunden.`);
                await this.querySql(`DELETE FROM ts_ticket_steps WHERE id=${stepId}`);
                await this.recordTicketHistory(existing[0].ticket_id, 'Punkt entfernt', existing[0].title);
                await this.refreshAllStates();
                if (obj.callback) this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
            } else if (obj.command === 'renameTicketArea') {
                const oldArea = String(msg.oldArea || '').trim();
                const newArea = String(msg.newArea || '').trim();
                if (!oldArea || !newArea) throw new Error('Alter und neuer Bereich müssen angegeben werden.');
                await this.querySql(
                    `UPDATE ts_tickets SET area='${this.esc(newArea)}', updated_at='${new Date().toISOString()}' WHERE area='${this.esc(oldArea)}'`
                );
                await this.refreshAllStates();
                if (obj.callback) this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
            } else if (obj.command === 'deleteTicket') {
                await this.deleteTicket(msg.id);
                await this.refreshAllStates();
                if (obj.callback) this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
            } else if (obj.command === 'toggleShopping') {
                await this.querySql(`UPDATE ts_shopping SET done=${msg.done ? 1 : 0} WHERE id=${Number(msg.id)}`);
                await this.refreshAllStates();
                if (obj.callback) this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
            } else if (obj.command === 'deleteShopping') {
                await this.querySql(`DELETE FROM ts_shopping WHERE id=${Number(msg.id)}`);
                await this.refreshAllStates();
                if (obj.callback) this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
            } else if (obj.command === 'refresh') {
                await this.refreshAllStates();
                if (obj.callback) this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
            }
        } catch (e) {
            this.log.error(`Message-Fehler (${obj.command}): ` + e.message);
            if (obj.callback) this.sendTo(obj.from, obj.command, { error: e.message }, obj.callback);
        }
    }

    onUnload(callback) {
        if (this.overdueTimer) clearInterval(this.overdueTimer);
        if (this.webServer) {
            this.webServer.close(() => callback());
            this.webServer = null;
            return;
        }
        callback();
    }
}

if (require.main !== module) {
    module.exports = (options) => new Ticketsystem(options);
} else {
    new Ticketsystem();
}