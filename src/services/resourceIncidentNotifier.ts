import type { Client } from 'discord.js';
import { config } from '../config';
import { getActiveCampaign, getGuildConfig } from '../db';
import { logger } from '../utils/logger';
import {
    OBJECT_STORAGE_RESOURCE, aiResource, providerFromResource, resourceProtection,
    type ResourceChange, type ResourceIncident,
} from './resourceProtection';
import { probeTableMachine } from './wake/machine';
import { resolveRemoteMachine } from '../bard/ai/transcription';
import { resourcePolicy } from './resourcePolicy';
import { resolveGuildNotificationChannel } from './notificationChannel';
import { guildsWaitingOnStorageCap } from './archiveUploadOutbox';
import { getGuildLocale, t } from '../i18n';

const log = logger('ResourceProtection');
let timer: NodeJS.Timeout | null = null;
let unsubscribe: (() => void) | null = null;
const sending = new Set<string>();

function repairUrl(incident: ResourceIncident): string {
    const tab = incident.resource === OBJECT_STORAGE_RESOURCE ? 'storage' : 'keys';
    return `${config.links.appUrl}/guilds/${incident.guildId}/ai?tab=${tab}&incident=${incident.id}`;
}

/**
 * The table's own computer being off is not an administrator's problem, and
 * saying so sends somebody to a settings page to fix a thing that needs a
 * finger on a power button. It gets its own words, in the guild's language,
 * pointing at the machine's page rather than the keys one.
 */
const MACHINE_REASONS: Record<string, 'incident.machineOffline' | 'incident.machineWakeFailed'> = {
    MACHINE_OFFLINE_NO_WOL: 'incident.machineOffline',
    MACHINE_WAKE_FAILED: 'incident.machineWakeFailed',
};

function machineMessage(incident: ResourceIncident): string | null {
    const key = MACHINE_REASONS[incident.reason];
    if (!key) return null;
    return t(getGuildLocale(incident.guildId), key, {
        url: `${config.links.appUrl}/guilds/${incident.guildId}/ai?tab=machine`,
    });
}

/**
 * What the table is told, in its own language, for the thing that actually broke.
 *
 * `incident.reason` has always known the difference between credit that ran out,
 * a key that was refused and a bucket that is gone; this used to throw it away
 * and send one sentence — «requires an administrator» — for all three. They are
 * three different repairs, on two different pages, and one of them is not a
 * repair at all but a payment. The machine case already had its own words
 * (`machineMessage`); this gives the rest theirs.
 */
const AI_REASONS: Record<string, 'incident.quotaExhausted' | 'incident.authFailed'> = {
    QUOTA_EXHAUSTED: 'incident.quotaExhausted',
    AUTH_FAILED: 'incident.authFailed',
};

const STORAGE_REASONS: Record<string, 'incident.storageAuthFailed' | 'incident.bucketInvalid'> = {
    AUTH_FAILED: 'incident.storageAuthFailed',
    BUCKET_INVALID: 'incident.bucketInvalid',
};

function messageFor(incident: ResourceIncident, event: 'opened' | 'resolved' | 'reminder'): string {
    const locale = getGuildLocale(incident.guildId);
    const provider = providerFromResource(incident.resource);
    const isStorage = incident.resource === OBJECT_STORAGE_RESOURCE;

    if (event === 'resolved') {
        return isStorage
            ? t(locale, 'incident.resolvedStorage')
            : t(locale, 'incident.resolvedAi', { provider: provider ?? 'AI' });
    }

    const machine = machineMessage(incident);
    const body = machine ?? (isStorage
        ? t(locale, STORAGE_REASONS[incident.reason] ?? 'incident.degradedStorage', { url: repairUrl(incident) })
        : t(locale, AI_REASONS[incident.reason] ?? 'incident.degradedAi', {
            provider: provider ?? 'AI',
            url: repairUrl(incident),
        }));

    return event === 'reminder' ? `${t(locale, 'incident.reminderPrefix')}${body}` : body;
}

function resourceLabel(resource: string): string {
    const provider = providerFromResource(resource as ResourceIncident['resource']);
    return resource === OBJECT_STORAGE_RESOURCE ? 'archiviazione' : (provider ?? 'provider AI');
}

/**
 * What a finished change gets told to the table, and to whoever started it.
 *
 * The panel only shows what is still running, on purpose — a finished change is
 * not a state. But that left the outcome observable only by someone watching at
 * the moment it happened: start a copy, close the tab, and nothing would ever
 * say whether the recordings arrived.
 */
function changeMessage(change: ResourceChange): string {
    const what = resourceLabel(change.resource);
    const link = `${config.links.appUrl}/guilds/${change.guildId}/ai`
        + `?tab=${change.resource === OBJECT_STORAGE_RESOURCE ? 'storage' : 'keys'}`;
    if (change.state === 'completed') {
        return change.action === 'migrate'
            ? `✅ Lestapenna: l'archivio è stato spostato. Copia completata e verificata; il bucket di partenza non è stato toccato e resta leggibile. ${link}`
            : `✅ Lestapenna: cambio di ${what} completato. ${link}`;
    }
    if (change.state === 'cancelled') {
        return `↩️ Lestapenna: il cambio di ${what} è stato annullato. Non è cambiato niente. ${link}`;
    }
    return `⚠️ Lestapenna: il cambio di ${what} si è fermato. La configurazione in uso non è stata toccata. ${link}`;
}

/** One message, to the table's channel and to whoever has to act on it. */
async function deliver(client: Client, guildId: string, recipients: string[], message: string): Promise<boolean> {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) return false;
    let delivered = false;

    const channelId = getGuildConfig(guildId, 'cmd_channel_id');
    if (channelId) {
        try {
            const channel = await client.channels.fetch(channelId);
            if (channel?.isTextBased() && 'send' in channel) {
                await channel.send({ content: message, allowedMentions: { parse: [] } });
                delivered = true;
            }
        } catch (error) {
            log.warn(`Unable to notify command channel for guild ${guildId}: ${(error as Error).message}`);
        }
    }

    const users = new Set(recipients.filter(Boolean));
    try { users.add((await guild.fetchOwner()).id); } catch { /* channel notice remains */ }
    for (const userId of users) {
        try {
            await (await client.users.fetch(userId)).send(message);
            delivered = true;
        } catch (error) {
            log.warn(`Unable to DM ${userId} in guild ${guildId}: ${(error as Error).message}`);
        }
    }
    return delivered;
}

export async function notifyIncident(client: Client, incident: ResourceIncident, event: 'opened' | 'resolved' | 'reminder') {
    const deliveryId = `${incident.id}:${event === 'resolved' ? 'resolved' : 'open'}`;
    if (sending.has(deliveryId)) return;
    const guild = client.guilds.cache.get(incident.guildId);
    if (!guild) return;
    sending.add(deliveryId);
    try {
    const message = messageFor(incident, event);
    let delivered = false;

    // Where the table is actually looking: the recap channel of the campaign it
    // is playing, before the command channel it may never open. An incident
    // carries only its guild, so the campaign is the one currently selected —
    // which is the one whose session is stuck on this.
    try {
        const channel = await resolveGuildNotificationChannel(client, {
            guildId: incident.guildId,
            campaignId: getActiveCampaign(incident.guildId)?.id,
        });
        if (channel) {
            await channel.send({ content: message, allowedMentions: { parse: [] } });
            delivered = true;
        }
    } catch (error) {
        log.warn(`Unable to notify guild ${incident.guildId}: ${(error as Error).message}`);
    }

    const recipients = new Set<string>();
    if (incident.openedBy) recipients.add(incident.openedBy);
    try { recipients.add((await guild.fetchOwner()).id); } catch { /* channel notice remains */ }

    for (const userId of recipients) {
        try {
            const user = await client.users.fetch(userId);
            await user.send(message);
            delivered = true;
        } catch (error) {
            log.warn(`Unable to DM resource incident ${incident.id} to ${userId}: ${(error as Error).message}`);
        }
    }

    if (delivered) resourceProtection.markDiscordNotified(incident.id, Date.now(), event === 'resolved');
    } finally {
        sending.delete(deliveryId);
    }
}

/**
 * Told once per cap, and forgotten when the process restarts.
 *
 * ponytail: in memory, so a restart during a capped night can repeat the
 * notice. A column on `archive_upload` would fix that and is not worth a
 * migration for a message whose whole content is «nothing is wrong»; move it
 * there if tables start seeing it twice.
 */
const capNoticeSentFor = new Map<string, number>();

/**
 * Says out loud that the archive is waiting for a free-tier counter to reset.
 *
 * `flagTenantStorageFailure` correctly refuses to mark the key over a cap — the
 * key is fine — and the effect was that the one failure the table is most
 * likely to hit on a free Backblaze plan produced no word at all: recordings
 * stopped being filed, the chronicle did not arrive, and the bot said nothing
 * for hours. This is the whole repair: no incident, no reminders, no DM, one
 * line in the channel with the time it picks back up, in the reader's own zone
 * because Discord renders the stamp.
 */
async function announceStorageCaps(client: Client): Promise<void> {
    for (const { guildId, resumesAt } of guildsWaitingOnStorageCap()) {
        if (capNoticeSentFor.get(guildId) === resumesAt) continue;
        capNoticeSentFor.set(guildId, resumesAt);
        try {
            const channel = await resolveGuildNotificationChannel(client, {
                guildId,
                campaignId: getActiveCampaign(guildId)?.id,
            });
            await channel?.send(t(getGuildLocale(guildId), 'incident.storageDailyCap', {
                when: `<t:${Math.floor(resumesAt / 1000)}:t>`,
            }));
        } catch (error) {
            capNoticeSentFor.delete(guildId);
            log.warn(`Unable to announce the storage cap for guild ${guildId}: ${(error as Error).message}`);
        }
    }
}

let probingMachines = false;

/**
 * Closes the incidents of table machines that came back on their own.
 *
 * Only the `MACHINE_*` reasons: those are the ones a machine answering again
 * fully repairs. A missing key or an exhausted quota on the same resource is not
 * fixed by a PC being on, and stays for the table to repair.
 */
export async function recheckTableMachines(): Promise<void> {
    if (probingMachines) return;
    probingMachines = true;
    try {
        for (const incident of resourceProtection.openIncidentsFor(aiResource('ollama'))) {
            if (!incident.reason.startsWith('MACHINE_')) continue;
            const machine = resolveRemoteMachine({ guildId: incident.guildId });
            if (machine) await probeTableMachine(machine, incident.guildId);
        }
    } finally {
        probingMachines = false;
    }
}

export function startResourceIncidentNotifier(client: Client): void {
    if (timer || unsubscribe) return;
    unsubscribe = resourceProtection.onIncident((incident, event) => {
        void notifyIncident(client, incident, event).catch(error => log.error('Incident notification failed', error));
    });
    const unsubscribeChanges = resourceProtection.onChangeSettled((change) => {
        void deliver(client, change.guildId, [change.createdBy ?? ''], changeMessage(change))
            .catch(error => log.error('Change notification failed', error));
    });
    const stopIncidents = unsubscribe;
    unsubscribe = () => { stopIncidents(); unsubscribeChanges(); };
    const remind = () => {
        for (const incident of resourceProtection.dueDiscordReminders()) {
            const event = incident.status === 'resolved' ? 'resolved' : incident.lastDiscordAt ? 'reminder' : 'opened';
            void notifyIncident(client, incident, event).catch(error => log.error('Incident reminder failed', error));
        }
        void announceStorageCaps(client).catch(error => log.error('Storage cap notice failed', error));
        void recheckTableMachines().catch(error => log.error('Table machine recheck failed', error));
    };
    timer = setInterval(remind, resourcePolicy.checkIntervalMs);
    timer.unref?.();
    remind();
}
