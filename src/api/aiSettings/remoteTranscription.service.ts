import { localNodeAxios as localNode } from '../../bard/ai/localTransport';
import { redactKeyLike } from '../../bard/ai/providerErrors';
import {
    rememberRemoteAsrCapacity,
    remoteProbeTarget,
    resolveRemoteMachine,
} from '../../bard/ai/transcription';
import { hasPendingTranscriptionWork } from '../../services/remoteWhisperPower';
import { sendWakeRequest } from '../../services/wake';
import {
    parseRemoteCapabilities,
    parseRemoteHealth,
    validateRemoteMachineUrl,
} from './remoteMachineSettings';
import type {
    RemotePcStatusDto,
    RemoteWhisperModelsDto,
    ShutdownResultDto,
    WakeAcceptedDto,
} from './aiSettings.dto';

const DEFAULT_BOOT_TIMEOUT_MS = 180_000;

export async function remotePcStatus(guildId: string, candidateUrl?: string): Promise<RemotePcStatusDto> {
    const checkedAt = Date.now();
    // The machine, not the transcription engine: asking "is my computer on"
    // has nothing to do with whether this table currently transcribes on it.
    //
    // `candidateUrl` is the address currently typed in the form, which is not
    // yet the address in the database. Checking only the saved one made the
    // button lie in the most discouraging way available: someone types their
    // address, presses «Ricontrolla» before saving, is told NOT_CONFIGURED,
    // and concludes their machine is unreachable — when in fact nothing was
    // ever asked of it. The natural order is type, check, save, and the check
    // has to answer about what is on screen.
    //
    // Same validation as the save path, and the CALLER'S PERMISSION IS
    // CHECKED IN THE CONTROLLER: probing an arbitrary address is a thing only
    // someone who could have saved that address may ask for. Otherwise any
    // member of the guild would gain «make the server connect anywhere and
    // tell me what happened», which is a capability they do not have today.
    const saved = resolveRemoteMachine({ guildId });
    const probeUrl = candidateUrl ? validateRemoteMachineUrl(candidateUrl, guildId) : undefined;

    // Only the three things a probe needs. The token comes from what is stored
    // — it is saved separately from the address and may legitimately not exist
    // yet, and an UNAUTHORIZED answer is still an answer: it proves the machine
    // is there, which is what someone pressing this button wants to know.
    const machine = probeUrl ? remoteProbeTarget(guildId, probeUrl) : saved;

    if (!machine) {
        return {
            status: 'NOT_CONFIGURED',
            detail_key: 'remoteNotConfigured',
            detail: 'No PC is configured for this table.',
            checked_at: checkedAt,
            health: null,
            capabilities: { app: false, asr: false, ollama: false, ollama_detail: null, image: false },
        };
    }

    try {
        const response = await localNode.get(`${machine.url}/health`, {
            timeout: machine.connectTimeoutMs,
            headers: machine.authHeaders,
        });
        // The same body carries how many files that machine takes at once.
        // Reading it here means a table that opened this page once starts
        // its first session at the right number instead of at one.
        rememberRemoteAsrCapacity(guildId, machine.url, response.data);
        const capabilities = parseRemoteCapabilities(response.data);
        if (!capabilities) {
            return {
                status: 'INCOMPATIBLE',
                detail_key: 'remoteIncompatible',
                detail: 'This computer answers an older contract: update lesta-penna-ai-server.',
                checked_at: checkedAt,
                health: null,
                capabilities: { app: true, asr: false, ollama: false, ollama_detail: null, image: false },
            };
        }
        return {
            status: 'OK',
            detail: null,
            checked_at: checkedAt,
            health: parseRemoteHealth(response.data),
            capabilities,
        };
    } catch (error: any) {
        if (error?.response?.status === 401 || error?.response?.status === 403) {
            return {
                status: 'UNAUTHORIZED',
                detail_key: 'remoteBadToken',
                detail: 'The PC rejected the token.',
                checked_at: checkedAt,
                health: null,
                capabilities: { app: false, asr: false, ollama: false, ollama_detail: null, image: false },
            };
        }
        // Being switched off is a home computer's normal state, not a fault.
        return {
            status: 'UNREACHABLE',
            detail: redactKeyLike(String(error?.message ?? '')).slice(0, 300),
            checked_at: checkedAt,
            health: null,
            capabilities: { app: false, asr: false, ollama: false, ollama_detail: null, image: false },
        };
    }
}
export async function remoteTranscriptionModels(guildId: string): Promise<RemoteWhisperModelsDto> {
    // The machine, not the job it happens to be assigned. Asking
    // `resolveTranscription` meant the list stayed empty until the table had
    // already saved `engine: remote` — and the one moment it is read is
    // while choosing to transcribe there, before that save. Same fault as
    // the status, wake and shutdown routes, which read the machine directly.
    const machine = resolveRemoteMachine({ guildId });
    if (!machine) {
        return { models: [], current: null, reason: 'NOT_CONFIGURED' };
    }

    try {
        const response = await localNode.get(`${machine.url}/models`, {
            timeout: machine.connectTimeoutMs,
            headers: machine.authHeaders,
        });
        const models = Array.isArray(response.data?.models)
            // A plain string is what companion apps older than the size field
            // answer; they get a null size rather than being dropped.
            ? response.data.models
                // That machine now lists every kind of model it holds, image
                // ones included, and this select is for speech. A missing
                // `kind` is speech: companion apps that predate the field
                // had nothing else to list.
                .filter((entry: any) => typeof entry === 'string'
                    || entry?.kind === undefined
                    || entry?.kind === 'asr')
                .map((entry: any) => (typeof entry === 'string'
                    ? { id: entry, size_on_disk_mb: null }
                    : {
                        id: entry?.id,
                        size_on_disk_mb: typeof entry?.sizeOnDiskMB === 'number'
                            ? entry.sizeOnDiskMB
                            : null,
                    }))
                .filter((entry: any): entry is { id: string; size_on_disk_mb: number | null } =>
                    typeof entry.id === 'string')
            : [];
        return { models, current: response.data?.current ?? null, reason: null };
    } catch (error: any) {
        const status = error?.response?.status;
        return {
            models: [],
            current: null,
            // A PC running a version without /models answers 404: that is
            // «this one cannot tell us», i.e. the same as unreachable for
            // the purpose of filling a select.
            reason: status === 401 || status === 403 ? 'UNAUTHORIZED' : 'UNREACHABLE',
        };
    }
}

export async function wakeTranscription(guildId: string): Promise<WakeAcceptedDto> {
    const machine = resolveRemoteMachine({ guildId });

    if (!machine?.wake.macAddress) {
        return {
            status: 'NOT_CONFIGURED',
            detail_key: 'wakeNoMac',
            detail: 'No MAC address is configured: there is nothing to wake.',
            boot_timeout_ms: DEFAULT_BOOT_TIMEOUT_MS,
        };
    }

    const bootTimeoutMs = machine.wake.bootTimeoutMs;

    // Sends and returns, instead of holding the request open for the three
    // minutes a boot can take: a request that long dies to a proxy timeout
    // and leaves the page unable to say whether anything happened at all.
    // The caller polls the status endpoint, which is also what draws the
    // progress. The worker keeps using `wakeAndWait`, because it does have
    // to know the answer before deciding where to transcribe.
    const sent = await sendWakeRequest({
        macAddress: machine.wake.macAddress,
        method: machine.wake.method,
        options: machine.wake.options,
        secrets: machine.wake.secrets,
    });

    return sent.sent
        ? { status: 'WAKING', detail: null, boot_timeout_ms: bootTimeoutMs }
        : { status: 'FAILED', detail: redactKeyLike(sent.reason).slice(0, 300), boot_timeout_ms: bootTimeoutMs };
}

export async function shutdownRemotePc(guildId: string): Promise<ShutdownResultDto> {
    const machine = resolveRemoteMachine({ guildId });

    if (!machine) {
        return {
            status: 'NOT_CONFIGURED',
            detail_key: 'remoteNotConfigured',
            detail: 'No PC is configured for this table.',
            delay_seconds: null,
        };
    }
    if (!machine.shutdownEnabled) {
        return { status: 'DISABLED', detail: null, delay_seconds: null };
    }
    if (Object.keys(machine.shutdownHeaders).length === 0) {
        return { status: 'NO_TOKEN', detail: null, delay_seconds: null };
    }
    if (await hasPendingTranscriptionWork()) {
        return { status: 'BUSY', detail: null, delay_seconds: null };
    }

    const delaySeconds = machine.shutdownDelaySeconds;

    try {
        await localNode.post(
            `${machine.url}/shutdown`,
            { shutdown: true, delaySeconds, reason: 'manual_request' },
            {
                timeout: machine.connectTimeoutMs,
                headers: { 'Content-Type': 'application/json', ...machine.shutdownHeaders },
            },
        );
        return { status: 'SCHEDULED', detail: null, delay_seconds: delaySeconds };
    } catch (error: any) {
        const status = error?.response?.status;
        if (status === 401 || status === 403) {
            // 403 is what the machine answers when its own
            // ENABLE_REMOTE_SHUTDOWN is off: the table said yes here and no
            // there, and only the machine's side can fix it.
            return {
                status: status === 403 ? 'DISABLED' : 'UNAUTHORIZED',
                detail_key: 'shutdownRefused',
                detail: 'The PC refused the shutdown request.',
                delay_seconds: null,
            };
        }
        return {
            status: 'UNREACHABLE',
            detail: redactKeyLike(String(error?.message ?? '')).slice(0, 300),
            delay_seconds: null,
        };
    }
}
