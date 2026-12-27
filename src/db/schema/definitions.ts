/**
 * Declarative SQLite schema, kept separate from the migration engine.
 * Statement order and text are part of the fresh-database contract.
 */
/** 48 tables. */
export const TABLES: string[] = [
    /*
     * On-demand AI work, from the click to the outcome.
     *
     * It exists because a paid action used to live inside an HTTP request and a
     * process-local `Map`: a dropped connection, a closed tab or a redeploy threw
     * away work the table had already been charged for, and left nowhere to read
     * that it had happened. A row here is created before the provider is called
     * and outlives the request, the browser and the container.
     *
     * Two invariants are worth stating because the columns encode them:
     *
     *  - **A retry is only ever free.** `attempts`/`next_attempt_at` exist for
     *    one case: the provider could not be reached at all — a 5xx, a 429 that
     *    is not an exhausted quota, a socket that died — where nothing was
     *    charged because nothing answered. The runner refuses to retry any row
     *    with a `usage_run_id`, and only kinds that declare themselves safe to
     *    re-run opt in. Everything else still fails visibly: repeating a call
     *    that *did* answer would be a second charge on somebody's own account.
     *  - **`usage_run_id IS NOT NULL` means the provider was paid**, because it
     *    is written the moment the call returns and before anything else. It is
     *    also the only link to the money: the ledger stays `ai_usage_log`, and a
     *    copy of the cost here would be a second figure free to disagree with it.
     */
    `CREATE TABLE IF NOT EXISTS ai_job (
        id TEXT PRIMARY KEY,
        campaign_id INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN (
            'image', 'scene', 'appearance', 'quest-audit', 'character-bio', 'ask',
            'embedding-reindex', 'rag-sweep', 'faction-rebuild')),
        -- 'campaign' is the target of a quest audit. No NULLs on purpose: SQLite
        -- treats NULLs as distinct in a unique index, so a nullable target would
        -- quietly disable the one-active-job rule for exactly the kind that has
        -- no entity.
        target_type TEXT NOT NULL CHECK(target_type IN (
            'npc', 'location', 'character', 'artifact', 'monster', 'campaign')),
        -- The public short id, never the internal row id: it is what the URL
        -- carries, what the prompt builder looks entities up by, and the only one
        -- of the two that survives a merge without silently retargeting the job.
        target_key TEXT NOT NULL,
        -- The name as it read when the work was asked for, so the notification can
        -- say "Astrid Foe" without resolving an entity that may since be gone.
        target_label TEXT,
        requested_by TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN (
            'queued', 'running', 'awaiting_review', 'succeeded', 'discarded', 'cancelled', 'failed', 'expired')),
        -- The exact input. The runner executes after the HTTP response has been
        -- sent, so mode, prompt, framing and chosen references have to be durable.
        params_json TEXT NOT NULL,
        -- How many times the provider was unreachable for this row, and when it
        -- is due again. Both stay 0/NULL for the kinds that never retry.
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER,
        result_json TEXT,
        -- Columns rather than fields inside result_json: the sweeper deletes these
        -- objects in plain SQL, and json_extract in a janitor is how orphans start.
        result_original_key TEXT,
        result_display_key TEXT,
        error_kind TEXT CHECK(error_kind IS NULL OR error_kind IN (
            'refused', 'reference', 'not_configured', 'provider', 'storage', 'interrupted', 'internal')),
        error_message TEXT,
        provider TEXT,
        model TEXT,
        -- The only trace of a call whose model has no published price: in that
        -- case nothing is written to ai_usage_log at all.
        pricing_available INTEGER,
        usage_run_id TEXT,
        -- NULL means the requester has not seen the outcome yet. One column and
        -- not a per-user table because the bell shows a person their own work.
        seen_at INTEGER,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        -- Only for a result waiting to be accepted; days, not minutes, because
        -- the bytes are already paid for and sitting in a bucket.
        expires_at INTEGER,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS ai_usage_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        guild_id TEXT,
        campaign_id INTEGER,
        phase TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        input_price_per_million REAL,
        output_price_per_million REAL,
        cached_input_price_per_million REAL,
        cost_usd REAL NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
    , cost_eur REAL, usd_per_eur REAL, exchange_rate_source TEXT, exchange_rate_date TEXT, exchange_rate_fetched_at INTEGER, pricing_source TEXT)`,
    `CREATE TABLE IF NOT EXISTS artifact_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL,
        artifact_name TEXT NOT NULL,
        session_id TEXT,
        event_type TEXT, -- 'DISCOVERY', 'ACTIVATION', 'CURSE_REVEAL', 'DESTRUCTION', 'TRANSFER', 'OBSERVATION', 'MANUAL_UPDATE'
        description TEXT NOT NULL,
        timestamp INTEGER,
        is_manual INTEGER DEFAULT 0, entity_id INTEGER,
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS "artifacts" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        effects TEXT,                    -- Cosa fa l'artefatto
        is_cursed INTEGER DEFAULT 0,     -- Flag maledizione
        curse_description TEXT,          -- Descrizione maledizione
        owner_type TEXT,                 -- PC, NPC, FACTION, LOCATION, NONE
        owner_id INTEGER,                -- FK dinamica
        owner_name TEXT,                 -- Denormalizzato
        location_macro TEXT,             -- Dove si trova
        location_micro TEXT,
        faction_id INTEGER,              -- FK a factions
        status TEXT DEFAULT 'FUNZIONANTE', -- FUNZIONANTE, DISTRUTTO, PERDUTO, SIGILLATO, DORMIENTE
        first_session_id TEXT,
        last_updated DATETIME DEFAULT CURRENT_TIMESTAMP,
        rag_sync_needed INTEGER DEFAULT 0,
        is_manual INTEGER DEFAULT 0,
        short_id TEXT, manual_description TEXT, aliases TEXT,
        UNIQUE(campaign_id, name COLLATE NOCASE),
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS ask_conversations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            campaign_id INTEGER NOT NULL,
            user_id TEXT NOT NULL,
            title TEXT NOT NULL,
            shared INTEGER NOT NULL DEFAULT 0 CHECK(shared IN (0, 1)),
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
        )`,
    `CREATE TABLE IF NOT EXISTS ask_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    cost_usd REAL,
    cost_eur REAL,
    provider TEXT,
    model TEXT,
    FOREIGN KEY(conversation_id) REFERENCES ask_conversations(id) ON DELETE CASCADE
)`,
    `CREATE TABLE IF NOT EXISTS atlas_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL,
        macro_location TEXT,
        micro_location TEXT,
        description TEXT NOT NULL,
        event_type TEXT, -- 'OBSERVATION', 'EVENT', 'MANUAL_UPDATE'
        session_id TEXT,
        timestamp INTEGER, is_manual INTEGER DEFAULT 0,
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS bestiary (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    status TEXT DEFAULT 'ALIVE', -- ALIVE, DEFEATED, FLED
    session_id TEXT, -- Sessione in cui è stato incontrato
    last_seen INTEGER, description TEXT, abilities TEXT, weaknesses TEXT, resistances TEXT, notes TEXT, first_session_id TEXT, rag_sync_needed INTEGER DEFAULT 0, variants TEXT, is_manual INTEGER DEFAULT 0, short_id TEXT, manual_description TEXT, -- Timestamp ultimo avvistamento
    FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
)`,
    `CREATE TABLE IF NOT EXISTS bestiary_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL,
        monster_name TEXT NOT NULL,
        session_id TEXT,
        event_type TEXT, -- 'ENCOUNTER', 'OBSERVATION', 'AUTOPSY', 'MANUAL_UPDATE'
        description TEXT NOT NULL,
        timestamp INTEGER, is_manual INTEGER DEFAULT 0, entity_id INTEGER,
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS campaign_members (
        campaign_id INTEGER NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'PLAYER' CHECK(role IN ('MASTER', 'PLAYER')),
        added_at INTEGER,
        recap_email TEXT,
        seat_model_version INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (campaign_id, user_id),
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS campaigns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    name TEXT NOT NULL,
    is_active INTEGER DEFAULT 0,
    created_at INTEGER
, current_location TEXT, current_macro_location TEXT, current_micro_location TEXT, current_year INTEGER, allow_auto_character_update INTEGER DEFAULT 0, last_session_number INTEGER DEFAULT 0, party_alignment_moral TEXT DEFAULT 'NEUTRALE', party_alignment_ethical TEXT DEFAULT 'NEUTRALE', party_moral_score INTEGER DEFAULT 0, party_ethical_score INTEGER DEFAULT 0, language TEXT, embedding_model TEXT, embedding_dimension INTEGER, embedding_confirmed_at INTEGER, embedding_confirmed_by TEXT, art_direction TEXT, tarot_arcana TEXT, card_ground INTEGER, cover_object_key TEXT, cover_thumbnail_key TEXT, cover_updated_at INTEGER, expected_players INTEGER, cmd_channel_id TEXT, summary_channel_id TEXT)`,
    `CREATE TABLE IF NOT EXISTS character_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id INTEGER NOT NULL,
    character_name TEXT NOT NULL,
    session_id TEXT,
    event_type TEXT, -- 'BACKGROUND', 'TRAUMA', 'RELATIONSHIP', 'ACHIEVEMENT', 'GOAL_CHANGE'
    description TEXT NOT NULL,
    timestamp INTEGER, is_manual INTEGER DEFAULT 0, moral_weight INTEGER DEFAULT 0, ethical_weight INTEGER DEFAULT 0, faction_id INTEGER REFERENCES factions(id) ON DELETE SET NULL,
    FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
)`,
    /*
     * The player characters, several per player and campaign.
     *
     * It used to be `PRIMARY KEY (user_id, campaign_id)` — one sheet each, for
     * ever. That made a guest character and a character's death the same
     * impossibility, and the only way through was to rename the sheet, which
     * rewrote retroactively who the previous character had been.
     *
     * What replaces the old key is `idx_characters_active`: a partial unique
     * index over the ACTIVE rows, so **one active character per player and
     * campaign** is still guaranteed by the database rather than by the code
     * that writes to it. The rest of the rows are that player's past, readable
     * and no longer at the table.
     *
     * **Two identifiers, and they are not interchangeable** — the same split
     * every other drawable entity already has:
     *
     *  - `id` is the row. `faction_affiliations.entity_id` and
     *    `entity_media.entity_key` address a character by it. It is the
     *    pre-existing `rowid`, carried across by the rebuild so the affiliations
     *    keep pointing at the character they always did.
     *  - `short_id` is the public one — the URL, `#xxxxx` at the table,
     *    `entity_profile.entity_key`, `reference_preset.entity_key`. Characters
     *    were the one species without it, and that exception is why the same
     *    character was filed under a Discord id here and a row id there.
     */
    `CREATE TABLE IF NOT EXISTS characters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    short_id TEXT,
    user_id TEXT NOT NULL,
    campaign_id INTEGER NOT NULL,
    character_name TEXT,
    race TEXT,
    class TEXT,
    description TEXT, rag_sync_needed INTEGER DEFAULT 0, last_synced_history_id INTEGER DEFAULT 0, is_manual INTEGER DEFAULT 0, foundation_description TEXT, alignment_moral TEXT, alignment_ethical TEXT, email TEXT, moral_score INTEGER DEFAULT 0, ethical_score INTEGER DEFAULT 0, manual_description TEXT,
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE', 'INACTIVE', 'RETIRED', 'DEAD')),
    retired_at INTEGER,
    FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
)`,
    /*
     * The verbatim `$ask` exchanges.
     *
     * `guild_id` and `user_id` are not there to query by: they are there so the
     * rows can be *deleted*. Keyed on the channel alone, this table was
     * unreachable from any erasure — neither «forget me» nor «the bot was
     * removed from this server» could find its own rows in it, while it holds
     * the most literal personal data in the database.
     */
    `CREATE TABLE IF NOT EXISTS chat_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    timestamp INTEGER
, guild_id TEXT, user_id TEXT)`,
    `CREATE TABLE IF NOT EXISTS config (
    key TEXT PRIMARY KEY,
    value TEXT
)`,
    `CREATE TABLE IF NOT EXISTS entity_media (
        id TEXT PRIMARY KEY,
        campaign_id INTEGER NOT NULL,
        entity_type TEXT NOT NULL CHECK(entity_type IN (
            'npc', 'location', 'character', 'artifact', 'monster')),
        entity_key TEXT NOT NULL,
        display_object_key TEXT NOT NULL,
        thumbnail_object_key TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        focal_x REAL NOT NULL DEFAULT 50 CHECK(focal_x >= 0 AND focal_x <= 100),
        focal_y REAL NOT NULL DEFAULT 50 CHECK(focal_y >= 0 AND focal_y <= 100),
        alt_text TEXT,
        -- 'upload' | 'ai'. The is_manual guard for media: a picture put there by
        -- hand is never replaced by a generated one without an explicit action.
        source TEXT NOT NULL DEFAULT 'upload',
        -- 'auto' | 'prompt' | 'mixed', and the two prompts behind a generated
        -- image: what reached the provider, and what the person actually typed.
        -- The second is the one worth showing back, editing and running again —
        -- keeping only the expanded one would dissolve the human request into
        -- machine prose and make "generate it again the same way" impossible.
        generation_mode TEXT,
        generation_prompt TEXT,
        generation_user_prompt TEXT,
        -- The complete provider-neutral request and this picture's defaults
        -- when it is used as a visual reference in a later generation.
        generation_request_json TEXT,
        reference_roles_json TEXT,
        reference_instruction TEXT,
        reference_auto_select INTEGER NOT NULL DEFAULT 0,
        -- 1 on a multi-view reference sheet: the picture generated to be drawn
        -- FROM rather than looked at. A scene prefers it over the card's
        -- portrait; the card never shows it.
        is_reference_sheet INTEGER NOT NULL DEFAULT 0,
        -- Exactly one row per entity carries a 1: the picture the sheet shows.
        -- The rest are the gallery, and are still drawn from as references.
        is_primary INTEGER NOT NULL DEFAULT 1,
        uploaded_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )`,
    /*
     * What an entity looks like, and how it behaves — mined from the campaign's
     * own material and kept as structured traits rather than prose.
     *
     * It exists because a picture drawn straight from a chat answer is a picture
     * of an invention: asked to describe an NPC whose records hold no physical
     * detail, a model will supply one. Here every trait carries the evidence it
     * came from, a trait with no evidence is dropped before it is ever stored,
     * and what a person edits by hand (`is_manual`) is never overwritten.
     *
     * `appearance_json` is the part the image prompt is assembled from, field by
     * field, so nothing can paraphrase "white hair" away between the record and
     * the drawing. `appearance_text` is the same content rendered for a reader.
     */
    `CREATE TABLE IF NOT EXISTS entity_profile (
        id TEXT PRIMARY KEY,
        campaign_id INTEGER NOT NULL,
        entity_type TEXT NOT NULL CHECK(entity_type IN (
            'npc', 'location', 'character', 'artifact', 'monster')),
        -- The public short id, the one in the URL — not the internal row id.
        entity_key TEXT NOT NULL,
        appearance_json TEXT,
        appearance_text TEXT,
        personality_text TEXT,
        -- Per trait: what was said, where, and in which session.
        evidence_json TEXT,
        confidence TEXT CHECK(confidence IS NULL OR confidence IN ('HIGH', 'MEDIUM', 'LOW')),
        is_manual INTEGER NOT NULL DEFAULT 0,
        -- Which fields a person filled in by hand, as a JSON array of paths.
        -- Per field rather than per record so that writing one line yourself
        -- does not freeze the whole dossier: a later analysis fills what you
        -- left alone and keeps what you wrote.
        manual_fields TEXT,
        provider TEXT,
        model TEXT,
        generated_at INTEGER,
        -- Set when a session later than the analysis mentions the entity: the
        -- dossier says so, and still never spends anything on its own.
        stale_since_session_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(campaign_id, entity_type, entity_key),
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )`,
    /*
     * Pictures handed to the image model as references.
     *
     * Three scopes, because the look of a portrait comes from three places that
     * are not the same record: the campaign's art direction (the gallery should
     * look like one world), a faction's livery (Astrid wears the armour of the
     * Dame di Ferro because of who she serves, and that armour is described on
     * the faction), and the entity's own accepted portrait — attached back on a
     * regeneration so the face survives it.
     *
     * Deliberately not `entity_media`: that table holds one row per entity and
     * its CHECK has no room for a faction or a whole campaign.
     */
    `CREATE TABLE IF NOT EXISTS reference_image (
        id TEXT PRIMARY KEY,
        campaign_id INTEGER NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('campaign', 'faction', 'entity')),
        -- Empty for 'campaign'; the faction short id, or "<type>:<short id>".
        scope_key TEXT NOT NULL DEFAULT '',
        object_key TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        label TEXT,
        roles_json TEXT,
        instruction TEXT,
        auto_select INTEGER NOT NULL DEFAULT 1,
        uploaded_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )`,
    /*
     * A picture of the campaign that belongs to no one entity.
     *
     * A scene has several subjects and therefore no owner: «Remi finds Kishot in
     * the Nosocomio» is not a portrait of Remi any more than it is one of the
     * room. `entity_media` cannot hold it — its CHECK admits four species and a
     * scene is none of them, and widening that would make every portrait query
     * start by excluding scenes.
     *
     * What it is *of* is recorded separately, in `campaign_media_subject`, and
     * derived from the names the description pointed at. That is what lets a
     * gallery answer «show me everything with Kishot in it» without reading a
     * JSON blob per row.
     */
    `CREATE TABLE IF NOT EXISTS campaign_media (
        id TEXT PRIMARY KEY,
        campaign_id INTEGER NOT NULL,
        title TEXT,
        display_object_key TEXT NOT NULL,
        thumbnail_object_key TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        -- What the person typed, and the whole provider-neutral request, so a
        -- scene can be drawn again exactly or with one word changed.
        prompt TEXT,
        generation_request_json TEXT,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )`,
    /*
     * Who and what a scene shows.
     *
     * One row per subject named in the description, written when the scene is
     * kept. A separate table and not a JSON column because the only question
     * anybody asks of it — «every picture with Kishot in it» — is a join, and a
     * gallery that answered it by parsing a blob per row would stop working at
     * the size where a gallery starts being useful.
     */
    `CREATE TABLE IF NOT EXISTS campaign_media_subject (
        media_id TEXT NOT NULL,
        entity_type TEXT NOT NULL CHECK(entity_type IN (
            'npc', 'location', 'character', 'artifact', 'faction', 'monster')),
        entity_key TEXT NOT NULL,
        name TEXT NOT NULL,
        PRIMARY KEY (media_id, entity_type, entity_key),
        FOREIGN KEY(media_id) REFERENCES campaign_media(id) ON DELETE CASCADE
    )`,
    /*
     * A selection of references, saved under a name.
     *
     * `reference_image.auto_select` already remembers how *one* picture should
     * be used — always, with these tags — and that covers a subject whose look
     * is settled. What it cannot do is carry the same arrangement onto a
     * different subject: «the face from this, the palette from that» is a recipe,
     * and a recipe belongs to the table rather than to any one entity.
     *
     * The entries are a `ReferenceSelection[]` — the exact shape
     * `normalizeReferenceSelections` already validates — so applying a preset
     * needs no resolution code of its own, and an id that no longer resolves is
     * dropped the same way a saved request's is.
     */
    `CREATE TABLE IF NOT EXISTS reference_preset (
        id TEXT PRIMARY KEY,
        campaign_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        -- Whose look this is. NULL is a free-standing recipe — a house style, a
        -- lighting setup — that belongs to the table rather than to a subject.
        -- Set, it is one of that subject's looks, and becomes mentionable as
        -- @Astrid-Foe-Pigiama beside the subject's own @Astrid-Foe.
        entity_type TEXT CHECK(entity_type IN ('npc', 'location', 'character', 'artifact')),
        entity_key TEXT,
        entries_json TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(campaign_id, name),
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )`,
    /*
     * A picture handed to one generation only.
     *
     * It is durable because the generation itself is a durable asynchronous
     * job: keeping these bytes in a process Map made a queued job lose its
     * selected reference on every restart. The janitor deletes expired objects
     * and rows, while `job_id` prevents one scratch upload being reused by two
     * paid requests.
     */
    `CREATE TABLE IF NOT EXISTS image_reference_scratch (
        id TEXT PRIMARY KEY,
        campaign_id INTEGER NOT NULL,
        object_key TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        label TEXT,
        roles_json TEXT,
        instruction TEXT,
        uploaded_by TEXT NOT NULL,
        job_id TEXT,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
        FOREIGN KEY(job_id) REFERENCES ai_job(id) ON DELETE SET NULL
    )`,
    `CREATE TABLE IF NOT EXISTS faction_affiliations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        faction_id INTEGER NOT NULL,
        entity_type TEXT NOT NULL,   -- 'npc', 'location', 'pc'
        entity_id INTEGER NOT NULL,
        role TEXT DEFAULT 'MEMBER',  -- LEADER, MEMBER, ALLY, ENEMY, CONTROLLED
        joined_session_id TEXT,      -- Quando è entrato
        is_active INTEGER DEFAULT 1, -- Affiliazione ancora attiva?
        notes TEXT,
        is_manual INTEGER NOT NULL DEFAULT 0, -- set by a person: ingestion never changes or ends it
        UNIQUE(faction_id, entity_type, entity_id),
        FOREIGN KEY(faction_id) REFERENCES factions(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS faction_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL,
        faction_name TEXT NOT NULL,
        session_id TEXT,
        event_type TEXT, -- 'REPUTATION_CHANGE', 'MEMBER_JOIN', 'MEMBER_LEAVE', 'CONFLICT', 'ALLIANCE', 'DISSOLUTION'
        description TEXT NOT NULL,
        timestamp INTEGER,
        is_manual INTEGER DEFAULT 0, reputation_change_value INTEGER DEFAULT 0, moral_weight INTEGER DEFAULT 0, ethical_weight INTEGER DEFAULT 0, entity_id INTEGER,
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS faction_reputation (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL,
        faction_id INTEGER NOT NULL,
        reputation TEXT DEFAULT 'NEUTRALE', -- OSTILE, DIFFIDENTE, FREDDO, NEUTRALE, CORDIALE, AMICHEVOLE, ALLEATO
        last_updated DATETIME DEFAULT CURRENT_TIMESTAMP, reputation_score INTEGER DEFAULT 0,
        UNIQUE(campaign_id, faction_id),
        FOREIGN KEY(faction_id) REFERENCES factions(id) ON DELETE CASCADE,
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS factions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        type TEXT DEFAULT 'GENERIC', -- PARTY, GUILD, KINGDOM, CULT, ORGANIZATION, GENERIC
        leader_npc_id INTEGER,       -- FK opzionale a npc_dossier
        headquarters_location_id INTEGER, -- FK opzionale a location_atlas
        status TEXT DEFAULT 'ACTIVE', -- ACTIVE, DISBANDED, DESTROYED
        is_party INTEGER DEFAULT 0,  -- Flag per fazione party (solo 1 per campagna)
        first_session_id TEXT,
        last_updated DATETIME DEFAULT CURRENT_TIMESTAMP,
        rag_sync_needed INTEGER DEFAULT 0,
        is_manual INTEGER DEFAULT 0,
        short_id TEXT, alignment_moral TEXT, alignment_ethical TEXT, moral_score INTEGER DEFAULT 0, ethical_score INTEGER DEFAULT 0, manual_description TEXT, aliases TEXT,
        -- 1 once the starting alignment label has been turned into an INITIAL_ALIGNMENT
        -- event (maintenance/factionAlignmentSeed.ts). New rows are born seeded.
        alignment_seeded INTEGER NOT NULL DEFAULT 1,
        UNIQUE(campaign_id, name),
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS inventory (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id INTEGER NOT NULL,
    item_name TEXT NOT NULL,
    quantity INTEGER DEFAULT 1,
    acquired_at INTEGER,
    last_updated INTEGER, session_id TEXT, description TEXT, notes TEXT, rag_sync_needed INTEGER DEFAULT 0, is_manual INTEGER DEFAULT 0, short_id TEXT, manual_description TEXT, category TEXT NOT NULL DEFAULT 'OTHER',
    FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
)`,
    `CREATE TABLE IF NOT EXISTS inventory_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL,
        item_name TEXT NOT NULL,
        session_id TEXT,
        event_type TEXT, -- 'LOOT', 'USE', 'DAMAGE', 'SALE', 'MANUAL_UPDATE'
        description TEXT NOT NULL,
        timestamp INTEGER, is_manual INTEGER DEFAULT 0, entity_id INTEGER,
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS knowledge_fragments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id INTEGER NOT NULL,
    session_id TEXT,
    content TEXT NOT NULL,
    embedding_model TEXT NOT NULL,
    vector_dimension INTEGER,
    start_timestamp INTEGER,
    created_at INTEGER, macro_location TEXT, micro_location TEXT, associated_npcs TEXT, associated_npc_ids TEXT, associated_entity_ids TEXT, embedding BLOB,
    FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
)`,
    /*
     * Durable outbox for RAG writes produced during finalization.
     *
     * Domain/entity generation only writes text here. RAG_SYNCED embeds the
     * whole outbox after the large chat model is no longer needed, then applies
     * it to knowledge_fragments. The pipeline can therefore resume after a
     * provider, companion or process failure without regenerating vectors one
     * event at a time or publishing a session with incomplete memory.
     */
    `CREATE TABLE IF NOT EXISTS rag_sync_staging (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id INTEGER NOT NULL,
    pipeline_session_id TEXT NOT NULL,
    target_session_id TEXT NOT NULL,
    source_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('session', 'snapshot')),
    content TEXT NOT NULL,
    replace_header TEXT,
    start_timestamp INTEGER NOT NULL,
    macro_location TEXT,
    micro_location TEXT,
    associated_npcs TEXT NOT NULL DEFAULT '[]',
    associated_entity_ids TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    embedding BLOB,
    embedding_model TEXT,
    UNIQUE(pipeline_session_id, source_key),
    FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
)`,
    `CREATE TABLE IF NOT EXISTS legal_acceptances (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        discord_user_id TEXT NOT NULL,
        document TEXT NOT NULL,
        version TEXT NOT NULL,
        accepted_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS "location_atlas" (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id INTEGER NOT NULL,
    macro_location TEXT NOT NULL,
    micro_location TEXT NOT NULL,
    description TEXT,
    last_updated DATETIME DEFAULT CURRENT_TIMESTAMP, rag_sync_needed INTEGER DEFAULT 0, first_session_id TEXT, last_updated_session_id TEXT, is_manual INTEGER DEFAULT 0, short_id TEXT, manual_description TEXT,
    UNIQUE(campaign_id, macro_location, micro_location)
, FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE)`,
    `CREATE TABLE IF NOT EXISTS location_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id INTEGER NOT NULL,
    location TEXT,
    macro_location TEXT,
    micro_location TEXT,
    session_date TEXT,
    timestamp INTEGER, session_id TEXT, reason TEXT, is_manual INTEGER DEFAULT 0, short_id TEXT,
    FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
)`,
    /*
     * The models offered in the settings selects, refreshed periodically.
     *
     * It is a **cache, not a source of truth**: it can be emptied and rebuilt at
     * any time, and when it is empty the curated list committed in
     * `bard/ai/modelCatalog.ts` takes over. That is what keeps an instance
     * without network — a self-hoster behind a firewall — with a working
     * settings page instead of an empty select.
     *
     * `kind` separates two different billing units that must never be confused:
     * `text` is priced per token, `transcription` per minute of audio.
     */
    `CREATE TABLE IF NOT EXISTS model_catalog (
    provider TEXT NOT NULL,
    model_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    label TEXT,
    tiers TEXT NOT NULL DEFAULT '[]',
    input_per_million REAL,
    output_per_million REAL,
    cached_input_per_million REAL,
    per_minute_usd REAL,
    per_image_usd REAL,
    context_tokens INTEGER,
    max_output_tokens INTEGER,
    release_date TEXT,
    recommended_for TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL,
    refreshed_at INTEGER NOT NULL,
    PRIMARY KEY (provider, model_id, kind)
)`,
    /*
     * How much context a model on a table's own Ollama node was **measured** to
     * hold, by loading it and reading how much landed on the GPU.
     *
     * It exists because neither number the code had was capacity. The agentic
     * loop asked for a hardcoded 32768, and the ceiling it applied came from the
     * GGUF metadata, which describes the architecture and knows nothing about
     * the card. Measured on a 16GB RTX 5060 Ti: Qwen3.5-9B holds 131072 and
     * Gemma-4-12B the full 262144 — four to eight times what was being asked
     * for. The arithmetic alternative was tried and is not usable: the KV-cache
     * formula overestimates Qwen3.5 by 4x because Ollama quantizes the cache on
     * its own, and cannot be evaluated at all for Gemma, whose metadata omits
     * head_count_kv.
     *
     * A cache, like model_catalog: empty means "never measured", and the code
     * falls back to the constant it used before. Nothing here is required.
     *
     * `ollama_version` is not decorative. It was an Ollama upgrade that changed
     * the KV-cache defaults and made the formula wrong in the first place, so a
     * measurement taken on another version is re-verified rather than believed.
     *
     * `source` keeps two very different measurements apart: `ladder` is the full
     * sweep run out of session, on an idle GPU; `session-verify` is what a run
     * settled for when it loaded the model for real — possibly while Whisper was
     * holding VRAM. The second must never overwrite a higher first.
     */
    `CREATE TABLE IF NOT EXISTS local_model_context (
    node_key TEXT NOT NULL,
    model TEXT NOT NULL,
    usable_context INTEGER NOT NULL,
    architectural_context INTEGER,
    ollama_version TEXT,
    measured_at INTEGER NOT NULL,
    source TEXT NOT NULL,
    PRIMARY KEY (node_key, model)
)`,
    `CREATE TABLE IF NOT EXISTS "npc_dossier" (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    role TEXT, -- Es. "Locandiere", "Guardia", "Villain"
    description TEXT,
    status TEXT DEFAULT 'ALIVE', -- ALIVE, DEAD, MISSING
    last_seen_location TEXT, -- Link opzionale al luogo
    last_updated DATETIME DEFAULT CURRENT_TIMESTAMP, rag_sync_needed INTEGER DEFAULT 0, aliases TEXT, first_session_id TEXT, last_updated_session_id TEXT, is_manual INTEGER DEFAULT 0, short_id TEXT, alignment_moral TEXT, alignment_ethical TEXT, moral_score INTEGER DEFAULT 0, ethical_score INTEGER DEFAULT 0, manual_description TEXT,
    UNIQUE(campaign_id, name COLLATE NOCASE)
, FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE)`,
    `CREATE TABLE IF NOT EXISTS npc_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id INTEGER NOT NULL,
    npc_name TEXT NOT NULL,
    session_id TEXT,
    event_type TEXT, -- 'REVELATION', 'BETRAYAL', 'DEATH', 'ALLIANCE', 'STATUS_CHANGE'
    description TEXT NOT NULL,
    timestamp INTEGER, is_manual INTEGER DEFAULT 0, moral_weight INTEGER DEFAULT 0, ethical_weight INTEGER DEFAULT 0, faction_id INTEGER REFERENCES factions(id) ON DELETE SET NULL, entity_id INTEGER,
    FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
)`,
    `CREATE TABLE IF NOT EXISTS pending_merges (
    message_id TEXT PRIMARY KEY,
    campaign_id INTEGER,
    detected_name TEXT,
    target_name TEXT,
    new_description TEXT,
    role TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
)`,
    `CREATE TABLE IF NOT EXISTS quest_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL,
        quest_title TEXT NOT NULL,
        session_id TEXT,
        event_type TEXT, -- 'PROGRESS', 'COMPLETION', 'FAILURE', 'MANUAL_UPDATE'
        description TEXT NOT NULL,
        timestamp INTEGER, is_manual INTEGER DEFAULT 0, entity_id INTEGER,
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS quest_lifecycle_suggestions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL,
        quest_id INTEGER,
        session_id TEXT,
        proposed_action TEXT NOT NULL CHECK(proposed_action IN ('CREATE', 'STATUS_CHANGE')),
        proposed_title TEXT NOT NULL,
        proposed_description TEXT,
        proposed_status TEXT NOT NULL CHECK(proposed_status IN ('OPEN', 'IN_PROGRESS', 'COMPLETED', 'FAILED')),
        proposed_type TEXT NOT NULL CHECK(proposed_type IN ('MAJOR', 'MINOR')),
        evidence TEXT NOT NULL,
        confidence TEXT NOT NULL CHECK(confidence IN ('HIGH', 'MEDIUM', 'LOW')),
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'APPLIED', 'DISMISSED')),
        created_at INTEGER NOT NULL,
        resolved_at INTEGER,
        FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
        FOREIGN KEY(quest_id) REFERENCES quests(id) ON DELETE CASCADE,
        FOREIGN KEY(session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS faction_rebuild_suggestions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        faction_id INTEGER NOT NULL REFERENCES factions(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('MEMBER', 'REPUTATION')),
        entity_type TEXT CHECK(entity_type IS NULL OR entity_type IN ('npc', 'pc', 'location')),
        entity_short_id TEXT,
        entity_name TEXT,
        role TEXT,
        session_id TEXT REFERENCES sessions(session_id) ON DELETE CASCADE,
        reputation_change INTEGER,
        reason TEXT,
        -- A reindex may replace fragment rows; the verified quote must remain reviewable.
        fragment_id INTEGER NOT NULL,
        quote TEXT NOT NULL CHECK(length(trim(quote)) > 0),
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'APPLIED', 'DISMISSED')),
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS quests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    status TEXT DEFAULT 'OPEN', -- OPEN, COMPLETED, FAILED
    created_at INTEGER,
    last_updated INTEGER, session_id TEXT, rag_sync_needed INTEGER DEFAULT 0, description TEXT, type TEXT DEFAULT 'MAJOR', is_manual INTEGER DEFAULT 0, short_id TEXT, manual_description TEXT,
    FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
)`,
    `CREATE TABLE IF NOT EXISTS recordings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT,
    filename TEXT NOT NULL,
    filepath TEXT NOT NULL,
    user_id TEXT,
    timestamp INTEGER,
    status TEXT DEFAULT 'PENDING',
    transcription_text TEXT,
    error_log TEXT
, macro_location TEXT, micro_location TEXT, present_npcs TEXT, character_name_snapshot TEXT, year INTEGER, raw_transcription_text TEXT, hallucination_reason TEXT, audio_probe TEXT, scene_title TEXT, is_manual INTEGER DEFAULT 0,
    transcript_recovery_attempts INTEGER NOT NULL DEFAULT 0, transcript_recovery_state TEXT,
    transcription_retry_at INTEGER)`,
    /*
     * Fragments somebody threw away, remembered by name.
     *
     * Deleting a fragment removes its row and its archived audio, and leaves the
     * local copy the bot recorded — which the orphan scan at boot then finds with
     * no row, attaches back to its session as PENDING and without context, and
     * offers for transcription again. Measured on a real table: 78 fragments
     * marked as hallucinations, emptied from the bin by the person who had
     * listened to them, and standing again in the evening's transcript the next
     * time the bot restarted.
     *
     * A name is all that is needed to refuse that: the audio is gone, the words
     * are gone, and this is the note saying it was meant.
     */
    `CREATE TABLE IF NOT EXISTS recording_tombstone (
        filename TEXT PRIMARY KEY,
        session_id TEXT,
        deleted_at INTEGER NOT NULL,
        reason TEXT
    )`,
    /*
     * The reader's verdict on a fragment, kept as a dataset.
     *
     * Both ways of settling a fragment used to erase the evidence: clearing a mark
     * set the reason back to NULL, indistinguishable from never doubted, and deleting
     * left only a tombstone with a name. Here the words and the sound measurement
     * are frozen at the moment a person decided, next to what the rule had said, so
     * the rule can be measured against people (ml-study/export_dataset.py).
     * verdict: 1 = hallucination (deleted), 0 = real (mark cleared). Last verdict wins.
     */
    `CREATE TABLE IF NOT EXISTS hallucination_label (
        filename TEXT PRIMARY KEY,
        session_id TEXT,
        flagged_reason TEXT,
        verdict INTEGER NOT NULL,
        transcription_text TEXT,
        audio_probe TEXT,
        labelled_at INTEGER NOT NULL,
        raw_text TEXT,
        status TEXT,
        skip_reason TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS session_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        content TEXT NOT NULL,
        FOREIGN KEY(session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS session_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    user_id TEXT,
    content TEXT NOT NULL,
    timestamp INTEGER,
    created_at INTEGER
, macro_location TEXT, micro_location TEXT)`,
    `CREATE TABLE IF NOT EXISTS session_summary_checkpoints (
        session_id TEXT NOT NULL,
        act_number INTEGER NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('analyst', 'writer')),
        input_hash TEXT NOT NULL,
        result_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, act_number, role),
        FOREIGN KEY(session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS session_pipeline_steps (
        session_id TEXT NOT NULL,
        step TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN (
            'PENDING', 'RUNNING', 'COMPLETED', 'RETRYABLE_FAILED', 'TERMINAL_FAILED')),
        attempt_count INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER,
        completed_at INTEGER,
        last_error TEXT,
        metadata_json TEXT,
        PRIMARY KEY (session_id, step),
        FOREIGN KEY(session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS session_publication_messages (
        session_id TEXT NOT NULL,
        block_key TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        nonce TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('PENDING', 'SENDING', 'SENT', 'FAILED')),
        message_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_error TEXT,
        PRIMARY KEY (session_id, block_key),
        FOREIGN KEY(session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    session_number INTEGER
, guild_id TEXT, campaign_id INTEGER REFERENCES campaigns(id) ON DELETE SET NULL, title TEXT, processing_phase TEXT DEFAULT 'IDLE', phase_started_at INTEGER, analyst_data TEXT, summary_data TEXT, last_generated_at INTEGER, audio_mix_warning TEXT, batch_transcription_job TEXT, master_starts_at INTEGER, last_error TEXT, batch_submit_intent TEXT)`,
    `CREATE TABLE IF NOT EXISTS tenant_ai_settings (
    scope TEXT NOT NULL DEFAULT 'guild',
    scope_id TEXT NOT NULL,
    schema_version INTEGER NOT NULL DEFAULT 1,
    settings_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by TEXT,
    PRIMARY KEY (scope, scope_id)
)`,
    `CREATE TABLE IF NOT EXISTS tenant_secrets (
    scope TEXT NOT NULL DEFAULT 'guild',
    scope_id TEXT NOT NULL,
    secret_key TEXT NOT NULL,
    ciphertext BLOB NOT NULL,
    iv BLOB NOT NULL,
    auth_tag BLOB NOT NULL,
    key_version INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    hint TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    updated_by TEXT,
    last_verified_at INTEGER,
    verify_status TEXT,
    verify_error TEXT,
    PRIMARY KEY (scope, scope_id, secret_key)
)`,
    `CREATE TABLE IF NOT EXISTS resource_incident (
    id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    resource TEXT NOT NULL,
    reason TEXT NOT NULL,
    detail TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'resolved')),
    opened_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    resolved_at INTEGER,
    last_discord_at INTEGER,
    resolved_discord_at INTEGER,
    opened_by TEXT
)`,
    `CREATE TABLE IF NOT EXISTS resource_incident_ack (
    incident_id TEXT NOT NULL REFERENCES resource_incident(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    acknowledged_at INTEGER NOT NULL,
    PRIMARY KEY (incident_id, user_id)
)`,
    `CREATE TABLE IF NOT EXISTS resource_change (
    id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    resource TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('replace', 'remove', 'disable', 'migrate')),
    state TEXT NOT NULL CHECK(state IN (
        'verifying', 'waiting_for_drain', 'copying', 'reconciling',
        'cutover', 'completed', 'paused', 'blocked', 'failed', 'cancelled'
    )),
    candidate_json TEXT,
    dependencies INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    created_by TEXT
)`,
    `CREATE TABLE IF NOT EXISTS storage_profile (
    id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    endpoint_fields_json TEXT NOT NULL,
    bucket TEXT NOT NULL,
    access_key_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('candidate', 'active', 'fallback', 'detached')),
    verify_status TEXT,
    verify_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    created_by TEXT
)`,
    `CREATE TABLE IF NOT EXISTS archive_operation (
    id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL
)`,
    `CREATE TABLE IF NOT EXISTS archive_revision (
    guild_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL DEFAULT 0
)`,
    `CREATE TABLE IF NOT EXISTS archive_upload (
    id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    recording_filename TEXT,
    object_key TEXT NOT NULL,
    local_path TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN (
        'queued', 'uploading', 'retry_wait', 'blocked', 'completed', 'source_missing'
    )),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER,
    failure_kind TEXT,
    failure_detail TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    UNIQUE(guild_id, object_key),
    FOREIGN KEY(session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
)`,
    `CREATE TABLE IF NOT EXISTS ai_resource_use (
    id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    resource TEXT NOT NULL,
    expires_at INTEGER NOT NULL
)`,
    `CREATE TABLE IF NOT EXISTS resource_change_lease (
    change_id TEXT PRIMARY KEY REFERENCES resource_change(id) ON DELETE CASCADE,
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
)`,
    `CREATE TABLE IF NOT EXISTS storage_migration_object (
    change_id TEXT NOT NULL REFERENCES resource_change(id) ON DELETE CASCADE,
    object_key TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT,
    source_version TEXT,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'copied', 'verified', 'deleted', 'failed')),
    error TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (change_id, object_key)
)`,
    `CREATE TABLE IF NOT EXISTS tenants (
    guild_id TEXT PRIMARY KEY,
    created_at INTEGER,
    admin_discord_id TEXT
)`,
    `CREATE TABLE IF NOT EXISTS storage_inventory_scan (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL REFERENCES storage_profile(id) ON DELETE CASCADE,
    guild_id TEXT NOT NULL,
    reason TEXT NOT NULL CHECK(reason IN ('bootstrap', 'profile_change', 'manual', 'read_miss', 'janitor')),
    state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'completed', 'failed')),
    object_count INTEGER NOT NULL DEFAULT 0,
    byte_count INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    completed_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS storage_inventory_object (
    scan_id TEXT NOT NULL REFERENCES storage_inventory_scan(id) ON DELETE CASCADE,
    profile_id TEXT NOT NULL REFERENCES storage_profile(id) ON DELETE CASCADE,
    object_key TEXT NOT NULL,
    normalized_key TEXT NOT NULL,
    size INTEGER NOT NULL,
    etag TEXT,
    last_modified INTEGER,
    sha256 TEXT,
    owned_by_guild INTEGER NOT NULL DEFAULT 0 CHECK(owned_by_guild IN (0, 1)),
    campaign_id INTEGER,
    session_id TEXT,
    category TEXT NOT NULL,
    PRIMARY KEY (scan_id, object_key)
    )`,
    `CREATE TABLE IF NOT EXISTS storage_inventory_hint (
    profile_id TEXT NOT NULL REFERENCES storage_profile(id) ON DELETE CASCADE,
    object_key TEXT NOT NULL,
    normalized_key TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT,
    owned_by_guild INTEGER NOT NULL DEFAULT 0 CHECK(owned_by_guild IN (0, 1)),
    campaign_id INTEGER,
    session_id TEXT,
    category TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, object_key)
    )`,
    `CREATE TABLE IF NOT EXISTS users (
    discord_id TEXT PRIMARY KEY,
    character_name TEXT,
    race TEXT,
    class TEXT,
    description TEXT
)`,
    `CREATE TABLE IF NOT EXISTS world_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id INTEGER NOT NULL,
    session_id TEXT,
    event_type TEXT, -- 'WAR', 'POLITICS', 'DISCOVERY', 'CALAMITY', 'SUPERNATURAL', 'GENERIC'
    description TEXT NOT NULL,
    timestamp INTEGER, year INTEGER, rag_sync_needed INTEGER DEFAULT 0, is_manual INTEGER DEFAULT 0, short_id TEXT, moral_weight INTEGER DEFAULT 0, ethical_weight INTEGER DEFAULT 0,
    FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
)`,
];

/** 62 indici espliciti; quelli di PRIMARY KEY/UNIQUE li crea SQLite. */
export const INDEXES: string[] = [
    `CREATE INDEX IF NOT EXISTS idx_ai_job_campaign ON ai_job (campaign_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_ai_job_requester ON ai_job (requested_by, created_at DESC)`,
    /*
     * One active job per target, enforced by the database.
     *
     * This is what replaces the `Set` of in-flight keys each service kept in
     * memory: those were per-process, so a restart forgot them, and the one
     * paid action that never had a lock at all (bio regeneration) charged twice
     * for a double click. A partial unique index cannot be forgotten.
     */
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_job_active ON ai_job (campaign_id, kind, target_type, target_key)
        WHERE status IN ('queued', 'running')`,
    `CREATE INDEX IF NOT EXISTS idx_ai_job_claimable ON ai_job (created_at) WHERE status = 'queued'`,
    `CREATE INDEX IF NOT EXISTS idx_ai_job_expiry ON ai_job (expires_at) WHERE status = 'awaiting_review'`,
    `CREATE INDEX IF NOT EXISTS idx_tenant_secrets_scope ON tenant_secrets (scope, scope_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_resource_incident_open
        ON resource_incident (guild_id, resource) WHERE status = 'open'`,
    `CREATE INDEX IF NOT EXISTS idx_resource_change_guild ON resource_change (guild_id, created_at DESC)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_resource_change_active
        ON resource_change (guild_id, resource)
        WHERE state NOT IN ('completed', 'failed', 'cancelled')`,
    `CREATE INDEX IF NOT EXISTS idx_storage_profile_guild ON storage_profile (guild_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_storage_inventory_scan_profile
        ON storage_inventory_scan (profile_id, state, completed_at DESC)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_storage_inventory_scan_active
        ON storage_inventory_scan (profile_id) WHERE state IN ('queued', 'running')`,
    `CREATE INDEX IF NOT EXISTS idx_storage_inventory_object_lookup
        ON storage_inventory_object (profile_id, normalized_key, size)`,
    `CREATE INDEX IF NOT EXISTS idx_storage_inventory_object_scan
        ON storage_inventory_object (scan_id, owned_by_guild, category)`,
    `CREATE INDEX IF NOT EXISTS idx_storage_inventory_hint_lookup
        ON storage_inventory_hint (profile_id, normalized_key)`,
    `CREATE INDEX IF NOT EXISTS idx_archive_upload_due
        ON archive_upload (status, next_attempt_at, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_archive_upload_session ON archive_upload (session_id, status)`,
    // A session's number is how the table refers to it: two sessions may not
    // answer to the same one. Partial, because an unpublished session has no
    // number yet and every one of those must remain allowed.
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_campaign_number
        ON sessions (campaign_id, session_number) WHERE session_number IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_session_pipeline_status ON session_pipeline_steps (status, started_at)`,
    `CREATE INDEX IF NOT EXISTS idx_session_publication_status ON session_publication_messages (status, updated_at)`,
    `CREATE INDEX IF NOT EXISTS idx_ai_usage_log_guild ON ai_usage_log (guild_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_ai_usage_log_session ON ai_usage_log (session_id)`,
    `CREATE INDEX IF NOT EXISTS idx_artifact_history_entity ON artifact_history(campaign_id, entity_id)`,
    `CREATE INDEX IF NOT EXISTS idx_artifact_history_name ON artifact_history (campaign_id, artifact_name)`,
    `CREATE INDEX IF NOT EXISTS idx_artifacts_campaign ON artifacts (campaign_id)`,
    `CREATE INDEX IF NOT EXISTS idx_ask_conversations_campaign_user
            ON ask_conversations(campaign_id, user_id, updated_at)`,
    `CREATE INDEX IF NOT EXISTS idx_ask_conversations_shared
            ON ask_conversations(campaign_id, shared, updated_at)`,
    `CREATE INDEX IF NOT EXISTS idx_ask_messages_conversation ON ask_messages(conversation_id, id)`,
    `CREATE INDEX IF NOT EXISTS idx_atlas_history_loc ON atlas_history (campaign_id, macro_location, micro_location)`,
    `CREATE INDEX IF NOT EXISTS idx_bestiary_campaign ON bestiary (campaign_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_bestiary_unique ON bestiary(campaign_id, name, session_id) WHERE session_id IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_bestiary_unique_global ON bestiary(campaign_id, name)`,
    `CREATE INDEX IF NOT EXISTS idx_bestiary_history_entity ON bestiary_history(campaign_id, entity_id)`,
    `CREATE INDEX IF NOT EXISTS idx_bestiary_history_name ON bestiary_history (campaign_id, monster_name)`,
    `CREATE INDEX IF NOT EXISTS idx_campaigns_guild ON campaigns (guild_id)`,
    `CREATE INDEX IF NOT EXISTS idx_char_history_name ON character_history (campaign_id, character_name)`,
    `CREATE INDEX IF NOT EXISTS idx_chat_history_channel ON chat_history (channel_id)`,
    `CREATE INDEX IF NOT EXISTS idx_entity_media_campaign ON entity_media(campaign_id, entity_type, entity_key)`,
    `CREATE INDEX IF NOT EXISTS idx_entity_profile_campaign ON entity_profile(campaign_id, entity_type, entity_key)`,
    `CREATE INDEX IF NOT EXISTS idx_reference_image_scope ON reference_image(campaign_id, scope, scope_key)`,
    `CREATE INDEX IF NOT EXISTS idx_campaign_media_campaign ON campaign_media(campaign_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_campaign_media_subject ON campaign_media_subject(entity_type, entity_key)`,
    `CREATE INDEX IF NOT EXISTS idx_image_reference_scratch_expiry ON image_reference_scratch(expires_at)`,
    `CREATE INDEX IF NOT EXISTS idx_faction_affiliations_entity ON faction_affiliations (entity_type, entity_id)`,
    `CREATE INDEX IF NOT EXISTS idx_faction_affiliations_faction ON faction_affiliations (faction_id)`,
    `CREATE INDEX IF NOT EXISTS idx_faction_history_entity ON faction_history(campaign_id, entity_id)`,
    `CREATE INDEX IF NOT EXISTS idx_faction_history_name ON faction_history (campaign_id, faction_name)`,
    `CREATE INDEX IF NOT EXISTS idx_factions_campaign ON factions (campaign_id)`,
    `CREATE INDEX IF NOT EXISTS idx_inventory_campaign ON inventory (campaign_id)`,
    `CREATE INDEX IF NOT EXISTS idx_inventory_campaign_category ON inventory(campaign_id, category, item_name)`,
    `CREATE INDEX IF NOT EXISTS idx_inventory_history_entity ON inventory_history(campaign_id, entity_id)`,
    `CREATE INDEX IF NOT EXISTS idx_inventory_history_name ON inventory_history (campaign_id, item_name)`,
    // Append-only register: what matters is always the latest acceptance per
    // document, never the whole history in arbitrary order.
    `CREATE INDEX IF NOT EXISTS idx_legal_acceptances_user ON legal_acceptances (discord_user_id, document, accepted_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_knowledge_campaign_model ON knowledge_fragments (campaign_id, embedding_model)`,
    `CREATE INDEX IF NOT EXISTS idx_knowledge_fragments_loc ON knowledge_fragments (campaign_id, embedding_model, macro_location)`,
    `CREATE INDEX IF NOT EXISTS idx_knowledge_session ON knowledge_fragments (session_id)`,
    `CREATE INDEX IF NOT EXISTS idx_atlas_dirty ON location_atlas (campaign_id, rag_sync_needed)`,
    `CREATE INDEX IF NOT EXISTS idx_location_atlas_campaign ON location_atlas (campaign_id)`,
    `CREATE INDEX IF NOT EXISTS idx_location_history_campaign ON location_history (campaign_id)`,
    `CREATE INDEX IF NOT EXISTS idx_npc_dossier_campaign ON npc_dossier (campaign_id)`,
    `CREATE INDEX IF NOT EXISTS idx_npc_dossier_rag_sync ON npc_dossier (campaign_id, rag_sync_needed)`,
    `CREATE INDEX IF NOT EXISTS idx_npc_history_entity ON npc_history(campaign_id, entity_id)`,
    `CREATE INDEX IF NOT EXISTS idx_npc_history_name ON npc_history (campaign_id, npc_name)`,
    `CREATE INDEX IF NOT EXISTS idx_quest_history_entity ON quest_history(campaign_id, entity_id)`,
    `CREATE INDEX IF NOT EXISTS idx_quest_history_title ON quest_history (campaign_id, quest_title)`,
    `CREATE INDEX IF NOT EXISTS idx_quest_lifecycle_campaign_status ON quest_lifecycle_suggestions(campaign_id, status, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_quest_lifecycle_quest ON quest_lifecycle_suggestions(campaign_id, quest_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_quests_campaign ON quests (campaign_id)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_recordings_filename ON recordings (filename)`,
    `CREATE INDEX IF NOT EXISTS idx_recordings_session_id ON recordings (session_id)`,
    `CREATE INDEX IF NOT EXISTS idx_recordings_status ON recordings (status)`,
    `CREATE INDEX IF NOT EXISTS idx_session_logs_session ON session_logs (session_id)`,
    `CREATE INDEX IF NOT EXISTS idx_session_notes_session ON session_notes (session_id)`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_campaign ON sessions (campaign_id)`,
    `CREATE INDEX IF NOT EXISTS idx_world_history_campaign ON world_history (campaign_id)`,
    `CREATE INDEX IF NOT EXISTS idx_world_history_year ON world_history (year)`,
    /*
     * Per-campaign uniqueness for the human-typable short_id, enforced by the
     * database. Scoped to (campaign_id, lower(short_id)) to match
     * `getByShortId`'s case-insensitive lookup, and partial (short_id IS NOT
     * NULL) so the NULL backfill in `alignEntityShortIds` is unaffected. The
     * optimistic `generateShortId` probe is the fast path; this index is the
     * guarantee, and `withShortIdRetry` recovers the rare insert race.
     * `dedupeShortIds()` runs before these are created so an existing DB that
     * already holds a duplicate does not abort startup.
     */
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_npc_dossier_short_campaign ON npc_dossier (campaign_id, lower(short_id)) WHERE short_id IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_location_atlas_short_campaign ON location_atlas (campaign_id, lower(short_id)) WHERE short_id IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_quests_short_campaign ON quests (campaign_id, lower(short_id)) WHERE short_id IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_bestiary_short_campaign ON bestiary (campaign_id, lower(short_id)) WHERE short_id IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_short_campaign ON inventory (campaign_id, lower(short_id)) WHERE short_id IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_short_campaign ON artifacts (campaign_id, lower(short_id)) WHERE short_id IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_factions_short_campaign ON factions (campaign_id, lower(short_id)) WHERE short_id IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_location_history_short_campaign ON location_history (campaign_id, lower(short_id)) WHERE short_id IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_world_history_short_campaign ON world_history (campaign_id, lower(short_id)) WHERE short_id IS NOT NULL`,
];

/**
 * 4 validation triggers on `quests`.
 *
 * They stand in for CHECKs, which SQLite does not allow adding to an existing
 * table: without them an invalid quest state or type would enter the database
 * silently.
 */
export const TRIGGERS: string[] = [
    `CREATE TRIGGER IF NOT EXISTS trg_quests_status_insert
        BEFORE INSERT ON quests
        WHEN NEW.status IS NULL OR NEW.status NOT IN ('OPEN', 'IN_PROGRESS', 'COMPLETED', 'FAILED')
        BEGIN SELECT RAISE(ABORT, 'invalid quest status'); END`,
    `CREATE TRIGGER IF NOT EXISTS trg_quests_status_update
        BEFORE UPDATE OF status ON quests
        WHEN NEW.status IS NULL OR NEW.status NOT IN ('OPEN', 'IN_PROGRESS', 'COMPLETED', 'FAILED')
        BEGIN SELECT RAISE(ABORT, 'invalid quest status'); END`,
    `CREATE TRIGGER IF NOT EXISTS trg_quests_type_insert
        BEFORE INSERT ON quests
        WHEN NEW.type IS NULL OR NEW.type NOT IN ('MAJOR', 'MINOR')
        BEGIN SELECT RAISE(ABORT, 'invalid quest type'); END`,
    `CREATE TRIGGER IF NOT EXISTS trg_quests_type_update
        BEFORE UPDATE OF type ON quests
        WHEN NEW.type IS NULL OR NEW.type NOT IN ('MAJOR', 'MINOR')
        BEGIN SELECT RAISE(ABORT, 'invalid quest type'); END`,
];

/**
 * Changes to already existing tables.
 *
 * Empty by construction: an idempotent `ALTER TABLE` goes here when a new
 * column has to reach already created databases too. SQLite has no
 * `ADD COLUMN IF NOT EXISTS`, so "duplicate column name" must be ignored — it
 * is the signal that the upgrade had already been applied.
 */
export const SCHEMA_UPGRADES: string[] = [
    // Delivery belongs to a person's seat at this table, not to one of the
    // characters they may play there. The old character column is deliberately
    // retained for a release: the backfill below copies it without destroying
    // the source, so rollback cannot lose an address.
    `ALTER TABLE campaign_members ADD COLUMN recap_email TEXT`,
    // Fresh rows are born in the new seat model (the CREATE default is 1).
    // Existing rows receive 0 from this ALTER, giving the data migration below
    // a durable, per-row marker so a deliberately cleared email stays cleared.
    `ALTER TABLE campaign_members ADD COLUMN seat_model_version INTEGER NOT NULL DEFAULT 0`,
    // What happened in the stretch of evening this fragment belongs to.
    //
    // The reader's scenes are runs of fragments sharing a place, and a place is a
    // poor title: three hours in one building come out as one heading repeated.
    // The Analyst is already naming the move it reports — the words cost a dozen
    // tokens — so the name is written down where the scene is drawn from, and a
    // session whose places were never derived simply has NULL here and keeps the
    // headings it has.
    `ALTER TABLE recordings ADD COLUMN scene_title TEXT`,
    // Why a fragment's words are doubted, or NULL for the ones nobody doubts.
    //
    // The hard gate deletes: a fragment with no voice in it never reaches an
    // engine. This is the band underneath it — audio the gate cannot call empty
    // but cannot vouch for either — and there the answer is not to throw the
    // words away, it is to say so. A model handed near-silence does not return
    // nothing, it returns a fluent paragraph about something else entirely, and
    // the only reader who can tell that from a real line is the person who was
    // in the room. So the line stays, marked, with a button.
    `ALTER TABLE recordings ADD COLUMN hallucination_reason TEXT`,
    // What the audio measured, kept because by the time the words come back the
    // audio is gone. The batch path submits a fragment and reads its transcription
    // hours later, across restarts, with the file deleted in between — so the only
    // way to judge text against sound in that path is to have written the sound's
    // numbers down first. It is also the sample any future retuning needs: the
    // thresholds here were set by downloading a whole session back off the archive
    // and re-measuring it, which is a thing to do once, not every time.
    `ALTER TABLE recordings ADD COLUMN audio_probe TEXT`,
    // The wall-clock instant the session master's first sample corresponds to.
    //
    // The mixer lays each stem at `timestamp - min(timestamp)`, so the master has a
    // zero of its own that is not `sessions.start_time` and cannot be recovered
    // from the schema: it is the earliest fragment that was *valid at mixing time*,
    // and fragments get deleted. Without it, a transcript line cannot be pointed at
    // its own moment inside the mix — which is the only audio left once retention,
    // or a bad transcode, has taken the fragment itself.
    `ALTER TABLE sessions ADD COLUMN master_starts_at INTEGER`,
    // Why this session stopped, kept past the moment it stopped.
    //
    // `markFailed` took a reason and wrote it to the console, so the phase said
    // ERROR and nothing said what of. That is survivable while somebody is
    // watching the logs and useless afterwards — and «afterwards» is the normal
    // case here: a table whose key ran out of credit comes back weeks later,
    // and the first question is which of the several repairable things went
    // wrong. `session_pipeline_steps.last_error` answers it only for failures
    // inside a wrapped step, which excludes the whole transcription half.
    `ALTER TABLE sessions ADD COLUMN last_error TEXT`,
    `ALTER TABLE resource_incident ADD COLUMN resolved_discord_at INTEGER`,
    `ALTER TABLE storage_migration_object ADD COLUMN source_version TEXT`,
    // The channels of a campaign, when it has its own.
    //
    // Two tables on one server want their recaps in two different places, and
    // want to talk to the bot without stepping on each other. Null means «use
    // the server's», which is what every campaign that existed before this did
    // and goes on doing — no migration, no backfill.
    //
    // Deliberately NOT unique: the ordinary case is one group of friends playing
    // two campaigns in the same room, on the same channels. A channel claimed by
    // two campaigns simply stops identifying one, and `is_active` decides, as it
    // always has.
    `ALTER TABLE campaigns ADD COLUMN cmd_channel_id TEXT`,
    `ALTER TABLE campaigns ADD COLUMN summary_channel_id TEXT`,
    // How many people sit at this table, the one running it included. Declared
    // when the campaign is created, and it is the only way the setup page can
    // say «two of five have a character»: the seat register only knows who has
    // already turned up, so on its own it can never report who is missing.
    `ALTER TABLE campaigns ADD COLUMN expected_players INTEGER`,
    // The campaign's embedding model. Fixed at the first indexing and it stays:
    // changing it makes the already computed vectors invisible, so it is an
    // explicit choice with a reindex, not a default that quietly drifts.
    `ALTER TABLE campaigns ADD COLUMN embedding_model TEXT`,
    `ALTER TABLE campaigns ADD COLUMN embedding_dimension INTEGER`,
    // Deliberately not backfilled. A technical pin created by an old pipeline
    // is not evidence that a person made the now-explicit configuration choice.
    `ALTER TABLE campaigns ADD COLUMN embedding_confirmed_at INTEGER`,
    `ALTER TABLE campaigns ADD COLUMN embedding_confirmed_by TEXT`,
    // Where that row's price came from. Without it, spend at an unknown rate
    // is indistinguishable from free: both are zero.
    `ALTER TABLE ai_usage_log ADD COLUMN pricing_source TEXT`,
    // Recording notice already given on this guild: it is shown once, not on
    // every session, or it becomes noise nobody reads.
    `ALTER TABLE tenants ADD COLUMN recording_notice_at INTEGER`,
    // Scope for the `$ask` history, so erasure can reach it. Existing rows stay
    // NULL: nothing knows which guild or user they belonged to, and inventing an
    // answer would be worse than admitting the gap. They are swept by the
    // channel-based fallback in dataErasure.ts instead.
    `ALTER TABLE chat_history ADD COLUMN guild_id TEXT`,
    `ALTER TABLE chat_history ADD COLUMN user_id TEXT`,
    // Image models are billed per picture, a third unit next to per-token and
    // per-minute. Reusing one of those columns would have made a $0.04 image
    // read as a $0.04-per-million-token model.
    `ALTER TABLE model_catalog ADD COLUMN per_image_usd REAL`,
    // Where an entity's picture came from, and the request that produced it.
    // `source` is the `is_manual` guard for media: something uploaded by hand is
    // never quietly replaced by a generated one. Two prompts on purpose —
    // `generation_prompt` is what reached the provider, `generation_user_prompt`
    // is what the person typed, and only the second one is worth showing back,
    // editing and running again.
    `ALTER TABLE entity_media ADD COLUMN source TEXT NOT NULL DEFAULT 'upload'`,
    `ALTER TABLE entity_media ADD COLUMN generation_mode TEXT`,
    `ALTER TABLE entity_media ADD COLUMN generation_prompt TEXT`,
    `ALTER TABLE entity_media ADD COLUMN generation_user_prompt TEXT`,
    `ALTER TABLE entity_media ADD COLUMN generation_request_json TEXT`,
    `ALTER TABLE entity_media ADD COLUMN reference_roles_json TEXT`,
    `ALTER TABLE entity_media ADD COLUMN reference_instruction TEXT`,
    `ALTER TABLE entity_media ADD COLUMN reference_auto_select INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE entity_media ADD COLUMN is_reference_sheet INTEGER NOT NULL DEFAULT 0`,
    // The Gemini batch job currently outstanding for this session's
    // transcription, if any: JSON `{provider, jobName, submittedAt, model,
    // fileCount}`. An audit/resume-fallback mirror of what BullMQ's job.data
    // already carries — only load-bearing if Redis itself loses the parked
    // delayed job — and what backs the processing-status/retry UI.
    `ALTER TABLE sessions ADD COLUMN batch_transcription_job TEXT`,
    // A batch this session is about to create, written before the create call.
    // Google charges from the moment it accepts the job, and a crash before the
    // mirror above is written used to leave nothing tying the two together: the
    // next pass bought the session again. The display name is the idempotency
    // key a restart looks the batch up by.
    `ALTER TABLE sessions ADD COLUMN batch_submit_intent TEXT`,
    // A staged document's vector, written batch by batch as RAG_SYNCED embeds
    // the outbox. It used to live in memory until the last batch, so a failure
    // at batch k bought batches 1..k-1 again on the resume.
    `ALTER TABLE rag_sync_staging ADD COLUMN embedding BLOB`,
    `ALTER TABLE rag_sync_staging ADD COLUMN embedding_model TEXT`,
    `ALTER TABLE reference_image ADD COLUMN roles_json TEXT`,
    `ALTER TABLE reference_image ADD COLUMN instruction TEXT`,
    `ALTER TABLE reference_image ADD COLUMN auto_select INTEGER NOT NULL DEFAULT 1`,
    // How this table's pictures should look, in the table's own words. It is a
    // campaign-wide art direction rather than a per-image style, because the
    // point of it is that the gallery looks like one world; NULL keeps the
    // built-in painterly default.
    `ALTER TABLE campaigns ADD COLUMN art_direction TEXT`,
    // The picture on the campaign's card. It is presentation, not art direction:
    // a cover is chosen to be looked at by the table, while `reference_image` of
    // scope 'campaign' is fed to the image model — storing the cover there would
    // have made choosing a cover silently change every portrait generated after.
    // The major arcanum on the campaign's card. Drawn at creation and changed
    // from the campaign's settings; NULL on campaigns older than the column,
    // which fall back to a card derived from their id (see tarotArcana.ts).
    `ALTER TABLE campaigns ADD COLUMN tarot_arcana TEXT`,
    // Which of the six grounds this campaign's card is printed on. NULL is
    // «whichever the site picks», which is what every card had before anyone
    // could choose — the metal and the symbol are the server's, not the card's.
    `ALTER TABLE campaigns ADD COLUMN card_ground INTEGER`,
    `ALTER TABLE campaigns ADD COLUMN cover_object_key TEXT`,
    // A fragment the table transcribed by hand, because no engine could. It is
    // the same promise `is_manual` carries on every other entity: what a person
    // wrote is never overwritten by a regeneration — here, by a re-transcription
    // of the same audio.
    `ALTER TABLE recordings ADD COLUMN is_manual INTEGER DEFAULT 0`,
    `ALTER TABLE recordings ADD COLUMN transcript_recovery_attempts INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE recordings ADD COLUMN transcript_recovery_state TEXT`,
    `ALTER TABLE recordings ADD COLUMN transcription_retry_at INTEGER`,
    `ALTER TABLE campaigns ADD COLUMN cover_thumbnail_key TEXT`,
    `ALTER TABLE campaigns ADD COLUMN cover_updated_at INTEGER`,
    // Per-field manual ownership in an appearance dossier. Without it the guard
    // is all-or-nothing: filling in one eye colour by hand would stop every
    // future analysis from adding anything at all.
    `ALTER TABLE entity_profile ADD COLUMN manual_fields TEXT`,
    // A job parked because nothing answered on the other side. See the invariant
    // on `ai_job`: a retry is only ever free, and only for kinds that opt in.
    `ALTER TABLE ai_job ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE ai_job ADD COLUMN next_attempt_at INTEGER`,

    /*
     * Backfill of the embedding model on already indexed campaigns.
     *
     * Without it, a campaign with fragments but an empty column would look
     * "not pinned yet": at the first new indexing the resolver would pick a
     * default model — possibly a different one — and pin it, making every
     * already computed vector invisible at a stroke. That would be exactly the
     * silent amnesia the per-campaign choice exists to prevent, caused by the
     * very migration that introduces it.
     *
     * The truth is in the fragments, which carry the model written on them:
     * we read it from there, we do not guess.
     */
    `UPDATE campaigns SET
        embedding_model = (
            SELECT k.embedding_model FROM knowledge_fragments k
            WHERE k.campaign_id = campaigns.id ORDER BY k.id DESC LIMIT 1
        ),
        embedding_dimension = (
            SELECT k.vector_dimension FROM knowledge_fragments k
            WHERE k.campaign_id = campaigns.id ORDER BY k.id DESC LIMIT 1
        )
     WHERE embedding_model IS NULL
       AND EXISTS (SELECT 1 FROM knowledge_fragments k WHERE k.campaign_id = campaigns.id)`,
    /*
     * How many sit at a table that was set up before anybody was asked.
     *
     * `expected_players` is what lets a page say «two of five have a name», and
     * from the release that added the last two setup steps it also decides
     * whether a campaign counts as ready. Left NULL, every campaign that existed
     * before the question was asked would have read as unfinished — a table that
     * has been playing for a year, told it is not configured.
     *
     * The roster is the honest answer: the people who already have a sheet are
     * the people at that table. `MAX(..., 2)` because the number includes
     * whoever runs it, so it can never be less than a narrator and one player.
     * Only NULL rows are touched, so it is idempotent and it never overwrites a
     * number somebody typed.
     */
    `UPDATE campaigns SET expected_players = MAX(
        (SELECT COUNT(*) FROM characters c
          WHERE c.campaign_id = campaigns.id AND TRIM(COALESCE(c.character_name, '')) <> ''),
        2)
     WHERE expected_players IS NULL`,
    // Existing factions get 0: their starting label has not become an event
    // yet, and maintenance/factionAlignmentSeed.ts does it once per row. A
    // marker rather than «has no INITIAL_ALIGNMENT row», or deleting the event
    // from the timeline would bring it back at the next boot.
    `ALTER TABLE factions ADD COLUMN alignment_seeded INTEGER NOT NULL DEFAULT 0`,
    // A membership a person set: ingestion leaves its role and its end alone.
    `ALTER TABLE faction_affiliations ADD COLUMN is_manual INTEGER NOT NULL DEFAULT 0`,
    // What these entities were called before a merge absorbed them. `npc_dossier`
    // has had the column since the hybrid RAG; artifacts and factions are merged
    // by the same flow and lost the loser's name every time. No backfill is
    // possible: the names already absorbed were deleted with their rows.
    `ALTER TABLE artifacts ADD COLUMN aliases TEXT`,
    `ALTER TABLE factions ADD COLUMN aliases TEXT`,
    // A monthly aggregate left over from the SaaS: nothing read it, and its
    // numbers had drifted from the truth (zero audio minutes for a month of four
    // sessions). What was spent lives, row by row, in `ai_usage_log`.
    `DROP TABLE IF EXISTS usage_tracking`,
    // The hallucination dataset, completed (17-10-2026): the engine's own words
    // (before the filters and the correction), the row's status, and why a rule
    // threw it away. Without them a verdict on a discarded fragment had no text.
    `ALTER TABLE hallucination_label ADD COLUMN raw_text TEXT`,
    `ALTER TABLE hallucination_label ADD COLUMN status TEXT`,
    `ALTER TABLE hallucination_label ADD COLUMN skip_reason TEXT`,
];
