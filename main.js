'use strict';

const utils = require('@iobroker/adapter-core');

class Ticketsystem extends utils.Adapter {
    constructor(options) {
        super({
            ...options,
            name: 'ticketsystem',
        });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async onReady() {
        this.log.info('Ticketsystem Adapter gestartet.');

        // Auf neue Ticket-Eingänge lauschen
        this.subscribeStates('create');
        this.subscribeStates('tickets_json');

        // Beim Start einmal den Zähler aktualisieren
        await this.updateOpenCount();
    }

    async onStateChange(id, state) {
        if (!state || state.ack) return;

        // Neues Ticket erstellen
        if (id.endsWith('.create') && state.val) {
            await this.createTicketFromInput(state.val);
        }

        // Wenn die Liste manuell/über VIS geändert wurde, Zähler nachziehen
        if (id.endsWith('.tickets_json')) {
            await this.updateOpenCount();
        }
    }

    async createTicketFromInput(rawVal) {
        let text = '';
        let source = 'manual';
        let priority = this.config.defaultPriority || 'normal';

        try {
            const parsed = JSON.parse(rawVal);
            text = String(parsed.text || '').trim();
            source = parsed.source || 'voice';
            priority = parsed.priority || priority;
        } catch (e) {
            // Falls nur reiner Text geschickt wurde
            text = String(rawVal).trim();
        }

        if (!text) {
            this.log.warn('Leeres Ticket ignoriert.');
            return;
        }

        const listState = await this.getStateAsync('tickets_json');
        let tickets = [];
        try {
            tickets = listState && listState.val ? JSON.parse(listState.val) : [];
            if (!Array.isArray(tickets)) tickets = [];
        } catch (e) {
            tickets = [];
        }

        // Nächste Ticket-Nummer vergeben
        const nextNum = tickets.reduce((max, t) => Math.max(max, Number(t.num) || 0), 0) + 1;
        const newTicket = {
            id: `T-${String(nextNum).padStart(4, '0')}`,
            num: nextNum,
            title: text,
            status: 'open', // open | in_progress | done
            priority: priority,
            source: source,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
        };

        tickets.unshift(newTicket);

        await this.setStateAsync('tickets_json', JSON.stringify(tickets, null, 2), true);
        await this.setStateAsync('last_ticket', `${newTicket.id}: ${newTicket.title}`, true);
        await this.setStateAsync('create', '', true);
        await this.updateOpenCount(tickets);

        this.log.info(`Neues Ticket erstellt: ${newTicket.id} – "${newTicket.title}"`);
    }

    async updateOpenCount(existingList) {
        let tickets = existingList;
        if (!tickets) {
            const listState = await this.getStateAsync('tickets_json');
            try {
                tickets = listState && listState.val ? JSON.parse(listState.val) : [];
            } catch (e) {
                tickets = [];
            }
        }
        const openCount = Array.isArray(tickets)
            ? tickets.filter(t => t.status !== 'done').length
            : 0;
        await this.setStateAsync('open_count', openCount, true);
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