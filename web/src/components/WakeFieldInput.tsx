import { useState } from 'react';
import type { WakeMethod } from '../api/types';
import { useT } from '../i18n';

/**
 * One field a wake method asks for.
 *
 * The method declares its own fields, so neither page here knows their names —
 * which is what makes adding a way to switch a computer on a change to a single
 * file on the server.
 */
export function WakeFieldInput({
    field, method, value, configured, disabled, onChange, onSaveSecret,
}: {
    field: WakeMethod['fields'][number];
    method: string;
    value: string;
    configured: boolean;
    disabled: boolean;
    onChange: (value: string) => void;
    onSaveSecret: (value: string) => Promise<unknown>;
}) {
    const t = useT();
    const [draft, setDraft] = useState('');

    // A secret does not mix with the other settings: it goes to the vault, with
    // its own write path, and never comes back from a GET.
    if (field.secret) {
        return (
            <label>
                <span>
                    {field.label}
                    {configured && <em className="field-saved">{t.transcription.authTokenConfigured}</em>}
                </span>
                <div className="ai-credential__row">
                    <input
                        type="password"
                        value={draft}
                        autoComplete="off"
                        disabled={disabled}
                        placeholder={field.placeholder ?? ''}
                        onChange={(event) => setDraft(event.target.value)}
                    />
                    <button
                        type="button"
                        disabled={disabled || draft.trim() === ''}
                        onClick={async () => {
                            await onSaveSecret(draft.trim());
                            setDraft('');
                        }}
                    >
                        {t.aiSettings.saveKey}
                    </button>
                </div>
                {field.hint && <small>{field.hint}</small>}
            </label>
        );
    }

    return (
        <label>
            <span>{field.label}</span>
            <input
                type={field.kind === 'number' ? 'number' : 'text'}
                value={value}
                disabled={disabled}
                placeholder={field.placeholder ?? ''}
                onChange={(event) => onChange(event.target.value)}
                data-wake-method={method}
            />
            {field.hint && <small>{field.hint}</small>}
        </label>
    );
}
