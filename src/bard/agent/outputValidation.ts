import type { AgentRunOptions } from './runtime';

/** Wrap a tool answer without truncating it, and report its row count. */
export function toolResultEnvelope(result: any): { content: string; count: number } {
    const results = result === null || result === undefined ? [] : Array.isArray(result) ? result : [result];
    return { content: JSON.stringify({ count: results.length, results }), count: results.length };
}

/** Inline the cacheable prefix on transports that cannot cache it separately. */
export function inlineCachedPrefix(options: AgentRunOptions): string {
    return options.cachedPrefix
        ? `${options.cachedPrefix.text}\n\n${options.userPrompt}`
        : options.userPrompt;
}

/** Top-level required JSON-schema keys missing from an answer. */
export function missingRequiredKeys(schema: any, parsed: Record<string, any>): string[] {
    const required: unknown = schema?.required;
    if (!Array.isArray(required)) return [];
    return required.filter((key): key is string => typeof key === 'string' && parsed[key] === undefined);
}

/** Required fields missing at any object or array depth. */
export function missingRequiredPaths(schema: any, value: unknown, path = ''): string[] {
    if (!schema || typeof schema !== 'object') return [];

    if (schema.type === 'array') {
        if (!Array.isArray(value) || !schema.items) return [];
        return value.flatMap((item, index) =>
            missingRequiredPaths(schema.items, item, `${path}[${index}]`)
        );
    }

    if (schema.type !== 'object' || !value || typeof value !== 'object' || Array.isArray(value)) {
        return [];
    }

    const record = value as Record<string, unknown>;
    const required = Array.isArray(schema.required)
        ? schema.required.filter((key: unknown): key is string => typeof key === 'string')
        : [];
    const missing = required
        .filter((key: string) => record[key] === undefined)
        .map((key: string) => path ? `${path}.${key}` : key);

    if (!schema.properties || typeof schema.properties !== 'object') return missing;
    for (const [key, childSchema] of Object.entries(schema.properties)) {
        if (record[key] === undefined) continue;
        const childPath = path ? `${path}.${key}` : key;
        missing.push(...missingRequiredPaths(childSchema, record[key], childPath));
    }
    return missing;
}

/** Semantic output checks shared by JSON and code-mode agents. */
export function validateAgentOutputContent(options: AgentRunOptions, output: any): string[] {
    const issues: string[] = [];
    if (options.minFieldLengths && output && typeof output === 'object') {
        for (const [field, min] of Object.entries(options.minFieldLengths)) {
            const value = (output as Record<string, any>)[field];
            if (typeof value === 'string' && value.length < min) {
                issues.push(
                    `Field "${field}" is only ${value.length} characters (minimum ${min}) — it looks like an empty `
                    + `placeholder ("${value.slice(0, 20)}"). Write the real, complete content for that field.`
                );
            }
        }
    }
    issues.push(...(options.outputValidator?.(output) || []));
    return issues;
}

/** The answer minus the marker that identified it as the final answer. */
export function withoutAction(parsed: Record<string, any>): Record<string, any> {
    const { action, ...rest } = parsed;
    return rest;
}
