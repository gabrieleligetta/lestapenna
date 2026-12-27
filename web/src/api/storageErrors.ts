import type { Messages } from '../i18n/messages';

/**
 * A storage refusal, said in the reader's language.
 *
 * The server writes its messages in English, where the check lives. It also
 * sends a `code` and, where the sentence names something, the values that go
 * in it — so the same refusal can be read here from the site's own
 * translations. Anything without a code, or with one this build does not know,
 * falls back to the server's own text: an untranslated sentence beats a
 * swallowed one.
 *
 * `fieldLabel` is deliberately not used: the site already has this provider's
 * fields under their translated names, and repeating the English label inside
 * an Italian sentence is the bug this exists to end.
 */
export function storageErrorMessage(
    failure: { message: string; code?: string; params?: Record<string, string> } | null,
    t: Messages,
    fieldLabel: (name: string) => string,
): string | null {
    if (!failure) return null;
    if (!failure.code) return failure.message;

    const e = t.storage.errors;
    const p = failure.params ?? {};

    switch (failure.code) {
        case 'PROVIDER_UNKNOWN': return e.providerUnknown;
        case 'BUCKET_REQUIRED': return e.bucketRequired;
        case 'BUCKET_INVALID': return e.bucketInvalid;
        case 'ACCESS_KEY_REQUIRED': return e.accessKeyRequired;
        case 'FIELD_REQUIRED': return e.fieldRequired(fieldLabel(p.field ?? ''));
        case 'FIELD_NOT_ALLOWED': return e.fieldNotAllowed(fieldLabel(p.field ?? ''), p.value ?? '');
        case 'ENDPOINT_INVALID': return e.endpointInvalid(p.address ?? '');
        case 'ENDPOINT_SCHEME': return e.endpointScheme;
        case 'ENDPOINT_NOT_HTTPS': return e.endpointNotHttps;
        case 'ENDPOINT_WRONG_HOST': return e.endpointWrongHost(p.provider ?? '');
        case 'ENDPOINT_PRIVATE': return e.endpointPrivate;
        case 'QUOTA_INVALID': return e.quotaInvalid;
        case 'QUOTA_REQUIRED': return e.quotaRequired;
        case 'RETENTION_INVALID': return e.retentionInvalid(p.max ?? '');
        default: return failure.message;
    }
}
