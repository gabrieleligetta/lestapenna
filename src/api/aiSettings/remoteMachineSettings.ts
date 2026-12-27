import { BadRequestException } from '@nestjs/common';
import { requiresPublicRemoteMachine } from '../../config';
import { isBlockedAddress } from '../../utils/safeFetch';
import type { RemotePcCapabilitiesDto, RemotePcHealthDto } from './aiSettings.dto';

export function parseRemoteCapabilities(body: any): RemotePcCapabilitiesDto | null {
    const caps = body?.capabilities;
    if (!caps || typeof caps !== 'object') return null;
    return {
        app: caps.app?.ok === true,
        asr: caps.asr?.ok === true,
        ollama: caps.ollama?.ok === true,
        ollama_detail: typeof caps.ollama?.detail === 'string' ? caps.ollama.detail : null,
        image: caps.image?.ok === true,
    };
}

export function parseRemoteHealth(body: any): RemotePcHealthDto | null {
    if (!body || typeof body !== 'object') return null;
    const asString = (value: unknown) => (typeof value === 'string' ? value : null);
    const asNumber = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
    const seconds = (value: unknown) => {
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        const match = typeof value === 'string' ? value.match(/^(\d+)\s*s$/) : null;
        return match ? Number(match[1]) : null;
    };

    return {
        gpu: typeof body.whisper?.gpu === 'boolean' ? body.whisper.gpu : null,
        accelerator: asString(body.whisper?.accelerator),
        model: asString(body.whisper?.model),
        cpu: asString(body.hardware?.cpu),
        cpu_cores: asNumber(body.hardware?.cpuCores),
        total_memory: asString(body.hardware?.totalMemory),
        free_memory: asString(body.hardware?.freeMemory),
        uptime_seconds: seconds(body.process?.uptime),
        gpu_name: asString(body.hardware?.gpu?.name),
        vram_total_mb: asNumber(body.hardware?.gpu?.vramTotalMB),
        vram_free_mb: asNumber(body.hardware?.gpu?.vramFreeMB),
        ram_total_mb: asNumber(body.hardware?.ramTotalMB),
        ram_free_mb: asNumber(body.hardware?.ramFreeMB),
        disk_free_mb: asNumber(body.hardware?.diskFreeMB),
        os: asString(body.hardware?.os),
        arch: asString(body.hardware?.arch),
    };
}

export function validateRemoteMachineUrl(raw: string | null | undefined, guildId?: string): string | undefined {
    const value = raw?.trim();
    if (!value) return undefined;
    let parsed: URL;
    try {
        parsed = new URL(value);
    } catch {
        throw new BadRequestException('The address of your machine is not a valid URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new BadRequestException('Only http:// and https:// are accepted');
    }
    if (!requiresPublicRemoteMachine(guildId)) return value.replace(/\/+$/, '');
    if (parsed.protocol !== 'https:') {
        throw new BadRequestException(
            'This instance requires https:// for a remote machine: the audio link and the token '
            + 'would otherwise cross the internet in the clear',
        );
    }
    if (isBlockedAddress(parsed.hostname)) {
        throw new BadRequestException(
            'That address is on a private or reserved range, which this server cannot reach and '
            + 'must not try to. Make your machine reachable and use that address',
        );
    }
    return value.replace(/\/+$/, '');
}

export function validateCloudConcurrency(value: number | undefined, maximum: number): number | undefined {
    if (value === undefined) return undefined;
    if (!Number.isInteger(value) || value < 1 || value > maximum) {
        throw new BadRequestException(`Concurrency must be an integer between 1 and ${maximum}`);
    }
    return value;
}
