import { useT } from '../i18n';
import type { StorageProvider } from '../api/types';

/**
 * Everything that names *where* an archive is: provider, its declared fields,
 * bucket, and the public half of the key pair.
 *
 * Extracted because there are now two places that ask for exactly this — the
 * settings page, which describes the archive in use, and the migration wizard,
 * which describes a different one to move to. The fields are driven by the
 * server's provider registry, so a second copy of this markup would stop
 * matching the registry the first time somebody adds a provider with a field
 * the other copy does not render.
 */
export interface StorageLocationDraft {
    providerId: string;
    fields: Record<string, string>;
    bucket: string;
    accessKeyId: string;
}

export function StorageLocationFields({
    providers, value, onChange, disabled, show, endpointHint,
}: {
    providers: StorageProvider[];
    value: StorageLocationDraft;
    onChange: (next: StorageLocationDraft) => void;
    disabled: boolean;
    /** Which halves to draw: the settings page splits them across two steps. */
    show: { location?: boolean; accessKey?: boolean };
    /** The address the server resolved from these values, when it has one. */
    endpointHint?: string | null;
}) {
    const t = useT();
    const chosen = providers.find((provider) => provider.id === value.providerId);
    /**
     * This provider's words in the reader's language.
     *
     * The registry is server-side so that a contributor adds a store without
     * touching the UI, which also means its prose arrives in English. What the
     * site has translated wins; anything it has not — a provider added after
     * this file — still shows the English the server sent rather than nothing.
     */
    const copy = chosen ? t.storage.providers[chosen.id] : undefined;
    const fieldCopy = (name: string) => copy?.fields?.[name];

    return (
        <>
            {show.location && (
                <label>
                    <span>{t.storage.providerLabel}</span>
                    <select
                        value={value.providerId}
                        disabled={disabled}
                        // Changing store empties the fields: they belong to the
                        // provider that declared them, not to the form.
                        onChange={(event) =>
                            onChange({ ...value, providerId: event.target.value, fields: {} })}
                    >
                        <option value="">—</option>
                        {providers.map((provider) => (
                            <option key={provider.id} value={provider.id}>{provider.label}</option>
                        ))}
                    </select>
                    <small>{t.storage.providerHelp}</small>
                </label>
            )}

            {chosen && show.location && (
                <>
                    {/* The two facts that decide, where they have room to wrap.
                        They used to be crammed into the option label, which is
                        the one piece of text in a form that cannot break a line
                        and gets truncated instead. */}
                    <p className="settings-hint">
                        <strong>
                            {chosen.free_tier_gb
                                ? t.storage.freeTier(chosen.free_tier_gb)
                                : t.storage.noFreeTier}
                            {' · '}
                            {chosen.card_at_signup
                                ? t.storage.cardRequired
                                : t.storage.noCardRequired}
                        </strong>
                        <br />
                        {copy?.description ?? chosen.description}{' '}
                        <a href={chosen.console_url} target="_blank" rel="noreferrer noopener">
                            {t.storage.openConsole}
                        </a>
                    </p>

                    {chosen.fields.map((field) => (
                        <label key={field.name}>
                            <span>{fieldCopy(field.name)?.label ?? field.label}</span>
                            {field.kind === 'select' ? (
                                <select
                                    value={value.fields[field.name] ?? ''}
                                    disabled={disabled}
                                    onChange={(event) => onChange({
                                        ...value,
                                        fields: { ...value.fields, [field.name]: event.target.value },
                                    })}
                                >
                                    <option value="">—</option>
                                    {field.options?.map((option) => (
                                        <option key={option.value} value={option.value}>{option.label}</option>
                                    ))}
                                </select>
                            ) : (
                                <input
                                    type="text"
                                    value={value.fields[field.name] ?? ''}
                                    placeholder={field.placeholder ?? ''}
                                    disabled={disabled}
                                    onChange={(event) => onChange({
                                        ...value,
                                        fields: { ...value.fields, [field.name]: event.target.value },
                                    })}
                                />
                            )}
                            {(fieldCopy(field.name)?.hint ?? field.hint)
                                && <small>{fieldCopy(field.name)?.hint ?? field.hint}</small>}
                        </label>
                    ))}

                    <label>
                        <span>{t.storage.bucketLabel}</span>
                        <input
                            type="text"
                            value={value.bucket}
                            placeholder={t.storage.bucketPlaceholder}
                            disabled={disabled}
                            onChange={(event) => onChange({ ...value, bucket: event.target.value })}
                        />
                    </label>

                    {endpointHint && (
                        <p className="settings-hint">{t.storage.endpointResolved(endpointHint)}</p>
                    )}
                </>
            )}

            {show.accessKey && (
                <label>
                    <span>{t.storage.accessKeyIdLabel}</span>
                    <input
                        type="text"
                        value={value.accessKeyId}
                        autoComplete="off"
                        disabled={disabled}
                        onChange={(event) => onChange({ ...value, accessKeyId: event.target.value })}
                    />
                    {/* The provider's own words for it, and where it keeps it.
                        Ours are S3's, and no provider uses those: somebody reads
                        «Access key ID», looks at the bucket page, finds nothing,
                        and stops. */}
                    <small>
                        {t.storage.accessKeyIdHint}{' '}
                        {copy?.accessKeyId ?? chosen?.credential_hint.accessKeyId}
                    </small>
                </label>
            )}
        </>
    );
}
