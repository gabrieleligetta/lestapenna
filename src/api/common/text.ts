import { BadRequestException } from '@nestjs/common';

/**
 * The trim-and-cap every writing controller does to a text field.
 *
 * It was written out four times — `characters.controller.ts` as
 * `parseText`/`parseOptionalText`, `guilds.controller.ts` and
 * `table.controller.ts` as `parseName` — with the same two messages copied
 * across. The callers keep their own names and their own maximums; only the
 * check lives here.
 */

/** A required trimmed string, at most `max` characters. */
export function requiredText(raw: unknown, field: string, max: number): string {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (value.length === 0) throw new BadRequestException(`${field} must not be empty`);
    if (value.length > max) throw new BadRequestException(`${field} must be at most ${max} characters`);
    return value;
}

/** The same cap without the emptiness check: absent, blank or non-string all give `''`. */
export function optionalText(raw: unknown, field: string, max: number): string {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (value.length > max) throw new BadRequestException(`${field} must be at most ${max} characters`);
    return value;
}
