import { db } from './client';
export { db };

import { initDatabase } from './schema';
import { alignQuestStatuses } from './maintenance/questStatusAlignment';
import { alignEntityShortIds } from './maintenance/idAlignment';
import { alignEnumsToEnglish } from './maintenance/translateEnums';
import { seedFactionAlignments } from './maintenance/factionAlignmentSeed';
if (process.env.DB_SKIP_INIT !== 'true') {
    // Outside the catch: a migration that fails has rolled back, and the code that follows
    // expects the schema it would have produced. Starting anyway would run new code on the
    // old schema; stopping says so, and the snapshot of the step is already on disk.
    initDatabase();
    try {
        alignQuestStatuses();
        alignEntityShortIds();
        alignEnumsToEnglish();
        seedFactionAlignments();
    } catch (e) {
        console.error("[DB] Failed to run the alignment passes:", e);
    }
}

// Re-export types
export * from './types';

// Re-export utils
export * from './utils';

// Re-export schema (maintenance/init)
export { initDatabase };

// Import repositories
export { configRepository } from './repositories/ConfigRepository';
export { campaignRepository } from './repositories/CampaignRepository';
export { locationRepository } from './repositories/LocationRepository';
export { npcRepository } from './repositories/NpcRepository';
export { bestiaryRepository } from './repositories/BestiaryRepository';
export { questRepository } from './repositories/QuestRepository';
export { questLifecycleRepository } from './repositories/QuestLifecycleRepository';
export { inventoryRepository } from './repositories/InventoryRepository';
export { characterRepository } from './repositories/CharacterRepository';
export { sessionRepository, type BatchTranscriptionJobRecord } from './repositories/SessionRepository';
export { recordingRepository } from './repositories/RecordingRepository';
export { knowledgeRepository } from './repositories/KnowledgeRepository';
export { askConversationRepository, deriveConversationTitle } from './repositories/AskConversationRepository';
export { worldRepository } from './repositories/WorldRepository';
export { factionRepository } from './repositories/FactionRepository';
export { artifactRepository } from './repositories/ArtifactRepository';
export { eventRepository } from './repositories/EventRepository';
export { tenantRepository } from './repositories/TenantRepository';
export { aiUsageRepository } from './repositories/AiUsageRepository';
export { entityMediaRepository } from './repositories/EntityMediaRepository';
export {
    entityProfileRepository,
    parseAppearance,
    parseEvidence,
    parsePersonality,
    renderPersonality,
} from './repositories/EntityProfileRepository';
export { entityScopeKey, referenceImageRepository } from './repositories/ReferenceImageRepository';
export {
    ActiveJobExistsError,
    aiJobRepository,
    parseAiJobParams,
    parseAiJobResult,
    TERMINAL_AI_JOB_STATUSES,
} from './repositories/AiJobRepository';
export { campaignMemberRepository } from './repositories/CampaignMemberRepository';
export { localModelContextRepository } from './repositories/LocalModelContextRepository';
export type { LocalModelContext, LocalContextSource } from './repositories/LocalModelContextRepository';
import { configRepository } from './repositories/ConfigRepository';
import { campaignRepository } from './repositories/CampaignRepository';
import { locationRepository } from './repositories/LocationRepository';
import { npcRepository } from './repositories/NpcRepository';
import { bestiaryRepository } from './repositories/BestiaryRepository';
import { questRepository } from './repositories/QuestRepository';
import { inventoryRepository } from './repositories/InventoryRepository';
import { characterRepository } from './repositories/CharacterRepository';
import { sessionRepository } from './repositories/SessionRepository';
import { recordingRepository } from './repositories/RecordingRepository';
import { knowledgeRepository } from './repositories/KnowledgeRepository';
import { worldRepository } from './repositories/WorldRepository';
import { factionRepository } from './repositories/FactionRepository';
import { artifactRepository } from './repositories/ArtifactRepository';

// Re-export repository methods as top-level functions (Backward Compatibility)

// Config
export const getGuildConfig = configRepository.getGuildConfig;
export const setGuildConfig = configRepository.setGuildConfig;

// Campaign
export const createCampaign = campaignRepository.createCampaign;
export const getCampaigns = campaignRepository.getCampaigns;
export const getActiveCampaign = campaignRepository.getActiveCampaign;
export const setActiveCampaign = campaignRepository.setActiveCampaign;
export const setCampaignYear = campaignRepository.setCampaignYear;
export const setCampaignAutoUpdate = campaignRepository.setCampaignAutoUpdate;
export const getCampaignLocation = campaignRepository.getCampaignLocation;
export const getCampaignLocationById = campaignRepository.getCampaignLocationById;
export const getCampaignByChannel = campaignRepository.getCampaignByChannel;
export const setCampaignChannel = campaignRepository.setCampaignChannel;
export const getCampaignById = campaignRepository.getCampaignById;
export const deleteCampaign = campaignRepository.deleteCampaign;
export const getCampaignSnapshot = campaignRepository.getCampaignSnapshot;

// Location
export const movePartyTo = locationRepository.movePartyTo;
export const listAtlasEntries = locationRepository.listAtlasEntries;
export const countAtlasEntries = locationRepository.countAtlasEntries;
export const listAllAtlasEntries = locationRepository.listAllAtlasEntries;
export const deleteAtlasEntry = locationRepository.deleteAtlasEntry;
export const renameAtlasEntry = locationRepository.renameAtlasEntry;
export const getLocationHistoryWithIds = locationRepository.getLocationHistoryWithIds;
export const getDirtyAtlasEntries = locationRepository.getDirtyAtlasEntries;
export const clearAtlasDirtyFlag = locationRepository.clearAtlasDirtyFlag;
export const markAtlasDirty = locationRepository.markAtlasDirty;
export const getSessionTravelLog = locationRepository.getSessionTravelLog;
export const clearSessionLocationHistory = locationRepository.clearSessionLocationHistory;
export const sessionPlaceTimeline = locationRepository.sessionPlaceTimeline;
export const addAtlasEvent = locationRepository.addAtlasEvent;
export const getAtlasHistory = locationRepository.getAtlasHistory;
export const getAtlasEntryByShortId = locationRepository.getAtlasEntryByShortId;
export const getAtlasEntry = locationRepository.getAtlasEntry;
export const findAtlasEntryByName = locationRepository.findAtlasEntryByName;
export const createAtlasEntry = locationRepository.createAtlasEntry;
export const updateAtlasDescription = locationRepository.updateAtlasDescription;
export const mergeAtlasEntries = locationRepository.mergeAtlasEntries;

// NPC — by id; a name is looked up only at a boundary (`findNpcByName`, `services/entityResolver.ts`).
export const getNpc = npcRepository.getNpc;
export const findNpcByName = npcRepository.findNpcByName;
export const createNpc = npcRepository.createNpc;
export const updateNpcDossier = npcRepository.updateNpcDossier;
export const listNpcs = npcRepository.listNpcs;
export const countNpcs = npcRepository.countNpcs;
export const addNpcEvent = npcRepository.addNpcEvent;
export const getAllNpcs = npcRepository.getAllNpcs;
export const getDirtyNpcs = npcRepository.getDirtyNpcDossiers; // ALIAS
export const clearNpcDirtyFlag = npcRepository.clearNpcDirtyFlag;
export const markNpcDirty = npcRepository.markNpcDirty;
export const updateNpcAliases = npcRepository.updateNpcAliases;
export const updateNpcFields = npcRepository.updateNpcFields;
export const renameNpc = npcRepository.renameNpc;
export const deleteNpc = npcRepository.deleteNpc;
export const deleteNpcHistory = npcRepository.deleteNpcHistory;
export const getSessionEncounteredNPCs = npcRepository.getSessionEncounteredNPCs;
export const getNpcHistory = npcRepository.getNpcHistory;
export const findNpcDossierByName = npcRepository.findNpcDossierByName;
export const getNpcByShortId = npcRepository.getNpcByShortId;

// Bestiary
export const upsertMonster = bestiaryRepository.upsertMonster;
export const listAllMonsters = bestiaryRepository.listAllMonsters;
export const getMonster = bestiaryRepository.getMonster;
export const findMonsterByName = bestiaryRepository.findMonsterByName;
export const mergeMonsters = bestiaryRepository.mergeMonsters;
export const listMonsters = bestiaryRepository.listMonsters;
export const getSessionMonsters = bestiaryRepository.getSessionMonsters;
export const addBestiaryEvent = bestiaryRepository.addBestiaryEvent;
export const getBestiaryHistory = bestiaryRepository.getBestiaryHistory;
export const getDirtyBestiaryEntries = bestiaryRepository.getDirtyBestiaryEntries;
export const clearBestiaryDirtyFlag = bestiaryRepository.clearBestiaryDirtyFlag;
export const getMonsterByShortId = bestiaryRepository.getMonsterByShortId;
export const deleteMonster = bestiaryRepository.deleteMonster;

// Quest
export const addQuest = questRepository.addQuest;
export const getSessionQuests = questRepository.getSessionQuests;
export const updateQuestStatusById = questRepository.updateQuestStatusById;
export const deleteQuest = questRepository.deleteQuest;
export const getOpenQuests = questRepository.getOpenQuests;
export const listAllQuests = questRepository.listAllQuests;
export const findQuestByTitle = questRepository.findQuestByTitle;
export const getQuest = questRepository.getQuest;
export const mergeQuests = questRepository.mergeQuests;
export const addQuestEvent = questRepository.addQuestEvent;
export const getQuestHistory = questRepository.getQuestHistory;
export const getDirtyQuests = questRepository.getDirtyQuests;
export const clearQuestDirtyFlag = questRepository.clearQuestDirtyFlag;
export const getQuestByShortId = questRepository.getQuestByShortId;

// Inventory
export const addLoot = inventoryRepository.addLoot;
export const removeLoot = inventoryRepository.removeLoot;
export const getInventory = inventoryRepository.getInventory;
export const getSessionInventory = inventoryRepository.getSessionInventory;
export const listAllInventory = inventoryRepository.listAllInventory;
export const getInventoryItem = inventoryRepository.getInventoryItem;
export const findInventoryItemByName = inventoryRepository.findInventoryItemByName;
export const addInventoryEvent = inventoryRepository.addInventoryEvent;
export const getInventoryHistory = inventoryRepository.getInventoryHistory;
export const getDirtyInventoryItems = inventoryRepository.getDirtyInventoryItems;
export const clearInventoryDirtyFlag = inventoryRepository.clearInventoryDirtyFlag;
export const getInventoryItemByShortId = inventoryRepository.getInventoryItemByShortId;

// Character
export const addCharacterEvent = characterRepository.addCharacterEvent;
export const getCharacterHistory = characterRepository.getCharacterHistory;
export const getNewCharacterHistory = characterRepository.getNewCharacterHistory;
export const getUserProfile = characterRepository.getUserProfile;
export const getUserName = characterRepository.getUserName;
export const getCampaignCharacters = characterRepository.getCampaignCharacters;
export const updateUserCharacter = characterRepository.updateUserCharacter;
export const markCharacterDirty = characterRepository.markCharacterDirty;
export const getDirtyCharacters = characterRepository.getDirtyCharacters;

// Session
export const getAvailableSessions = sessionRepository.getAvailableSessions;
export const getExplicitSessionNumber = sessionRepository.getExplicitSessionNumber;
export const getLatestSessionId = sessionRepository.getLatestSessionId;
export const setSessionNumber = sessionRepository.setSessionNumber;
export const updateSessionTitle = sessionRepository.updateSessionTitle;
export const deleteEmptySession = sessionRepository.deleteEmptySession;
export const createSession = sessionRepository.createSession;
export const getSessionAuthor = sessionRepository.getSessionAuthor;
export const getSessionStartTime = sessionRepository.getSessionStartTime;
export const getSessionCampaignId = sessionRepository.getSessionCampaignId;
export const getSessionGuildId = sessionRepository.getSessionGuildId;
export const getAudioMixWarning = sessionRepository.getAudioMixWarning;
export const getBatchTranscriptionJob = sessionRepository.getBatchTranscriptionJob;
export const setBatchTranscriptionJob = sessionRepository.setBatchTranscriptionJob;
export const getBatchSubmitIntent = sessionRepository.getBatchSubmitIntent;
export const setBatchSubmitIntent = sessionRepository.setBatchSubmitIntent;
export const findSessionByTimestamp = sessionRepository.findSessionByTimestamp;
export const addSessionNote = sessionRepository.addSessionNote;
export const getSessionNotes = sessionRepository.getSessionNotes;
export const clearSessionDerivedData = sessionRepository.clearSessionDerivedData;
export const addSessionLog = sessionRepository.addSessionLog;
export const clearSessionLog = sessionRepository.clearSessionLog;
export const getSessionLog = sessionRepository.getSessionLog;
export const saveSessionAIOutput = sessionRepository.saveSessionAIOutput;
export const getSessionAIOutput = sessionRepository.getSessionAIOutput;
export const updateAnalystData = sessionRepository.updateAnalystData;
export const getSessionSummaryCheckpoint = sessionRepository.getSessionSummaryCheckpoint;
export const saveSessionSummaryCheckpoint = sessionRepository.saveSessionSummaryCheckpoint;
export const clearSessionSummaryCheckpoints = sessionRepository.clearSessionSummaryCheckpoints;
export { sessionLifecycleRepository } from './repositories/SessionLifecycleRepository';
export type { SessionPipelineStep, SessionStepStatus } from './repositories/SessionLifecycleRepository';

// Recording
export const addRecording = recordingRepository.addRecording;
export const beginRecording = recordingRepository.beginRecording;
export const getSessionRecordings = recordingRepository.getSessionRecordings;
export const getRecording = recordingRepository.getRecording;
export const updateRecordingStatus = recordingRepository.updateRecordingStatus;
export const saveRawTranscription = recordingRepository.saveRawTranscription;
export const updateSessionPresentNPCs = recordingRepository.updateSessionPresentNPCs;
export const getUnprocessedRecordings = recordingRepository.getUnprocessedRecordings;
export const resetUnfinishedRecordings = recordingRepository.resetUnfinishedRecordings;
export const getSessionTranscript = recordingRepository.getSessionTranscript;
export const isTombstoned = recordingRepository.isTombstoned;
export const hasNonTerminalRecordings = recordingRepository.hasNonTerminalRecordings;

// Knowledge
// Knowledge
export const insertKnowledgeFragment = knowledgeRepository.insertKnowledgeFragment;
export const getKnowledgeFragments = knowledgeRepository.getKnowledgeFragments;
export const getFragmentsBySessionId = knowledgeRepository.getFragmentsBySessionId;
export const deleteSessionKnowledge = knowledgeRepository.deleteSessionKnowledge;
export const migrateKnowledgeFragments = knowledgeRepository.migrateKnowledgeFragments;
export const migrateRagNpcReferences = knowledgeRepository.migrateRagNpcReferences;
// Quest

// Inventory
export const deleteEntityCards = knowledgeRepository.deleteEntityCards;

// World
export const addWorldEvent = worldRepository.addWorldEvent;
export const getWorldTimeline = worldRepository.getWorldTimeline;
export const deleteWorldEvent = worldRepository.deleteWorldEvent;
export const getDirtyWorldEvents = worldRepository.getDirtyWorldEvents;
export const getWorldEvent = worldRepository.getWorldEvent;
export const clearWorldEventDirtyFlag = worldRepository.clearWorldEventDirtyFlag;
export const getWorldEventByShortId = worldRepository.getWorldEventByShortId;
export const updateWorldEvent = worldRepository.updateWorldEvent;

// Faction
export const createFaction = factionRepository.createFaction;
export const findFactionByName = factionRepository.findFactionByName;
export const getFactionById = factionRepository.getFactionById;
export const listFactions = factionRepository.listFactions;
export const updateFaction = factionRepository.updateFaction;
export const deleteFaction = factionRepository.deleteFaction;
export const renameFaction = factionRepository.renameFaction;
export const getPartyFaction = factionRepository.getPartyFaction;
export const createPartyFaction = factionRepository.createPartyFaction;
export const renamePartyFaction = factionRepository.renamePartyFaction;
export const setFactionReputation = factionRepository.setFactionReputation;
export const getFactionReputation = factionRepository.getFactionReputation;
export const adjustReputation = factionRepository.adjustReputation;
export const addAffiliation = factionRepository.addAffiliation;
export const removeAffiliation = factionRepository.removeAffiliation;
export const getEntityFactions = factionRepository.getEntityFactions;
export const getFactionMembers = factionRepository.getFactionMembers;
export const addFactionEvent = factionRepository.addFactionEvent;
export const getFactionHistory = factionRepository.getFactionHistory;
export const markFactionDirty = factionRepository.markFactionDirty;
export const getDirtyFactions = factionRepository.getDirtyFactions;
export const clearFactionDirtyFlag = factionRepository.clearFactionDirtyFlag;

// Artifact
export const upsertArtifact = artifactRepository.upsertArtifact;
export const findArtifactByName = artifactRepository.findArtifactByName;
export const getArtifact = artifactRepository.getArtifact;
export const getArtifactByShortId = artifactRepository.getArtifactByShortId;
export const listAllArtifacts = artifactRepository.listAllArtifacts;
export const listArtifacts = artifactRepository.listArtifacts;
export const deleteArtifact = artifactRepository.deleteArtifact;
export const addArtifactEvent = artifactRepository.addArtifactEvent;
export const getArtifactHistory = artifactRepository.getArtifactHistory;
export const markArtifactDirty = artifactRepository.markArtifactDirty;
export const getDirtyArtifacts = artifactRepository.getDirtyArtifacts;
export const clearArtifactDirtyFlag = artifactRepository.clearArtifactDirtyFlag;
export const updateArtifactFields = artifactRepository.updateArtifactFields;

// Tenant (guild record)
import { tenantRepository } from './repositories/TenantRepository';
export const getTenant = tenantRepository.getTenant;
export const getOrDefaultTenant = tenantRepository.getOrDefaultTenant;
export const createTenant = tenantRepository.createTenant;
export const upsertTenant = tenantRepository.upsertTenant;
