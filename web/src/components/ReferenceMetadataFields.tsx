import {
    REFERENCE_ROLES,
    REFERENCE_ROLES_BY_KIND,
    type ReferenceRole,
    type SubjectKind,
} from '../api/types';
import { useT } from '../i18n';
import { Icon } from './icons';

/**
 * Provider-neutral controls shared by saved references and per-job overrides.
 *
 * `kind` narrows which tags are offered: a place is not asked about hair, an
 * artifact is not asked about armour. Left out — on a campaign or faction
 * picture, which may show anything — every tag stays on offer.
 */
export function ReferenceMetadataFields({
    roles,
    instruction,
    autoSelect,
    kind,
    takenRoles,
    disabled = false,
    showAutoSelect = false,
    onRolesChange,
    onInstructionChange,
    onAutoSelectChange,
}: {
    roles: ReferenceRole[];
    instruction: string;
    autoSelect?: boolean;
    kind?: SubjectKind;
    /**
     * Tags the sibling pictures of this same subject already claim.
     *
     * Passed only where several pictures of one subject are being tagged side by
     * side; a panel editing one picture on its own has no siblings and leaves it
     * out.
     */
    takenRoles?: ReferenceRole[];
    disabled?: boolean;
    showAutoSelect?: boolean;
    onRolesChange: (roles: ReferenceRole[]) => void;
    onInstructionChange: (instruction: string) => void;
    onAutoSelectChange?: (autoSelect: boolean) => void;
}) {
    const t = useT();

    function add(role: ReferenceRole) {
        if (role === 'whole_image') {
            onRolesChange(['whole_image']);
            return;
        }
        const next = [...roles.filter((current) => current !== 'whole_image' && current !== role), role];
        onRolesChange(REFERENCE_ROLES.filter((candidate) => next.includes(candidate)));
    }

    function remove(role: ReferenceRole) {
        // A reference with no contract is ambiguous. Keep the last tag selected
        // so the paid request cannot reach the backend in that state.
        if (roles.length === 1) return;
        const next = roles.filter((current) => current !== role);
        onRolesChange(REFERENCE_ROLES.filter((candidate) => next.includes(candidate)));
    }

    // Offered, not enforced: a tag saved before the picture was recatalogued
    // still shows as a chip above, it simply cannot be added again from here.
    // The same rule covers a tag another picture of this subject already holds —
    // it stops being offered, and a duplicate saved earlier stays a removable
    // chip rather than disappearing under the user.
    const offered = kind ? REFERENCE_ROLES_BY_KIND[kind] : REFERENCE_ROLES;
    const available = offered.filter((role) => !roles.includes(role)
        && !takenRoles?.includes(role));

    return (
        <div className="reference-metadata">
            <div className="reference-metadata__roles">
                <span className="reference-metadata__label">{t.references.tags}</span>
                <p className="settings-hint">{t.references.tagsHint}</p>
                <div className="reference-metadata__tag-picker">
                    <div className="reference-metadata__tags" aria-label={t.references.tags}>
                        {roles.map((role) => (
                            <span key={role} className="reference-metadata__tag" data-role={role}>
                                <span>{t.references.roleNames[role]}</span>
                                {roles.length > 1 && (
                                    <button
                                        type="button"
                                        disabled={disabled}
                                        aria-label={`${t.references.remove} ${t.references.roleNames[role]}`}
                                        onClick={() => remove(role)}
                                    >
                                        <Icon name="close" />
                                    </button>
                                )}
                            </span>
                        ))}
                    </div>
                    <label className="reference-metadata__add-tag">
                        <span className="visually-hidden">{t.references.addTag}</span>
                        <select
                            value=""
                            disabled={disabled || available.length === 0}
                            aria-label={t.references.addTag}
                            onChange={(event) => {
                                const role = event.currentTarget.value as ReferenceRole;
                                if (role) add(role);
                            }}
                        >
                            <option value="">＋ {t.references.addTag}</option>
                            {available.map((role) => (
                                <option key={role} value={role}>{t.references.roleNames[role]}</option>
                            ))}
                        </select>
                    </label>
                </div>
            </div>
            <label>
                <span>{t.references.instruction}</span>
                <textarea
                    rows={2}
                    maxLength={300}
                    value={instruction}
                    disabled={disabled}
                    placeholder={t.references.instructionPlaceholder}
                    onChange={(event) => onInstructionChange(event.currentTarget.value)}
                />
            </label>
            {showAutoSelect && (
                <div>
                    <button
                        type="button"
                        role="switch"
                        aria-checked={autoSelect ?? false}
                        className="reference-metadata__auto-select"
                        disabled={disabled}
                        onClick={() => onAutoSelectChange?.(!(autoSelect ?? false))}
                    >
                        <span className="reference-metadata__switch-track" aria-hidden="true">
                            <span />
                        </span>
                        <span>{t.references.autoSelect}</span>
                    </button>
                    {/* The switch reads like a choice about this generation and is
                        not one: it is the picture's own standing instruction, and
                        saying so is the difference between a feature people use
                        and one they never find. */}
                    <p className="settings-hint">{t.references.autoSelectHint}</p>
                </div>
            )}
        </div>
    );
}
