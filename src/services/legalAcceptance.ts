import { db } from '../db/client';

/**
 * Register of the legal document acceptances.
 *
 * Two documents, and **they are not the same thing**:
 *
 *  - the **terms** are a contract, and they are accepted. With the Discord login
 *    already in place, an explicit click is far stronger evidence than a «by
 *    using it you accept» written at the bottom of the page;
 *  - the **privacy notice** is not accepted: under GDPR it is an *information*
 *    duty, not a contract. Making people tick «I accept the notice»
 *    confuses transparency with consent — which here is not even the legal
 *    basis used — and it is a practice the authorities consider unfair.
 *    So an **acknowledgement** is recorded, with a separate checkbox.
 *
 * The register is **append-only**: a new acceptance does not overwrite the
 * previous one. It exists so we can say *what* was accepted and *when*, and an
 * overwritten row would no longer say that.
 *
 * The IP address is not kept: it would be one more personal datum collected to
 * strengthen evidence that the timestamp and the Discord identity already give.
 */

/** `adult` is not a document but a declaration: «I am at least 18». Same register, same gate. */
export type LegalDocument = 'terms' | 'privacy' | 'adult';

/**
 * Current version of each document.
 *
 * ⚠️ **It has to be raised when the text changes substantially**, and only then:
 * raising it for a comma shows the modal to everyone again and teaches people to
 * click without reading, which is the opposite of the point.
 */
export const LEGAL_VERSIONS: Record<LegalDocument, string> = {
    // Terms raised for the AI Act (Art. 50): they now put a duty on whoever
    // publishes a generated picture of a real person outside the table, and on
    // whoever self-hosts. The privacy notice only gained a clarifying line —
    // no automated decisions, no biometrics — which changes no processing, so
    // it stays where it was rather than showing everybody the modal for nothing.
    //
    // Raised for BYOB. Two things changed that no comma could excuse. The
    // sub-processor list is different: Oracle no longer holds anybody's
    // recordings, and a party that was not there before — the storage provider
    // each table chooses — now does, under that table's own account. And
    // retention stopped being a promise we keep on everyone's behalf: an
    // administrator can lengthen it or switch it off, which moves a duty onto
    // the controller that the previous text said was ours. New recipient on one
    // side and a new duty on the other, so both documents go up.
    //
    // The pass before this one was the uploaded-pictures one: the terms gained
    // the rights warranty and the DSA Article 16 notice-and-action mechanism,
    // the privacy notice gained a category of data it had never named.
    //
    // Both raised on 27 December 2026: eighteen is the minimum age now, a voice is recorded
    // only after its owner says so, and the privacy notice names data it had left out.
    terms: '2026-12-27',
    privacy: '2026-12-27',
    // The age declared, not a date: it changes only if the threshold does.
    adult: '18',
};

export interface LegalStatus {
    document: LegalDocument;
    currentVersion: string;
    /** The version the user accepted, when they have accepted one. */
    acceptedVersion: string | null;
    acceptedAt: number | null;
    /** True when it is missing altogether or the document has changed since. */
    needsAcceptance: boolean;
}

interface AcceptanceRow {
    version: string;
    accepted_at: number;
}

export function latestAcceptance(userId: string, document: string): AcceptanceRow | undefined {
    return db.prepare(`
        SELECT version, accepted_at FROM legal_acceptances
        WHERE discord_user_id = ? AND document = ?
        ORDER BY accepted_at DESC, id DESC LIMIT 1
    `).get(userId, document) as AcceptanceRow | undefined;
}

export function legalStatusFor(userId: string): LegalStatus[] {
    return (Object.keys(LEGAL_VERSIONS) as LegalDocument[]).map(document => {
        const current = LEGAL_VERSIONS[document];
        const row = latestAcceptance(userId, document);
        return {
            document,
            currentVersion: current,
            acceptedVersion: row?.version ?? null,
            acceptedAt: row?.accepted_at ?? null,
            needsAcceptance: row?.version !== current,
        };
    });
}

/** True when the user still has to accept or re-accept something. */
export function needsLegalAcceptance(userId: string): boolean {
    return legalStatusFor(userId).some(status => status.needsAcceptance);
}

/**
 * Records the acceptance of the **current** versions.
 *
 * The version does not come from the client: the server decides it. Otherwise a
 * caller could declare having accepted a version they never saw, and the
 * register would be worth about as much as a sticky note.
 */
export function recordLegalAcceptance(userId: string, documents: LegalDocument[]): void {
    const now = Date.now();
    const insert = db.prepare(`
        INSERT INTO legal_acceptances (discord_user_id, document, version, accepted_at)
        VALUES (?, ?, ?, ?)
    `);
    const tx = db.transaction(() => {
        for (const document of documents) {
            insert.run(userId, document, LEGAL_VERSIONS[document], now);
        }
    });
    tx();
}

/** True when this person has declared, on Discord or in the web app, that they are 18 or older. */
export function hasDeclaredAdult(userId: string): boolean {
    return latestAcceptance(userId, 'adult')?.version === LEGAL_VERSIONS.adult;
}

/** One line of the register, for an entry that is not one of the documents above. */
export function appendAcceptance(userId: string, document: string, version: string): void {
    db.prepare(`INSERT INTO legal_acceptances (discord_user_id, document, version, accepted_at)
        VALUES (?, ?, ?, ?)`).run(userId, document, version, Date.now());
}
