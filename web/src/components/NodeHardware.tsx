import type { RemotePcStatus } from '../api/types';
import { useT } from '../i18n';
import { formatSize } from './aiLabels';

/**
 * What the table's machine is, said next to the models it is being asked to run.
 *
 * A size in an option means nothing on its own — 9.9 GB is comfortable on one
 * card and impossible on another — so the budget has to be on the same screen as
 * the choice. Both facts come from the machine itself: before the hardware
 * probe, `/health` answered the string 'RTX 5060 TI (CUDA)' whatever was
 * installed, which is why this could not exist.
 *
 * Renders nothing when the machine did not answer, or answered an older contract
 * that carries no numbers. A silent absence is right here: the pages that use
 * this already say elsewhere that the machine is unreachable, and repeating it
 * in a second line would be noise.
 */
export function NodeHardwareLine({ status }: { status: RemotePcStatus | undefined }) {
    const t = useT();
    const health = status?.status === 'OK' ? status.health : null;
    if (!health) return null;

    if (health.gpu_name && health.vram_free_mb !== null) {
        return (
            <p className="settings-hint">
                {t.aiSettings.nodeHardware(health.gpu_name, formatSize(health.vram_free_mb))}
            </p>
        );
    }

    // The probe ran and found no card. Worth saying: it is the difference
    // between a machine that will be slow and one that is not configured.
    if (health.cpu && health.gpu_name === null && health.ram_total_mb !== null) {
        return <p className="settings-hint">{t.aiSettings.nodeNoGpu(health.cpu)}</p>;
    }

    return null;
}

/**
 * Free VRAM, for the one comparison a select is allowed to make.
 *
 * `null` whenever it is not known, so the caller marks nothing rather than
 * comparing against a zero it invented.
 */
export function nodeVramFreeMb(status: RemotePcStatus | undefined): number | null {
    return status?.status === 'OK' ? status.health?.vram_free_mb ?? null : null;
}
