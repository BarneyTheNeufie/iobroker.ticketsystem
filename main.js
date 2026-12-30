'use strict';

const utils = require('@iobroker/adapter-core');

class Ticketsystem extends utils.Adapter {
    constructor(options) {
        super({
            ...options,
            name: 'ticketsystem',
        });
        this.sqlInstance = 'sql.0';
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async onReady() {
        this.log.info('Ticketsystem v0.2.0 (SQLite3 via ' + this.sqlInstance + ') gestartet.');

        await this.ensureObjects();
        await this.initDatabase();

        this.subscribeStates('create');
        this.subscribeStates('shopping_add');
        this.subscribeForeignStates('0_userdata.0.Einkaufsliste.hinzufuegen');

        await this.refreshAllStates();
    }

    async ensureObjects() {
        const states = [
            { id: 'create', name: 'Neues Ticket anlegen (Text oder JSON)', type: 'string', role: 'json', read: true, write: true, def: '' },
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
                    source TEXT DEFAULT 'manual',
                    created_at TEXT,
                    updated_at TEXT
                )
            `);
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
        if (!state || state.ack) return;

        if (id.endsWith('.create') && state.val) {
            await this.createTicket(state.val);
            await this.setStateAsync('create', '', true);
        }

        if ((id.endsWith('.shopping_add') || id === '0_userdata.0.Einkaufsliste.hinzufuegen') && state.val) {
            await this.addShoppingItem(state.val, id.includes('Einkaufsliste') ? 'voice' : 'admin');
            await this.setForeignStateAsync(id, '', true);
        }
    }

    async createTicket(rawVal) {
        let title = '';
        let source = 'manual';
        let priority = this.config.defaultPriority || 'normal';

        try {
            const parsed = JSON.parse(rawVal);
            title = String(parsed.text || parsed.title || '').trim();
            source = parsed.source || 'voice';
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
                INSERT INTO ts_tickets (ticket_code, title, status, priority, source, created_at, updated_at)
                VALUES ('${this.esc(code)}', '${this.esc(title)}', 'open', '${this.esc(priority)}', '${this.esc(source)}', '${now}', '${now}')
            `);

            await this.setStateAsync('last_ticket', `${code}: ${title}`, true);
            await this.refreshAllStates();
            await this.writeCentralLog(`Neues Ticket ${code} erstellt: "${title}" (${source})`, 'success');
            this.log.info(`SQL-Ticket erstellt: ${code} – "${title}"`);
        } catch (e) {
            this.log.error('Fehler beim Anlegen des Tickets: ' + e.message);
            await this.writeCentralLog(`Fehler beim Anlegen von "${title}": ${e.message}`, 'error');
        }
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