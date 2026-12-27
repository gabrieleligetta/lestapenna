import { useT } from '../i18n';
import { Icon } from './icons';

/**
 * «You can look at this, you cannot change it.»
 *
 * Said in red and in a box because the alternative was a grey line of hint text
 * between two other grey lines of hint text: a reader who is about to fill in a
 * form has to meet this before the form, not find it afterwards in the sentence
 * they skipped. It names the Discord permission — **Manage Server** — because
 * «you are not an administrator» tells somebody what they are not, and what they
 * need is what to ask for and who to ask.
 *
 * Shown on the pages that stay open to any member on purpose: the server's AI
 * settings, its guided setup, and the world of a campaign — where the missing
 * permission is a different one, so `message` says so instead. The pages nobody
 * but an administrator should even reach are behind `ManageGate` instead.
 */
export function ReadOnlyNotice({ message }: { message?: string }) {
    const t = useT();

    return (
        <p className="readonly-notice" role="status">
            <Icon name="error" className="readonly-notice__icon" />
            <span>{message ?? t.common.manageServerOnly}</span>
        </p>
    );
}
