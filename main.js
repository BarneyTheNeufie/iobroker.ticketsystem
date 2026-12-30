'use strict';

const utils = require('@iobroker/adapter-core');

class Ticketsystem extends utils.Adapter {
    constructor(options) {
        super({
            ...options,
            name: 'ticketsystem',
        });
        this.sqlInstance = 'sql.0';
        this.telegramInstance = 'telegram.0';
        this.webUrl = 'http://192.168.1.246:8081/adapter/ticketsystem/edit.html';
        this.pendingDateInput = {}; // merkt sich pro User, für welches Ticket ein Freitext-Datum erwartet wird
        this.overdueTimer = null;

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async onReady() {
        this.log.info('Ticketsystem v0.2.2 (SQLite3 via ' + this.sqlInstance + ' + Telegram + Web) gestartet.');

        await this.ensureObjects();
        await this.initDatabase();

        this.subscribeStates('create');
        this.subscribeStates('update_ticket');
        this.subscribeStates('shopping_add');
        this.subscribeForeignStates('0_userdata.0.Einkaufsliste.hinzufuegen');
        this.subscribeForeignStates(`${this.telegramInstance}.communicate.request`);

        await this.refreshAllStates();
        this.scheduleOverdueCheck();
    }

    async ensureObjects() {
        const states = [
            { id: 'create', name: 'Neues Ticket anlegen (Text oder JSON)', type: 'string', role: 'json', read: true, write: true, def: '' },
            { id: 'update_ticket', name: 'Ticket per REST-API/JSON aktualisieren', type: 'string', role: 'json', read: true, write: true, def: '' },
            { id: 'shopping_add', name: 'Neuer Einkaufslisten-Eintrag', type: 'string', role: 'text', read: true, write: true, def: '' },
            { id: 'tickets_json', name: 'Alle Tickets aus SQL (JSON)', type: 'string', role: 'json', read: true, write: false, def: '[]' },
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

    esc(val) {
        return String(val ?? '').replace(/'/g, "''");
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
                    owner TEXT DEFAULT '',
                    due_date TEXT DEFAULT '',
                    created_at TEXT,
                    updated_at TEXT
                )
            `);
            try { await this.querySql("ALTER TABLE ts_tickets ADD COLUMN owner TEXT DEFAULT ''"); } catch (e) {}
            try { await this.querySql("ALTER TABLE ts_tickets ADD COLUMN due_date TEXT DEFAULT ''"); } catch (e) {}

            await this.querySql(`
                CREATE TABLE IF NOT EXISTS ts_shopping (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    item TEXT NOT NULL,
                    done INTEGER DEFAULT 0,
                    source TEXT DEFAULT 'voice',
                    created_at TEXT
                )
            `);
            this.log.info('SQLite3-Tabellen ts_tickets & ts_shopping sind bereit.');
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
                    const now = new Date().toISOString();
                    const sets = [`updated_at='${now}'`];
                    if (u.status !== undefined) sets.push(`status='${this.esc(u.status)}'`);
                    if (u.owner !== undefined) sets.push(`owner='${this.esc(u.owner)}'`);
                    if (u.due_date !== undefined) sets.push(`due_date='${this.esc(u.due_date)}'`);
                    if (u.priority !== undefined) sets.push(`priority='${this.esc(u.priority)}'`);
                    await this.querySql(`UPDATE ts_tickets SET ${sets.join(', ')} WHERE id=${Number(u.id)}`);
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
        let owner = '';
        let dueDate = '';
        let priority = this.config.defaultPriority || 'normal';

        try {
            const parsed = JSON.parse(rawVal);
            title = String(parsed.text || parsed.title || '').trim();
            const rawSource = String(parsed.user || parsed.source || 'Rüdiger').trim();
            source = rawSource.toLowerCase() === 'smartwatch' ? 'Rüdiger' : rawSource;
            owner = String(parsed.owner || '').trim();
            dueDate = String(parsed.due_date || '').trim();
            priority = parsed.priority || priority;
        } catch (e) {
            title = String(rawVal).trim();
        }

        if (!title) return;

        const now = new Date().toISOString();
        try {
            const rows = await this.querySql('SELECT COALESCE(MAX(id), 0) + 1 AS next_id FROM ts_tickets');
            const nextId = rows && rows[0] ? Number(rows[0].next_id) : 1;
            const code = 'T-' + String(nextId).padStart(4, '0');

            await this.querySql(`
                INSERT INTO ts_tickets (ticket_code, title, status, priority, source, owner, due_date, created_at, updated_at)
                VALUES ('${this.esc(code)}', '${this.esc(title)}', 'open', '${this.esc(priority)}', '${this.esc(source)}', '${this.esc(owner)}', '${this.esc(dueDate)}', '${now}', '${now}')
            `);

            await this.setStateAsync('last_ticket', `${code}: ${title}`, true);
            await this.refreshAllStates();
            await this.writeCentralLog(`Neues Ticket ${code} erstellt: "${title}" (${source})`, 'success');
            this.log.info(`SQL-Ticket erstellt: ${code} – "${title}" (${source})`);

            const inserted = await this.querySql(`SELECT * FROM ts_tickets WHERE ticket_code='${this.esc(code)}' ORDER BY id DESC LIMIT 1`);
            if (inserted && inserted[0]) {
                this.sendTicketCard(inserted[0], '🆕 Neues Ticket');
            }
        } catch (e) {
            this.log.error('Fehler beim Anlegen des Tickets: ' + e.message);
            await this.writeCentralLog(`Fehler beim Anlegen von "${title}": ${e.message}`, 'error');
        }
    }

    sendTicketCard(t, prefix = '🎫') {
        const owner = t.owner || 'nicht zugeordnet';
        const due = t.due_date || 'kein Datum';
        const statusMap = { open: 'Offen', in_progress: 'In Arbeit', done: 'Erledigt' };
        const statusTxt = statusMap[t.status] || t.status;

        const text =
            `${prefix} <b>${t.ticket_code || 'T-' + t.id}</b> – ${t.title}\n` +
            `👤 Owner: <b>${owner}</b>\n` +
            `📅 Fällig: <b>${due}</b>\n` +
            `📌 Status: <b>${statusTxt}</b> | Quelle: ${t.source || '-'}\n` +
            `🌐 <a href="${this.webUrl}">Im Browser öffnen &amp; bearbeiten</a>`;

        this.sendTo(this.telegramInstance, 'send', {
            text,
            parse_mode: 'HTML',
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
        const mStatus = cmd.match(/^tks\|(\d+)\|(open|in_progress|done)$/);
        if (mStatus) {
            const ticketId = Number(mStatus[1]);
            const status = mStatus[2];
            await this.querySql(`UPDATE ts_tickets SET status='${status}', updated_at='${new Date().toISOString()}' WHERE id=${ticketId}`);
            await this.refreshAllStates();
            const rows = await this.querySql(`SELECT * FROM ts_tickets WHERE id=${ticketId}`);
            if (rows[0]) this.sendTicketCard(rows[0], '📌 Status aktualisiert:');
            return;
        }
    }

    scheduleOverdueCheck() {
        this.overdueTimer = setInterval(async () => {
            try {
                const today = new Date().toISOString().slice(0, 10);
                const rows = await this.querySql(
                    `SELECT * FROM ts_tickets WHERE status != 'done' AND due_date != '' AND due_date < '${today}'`
                );
                for (const t of rows) {
                    this.sendTicketCard(t, '⚠️ ÜBERFÄLLIG:');
                }
            } catch (e) {
                this.log.error('Fälligkeits-Check fehlgeschlagen: ' + e.message);
            }
        }, 24 * 60 * 60 * 1000);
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
            const tickets = await this.querySql('SELECT * FROM ts_tickets ORDER BY id DESC');
            const shopping = await this.querySql('SELECT * FROM ts_shopping ORDER BY done ASC, id DESC');

            await this.setStateAsync('tickets_json', JSON.stringify(tickets), true);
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
                const now = new Date().toISOString();
                await this.querySql(`UPDATE ts_tickets SET status='${this.esc(msg.status)}', updated_at='${now}' WHERE id=${Number(msg.id)}`);
                await this.refreshAllStates();
                if (obj.callback) this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
            } else if (obj.command === 'deleteTicket') {
                await this.querySql(`DELETE FROM ts_tickets WHERE id=${Number(msg.id)}`);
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
        try {
            if (this.overdueTimer) clearInterval(this.overdueTimer);
            callback();
        } catch (e) {
            callback();
        }
    }
}

if (require.main !== module) {
    module.exports = (options) => new Ticketsystem(options);
} else {
    new Ticketsystem();
}