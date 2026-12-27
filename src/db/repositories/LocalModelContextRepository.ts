import { db } from '../client';

export type LocalContextSource = 'ladder' | 'session-verify';

export interface LocalModelContext {
    node_key: string;
    model: string;
    usable_context: number;
    architectural_context: number | null;
    ollama_version: string | null;
    measured_at: number;
    source: LocalContextSource;
}

export const localModelContextRepository = {
    get: (nodeKey: string, model: string): LocalModelContext | null =>
        db.prepare('SELECT * FROM local_model_context WHERE node_key = ? AND model = ?')
            .get(nodeKey, model) as LocalModelContext | undefined ?? null,

    list: (): LocalModelContext[] =>
        db.prepare('SELECT * FROM local_model_context ORDER BY node_key, model').all() as LocalModelContext[],

    /**
     * Records a measurement, refusing to lower a full sweep with a session's own reading.
     *
     * The two sources are not comparable. `ladder` runs out of session on an idle GPU and finds
     * what the node can do; `session-verify` is whatever a run settled for at the moment it
     * loaded the model, which may have been while Whisper was holding VRAM. Letting the second
     * overwrite a higher first would make one contended session permanently shrink the node.
     *
     * A `ladder` result always wins: it is the authoritative one, in both directions, because a
     * re-sweep is how a genuine change (new GPU, new quantisation, new Ollama) gets recorded.
     */
    save: (entry: Omit<LocalModelContext, 'measured_at'> & { measured_at?: number }): void => db.transaction((): void => {
        const existing = localModelContextRepository.get(entry.node_key, entry.model);
        if (existing
            && entry.source === 'session-verify'
            && existing.source === 'ladder'
            && existing.usable_context >= entry.usable_context) {
            return;
        }

        db.prepare(`
            INSERT INTO local_model_context (node_key, model, usable_context, architectural_context, ollama_version, measured_at, source)
            VALUES (@node_key, @model, @usable_context, @architectural_context, @ollama_version, @measured_at, @source)
            ON CONFLICT(node_key, model) DO UPDATE SET
                usable_context = excluded.usable_context,
                architectural_context = excluded.architectural_context,
                ollama_version = excluded.ollama_version,
                measured_at = excluded.measured_at,
                source = excluded.source
        `).run({
            node_key: entry.node_key,
            model: entry.model,
            usable_context: entry.usable_context,
            architectural_context: entry.architectural_context ?? null,
            ollama_version: entry.ollama_version ?? null,
            measured_at: entry.measured_at ?? Date.now(),
            source: entry.source
        });
    }).immediate(),

    forget: (nodeKey: string, model: string): void => {
        db.prepare('DELETE FROM local_model_context WHERE node_key = ? AND model = ?').run(nodeKey, model);
    }
};
