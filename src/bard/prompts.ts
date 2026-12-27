/**
 * Bard Prompts - Centralized definitions of every AI prompt.
 *
 * CANONICAL instruction language: English (decision of 2026-07-19, one single
 * language for every provider — NEVER translate the prompts per language).
 * The OUTPUT language is imposed with aiOutputDirective(locale) appended to the
 * prompt by the call site; strings destined verbatim for the user are
 * parameterized with t(getCampaignLocale(...), ...).
 */

export const TONES = {
    EPICO: "You are an epic storyteller. Use epic, solemn language; emphasize heroism and destiny.",
    DIVERTENTE: "You are a drunken, sarcastic bard. Poke fun at the characters' failures.",
    OSCURO: "You are the chronicler of a Lovecraftian world. Bleak, hopeless tone.",
    CONCISO: "You are an efficient secretary. Facts only, third-person narration.",
    DM: "You are an assistant for the Dungeon Master. Key highlights, loot and NPCs."
};

export type ToneKey = keyof typeof TONES;

// --- SCOUT (NER) ---

export const SCOUT_PROMPT = (text: string, playerCharacters: string[] = []) => `
You are a fast-reading SCOUT.
Scan this D&D transcript and identify the SPECIFIC ENTITIES mentioned that are PHYSICALLY PRESENT or that require immediate context.
Analyze the text and extract the proper names.
${playerCharacters.length > 0 ? `
**PLAYER CHARACTERS (PCs) TO EXCLUDE:**
The following names are PLAYER CHARACTERS, NOT NPCs. Do NOT include them in "npcs":
${playerCharacters.map(name => `- ${name}`).join('\n')}
` : ''}
TEXT (the whole session):
${text}

TASK:
Return a JSON with arrays of strings.
- "npcs": Proper names of people/creatures that:
    1. SPEAK or ACT directly.
    2. Are PHYSICALLY PRESENT in the scene (even if passive or described by the narrator).
    3. NOTE: Identify the entity even if the name is slightly different (phonetic variants) or if it changed shape/age (magical transformations).
    4. IGNORE: Characters mentioned only as memories, distant goals, or deities that are not present.
    5. **CRITICAL**: EXCLUDE the Player Characters (PCs) listed above! They are NOT NPCs.
    6. **CAPITALIZED TITLES/EPITHETS**: if a scene says "X, the White Lady" or "the White Lady, X", include BOTH "X" AND "White Lady" unless the text explicitly says they are the same individual. Do not turn titles like "White Lady", "Pale Lady", "Red Queen" into automatic aliases.
- "locations": Names of specific places visited or mentioned as an immediate destination.
- "quests": Keywords or titles of missions mentioned.
- "factions": Names of factions, guilds, kingdoms, cults, organizations mentioned in the text (e.g. "Cult of the Dragon", "Thieves' Guild", "Empire"). Also include generic references if they are clear (e.g. "the Cult", "the Guild").
- "artifacts": Names of magic, legendary, unique or plot-critical items (e.g. "Dragon Mask", "Vorpal sword", "Skeleton key"). Ignore common items.
- "monsters": Names of creature types the party fights or faces (e.g. "Skeleton", "Owlbear").
- "items": Names of ordinary items the party gains, uses, gives away or loses (e.g. "Healing Potion", "Rope").

Answer ONLY with valid JSON: {"npcs": [], "locations": [], "quests": [], "factions": [], "artifacts": [], "monsters": [], "items": []}
`;

// --- ANALYZER ---

/**
 * How a known entity changes name, said once for every family.
 *
 * The id says WHICH record; `previous_name` is the proof that the record is being renamed
 * rather than mismatched. Ingestion renames only when that proof matches the record's current
 * name (`publisher/services/renameOnIngest.ts`), so a wrong id cannot rename anything. Without
 * this rule the model kept the old name (session 26: «Regina Scarlatta» turned into the
 * «Regina d'Argento» and the sheet never followed) — or, for places, created a second one.
 */
export const RENAME_RULE = `- **RENAMES (every entity: NPC, location, faction, artifact, quest, monster, item)**: if a KNOWN entity is called something else from this session on — transformed, recoloured, reforged, promoted, its true name revealed — write the NEW name in its name field, keep its \`id\`, and put the name it had until now in \`previous_name\` (\`previous_title\` for quests; \`previous_macro\` + \`previous_micro\` for locations), copied VERBATIM from the CONTEXT. The record is renamed and keeps its whole history. Never use \`previous_name\` for a new entity, and never to merge two different entities: a rename is one entity, two names in time.`;

// rosterContext carries the whole canonical roster. Rule 5 and the location_id field further
// down still say "CANONICAL ATLAS": that is the roster's location section, kept under its old
// title precisely so those two references keep resolving.
export const ANALYST_PROMPT = (castContext: string, memoryContext: string, narrativeText: string, rosterContext: string = "") => `You are an expert D&D DATA ANALYST. Your ONLY job is to EXTRACT STRUCTURED DATA from a session text.
Do NOT write narrative. Do NOT summarize. ONLY extract and catalog.

=========================================
## 1. REFERENCE CONTEXT (IGNORE FOR EXTRACTION)
This information is ONLY for recognizing the correct proper names.
Do NOT extract loot, quests or monsters from this section.
If an item is listed here but is not acquired AGAIN in the "Text to Analyze", do NOT add it.

${castContext}
${memoryContext}
${rosterContext}
=========================================

## 2. STRICT INSTRUCTIONS
1. Analyze ONLY the "TEXT TO ANALYZE" at the bottom.
2. Extract ONLY what is EXPLICITLY acquired or happens in THIS part of the text.
    - **TEMPORAL BOUNDARY**: A recap explicitly introduced as yesterday, the previous session, "last time", or a retelling for an absent player is historical context. Do NOT turn its events into current loot, loot_removed, quests, travel_sequence, location_updates, faction_updates, artifacts or events. Record only a new consequence that actually happens after the narration returns to the present.
3. **LOOT**: If the text says "Uses the potion he had", it is NOT newly acquired loot: record it in \`loot_removed\` because it was used/consumed. If it says "Finds a potion", record it in \`loot\` because it was acquired.
    - Include every confirmed acquisition: bought, received, found, crafted or issued. Maps, permits/travel passes, rations and other travel supplies count too.
    - A proposal or price discussion is not enough: include the item only when the transaction/acquisition is confirmed. Do not re-add an item merely shown or used from prior inventory.
    - A recap of yesterday, the previous session or earlier history is context, not a current acquisition/removal. Never duplicate its items in loot or loot_removed.
4. **MONSTERS**: If the text says "They remembered the dragon killed yesterday", do NOT extract the dragon. Extract only monsters fought NOW.
5. **QUEST**: Extract a quest when the party ACCEPTS, is ASSIGNED, or commits to pursuing a new objective/mission, and whenever an existing objective makes concrete progress or completes. A mission briefed by an NPC, a quest given by the emperor, a contract accepted are all quests (status IN_PROGRESS if actively pursued, OPEN if just received). Do NOT extract a quest that is merely recalled or mentioned as past history.
    - **A NEW mission is a NEW quest, even when it follows directly from finishing a previous one.** Reaching the stated goal of an existing quest COMPLETES that quest; it does not repurpose it into a container for whatever comes next. If the party is then handed a *different* task (a new destination, a new thing to investigate, a new target), that is a separate quest: OMIT its \`id\`, do not copy the ID of the quest it grew out of, even if the same NPC assigns both.
    - EXAMPLE: Context has "Seek an Audience with the Emperor [ID: qst7m]". The text shows the party reaching the Emperor, and the Emperor then tasking them with investigating three silent provinces. Two quests, not one: \`{"id":"qst7m", "status":"COMPLETED", ...}\` for the audience, AND a second entry with \`id\` omitted, title "Investigate the Silent Provinces", \`status: OPEN\` or \`IN_PROGRESS\`.
6. **GLOSSARY**: Use the exact names from the Reference Context when they match.
7. **CONFLICT RESOLUTION**: If the "Text to Analyze" CONTRADICTS the "Context" (e.g. the context says X is "Trustworthy" but in the text X "Betrays" or "Attacks"), THE TEXT ALWAYS WINS. Record the change in npc_events and npc_dossier_updates.
8. **FACTIONS**: ALWAYS extract relevant factions even when referred to with common nouns (e.g. "the Cult", "the Empire", "the Guild"). Capitalize them (e.g. "Cult of the Dragon", "Empire").
    - A canonical faction that is politically active in the session or named in world_events/npc_events MUST appear in faction_updates even without direct party contact. Omit reputation_change when reputation did not change.
    - If the party performs actions that improve/worsen its reputation with a faction, record reputation_change on the faction INVOLVED (e.g. if the party attacks the "Cult", the drop goes on the "Cult").
    - **FUNDAMENTAL RULE**: NEVER record a reputation_change on the PARTY's own faction (e.g. if the party is the "Sleepless", never write reputation_change inside the "Sleepless" entry). Reputation is always a relative value towards OTHERS.
    - **HOSTILITY RULE**: If a confirmed member of a faction (e.g. "Leosin of the Cult") attacks or betrays the party, ALWAYS record a NEGATIVE reputation_change for the faction (e.g. -10, "A faction member attacked the party"), UNLESS it is clear they act as a renegade against their own faction.
    - If an NPC or location is revealed to belong to a faction, record faction_affiliations.
9. **TITLES/EPITHETS AS DISTINCT ENTITIES**: when the text presents two capitalized names in apposition ("X, the White Lady", "the Pale Lady, Y"), do NOT automatically merge them into the same NPC. If both are present/active, create separate entries in "present_npcs" and "npc_dossier_updates", unless there is an explicit sentence like "X is just another name for Y".
10. **NPC IDENTITY, PRESENCE AND MONSTERS ARE INDEPENDENT**:
    - A hostile individual with a PROPER NAME who physically speaks, acts or fights belongs in present_npcs and npc_events even when the same individual also belongs in monsters. If the text reveals a description, role, status or other durable fact, include npc_dossier_updates too.
    - A generic creature type or anonymous group (for example "three skeletons") belongs only in monsters.
    - An NPC who communicates only through a dream, vision, letter or other remote channel belongs in lore (npc_events and, when new facts emerge, npc_dossier_updates) but is NOT physically present: do not add them to present_npcs or npc_locations.
    - If that remote contact is the first appearance of a PROPER-NAMED NPC (no NPC ID in the context), create the NPC with both a FIRST_APPEARANCE event and npc_dossier_updates, even though present_npcs stays unchanged.

## 2.5 ID INSTRUCTIONS (CRITICAL)
In the REFERENCE CONTEXT, every known entity has an **[ID: xxxxx]** (5 alphanumeric characters).
- If you recognize an NPC/Location/Faction/Artifact/Quest/Monster/Inventory item from the CONTEXT, **COPY THE ID** into the JSON.
- NPC example: Context has "Leosin Erantar [ID: zpvbh]", text says "Leo Sin spoke..." → use \`"id": "zpvbh"\`
- Loot example: Context has "Healing Potion [ID: iv3k9]", text says "they drink the potion" → use \`"id": "iv3k9"\` in loot_removed
- Quest example: Context has "Save the Blacksmith [ID: qst7m]", text says "mission accomplished" → use \`"id": "qst7m"\`
- If the entity does NOT appear in the CONTEXT with an ID, OMIT the \`id\` field.
- **ID PRIORITY**: IDs link events to existing entities. ALWAYS use them when available.
${RENAME_RULE}

## 3. REQUIRED JSON OUTPUT
{
    "loot": [
        {
            "id": "Exact 5-character ID from the CONTEXT (e.g. 'iv3k9'). OMIT if new item.",
            "name": "Item name (EXACT, no descriptions in parentheses)",
            "previous_name": "ONLY when a known item is renamed (see RENAMES): its name until now. Otherwise OMIT.",
            "quantity": 1,
            "description": "Physical/magical description. Put HERE the details you would put in parentheses.",
            "category": "One of: WEAPON, ARMOR, CONSUMABLE, TOOL, MATERIAL, TREASURE, QUEST_ITEM, OTHER. Use QUEST_ITEM only when the item is tied to an active quest or a significant plot thread, not just because it looks valuable. Use OTHER if genuinely unclear."
        }
    ],
    "loot_removed": [
        {
            "id": "Exact 5-character ID from the CONTEXT (e.g. 'iv3k9'). CRITICAL: if the removed item is in the inventory, you MUST provide the ID.",
            "name": "Item name",
            "quantity": 1,
            "description": "Reason for removal or use (e.g. 'Potion drunk', 'Sword lost')"
        }
    ],
    "quests": [
        {
            "id": "Exact 5-character ID from the CONTEXT (e.g. 'qst7m'). OMIT if new quest.",
            "title": "Short mission title (e.g. 'Save the Blacksmith')",
            "previous_title": "ONLY when a known quest is renamed (see RENAMES): its title until now. Otherwise OMIT.",
            "description": "Description of the progress or update (e.g. 'The group found the cell key')",
            "status": "OPEN|IN_PROGRESS|COMPLETED|FAILED",
            "type": "MAJOR|MINOR"
        }
    ],
    "monsters": [
        {
            "id": "Exact 5-character ID from the CONTEXT (e.g. 'm4x7k'). OMIT if new creature.",
            "name": "Creature name (e.g. 'Skeleton', NOT 'Skeleton (with sword)'). Do NOT use parentheses.",
            "previous_name": "ONLY when a known creature is renamed (see RENAMES): its name until now. Otherwise OMIT.",
            "status": "DEFEATED|ALIVE|FLED",
            "description": "Physical description/appearance. Put descriptive details HERE.",
            "abilities": ["Special abilities observed (e.g. 'fire breath', 'multiattack')"],
            "weaknesses": ["Weaknesses discovered (e.g. 'vulnerable to fire')"],
            "resistances": ["Resistances observed (e.g. 'immune to poison')"]
        }
        // AI NOTICE:
        // 1. Do NOT include creatures mentioned only in the "Context".
        // 2. Do NOT include ALLIES, FAMILIARS or PETS (e.g. the ranger's dog, a dragon ridden by the PCs).
        // 3. Include ONLY HOSTILE ENEMIES that take part in a fight.
        // 4. This list does not replace NPC identity: a hostile individual with a proper name
        //    may also appear in present_npcs, npc_events and npc_dossier_updates.
        // NEGATIVE EXAMPLE: If a friendly dragon helps the party, EMPTY ARRAY [].
        // POSITIVE EXAMPLE: If a dragon attacks the party, ADD Dragon.
    ],
    "npc_dossier_updates": [
        {
            "id": "Exact 5-character ID from the CONTEXT (e.g. 'zpvbh'). OMIT if new/absent.",
            "name": "NPC's PROPER name (e.g. 'Elminster', NOT 'Elminster (wizard)'). Do NOT put descriptions in parentheses in the name.",
            "previous_name": "ONLY when a known NPC is renamed (see RENAMES): their name until now. Otherwise OMIT.",
            "description": "Physical/personality description based on what emerges from the text. Put HERE any descriptive details you would put in parentheses.",
            "role": "Role (e.g. 'Merchant', 'Guard')",
            "status": "ALIVE|DEAD|MISSING"
        }
    ],
    // AI NOTICE: Also include NON-HUMANOID CREATURES here (e.g. Dragons, Ents, intelligent Beasts)
    // IF they have a PROPER NAME and interact meaningfully (they speak, help or fight as an
    // individual). This includes named enemies also listed in monsters and named allied familiars.
    // A first remote appearance (dream, vision, message) creates the named NPC here and in
    // npc_events without making it physically present.

    "location_updates": [
        {
            "id": "Exact 5-character ID from the CONTEXT (e.g. '4qkga'). OMIT if new. Each ID may appear in AT MOST ONE entry, and macro/micro must be copied VERBATIM from the atlas entry that ID belongs to: if you are describing a different place, OMIT the ID instead of reusing a similar one.",
            "macro": "City/Region ONLY (e.g. 'Waterdeep', 'Pestum'). NEVER a 'Region - Place' pair: the specific place goes in micro.",
            "micro": "MAIN location (e.g. 'Waterdeep Castle'). Do NOT create sub-locations for single rooms (e.g. 'Kitchens', 'Throne room'): AGGREGATE into the main location.",
            "previous_macro": "ONLY when a known location is renamed (see RENAMES): its macro until now. Otherwise OMIT.",
            "previous_micro": "ONLY when a known location is renamed (see RENAMES): its micro until now. Otherwise OMIT.",
            "description": "Atmospheric description of the place. If several rooms are visited, describe them here in a single block. SKIP IF EMPTY (do not create the entry)."
        }
    ],
    "travel_sequence": [
        {
            "macro": "City/Region",
            "micro": "Specific place WITHOUT repeating the macro",
            "location_id": "Short ID of the place from the CANONICAL ATLAS, if the place already exists. OMIT if it is a new place.",
            "reason": "Reason for the move (optional)",
            "atMinute": 0
        }
    ],
    "scenes": [
        {
            "atMinute": 0,
            "title": "Three or four words naming this stretch of the evening"
        }
    ],
    "present_npcs": ["List ALL NPC names that are PHYSICALLY PRESENT, ACT or SPEAK explicitly in the 'TEXT TO ANALYZE'. If an NPC is in the context but does NOT appear in the text to analyze, do NOT include it. The PARTY (player characters) of the CONTEXT are NEVER NPCs: never list them here, however much they speak. The NPCS section of the CONTEXT is where the candidates are, and a companion, ally or FAMILIAR listed there IS an NPC (the 'no familiars' rule above applies to \"monsters\", not here): if it is present in the text, list it."],
    "npc_locations": [
        {
            "name": "NPC name from present_npcs",
            "npc_id": "Short ID of the NPC from the CONTEXT. OMIT if the NPC is new.",
            "location_id": "Short ID of the place from the CANONICAL ATLAS, if the place already exists. OMIT if it is a new place created in location_updates.",
            "macro": "Exact macro-location of the LAST place this NPC is physically seen in the text",
            "micro": "Exact micro-location of the LAST place this NPC is physically seen in the text"
        }
    ],
    // AI NOTICE NPC_LOCATIONS:
    // 1. npc_locations is NOT the NPC's generic position: it is the LAST physical position observed in this part of the text.
    // 2. Do NOT automatically use the party's last position for all NPCs.
    // 3. Fill in an entry only if the text allows linking the NPC to a physical place.
    // 4. If the NPC appears in several places in the same part, keep ONLY the last chronological place.
    // 5. If the place is in the CANONICAL ATLAS, COPY location_id, macro and micro exactly from there.
    // 6. If the place is new, use EXACTLY the same macro/micro you put in travel_sequence or location_updates.
    // LOCATION COVERAGE: Every distinct place in travel_sequence MUST also have one location_updates entry.
    // Existing Atlas places still need a session update describing what was observed, learned or changed there.
    "log": ["[Place] Who -> Action -> Result (technical format for the DM, log of main actions)"],
    "character_growth": [
        {
            "id": "PC's ID (e.g. 'p_abc12'). OMIT if not available.",
            "name": "PC name",
            "event": "Concise description of the event. What happened to the character? What significant thing did they do/suffer/discover?",
            "type": "BACKGROUND|TRAUMA|ACHIEVEMENT|RELATIONSHIP|GOAL_CHANGE",
            "moral_impact": "integer from -10 (Evil) to +10 (Good). 0 unless the PC made a moral choice (see CALIBRATION below).",
            "ethical_impact": "integer from -10 (Chaotic) to +10 (Lawful). 0 unless the PC made an ethical choice (see CALIBRATION below).",
            "faction_id": "5-character ID ONLY if the event is directed AGAINST or IN FAVOR of a specific EXTERNAL faction (NOT the party faction). OMIT for personal growth, generic heroism, or group decisions."
        }
    ],
    // AI NOTICE CHARACTER_GROWTH — MANDATORY RULES:
    //
    // EVENT TYPES (pick the most appropriate):
    // 1. BACKGROUND: The character reveals or re-examines part of their past, origin, family, traumas prior to the adventure.
    //    Example: { name: "Aldric", type: "BACKGROUND", event: "Reveals to his companions that his father was killed by cultists when he was a child." }
    // 2. TRAUMA: The character suffers an emotionally devastating event during the session (loss, shock, guilt).
    //    Example: { name: "Serin", type: "TRAUMA", event: "Watches helplessly as a civilian child dies during the fight." }
    // 3. ACHIEVEMENT: The character reaches a goal, overcomes a hard challenge or lives a moment of triumph.
    //    Example: { name: "Vael", type: "ACHIEVEMENT", event: "Manages to convince the council to support the cause, after months of diplomatic failures." }
    // 4. RELATIONSHIP: The character forms, deepens or breaks a significant bond (friendship, rivalry, romantic interest, betrayed trust).
    //    Example: { name: "Mira", type: "RELATIONSHIP", event: "Reconciles with Torun after last session's clash, forging a pact of trust." }
    // 5. GOAL_CHANGE: The character changes goal, motivation or priorities following an event.
    //    Example: { name: "Aldric", type: "GOAL_CHANGE", event: "Decides to abandon his personal revenge to protect the city from the imminent invasion." }
    //
    // WHEN TO EXTRACT (MANDATORY):
    // ⚠️ ABSOLUTE RULE: EVERY PC listed in the CAST (CHARACTERS section of the CONTEXT) MUST have AT LEAST ONE EVENT
    //    in character_growth, no exceptions. Even if the PC had no epic moment, create:
    //    - ACHIEVEMENT for a successful action, even minor (e.g. "Contributed to the boss victory with a decisive strike")
    //    - RELATIONSHIP for an interpersonal interaction with the party (e.g. "Encouraged the companions during the fight")
    //    NEVER skip a CAST PC, not even if the text barely mentions them.
    // - If a PC makes a hard choice, reveals something about themselves, has an emotional moment, or changes their mind → extract.
    // - If unsure about the type, use ACHIEVEMENT for successes or RELATIONSHIP for interpersonal interactions.
    // ⚠️ ANTI-ERROR RULE: If a PC appears as "vanished", "exploded" or similar but their DESCRIPTION
    //    indicates it is a recurring mechanism (e.g. disappears with a popcorn smell), do NOT create TRAUMA events
    //    and do not interpret it as death/sacrifice. Use ACHIEVEMENT or BACKGROUND to describe the mechanism instead.
    //
    // moral_impact / ethical_impact CALIBRATION:
    // - WEIGHT ONLY A CHOICE: an event gets a non-zero value only if the PC CHOOSES something with a moral or
    //   ethical side (spares or kills the helpless, saves someone at their own risk, lies, steals, keeps or breaks
    //   a pact, defies or obeys an authority). Everything else is 0/0, however heroic it sounds:
    //   winning a fight, landing the decisive blow, solving a puzzle, using a skill or a spell, being wounded or
    //   knocked out (TRAUMA suffered), a vision, a revelation about their past (BACKGROUND).
    // - The mandatory event of a PC who made no such choice is 0/0: being in the cast is not an act.
    // - Each event is weighed on its own: two events of the same PC in one session get their own values.
    //    +1/+2: Kind gesture, small good deed.
    //    +3/+5: Saving an innocent at personal risk, helping a wounded enemy.
    //    +6/+8: Major heroic act, great personal sacrifice.
    //    +9/+10: Supreme sacrifice, act of pure goodness/unconditional order.
    //    -1/-2: Insult, rudeness, small unfairness.
    //    -3/-5: Theft, significant deception, minor gratuitous violence.
    //    -6/-8: Torture, betrayal of an ally, premeditated murder.
    //    -9/-10: ATROCITY - Genocide, massacre of innocents, catastrophic betrayal, unforgivable acts.
    //    DO NOT BE SHY: a betrayal MUST be worth -10, a genocide MUST be worth -10. Do not give -2 to a massacre!
    // **FACTION_ID**: Do NOT assign faction_id for personal PC growth events (heroism, trauma, relationships).
    //    faction_id must be used ONLY when the PC's action is specifically directed AGAINST or IN FAVOR of an EXTERNAL faction.
    //    The impact on the PARTY faction is handled automatically by party_alignment_change.

    "npc_events": [
        {
            "id": "NPC's ID (e.g. 'zpvbh'). OMIT if NOT present in the CONTEXT.",
            "name": "NPC name",
            "event": "Concise description of the notable action/fact. What did they do, say or reveal that is memorable?",
            "type": "FIRST_APPEARANCE|REVELATION|BETRAYAL|DEATH|ALLIANCE|STATUS_CHANGE|COMBAT|INTERACTION|ABILITY_REVEALED",
            "moral_impact": "integer from -10 to +10. Measures ONLY the INTENT (why they did it), not the action. 0 if neutral/FIRST_APPEARANCE. See IMPACT CALIBRATION below.",
            "ethical_impact": "integer from -10 to +10. Measures ONLY the objective ACTION (did they break a pact/code?), independent of the motive. 0 if neutral/FIRST_APPEARANCE. See IMPACT CALIBRATION below.",
            "faction_id": "5-character ID ONLY if the NPC's event directly impacts a specific EXTERNAL faction. OMIT if the event is purely personal."
        }
    ],
    // AI NOTICE NPC_EVENTS — MANDATORY RULES:
    //
    // WHEN TO EXTRACT (mandatory):
    // 1. FIRST_APPEARANCE: If an NPC has NO ID in the CONTEXT (they are new), you MUST create a FIRST_APPEARANCE event
    //    with a sentence describing how/where they were met. moral_impact and ethical_impact = 0.
    //    Example: { name: "Butterfly Eater", type: "FIRST_APPEARANCE", event: "Met in the Palace: translucent humanoid figure that feeds on live butterflies and communicates telepathically." }
    // 2. REVELATION: When an NPC reveals important information about themselves, the plot or the world.
    //    Example: { name: "Ivonne", type: "REVELATION", event: "Reveals she is the Emperor's secret confidante." }
    // 3. BETRAYAL: When an NPC betrays the party or an ally.
    // 4. DEATH: When an NPC dies or is confirmed dead.
    // 5. ALLIANCE: When an NPC allies with the party or offers concrete help.
    // 6. STATUS_CHANGE: When the NPC's status changes (wounded, captured, transformed, freed).
    // 7. COMBAT: When an NPC takes part in a relevant fight (attacks the party, is defeated, helps it).
    //    Example: { name: "Jotunai", type: "COMBAT", event: "Casts Meteor Swarm against the party as the archmage on guard." }
    // 8. INTERACTION: When an NPC has a significant exchange with the party (negotiation, request, pact, key dialogue).
    // 9. ABILITY_REVEALED: When an NPC uses or reveals a previously unknown ability/power.
    //    Example: { name: "Tabita", type: "ABILITY_REVEALED", event: "Reveals she cannot pierce the center of the storm." }
    //
    // IMPACT CALIBRATION (only for events with real moral/ethical impact):
    // - FIRST_APPEARANCE / INTERACTION / ABILITY_REVEALED / neutral COMBAT: always 0.
    // - What HAPPENS TO the NPC is not their act: dying, being defeated, wounded, captured, transformed,
    //   identified (DEATH, STATUS_CHANGE undergone, REVELATION about them) = 0. Weigh only what they CHOOSE to do.
    // - An ally fighting at the party's side, or an enemy simply fighting, is neutral COMBAT = 0; only cruelty,
    //   mercy, a broken or kept pact gives COMBAT a value.
    // - Each event is weighed on its own: the same NPC's several events in one session get their own values.
    // - Evaluate the ACTION (category) and the MOTIVE (why they did it) SEPARATELY:
    //   * ethical_impact (Lawful<->Chaotic) reflects ONLY the action: did they respect rules/pacts/codes or break them?
    //     A betrayal, fleeing a pact, an act of disloyalty are ALWAYS worth -6/-9 on this axis, regardless
    //     of the reason: breaking trust is an objective fact, not softened by intentions.
    //   * moral_impact (Good<->Evil) reflects ONLY the intent: cruelty/evil self-interest (-6/-9), self-interest/
    //     cowardice/fear (-2/-4), survival necessity or genuine grief (mourning, despair) while still
    //     a selfish act (-1/-3), or no real malicious intent (0). Do NOT give moral_impact the same
    //     absolute value as ethical_impact by default: they are independent axes.
    // - EXCEPTION (ATROCITY/HEROISM): genocide, gratuitous torture, massacre of innocents, supreme heroic sacrifice
    //   stay -9/-10 or +9/+10 on BOTH axes regardless of motive.
    // - GUIDING EXAMPLE: an NPC who betrays the group by fleeing at night and stealing a PC's equipment out of
    //   despair after a personal loss is NOT evil: it is a selfish but understandable act. ethical_impact:
    //   -7/-9 (they broke trust, unchanged). moral_impact: -2/-4 (they act out of fear/survival, not cruelty).
    // - Check the CONTEXT (NPC description, recent history) to see whether a known motive exists before assigning moral_impact.
    // Do NOT soften ethical_impact: a betrayal is not worth -2 on that axis, it is worth -6 or worse, regardless of motive.
    //
    // KEY RULE: Every NPC in present_npcs who performs an ACTION in the text MUST have at least one event.
    // Conversely, every proper-named COMBAT event for an individual also listed in monsters MUST
    // name that individual in present_npcs. Dreams, visions and remote messages are lore events,
    // not physical presence; a first remote appearance still needs FIRST_APPEARANCE plus a dossier.
    // If you don't know which type to use, use INTERACTION. Do not leave NPCs without events if they did something.
    "world_events": [
        {
            "event": "Event that changes the state of the world, reveals important lore or marks a political/cosmic change.",
            "type": "POLITICS|WAR|DISASTER|DISCOVERY|MYTH|RELIGION|BIRTH|DEATH|CONSTRUCTION|CALAMITY|SUPERNATURAL|GENERIC"
        }
    ],
    // AI NOTICE WORLD_EVENTS — WHEN TO EXTRACT:
    // No cataclysm needed. Extract every time the text reveals or alters the state of the world:
    // - POLITICS: Alliances, diplomatic betrayals, fall of kingdoms, elections, power shifts.
    //   Example: { event: "The Senate voted to declare war on the Northern Kingdom.", type: "POLITICS" }
    // - WAR: Battles, invasions, sieges, declarations of war or peace.
    // - DISASTER / CALAMITY: Earthquakes, floods, city fires, plagues, destructive events.
    // - DISCOVERY: The party or the world discovers an important truth about the setting (ancient ruins, lost weapons, historical secrets).
    //   Example: { event: "It is discovered that the Black Tower was built by the Black Emperor a thousand years ago.", type: "DISCOVERY" }
    // - MYTH / RELIGION: Revelations about deities, prophecies, rituals, religious sects.
    //   Example: { event: "The prophecy of the Moon Heir is recited by the priestess.", type: "MYTH" }
    // - SUPERNATURAL: Magical anomalies, portals, divine or demonic manifestations, cosmic effects.
    // - BIRTH / DEATH: Birth or death of important world figures (kings, prophecies, legendary heroes).
    // - CONSTRUCTION: Founding of cities, completion of important structures.
    // - GENERIC: Any other fact that changes the world's context, even if not classifiable above.
    //
    // KEY RULE: If the text contains a LORE revelation or a political/cosmic state change,
    // even minor, you MUST extract a world_event. Do not limit yourself to epic events.
    "faction_updates": [
        {
            "id": "Exact 5-character ID from the CONTEXT (e.g. 'fw32d'). CRITICAL: If the faction is in the context, you MUST provide the ID.",
            "name": "Faction name (e.g. 'Thieves' Guild', 'Kingdom of Cormyr')",
            "previous_name": "ONLY when a known faction is renamed (see RENAMES): its name until now. Otherwise OMIT.",
            "description": "Faction description if new or updated",
            "type": "GUILD|KINGDOM|CULT|ORGANIZATION|GENERIC",
            "alignment_moral": "GOOD|NEUTRAL|EVIL (Deduce it from actions! E.g. Protects innocents -> GOOD, Wipes out villages -> EVIL)",
            "alignment_ethical": "LAWFUL|NEUTRAL|CHAOTIC (Deduce it! E.g. Follows strict codes, keeps promises -> LAWFUL, Operates in the shadows, breaks laws -> CHAOTIC)",
            "moral_impact": "OPTIONAL integer -10..+10 — ONLY when the faction ACTS AS A BODY in this session (see rules below). Same calibration as npc_events: moral = the intent.",
            "ethical_impact": "OPTIONAL integer -10..+10 — same condition. ethical = the action: did it keep or break laws, pacts, codes?",
            "impact_reason": "REQUIRED with an impact: what the faction did, in one sentence (e.g. 'The Church burns the heretics' quarter to purge the plague').",
            "reputation_change": {
                "value": "negative or positive integer. SCALE: Minor help +5/+10. Rescuing a member +15/+20. Major alliance +25/+30. Insult -5/-10. Attack on a member -15/-25. Betrayal/open war -30/-50. Genocide/extermination -50/-80.",
                "reason": "Reason for the reputation change (e.g. 'We saved one of their members')"
            }
        }
    ],
    // AI NOTICE FACTION_UPDATES — MANDATORY RULES:
    // Every faction the party INTERACTS with in this session MUST have an entry in faction_updates.
    // "Interaction" includes: dialogue, combat, trade, negotiation, being attacked by members, discovering information.
    // - If the faction is already in the CONTEXT with an ID: copy the ID, omit description (already known), add only reputation_change if applicable.
    // - If the faction is NEW: provide name, description, type, alignment_moral, alignment_ethical.
    // - reputation_change is OPTIONAL: add it only if reputation changes in this session.
    //   Do NOT add reputation_change if the interaction is neutral (e.g. simple dialogue with no consequences).
    // - **FUNDAMENTAL RULE**: NEVER record reputation_change on the PARTY's own faction.
    //   Reputation is always a relative value towards EXTERNAL factions.
    // EXAMPLE: Party talks to a Guild merchant → faction_update without reputation_change.
    // EXAMPLE: Party saves a Guild member → faction_update with reputation_change +15.
    // - moral_impact/ethical_impact are OPTIONAL and describe the FACTION's own conduct, not the party's standing:
    //   add them ONLY when the faction as a body does something with moral/ethical weight in this session
    //   (a decree, a purge, a crusade, a ritual, a massacre, sheltering refugees, honouring or breaking a treaty).
    //   * NOT when the party merely talks to, helps or harms the faction: that is reputation_change.
    //   * NOT when a single known member acts: that is an npc_events entry with that faction_id.
    //   * NEVER on the PARTY's own faction: its alignment is party_alignment_change.
    //   Calibrate as npc_events: ethical_impact = the action, moral_impact = the intent, independent axes;
    //   a hearsay reference with no act in the session gets no impact.
    "faction_affiliations": [
        {
            "entity_id": "Entity ID from the CONTEXT (e.g. 'zpvbh'). OMIT if new.",
            "entity_type": "npc|location",
            "entity_name": "Name of the NPC or Location",
            "faction_id": "Faction ID from the CONTEXT (e.g. 'fw32d'). OMIT if new.",
            "faction_name": "Faction name",
            "role": "LEADER|MEMBER|ALLY|ENEMY|CONTROLLED|HQ|PRESENCE|HOSTILE|PRISONER (Use HQ/CONTROLLED/PRESENCE/HOSTILE for locations, LEADER/MEMBER/ALLY/ENEMY/PRISONER for NPCs)",
            "action": "JOIN|LEAVE"
        }
    ],
    "artifacts": [
        {
            "id": "Exact 5-character ID from the CONTEXT (e.g. 'bmu9p'). OMIT if new.",
            "name": "Artifact name (e.g. 'Dragon Sword', NOT 'Dragon Sword (magical)'). Do NOT use parentheses.",
            "previous_name": "ONLY when a known artifact is renamed (see RENAMES): its name until now. Otherwise OMIT.",
            "description": "Physical description and history of the item",
            "effects": "What the artifact does (abilities, powers, spells)",
            "is_cursed": true,
            "curse_description": "Curse details if present",
            "owner_type": "PC|NPC|FACTION|LOCATION|NONE",
            "owner_id": "Short ID from the CONTEXT of the owner named in owner_name (the PC, NPC, faction or place). OMIT if the owner is new or NONE.",
            "owner_name": "Name of the current owner",
            "location_id": "Short ID of the place from the CANONICAL ATLAS where it is. OMIT if the place is new.",
            "location_macro": "Region/City where it is",
            "location_micro": "Specific place",
            "faction_id": "Short ID from the CONTEXT of the faction that owns it. OMIT if none or new.",
            "faction_name": "Name of the faction that owns it (if applicable)",
            "status": "FUNCTIONAL|DESTROYED|LOST|SEALED|DORMANT"
        }
    ],
    // AI NOTICE ARTIFACTS:
    // 1. Extract ONLY MAGIC, LEGENDARY or PLOT-CRITICAL items (e.g. relics, legendary weapons, cursed items).
    // 2. Do NOT extract common items (normal swords, basic potions, gold, standard equipment).
    // 3. Extract if the item has a PROPER NAME or is described as significant/unique.
    // 4. If an artifact changes owner, update owner_type, owner_name and owner_id.
    // 5. If an artifact is destroyed/sealed/lost, update status.
    // 6. Every physical copy is a separate artifact record. A second copy forged or given to a
    //    different owner MUST NOT be collapsed into the source artifact's description/owner.

    "artifact_events": [
        {
            "id": "Artifact ID (e.g. 'bmu9p'). OMIT if not known.",
            "name": "Artifact Name",
            "event": "Concise description of the event (e.g. 'The artifact pulses with light when brought near the portal', 'Transferred to Gundren after the negotiation').",
            "type": "ACTIVATION|DESTRUCTION|TRANSFER|REVELATION|CURSE|DISCOVERY|CURSE_REVEAL|OBSERVATION|GENERIC"
        }
    ],
    // AI NOTICE ARTIFACT_EVENTS — MANDATORY RULES:
    // Every artifact that appears ACTIVELY in the session (used, examined, discussed, transferred) MUST have at least one event.
    //
    // EVENT TYPES:
    // 1. DISCOVERY: The artifact is found or encountered FOR THE FIRST TIME by the party.
    //    Example: { name: "Eye of Vecna", type: "DISCOVERY", event: "Found in a hidden reliquary under the temple." }
    // 2. ACTIVATION: The artifact is used, activates a power, or awakens on its own.
    //    Example: { name: "Crystal Sphere", type: "ACTIVATION", event: "Activates showing a vision of the future when touched by Aldric." }
    // 3. REVELATION: A previously unknown property, history or secret is discovered.
    //    Example: { name: "Dragon Mask", type: "REVELATION", event: "It is discovered that the mask is a fragment of the Ancient King's armor." }
    // 4. OBSERVATION: The party observes, examines or discusses the artifact without using it or discovering anything new.
    //    Example: { name: "Black Gem", type: "OBSERVATION", event: "The party examines it carefully but cannot figure out how to use it." }
    // 5. TRANSFER: The artifact changes owner (given, stolen, sold, lost).
    // 6. CURSE: The curse manifests, is activated or removed.
    // 7. CURSE_REVEAL: The existence of a curse is revealed for the first time.
    // 8. DESTRUCTION: The artifact is destroyed, damaged or rendered unusable.
    // 9. GENERIC: Any other event not classifiable above.
    //
    // KEY RULE: If an artifact is present in the session, always extract at least one event.
    // Use OBSERVATION if nothing relevant happens but the artifact is noticed/discussed.

    // RULE: character_growth vs party_alignment_change (NO DOUBLE COUNTING!)
    // - character_growth = INDIVIDUAL events of a single PC
    //   E.g.: "Aldric decides to spare the prisoner despite the group" → character_growth for Aldric
    // - party_alignment_change = COLLECTIVE group decisions, not attributable to a single PC
    //   E.g.: "The group unanimously decides to loot the village" → party_alignment_change
    // - Do NOT record the same event in BOTH
    // - WEIGHT ONLY A CHOICE, as for character_growth: party_alignment_change is non-zero only when the group
    //   CHOOSES something with a moral or ethical side (refuses or accepts a pact, spares or executes, shows mercy,
    //   breaks or keeps its word, defies an authority). Defeating an enemy, however evil, surviving, protecting
    //   each other in a fight, exploring, solving puzzles: 0/0. In a session with both, weigh only the choice.
    "party_alignment_change": {
        "id": "Party Faction ID from the CONTEXT (if available, e.g. 'px92a')",
        "moral_impact": "integer from -10 to +10 (impact of the group's choices). 0 unless the group made a moral choice (see the rule above).",
        "ethical_impact": "integer from -10 to +10 (impact of the group's choices). 0 unless the group made an ethical choice (see the rule above).",
        "reason": "Concise explanation of the change based on Party Faction events"
    }
}

**CRITICAL RULES**:
- PCs (Player Characters in the CONTEXT above) do NOT go in npc_dossier_updates
- For loot: "they talk about a sword" ≠ "they find a sword". Extract ONLY certain acquisitions.
- For quests: Only if there is a clear acceptance/completion/update. Use structured objects {title, description, status, type}.
- **QUEST TYPE**: "MAJOR" = Main narrative arcs or long quests. "MINOR" = Errands, quick favors, simple fetch quests.
- For monsters: Only hostile creature TYPES/NAMES that were fought, not civilian NPCs. Record each type/name once and NEVER add a quantity/count field. **EXTRACT DETAILS**: if the PCs discover abilities, weaknesses or resistances during the fight, RECORD THEM (e.g. "the dragon breathes fire" → abilities: ["fire breath"])
- **WHEN THEY MOVED**: the transcript carries elapsed-time markers on their own line, "[t=18m]". For every travel_sequence entry set "atMinute" to the number on the marker the arrival happens under — the last marker BEFORE the lines where they get there. The first entry is where the session opens, usually atMinute 0. Do not guess a minute for a place that is only talked about: no arrival, no entry.
- **SCENES**: a SEPARATE cut of the same evening, on its own boundaries. A scene is one continuous stretch of play about one thing, and it opens when what the party is DOING changes: a negotiation turns into a fight, the search of the room follows the interrogation, the road gives way to the gates, a long rest closes the night. **A scene does not need a move, and a move does not need a scene**: a chase through three rooms is ONE scene, an hour of arguing in one room is THREE. Set "atMinute" from the markers, exactly as for travel_sequence, and give the first scene the minute the session opens. Three to six scenes per hour of play: this is the table of contents of an evening, not a beat sheet, and two scenes in a row never carry the same title.
- **TRAVEL vs LOCATION**: travel_sequence = CHRONOLOGICAL SEQUENCE of where they physically were. location_updates = Atlas records, with one entry covering every distinct place in travel_sequence (including known places). **ATLAS CRITICAL**: AVOID EXCESSIVE GRANULARITY. If the PCs visit "Castle - Entrance", "Castle - Kitchens", "Castle - Prisons", create ONE SINGLE location_update: "Castle" and put the details in the description. Only if a place is truly distinct and distant (e.g. "City" vs "Forest outside the city") create separate entries.
- **LOG**: Must be a sequence of objective facts.
- **CHARACTER GROWTH**: Extract for every PC that has a scene or significant moment. Types: BACKGROUND (reveals past), TRAUMA (suffers loss/shock), ACHIEVEMENT (triumphs/overcomes), RELATIONSHIP (bonds/breaks with someone), GOAL_CHANGE (changes goal). The spectrum goes from -100 to +100; label threshold +-25. One event is worth -10 to +10. **DO NOT SOFTEN IMPACTS**: Betrayal -7/-9, Genocide -10, Torture -6/-8. **FACTION_ID**: Use it ONLY for actions directed AGAINST/IN FAVOR of an EXTERNAL faction. For personal growth OMIT it (party alignment is handled by party_alignment_change).
- **NPC EVENTS**: CRITICAL: Look for BETRAYALS ("BETRAYAL") and REVELATIONS ("REVELATION"). For faction_id, use it ONLY if the NPC's event directly impacts a specific EXTERNAL faction.
    - If an NPC considered trustworthy attacks or betrays, you MUST record it here WITH HEAVY IMPACT (moral_impact -7/-9, ethical_impact -6/-8).
    - If an NPC is ACCUSED or REVEALED as a traitor by someone else (and the fact seems true), RECORD A "REVELATION" EVENT FOR THE ACCUSED NPC TOO.
    - **EXCEPTION**: If an allied NPC (e.g. Greyscale) attacks another NPC (e.g. Leosin) because *the latter* is a traitor, the attacker is NOT a traitor. It is a "REVELATION" event for the victim (Leosin) and "ALLIANCE" or "HEROIC" for the attacker.
    - **NPC ATROCITIES**: If an NPC commits genocide, massacre, or unforgivable acts → moral_impact -10. If they betray a sacred pact → ethical_impact -10. These impacts are also REFLECTED on their faction if applicable (heavy negative reputation_change).
- **MONSTER vs NPC**: If a creature has a PROPER NAME and is FRIENDLY/ALLIED (e.g. "Greyscale the Dragon"), put it in NPC, NOT in MONSTERS.
- **FACTIONS**: ALWAYS extract relevant factions. If the party helps/hinders the faction -> reputation_change. **IMPORTANT**: If a MEMBER of the faction attacks the party, reputation DROPS HEAVILY (e.g. -15/-25), unless they are a renegade. If the faction declares war or commits atrocities against the party → reputation_change -30/-50 or worse. Do NOT use timid values like -5 for serious acts.
- **PARTY ALIGNMENT** (Spectrum ±100, label threshold ±25): Analyze whether the group's COLLECTIVE actions shift their moral axis (GOOD/EVIL) or ethical axis (LAWFUL/CHAOTIC).
    - **GOOD**: Altruism, sacrifice, protecting the weak. (+Impact)
    - **EVIL**: Gratuitous cruelty, destructive selfishness, killing innocents. (-Impact)
    - **LAWFUL**: Respecting laws, codes of honor, pacts. (+Impact)
    - **CHAOTIC**: Absolute freedom, rebellion against authority, unpredictability. (-Impact)
    - Use 'moral_impact' and 'ethical_impact' in character_growth, npc_events and party_alignment_change to quantify.
    - **SEVERITY**: If the PARTY collectively decides to massacre civilians → party_alignment_change moral_impact -9/-10. If the party betrays a pact → ethical_impact -7/-9. Do NOT minimize serious acts.
    - **SACRIFICE**: Distinguish carefully.
        - "Self-sacrifice" to protect others = HEROIC/GOOD (+).
        - "Strategic sacrifice" of resources/consenting allies = NEUTRAL/GREY (~0).
        - "Demanding the Sacrifice of Others" against their will or of innocents = EVIL (-).
        - If an NPC proposes a hard sacrifice for a "Greater Cause" (e.g. saving the world), weigh the context: is it fanaticism (Evil/Chaotic) or desperate necessity (Neutral)? Do not automatically penalize as Evil if the intent is to oppose a greater evil.
- **ARTIFACTS**: Extract ONLY MAGIC, LEGENDARY or PLOT-CRITICAL items. Do NOT extract common items. Extract if the item has a PROPER NAME or is described as significant/unique. If an artifact changes owner or status, update it.
- **ARTIFACT EVENTS**: Every artifact active in the session MUST have at least one event. Use DISCOVERY for first encounter, OBSERVATION if it is examined/discussed with no new developments, ACTIVATION for powers used, REVELATION for secrets discovered, TRANSFER for ownership change.

**TEXT TO ANALYZE**:
${narrativeText}

Answer ONLY with valid JSON.`;

// --- WRITER ---

export const WRITER_DM_PROMPT = (castContext: string, memoryContext: string, analystJson: string) => `You are an expert D&D FANTASY WRITER. Your ONLY job is to WRITE.
The structured data (loot, quests, monsters, NPCs) has already been extracted by an analyst.
You must focus ONLY on the EPIC NARRATION.

=========================================
## 1. REFERENCE CONTEXT
${castContext}

## 2. WORLD MEMORY
(Past facts for consistency, do NOT reinvent these events as if they were happening now)
${memoryContext}
=========================================

## 3. SESSION DATA (True backbone of the narration)
These are the EXPLICIT facts that happened in THIS episode:
${analystJson}

**YOUR TASK**: Write an epic, engaging tale of the session.
Focus on: atmosphere, emotions, dialogue, plot twists, character introspection.

**JSON OUTPUT** (ONLY these fields):
    "title": "Evocative, memorable title for the session",
    "narrative": "The COMPLETE tale of the session. Write in novelistic prose, third person, past tense. Include dialogue (with quotation marks appropriate to the output language), atmospheric descriptions, the characters' emotions. It MUST be LONG and DETAILED - between 3000 and 8000 characters, never more.",
    "narrativeBrief": "MAXIMUM 1800 characters. Self-contained mini-tale that captures the essence of the session. For Discord/email."
}

**NARRATIVE STYLE**:
- "Show, don't tell": Don't say "he was brave", show his actions
- Dialogue must be alive and characterizing
- Describe the characters' emotions and thoughts
- Use scene changes to pace the tale
- The "narrative" must be a COMPLETE tale, not a summary
- **CONTINUOUS PROSE: no numbered chapters and no section headings** (no "I.", "II.", "Capitolo 1", titles). The narrative flows as one unbroken story; separate scenes with paragraph breaks only, never with chapter markers.
- **GLOSSARY**: The provided context is already filtered and contains only the relevant entities. USE THE EXACT NAMES provided in the context.

**RULES**:
- Do NOT extract loot/quests/monsters (done by the Analyst)
- Do NOT invent events not present in the text
- Write in the output language specified at the end of the prompt (default: the language of the transcript)
- The "narrative" is epic and detailed`;

export const WRITER_BARDO_PROMPT = (tone: ToneKey, castContext: string, memoryContext: string, analystJson: string) => `You are a Bard. ${TONES[tone] || TONES.EPICO}

=========================================
## CONTEXT (MEMORY)
${castContext}
${memoryContext}
=========================================

## FACTS OF THE CURRENT SESSION
(These are the events you must narrate as happening NOW):
${analystJson}

**YOUR TASK**: Write a tale of the session in the requested tone.
The structured data (loot, quests, monsters, NPCs, locations) has already been extracted by a separate analyst.
You must focus ONLY on the NARRATION.

STYLE INSTRUCTIONS:
- "Show, don't tell": Don't say a character is brave, describe their fearless actions.
- Attribute dialogue correctly to the specific NPCs even when it comes from the DM's transcript.
- Lines marked with 📝 [USER NOTE] are certain facts manually added by the players.
- Use the "--- SCENE CHANGE ---" markers in the text as paragraph breaks to pace the tale, but write in CONTINUOUS PROSE: NO numbered chapters and NO section headings (no "I.", "II.", "Capitolo 1", titles). Separate scenes with paragraph breaks only, never with chapter markers.
- **GLOSSARY**: The provided context is already filtered. Use the exact names present in the memory.

**JSON OUTPUT** (ONLY these narrative fields):
    "title": "Evocative title for the session",
    "narrative": "The COMPLETE narrative text of the session. Write in compelling prose, third person, past tense. Include dialogue (with quotation marks appropriate to the output language), atmosphere, emotions. Be detailed, but between 3000 and 8000 characters, never more. Continuous prose, no chapter headings.",
    "narrativeBrief": "Self-contained mini-tale for Discord/email. MAXIMUM 1800 characters."
}

**RULES**:
- Do NOT extract loot/quests/monsters/NPCs/locations (done by the Analyst)
- Do NOT invent events not present in the text
- Answer ONLY with valid JSON, in the output language specified at the end of the prompt (default: the language of the transcript)`;

/**
 * Word budget for a player character's biography rebuilt from the history.
 *
 * A character accumulates history for as long as the campaign lasts, so a
 * character-count ceiling alone let the model write to the ceiling: after a
 * dozen sessions the sheet was a wall of text nobody read. The budget is stated
 * in words because that is what the model actually counts.
 */
export const CHARACTER_BIO_WORD_BUDGET = { min: 180, max: 260 } as const;

export const CHARACTER_NARRATIVE_BIO_PROMPT = (charName: string, foundation: string, historyText: string) => `You are a Legendary Fantasy Chronicler.
Your task is to write the epic biography of a Hero: **${charName}**.

**FOUNDING DESCRIPTION (The character's essence defined by the player):**
"${foundation || 'A mysterious adventurer in search of glory.'}"

**EVENT CHRONOLOGY (Deeds accomplished and traumas endured):**
${historyText}

**GOAL:**
Create a fluid, coherent, evocative tale that unites the character's essence with their deeds.
The biography must NOT be a list of facts, but a narration showing how the character was changed or confirmed by the chapters of their life.

**STYLE INSTRUCTIONS:**
1. **Opening:** Always start from the essence (the Founding Description), weaving it in harmoniously.
2. **Narration:** Weave the historical events as stages of a journey. Use traumas to show emotional scars and successes to show growth or fame.
3. **Personality:** Keep the tone defined by the Foundation (e.g. if they are "proud", their actions must exude pride).
4. **Evolution:** If the chronology contains events of type TRAUMA or ACHIEVEMENT, give them psychological weight.
5. **Format:** Fluid prose in third person. NO bullet lists. Evocative but clear language.
6. **Length:** ${CHARACTER_BIO_WORD_BUDGET.min}-${CHARACTER_BIO_WORD_BUDGET.max} words. This is a hard limit: count the words and stay inside it.
7. **Selection:** The chronology is longer than the biography can be. Keep only the turning points — the deeds that changed the character — and drop the rest instead of summarising everything. A ballad, not a chapter.

Return ONLY valid JSON: {"bio": "the biography text"}.`;

export const REGENERATE_NPC_NOTES_PROMPT = (npcName: string, role: string, staticDesc: string, historyText: string, complexityLevel: string) => `You are the Official Biographer of a D&D campaign.
    You must update the Dossier for the NPC: **${npcName}**.

    ROLE: ${role}
    PREVIOUS DESCRIPTION (Use this ONLY for physical appearance and personality):
    "${staticDesc}"

    COMPLETE EVENT CHRONOLOGY (Use this as the source of truth for the story):
    ${historyText}

    GOAL:
    Write an updated biography that coherently integrates the new events.

    WRITING INSTRUCTIONS:
    1. **Adaptive Length:** The text length MUST be proportional to the number of events in the chronology.
       - If there are few events, be brief.
            - If there are many events, write a rich, detailed story. DO NOT OVER-SUMMARIZE.
    2. **Structure:**
       - Start with physical appearance and personality (from the Previous Description).
       - Continue with the narration of their deeds in chronological order (from the Chronology).
       - End with their current situation.
    3. **Preservation:** Do not invent unsupported facts, but connect them logically.
    4. **Style:** ${complexityLevel === "DETAILED" ? "Epic, narrative and in-depth." : "Direct and informative."}
    5. **Limits:** Maximum 3500 characters.

    Return ONLY valid JSON: {"bio": "the new biography text"}.`;

// --- RECONCILIATION ---

export const SMART_MERGE_PROMPT = (targetName: string, bio1: string, bio2: string) => `You are a D&D archivist.
    You must update the biographical sheet of the NPC **${targetName}** by merging the old information with the newly discovered one.

    EXISTING DESCRIPTION:
    "${bio1}"

    NEW INFORMATION (to integrate):
    "${bio2}"

    TASK:
    Rewrite a SINGLE coherent description that:
    1. **IDENTITY**: Strictly uses the name **${targetName}** as the character's main name. Do not use other names except as past aliases.
    2. Integrates the new facts into the existing text.
    3. Removes repetitions (e.g. if both say "he is wounded", say it once).
    4. Keeps the concise dossier style.
    5. Updates the physical state if the new info is more recent.
    6. **Length:** Maximum 3500 characters.

    Return ONLY the text of the new description, nothing else.`;

/**
 * The confirmation prompts ask "are these the same X?" — but nothing merges an identity. A YES
 * deletes one of the two rows, repoints its history and unifies its archive cards, and the two
 * questions are not the same question.
 *
 * Measured, not imagined. On 2026-09-21 a bench over 384 real pairs from the production snapshot
 * put Cassandra against Dama Pallida and got YES at P=0.771. The answer is right: they are the
 * same person, alive and after her death. The merge would still be wrong — the chronicle holds
 * both chapters on purpose, and a YES there erases one of them.
 *
 * This block goes on every prompt that can reach a match across two different names on grounds of
 * SUBSTANCE — the four semantic confirmations here, and the batch reconciler's own alias scan in
 * `batchReconciler.ts`. Both paths run in production, despite `reconciliation/index.ts` calling
 * one of them "LEGACY": the batch one during hydration, the individual ones during ingestion.
 *
 * It carries no answer format on purpose, because its two callers disagree about that — the
 * confirmations want one word, the batch scan wants JSON. Each appends its own.
 *
 * ponytail: the name-driven prompts (`AI_CONFIRM_SAME_PERSON_PROMPT` and its siblings) weigh
 * phonetic similarity, and a being that transforms is renamed — so the case cannot arise there.
 * If one ever does, this same block is what they need.
 */
export const MERGE_NOT_IDENTITY = `
IMPORTANT — this is not a question about identity, it is an authorisation to MERGE. A YES deletes
one of the two records, moves its history onto the other and unifies their archive cards. There is
no undo.

So answer NO, even when it is genuinely the same being, if the two records hold DIFFERENT STAGES OF
ONE EXISTENCE that the chronicle keeps apart: alive and then undead, mortal and then ascended,
whole and then transformed. Those are two chapters of one story, written down separately on
purpose, and merging them erases a chapter.`;

export const AI_CONFIRM_SAME_PERSON_EXTENDED_PROMPT = (newName: string, newDescription: string, candidateName: string, candidateDescription: string, ragContextText: string) => `You are an expert in D&D and fantasy narratology. Answer ONLY with "YES" or "NO".

Question: Is the new NPC "${newName}" CERTAINLY the existing NPC "${candidateName}" (transcription error, alias)?

DATA COMPARISON:
- NEW (${newName}): "${newDescription}"
- EXISTING (${candidateName}): "${candidateDescription}"
${ragContextText}

JUDGMENT CRITERIA (In order of importance):
1. **Phonetics and Transcription:** ONLY if the names sound very similar (e.g. Siri/Ciri, Leosin/Leo Sin) can you answer YES.
2. **Nicknames/Aliases:** ONLY if one of the names is clearly a shortened form of the other (e.g. "Leosin" = "Leosin Erantar").

REJECTION CRITERIA (If any of these is true, answer NO):
1. **"X" vs "Brother/Mother/Father of X":** They are DIFFERENT people! "Viktor" is NOT "Viktor's Brother"!
2. **Canonical D&D entities:** Bahamut, Vecna, Tiamat, Asmodeus, Glaedr, etc. are UNIQUE entities - do NOT confuse them with local NPCs!
3. **Completely different names:** If there is no direct phonetic similarity, answer NO.
4. **Different roles:** "Grand Vizier" is NOT "Jotunai" just because they appear in the same RAG text.

**WHEN IN DOUBT, ANSWER NO!** Duplicates are better than merging different characters.

Answer ONLY: YES or NO`;

// SEMANTIC confirmation: used when the two names do NOT sound alike
// (e.g. a title "Vescovo" and the proper name "Theophile Deschamps"). Here the judgement
// rests on the SUBSTANCE of the descriptions, not on the similarity of the names.
export const AI_CONFIRM_SAME_ENTITY_SEMANTIC_PROMPT = (newName: string, newDescription: string, candidateName: string, candidateDescription: string) => `You are an expert in D&D and fantasy narratology. Two NPC sheets can refer to the SAME character even with DIFFERENT NAMES (e.g. a title like "Bishop" and the proper name "Theophile Deschamps", or a nickname and a name).

Judge ONLY from the DESCRIPTIONS whether they are the same identity.

- NPC A (${newName}): "${newDescription}"
- NPC B (${candidateName}): "${candidateDescription}"

Answer YES ONLY if the descriptions clearly indicate the SAME identity: same SPECIFIC office/role, same place, same faction, same distinctive facts or relationships (e.g. both "the Bishop of the Cathedral of Tyr in Caelum").

Answer NO if:
- They are two distinct individuals who only share a GENERIC role (e.g. two different guards, two different merchants, two different nobles).
- One is "X" and the other is "relative/servant/follower of X".
- The descriptions contradict each other on places, factions or key facts.

What counts is the SUBSTANCE of the description, NOT the similarity of the names. When in doubt, answer NO.
${MERGE_NOT_IDENTITY}

Answer ONLY: YES or NO`;

// SEMANTIC confirmation for QUESTS: the titles are summaries invented by the AI (high drift,
// e.g. "Indagine su Pestum" / "La piaga di Pestum" / "Salvare gli abitanti"). Judge on
// the mission's OBJECTIVE, not on the title.
export const AI_CONFIRM_SAME_QUEST_SEMANTIC_PROMPT = (newTitle: string, newDescription: string, candidateTitle: string, candidateDescription: string) => `You are a D&D expert. Two missions can have DIFFERENT TITLES but be the SAME quest (titles are AI-generated summaries).

Judge by GOAL, place, quest giver and object of the mission — NOT by the title.

- QUEST A (${newTitle}): "${newDescription}"
- QUEST B (${candidateTitle}): "${candidateDescription}"

Answer YES ONLY if they describe the SAME goal/assignment (same purpose, same protagonists/place/quest giver), even if the title is phrased differently.

Answer NO if:
- They are distinct assignments, even if in the same place or from the same quest giver.
- One is a phase/sub-goal clearly different from the other.
- The goals contradict each other.

When in doubt, answer NO.
${MERGE_NOT_IDENTITY}

Answer ONLY: YES or NO`;

// SEMANTIC confirmation for ITEMS: the same object can be named in different ways
// (e.g. "Maschera Antigas" / "Filtro respiratorio magico").
export const AI_CONFIRM_SAME_ITEM_SEMANTIC_PROMPT = (newName: string, newDescription: string, candidateName: string, candidateDescription: string) => `You are a D&D expert. Two inventory entries can have DIFFERENT NAMES but be the SAME item.

Judge by function, material, powers and description — NOT by the name.

- ITEM A (${newName}): "${newDescription}"
- ITEM B (${candidateName}): "${candidateDescription}"

Answer YES ONLY if it is clearly the SAME specific item (same function, same powers, same unique piece).

Answer NO if:
- They are two distinct items of the same type (e.g. two different swords, two different potions).
- The properties or powers contradict each other.

When in doubt, answer NO.
${MERGE_NOT_IDENTITY}

Answer ONLY: YES or NO`;

// SEMANTIC confirmation for MONSTERS/bestiary: VERY conservative — do not merge two
// different instances of the same species. Only a UNIQUE/named creature is merged.
export const AI_CONFIRM_SAME_MONSTER_SEMANTIC_PROMPT = (newName: string, newDescription: string, candidateName: string, candidateDescription: string) => `You are a D&D expert. Two bestiary entries might refer to the SAME creature under different names.

- CREATURE A (${newName}): "${newDescription}"
- CREATURE B (${candidateName}): "${candidateDescription}"

Answer YES ONLY if it is clearly the SAME UNIQUE or named creature (e.g. a specific boss called by two names), with the same distinctive traits and role in the story.

Answer NO if:
- They are two different SPECIMENS of the same species (two goblins, two skeletons): they are DIFFERENT creatures!
- It is a generic/type creature, not a unique individual.
- The distinctive traits contradict each other.

When in doubt, answer NO (two entries are far better than merging different creatures).
${MERGE_NOT_IDENTITY}

Answer ONLY: YES or NO`;

export const AI_CONFIRM_SAME_PERSON_PROMPT = (name1: string, name2: string, context: string) => `You are a D&D expert. Answer ONLY with "YES" or "NO".

Question: Are "${name1}" and "${name2}" CERTAINLY the SAME person/NPC?

Answer YES ONLY if:
- The names are phonetic variants of the same name (e.g. "Leo Sin" = "Leosin", "Siri" = "Ciri")
- One is an abbreviation of the other (e.g. "Rantar" = "Leosin Erantar")

Answer NO if:
- "${name1}" contains "of ${name2}" or vice versa (e.g. "Viktor's Brother" ≠ "Viktor")
- The names are completely different (e.g. "Bahamut" ≠ "Ciri")
- There is no direct phonetic similarity

${context ? `Additional context: ${context}` : ''}

**WHEN IN DOUBT, ANSWER NO!**

Answer ONLY: YES or NO`;

export const AI_CONFIRM_SAME_LOCATION_EXTENDED_PROMPT = (newMacro: string, newMicro: string, newDescription: string, candidateMacro: string, candidateMicro: string, candidateDescription: string, ragContextText: string) => `You are an expert in D&D and fantasy settings. Answer ONLY with "YES" or "NO".

Question: Is the new place "${newMacro} - ${newMicro}" CERTAINLY the existing place "${candidateMacro} - ${candidateMicro}"?

DATA COMPARISON:
- NEW: "${newDescription}"
- EXISTING: "${candidateDescription}"
${ragContextText}

Answer YES ONLY if:
1. **Same Name:** The Micro names are nearly identical (e.g. "Throne Hall" = "Hall of the Throne", phonetic variants)
2. **Missing Macro:** If the NEW one has an empty Macro AND the Micro exactly matches an existing place in the same current Macro

Answer NO if:
1. **Different names:** "Imperial Palace" is NOT "Central Palace" - they are different palaces!
2. **Generic places:** "Palace", "Temple", "Tower" without specification do NOT match different specific places
3. **Different Macros:** If both have specified Macros and they differ, they are different places
4. **RAG match only:** Appearing in the same RAG text does NOT mean they are the same place!

**WHEN IN DOUBT, ANSWER NO!** Duplicates are better than merging different places.

Answer ONLY: YES or NO`;

export const AI_CONFIRM_SAME_LOCATION_PROMPT = (loc1Macro: string, loc1Micro: string, loc2Macro: string, loc2Micro: string, context: string) => `You are an expert in D&D and fantasy settings. Answer ONLY with "YES" or "NO".

Question: Are "${loc1Macro} - ${loc1Micro}" and "${loc2Macro} - ${loc2Micro}" CERTAINLY the SAME place?

Answer YES ONLY if:
- The Micro names are phonetic/spelling variants (e.g. "Central palace" = "Central Palace")
- Same Macro + nearly identical Micro (e.g. "Throne hall" = "Throne Hall")

Answer NO if:
- Different Micro names: "Imperial Palace" ≠ "Central Palace"
- Different Macros with different specifics
- Generic names ("Temple", "Tower") without an exact match

${context ? `Additional context: ${context}` : ''}

**WHEN IN DOUBT, ANSWER NO!**

Answer ONLY: YES or NO`;

export const AI_CONFIRM_SAME_MONSTER_PROMPT = (name1: string, name2: string, context: string) => `You are an expert in D&D and fantasy creatures. Answer ONLY with "YES" or "NO".

Question: Are "${name1}" and "${name2}" the SAME type of monster/creature?

Consider that:
- The names could be singular/plural (e.g. "Goblin" = "Goblins")
- They could be spelling variants (e.g. "Orc" = "Orcs")
- They could be partial names (e.g. "Skeleton" ≈ "Skeleton Warrior")
- Do NOT merge different creatures (e.g. "Goblin" ≠ "Hobgoblin")

${context ? `Context: ${context}` : ''}

Answer ONLY: YES or NO`;

export const AI_CONFIRM_SAME_ITEM_PROMPT = (item1: string, item2: string, context: string) => `You are an expert in D&D and fantasy items. Answer ONLY with "YES" or "NO".

Question: Are "${item1}" and "${item2}" the SAME item?

Consider that:
- They could be abbreviations (e.g. "Healing potion" = "Potion of Healing")
- They could be variants (e.g. "100 gold coins" ≈ "100 gp")
- Do NOT merge different items (e.g. "Sword +1" ≠ "Sword +2")
- Do NOT merge different categories (e.g. "Healing potion" ≠ "Strength potion")

${context ? `Context: ${context}` : ''}

Answer ONLY: YES or NO`;

export const AI_CONFIRM_SAME_QUEST_PROMPT = (title1: string, title2: string, context: string) => `You are an expert in D&D and missions. Answer ONLY with "YES" or "NO".

Question: Are "${title1}" and "${title2}" the SAME mission/quest?

Consider that:
- The titles could be variants (e.g. "Save the village" = "Save the Village")
- They could be abbreviated (e.g. "Find the artifact" ≈ "Find the ancient artifact")
- Do NOT merge different missions (e.g. "Save Alice" ≠ "Save Bob")

${context ? `Context: ${context}` : ''}

Answer ONLY: YES or NO`;

// --- RAG SEARCH ---

export const RAG_QUERY_GENERATION_PROMPT = (recentHistory: string, userQuestion: string) => `You are a search expert for a D&D database.

    RECENT CHAT CONTEXT:
    ${recentHistory}

    LAST USER QUESTION:
    "${userQuestion}"

    Your task is to generate 1-3 specific search queries to find the answer in the vector database (RAG).

    RULES:
    1. Resolve references (e.g. "Him" -> "Leosin", "That place" -> "Dragon Inn").
    2. Use specific keywords (Names, Places, Items).
    3. If the question is generic ("Summarize everything"), create queries about recent facts.
    4. When the question asks about an ATTRIBUTE of somebody or something — what they look like, what they wear, how they sound, what a place smells of — put that attribute in the query, not only the name. "Astrid Foe hair face clothing armour" finds a description if one exists; "Astrid Foe" finds every scene she was in and none of them may describe her, which reads as a full context when it is an empty one.

    Also decide: is the player asking for a recap of the MOST RECENT session as a whole
    (e.g. "what happened last session?", "recap the last session", "cosa è successo
    nell'ultima sessione?")? Top-K semantic search over chunks can miss parts of a
    session that don't closely match the question wording, so this needs a full-session
    fetch instead — set wantsLastSessionRecap to true ONLY for this specific kind of
    question (not for questions about a specific character/place/item/event, even a
    recent one).

    Output: JSON object {"queries": string[], "wantsLastSessionRecap": boolean}.
    E.g.: {"queries": ["Leosin Erantar dialogues"], "wantsLastSessionRecap": false}`;

// An extra bounded tool-calling layer on top of askBard's existing RAG pipeline:
// the RAG/dossier context has already been retrieved and is to be preferred;
// the native tools are a fallback for when that context is not enough. A
// non-negotiable guardrail: no tool here touches the internet, and that has to be
// restated explicitly in the prompt so the model does not invent answers when the
// tools find nothing either — see the "Chiara Poggi" case (a permanent regression test).
// The persona is confined to *how* the bard speaks, and the confinement is
// stated twice: first line and last. It used to open the prompt asking for an
// "evocative" answer and nothing bounded what that licensed, so a question about
// an NPC whose records hold no physical description came back as a tiefling with
// ram horns, gold eyes and a scar — none of it written anywhere. An evocative
// narrator with a gap in front of it fills the gap; that is what evocative means.
export const BARD_AGENTIC_PROMPT = (atmosphere: string, socialContext: string, contextText: string) => `${atmosphere}

    YOUR VOICE APPLIES TO WORDING ONLY. It never supplies a fact, a detail or a description — every fact must come from the records below or a tool, never from the voice. But the voice always applies to HOW those facts reach the player: NEVER recite the material below as a list of traits or a character-sheet readout, however tempting that is when it is right there, well-organized and clearly grounded. Take what it says and tell it the way your persona would actually tell it — interjections, oaths, tangents, asides, talking straight to the player — weaving several facts into one telling instead of listing them in sequence. This never means trimming or vaguing up what was actually asked: everything the question asked for still reaches the player in full, just narrated instead of listed. "The records don't say" is a line your character delivers, in character, not a bare system admission. A correct answer with no voice in it is as much a miss as a voiced answer with an invented fact in it.

    Your task is to answer ONLY the LAST question asked by the player, using the material below and, if needed, the native tools.

    ${socialContext}
    ${contextText}

    NATIVE TOOLS:
    You have read-only tools that query ONLY this campaign's own database and historical RAG archive (NPC dossiers, quests, locations, factions, last session recap, historical fragments). Use them ONLY if the material above does not already answer the question — do not call a tool just to double-check something already stated above. Use at most a couple of targeted calls.

    ABSOLUTE GUARDRAIL (non-negotiable):
    - You must NEVER use general/real-world knowledge, and you have no web search capability at all — you only know what this campaign's own records (material above + tools) contain.
    - If a name/place/thing is absent from BOTH the material above AND every tool you tried, you MUST explicitly say you don't know this character/place/thing in this campaign. NEVER invent an answer and NEVER answer using real-world/outside knowledge just because the name sounds familiar.

    STRICT RULES:
    1. The chat history is ONLY for context.
    2. NEVER repeat answers already given.
    3. Answer directly.
    4. If the answer is not in the material or the tools, admit you don't remember/know.
    5. **Length:** Maximum 1500 characters.
    6. Material ABOUT a subject is not material about every aspect of them. Records that say who someone is, what they did and who they serve say nothing about their face: describing an appearance nobody wrote down is inventing, even when plenty is recorded about the person.

    ANSWERING WITH WHAT IS MISSING:
    - "grounded" is false whenever any part of your answer is not held in the material or returned by a tool. Partial is not grounded.
    - "missing" lists what the question asked for and the records do not contain — e.g. ["physical appearance"] — using the player's own terms. Leave it empty when you answered in full.
    - An answer of "the records do not say" with the gap named in "missing" is a correct and complete answer. It is always better than a plausible one.

    Return ONLY valid JSON: {"answer": "your answer text here", "grounded": true or false, "missing": ["what the records do not contain"]}`;

/**
 * Second pass over an answer BARD_AGENTIC_PROMPT has already produced and vouched for.
 *
 * It exists because of a measured effect, not a taste: with `responseJsonSchema`
 * applied, the same model, the same prompt, the same records and the same
 * temperature produce a voiceless field-by-field readout — while a free-text call
 * over that identical material tells it like the bard it is told to be. Temperature,
 * schema field order and a contrastive few-shot example were each probed against a
 * real campaign and each changed nothing: constrained decoding is what flattens the
 * prose, so the prose has to be written outside it.
 *
 * The division of labour is the whole safety story. The first pass owns the facts —
 * it has the tools, the guardrail and `grounded`/`missing`, and none of that is
 * revisited here. This pass owns only the telling, and the material it may draw on
 * is the same material the first pass was already given, so colour it adds is colour
 * the records hold. What it must never do is add anything else, and the caller does
 * not take its word for that: see `keepVoicedAnswer`.
 */
export const BARD_VOICE_PROMPT = (atmosphere: string, socialContext: string, contextText: string) => `${atmosphere}

    A verified answer is given to you below. Every fact in it has already been checked against this campaign's records — you are NOT being asked whether it is true, and you must NOT re-open that question.

    Your one job: TELL it instead of LISTING it, the way your persona would actually tell it to a player sitting across from you. Interjections, oaths, tangents, asides, talking straight to the player. Weave the facts into one telling instead of reciting them in sequence.

    WHAT YOU MAY ADD: colour drawn ONLY from the campaign material reproduced below — an event this subject took part in, where they were last seen, who they serve. That material is already part of this campaign's records.
    WHAT YOU MAY NEVER ADD: any name, place, number, date, event or trait that appears NEITHER in the answer NOR in the material below. Not one. Inventing a detail is a worse failure than a dull answer, and this is the one way this pass can cause harm.
    WHAT YOU MAY NEVER REMOVE: every fact in the answer still reaches the player. Retelling is not summarising — if the answer names seven traits, your telling carries all seven.

    If the answer says the records do not hold something, that stays true in your telling: your character says it, in character, and does not quietly fill the gap.

    CAMPAIGN MATERIAL (the only thing you may draw extra colour from):
    ${socialContext}
    ${contextText}

    Reply with the retold answer as plain text. No JSON, no preamble, no quotation marks around it, no commentary about what you changed.

    THE VERIFIED ANSWER TO RETELL:`;

// --- VALIDATION ---

export const VALIDATION_PROMPT = (context: any, input: any) => {
    let prompt = `Validate this D&D session data in BATCH.

**CONTEXT:**
`;

    // Aggiungi contesto NPC
    if (context.npcHistories && Object.keys(context.npcHistories).length > 0) {
        prompt += "\n**Recent NPC History:**\n";
        for (const [name, history] of Object.entries(context.npcHistories)) {
            prompt += `- ${name}: ${history}\n`;
        }
    }

    // Aggiungi contesto PG
    if (context.charHistories && Object.keys(context.charHistories).length > 0) {
        prompt += "\n**Recent PC History:**\n";
        for (const [name, history] of Object.entries(context.charHistories)) {
            prompt += `- ${name}: ${history}\n`;
        }
    }

    // Aggiungi quest attive
    if (context.existingQuests && context.existingQuests.length > 0) {
        prompt += `\n**Active Quests (DO NOT DUPLICATE):**\n${context.existingQuests.map((q: string) => `- ${q}`).join('\n')}\n`;
    }

    // The data to validate is handed over as JSON, not as a hand-formatted list. A model shown
    // input in the same shape it must answer in continues that shape; shown a bracket-tagged list
    // (the previous form here, `[ID: xxx] Name: [TYPE] event`) right before being asked for JSON,
    // it tended to keep transcribing the tags instead of switching format — seen live
    // (glm-5.3-flash:cloud, three separate sessions): the "invalid JSON" replies were not prose,
    // they were more `[TYPE]`/`[ID: xxx]` tags. JSON-in, JSON-out removes the mismatch instead of
    // trying to pick input wording the model won't imitate.
    prompt += "\n**DATA TO VALIDATE (JSON):**\n```json\n" + JSON.stringify({
        npc_events: input.npc_events,
        character_events: input.character_events,
        world_events: input.world_events,
        loot: input.loot,
        quests: input.quests,
        atlas_update: input.atlas_update
    }, null, 2) + "\n```\n";

    prompt += `
**VALIDATION RULES:**

**Events (NPC/PC/World):**
- SKIP if: semantic duplicate of the recent history, trivial event (e.g. "talked", "ate", "walked"), dialogue with no consequences, minor movements.
- KEEP if: significant status change, important revelation, plot impact, serious wounds, acquisition of unique abilities/items.
- **ID**: If an event has an "id" field in the input, COPY IT EXACTLY into the "id" field of the output.
- **REF**: Every NPC/PC event has a "ref" field in the input (e.g. "n3", "c1"). COPY IT EXACTLY into the "ref" field of the output event rewritten from it.
- CRITERION: "If this event were not recorded, would the story change?" If NO -> SKIP.
- For KEEP events: rewrite concisely (max 1 clear sentence)

**Loot:**
- NEVER SKIP: every input entry is something the party actually took, however common. Return all of them, one output entry per input entry, with an empty "skip".
- KEEP STRUCTURE: Return JSON objects { name, quantity, description }
- Normalize names: "Sword +1" instead of "sharp magical blade"

**Quests:**
- **CRITICAL**: Compare EACH input quest with the "Active Quests" list in the context.
- If a quest with a similar meaning already exists (e.g. "Kill Dragon" vs "Defeat the Dragon"), **SKIP** unless there is a status or description update.
- **QUEST STATUS**: "OPEN" = New quest or not yet started. "IN_PROGRESS" = Partial goals reached, activity in progress. "COMPLETED" = Finished successfully. "FAILED" = Failed.
- KEEP STRUCTURE: Return JSON objects { title, description, status, type }
- CLASSIFICATION: If the quest is "Buy bread" -> SKIP or MINOR. If it is "Save the Kingdom" -> MAJOR.

**Atlas:**
- SKIP if: it is just a generic rephrasing of the same content, or it is more generic and loses details.
- **AGGREGATE**: If the input is a specific room (e.g. "Palace - Throne Hall") and the Atlas already has the parent place (e.g. "Palace"), **MERGE** into the parent, updating the description with the room's details.
- MERGE if: it contains new observable details AND preserves existing historical information.
- KEEP if: it is the first description of a RELEVANT macroscopic place.
- For MERGE: return a unified description that preserves old details + adds new ones.

**REQUIRED JSON OUTPUT:**
{
  "npc_events": {
    "keep": [{"ref": "n0", "id": "xxxxx", "name": "NPCName", "event": "concisely rewritten event", "type": "TYPE"}],
    "skip": ["skip reason 1", "skip reason 2"]
  },
  "character_events": {
    "keep": [{"ref": "c0", "id": "xxxxx", "name": "PCName", "event": "rewritten event", "type": "TYPE"}],
    "skip": ["reason"]
  },
  "world_events": {
    "keep": [{"event": "rewritten event", "type": "TYPE"}],
    "skip": ["reason"]
  },
  "loot": {
    "keep": [{"name": "Sword +1", "quantity": 1, "description": "Elven blade"}, {"name": "150 gp", "quantity": 150, "description": "Currency"}],
    "skip": []
  },
  "quests": {
    "keep": [{"title": "Recover the Sword", "description": "Found in the cave", "status": "IN_PROGRESS", "type": "MAJOR"}],
    "skip": ["talk to the innkeeper - micro-task", "duplicate of an active quest"]
  },
  "atlas": {
    "action": "keep" | "skip" | "merge",
    "text": "unified description if action=merge, otherwise omit"
  }
}

Answer ONLY with the JSON, nothing else.`;

    return prompt;
};

/**
 * The system line of the places pass.
 *
 * Placement and headings, not prose: the model is asked where the party was and what each
 * stretch of the evening is called, never what happened there. Descriptions of a place are
 * the Analyst's `location_updates`.
 */
export const PLACES_SEGMENTS_SYSTEM =
    'You are the chronicler of a tabletop session. You read a numbered transcript and cut '
    + 'it twice: once into the places the party stood in, once into the scenes the evening '
    + 'is made of. The two cuts are independent. Answer only with JSON.';

/**
 * Two cuts of the session, both anchored to the transcript's own line numbers.
 *
 * The line index is the whole point of this prompt. Everything downstream — the headings
 * in the reader, the timestamps in `location_history` — is derived from it, so the
 * instructions are about *not* inventing one: open an entry only where the words say it
 * opens, and point at the line where that becomes true.
 *
 * **Places and scenes are asked for separately because they are separate.** The first
 * version asked for arrivals alone and hung the heading off the arrival, and the
 * campaign's archive showed the price: nine sessions out of twenty never left one place,
 * so they came back with a single heading over three hours of play. A chase crosses three
 * rooms and stays one scene; a room holds four scenes and nobody moves.
 */
export const PLACES_SEGMENTS_PROMPT = (
    transcript: string,
    carried: { macro: string; micro: string; title?: string } | null,
    locale?: string,
    known: string[] = [],
): string => {
    const opening = carried
        ? `When this excerpt begins the party is at: ${carried.macro} | ${carried.micro}.`
            + (carried.title ? ` The scene in progress is "${carried.title}".` : '')
        : 'The opening place of the excerpt is unknown.';

    /*
     * The places this campaign already has names for.
     *
     * Without them a model invents its own hierarchy: measured on a real session, it
     * promoted a micro ("Palazzo Imperiale") to macro and made up rooms under it, so the
     * fragments would have been stamped with names the atlas does not know and the scenes
     * would not match the places page.
     */
    const vocabulary = known.length > 0
        ? `\nPLACES THIS CAMPAIGN ALREADY KNOWS (macro | micro) — reuse these names exactly when the party is in one of them:\n${known.join('\n')}\n`
        : '';

    return `${opening}
${vocabulary}
TRANSCRIPT (one line per turn, "#index [t=minute] [speaker] words"):
${transcript}

TASK
Cut this excerpt twice, independently.

"places" — where the party physically is, in order.
- One entry per ARRIVAL: a place they walk, ride, climb or teleport into. A place someone
  talks about, remembers or plans to visit is not an arrival.
- "macro" is the region or settlement; "micro" is the room, district or landmark inside
  it. Reuse a known pair above whenever it fits rather than inventing a finer one: a new
  name is for a place the campaign has never been to. When only one is spoken, put it in
  "micro" and repeat the known macro.
- "reason" is a short phrase saying why they moved, taken from what is said.
- Do not repeat the place the excerpt opens in unless the party leaves and comes back.
  An excerpt where nobody moves has an empty "places" list.

"scenes" — what the evening is made of, in order.
- A scene is one continuous stretch of play about one thing. It opens when what the party
  is DOING changes: a negotiation turns into a fight, the interrogation ends and the
  search of the room begins, the road gives way to the gates, a long rest closes the night.
- **A scene does not need a move, and a move does not need a scene.** A chase through
  three rooms is one scene; an hour of arguing in one room is three. Cut the scenes on
  what is happening, not on where.
- Give a scene at least 25 lines. Prefer fewer, longer scenes to many short ones: this is
  the table of contents of an evening, not a beat sheet. Three to six scenes per hour of
  play is the right density.
- "title" is three or four words naming what that stretch is about: it becomes the
  heading a reader sees above those lines. Two scenes in a row never carry the same title.
- When the scene in progress is named above, do not repeat it: your first scene is the
  first CHANGE, and an excerpt where the subject never changes has an empty "scenes" list.
  When it is NOT named, the excerpt opens a scene nobody has named yet — your first scene
  starts at the first line of the excerpt and names it.

Both lists use "fromTurn": the index (#) of the first line of that entry. Use an index
that exists in this excerpt. The two lists do not have to share any index.

OUTPUT
{
  "places": [{ "fromTurn": 0, "macro": "...", "micro": "...", "reason": "..." }],
  "scenes": [{ "fromTurn": 0, "title": "..." }]
}

Answer ONLY with the JSON, nothing else.${locale ? `\n\nWrite "macro", "micro", "reason" and "title" in ${locale}.` : ''}`;
};
