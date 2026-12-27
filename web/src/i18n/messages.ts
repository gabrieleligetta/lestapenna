import type { TarotArcanum } from '../components/tarot';

// Shape shared by every locale file — add new keys here first (mirrors the
// bot's own convention: src/i18n/locales/en.ts is the source of types there).
/** One store's words: what it is, where its two keys hide, and its own fields. */
export interface StorageProviderCopy {
    description: string;
    accessKeyId: string;
    secret: string;
    fields: Record<string, { label: string; hint?: string }>;
}

export interface Messages {
    resourceProtection: {
        recoveringTitle: string;
        changeActions: Record<'replace' | 'remove' | 'disable' | 'migrate', string>;
        migrationBody: string;
        dependencies: string;
        resume: string;
        cancelChange: string;
        cancelConfirm: string;
        changeStates: Record<string, string>;
        degradedTitle: string;
        degradedBody: string;
        /** The account behind a correct key is empty: a payment, not a repair. */
        degradedQuota: string;
        /** A key that exists and the provider will not take. */
        degradedAuth: string;
        /** The bucket's own key was refused. */
        degradedStorageAuth: string;
        /** The bucket named in the settings is not there any more. */
        degradedBucket: string;
        maintenanceTitle: string;
        maintenanceBody: string;
        repair: string;
        /** «Go and look» during maintenance: nothing is broken there. */
        follow: string;
        /** How a finished change ended, in the hour after it ended. */
        outcome: { completed: string; stopped: string; cancelled: string };
        continueReading: string;
        aiResource: (provider: string) => string;
        storageResource: string;
    };
    common: {
        /** Said, in red, on a page a member may read but not change. */
        manageServerOnly: string;
        /** Badge on a setting that works but has not been proven on enough tables. */
        experimental: string;
        loading: string;
        error: string;
        retry: string;
        empty: string;
        prev: string;
        next: string;
        logout: string;
        search: string;
        sortBy: string;
        ascending: string;
        descending: string;
        noResults: string;
        clearFilters: string;
        all: string;
        yes: string;
        no: string;
        back: string;
        /** Pagination footer, e.g. "26-50 of 214". */
        range: (from: number, to: number, total: number) => string;
        close: string;
        /** Accessible name of a dialog's close button, naming the dialog it closes. */
        closeNamed: (title: string) => string;
    };
    nav: {
        /** Accessible name of the drawer button, both states. */
        menu: string;
        close: string;
        breadcrumbs: string;
        servers: string;
        overview: string;
        seeAll: string;
        language: string;
        skipToContent: string;
        /** The scope seal: what the button that opens the switcher promises. */
        switchScope: string;
        /** Falls back for the account menu before the session answers with a name. */
        account: string;
        sections: {
            server: string;
            campaign: string;
            chronicle: string;
            company: string;
            world: string;
            /** The campaign's own settings, apart from its story. */
            manage: string;
        };
    };
    theme: {
        label: string;
        system: string;
        light: string;
        dark: string;
    };
    /**
     * The thin bar at the bottom of the app.
     *
     * Same promise the bot makes in `$dona`, in one line: nothing is sold, and
     * a donation buys nothing either.
     */
    support: {
        /** Accessible name of the bar itself. */
        label: string;
        tagline: string;
        /** Accessible name of a donation button, naming the platform it opens. */
        donateOn: (platform: string) => string;
        /** Title of the donation item while the channel is not open yet. */
        donateInactive: string;
        source: string;
        license: string;
    };
    /** The register of paid AI work: the corner card and the bell. */
    aiJobs: {
        dockLabel: string;
        bellLabel: string;
        bellWithCount: (count: number) => string;
        empty: string;
        working: string;
        readyToReview: string;
        done: string;
        failed: string;
        /** A restart killed it mid-flight; it may already have been charged. */
        retrying: (attempt: number) => string;
        interrupted: string;
        /**
         * One line per `error_kind`, so a failure is explained in the viewer's
         * language instead of by whatever text the provider happened to return.
         * `internal` has none on purpose: there is nothing useful to promise.
         */
        errorRefused: string;
        errorReference: string;
        errorNotConfigured: string;
        errorProvider: string;
        errorStorage: string;
        discarded: string;
        cancel: string;
        cancelled: string;
        /** Runs a failed job again — the person's call, and their account. */
        retry: string;
        retryConfirm: string;
        retryConfirmCharged: (cost: string) => string;
        actionFailed: string;
        expired: string;
        kind: {
            image: string;
            scene: string;
            appearance: string;
            'quest-audit': string;
            'faction-rebuild': string;
            'character-bio': string;
            ask: string;
            'embedding-reindex': string;
            'rag-sweep': string;
        };
    };
    errors: {
        /** A 403 is a valid session on someone else's campaign — not a failure to retry. */
        forbidden: string;
        forbiddenHint: string;
        notFound: string;
        notFoundHint: string;
        /**
         * The AI provider was busy or unreachable. Nothing here is broken and
         * there is nothing to configure: the answer is to click again.
         */
        providerBusy: string;
    };
    login: {
        title: string;
        subtitle: string;
        cta: string;
    };
    guilds: {
        /** Why a deck carries a red mark: that server cannot record yet. */
        needsSetup: string;
        title: string;
        subtitle: string;
        empty: string;
        manage: string;
        /** How many campaigns a server's deck holds. */
        deckCampaigns: (count: number) => string;
    };
    guildSettings: {
        nav: string;
        title: string;
        intro: string;
        deckTitle: string;
        deckIntro: string;
        elsewhereTitle: string;
        elsewhereIntro: string;
    };
    deck: {
        motifLabel: string;
        groundLabel: string;
        metalLabel: string;
        /** «Automatic (the moon)» — the option says what it would give. */
        automatic: (drawn: string) => string;
        automaticShort: string;
        motifs: Record<'sun' | 'moon' | 'star', string>;
        metals: Record<'gold' | 'silver', string>;
        /** The six grounds, named for whoever cannot see the swatch. */
        grounds: string[];
        cardGroundHint: string;
    };
    campaigns: {
        title: string;
        active: string;
        empty: string;
        /** The mark on a campaign whose setup is not finished. */
        needsSetup: string;
    };
    overview: {
        year: string;
        location: string;
        party: string;
        lastSession: string;
        noSession: string;
        openSession: string;
        partyEmpty: string;
        partyEmptyCta: string;
        counts: {
            sessions: string;
            openQuests: string;
            npcs: string;
            locations: string;
            factions: string;
            inventory: string;
            artifacts: string;
            bestiary: string;
        };
    };
    sessions: {
        eyebrow: string;
        archiveTitle: string;
        archiveSubtitle: string;
        archivePagination: string;
        empty: string;
        archiveWorking: string;
        archiveFailed: string;
        archiveChronicleAwaited: string;
        archiveAudioDegraded: string;
        transcriptAwaited: string;
        untitled: string;
        openSession: string;
        sessionNumber: (number: number) => string;
        readerNavigation: string;
        previousSession: string;
        nextSession: string;
        index: string;
        brief: string;
        chronicle: string;
        chronicleAwaited: string;
        sessionEnd: (number: number) => string;
        continuesIn: string;
        participants: string;
        references: string;
        notes: string;
        media: string;
        audio: string;
        audioUnavailable: string;
        fragmentAudioUnavailable: string;
        /** The mix answering for a fragment retention pruned. */
        fragmentFromMaster: string;
        /** The audio of this session exists only on a disk that gets emptied. */
        fragmentsLostForever: (count: number) => string;
        fragmentsNotArchived: (count: number) => string;
        fragmentsBlocked: (count: number) => string;
        playRecording: string;
        pauseRecording: string;
        recordingPosition: string;
        transcript: string;
        showTranscript: string;
        downloadRecording: string;
        backToSession: string;
        transcriptEmpty: string;
        suspectSummary: (count: number) => string;
        suspectReason: (reason: string) => string;
        transcriptFilter: { all: string; clean: string; suspect: string; listen: string; skipped: string };
        /** Why a rule threw a line away, from the pipeline's own reason. */
        skippedReason: (reason: string) => string;
        /** The verdict on a discarded line heard as real: it goes back into the transcript. */
        restoreFragment: string;
        /** Summary of what is flagged to be listened to: the grey zone and the random sample. */
        listenSummary: (count: number) => string;
        /** Name of the seal on a line whose fragment a person listened to and found real. */
        verifiedSeal: string;
        /** Withdraws a «real» verdict given by mistake. */
        undoVerdict: string;
        /** How many lines one verdict settles, when its fragment holds more than one phrase. */
        fragmentLines: (count: number) => string;
        /** Which of the two cuts of the evening the timeline is drawn on. */
        transcriptCut: { label: string; scene: string; place: string };
        placeCount: (count: number) => string;
        keepFragment: string;
        /** The same verdict on a line nobody doubted: listened to, and real. */
        verifyFragment: string;
        /** A fragment no engine could read: shown in the timeline where it was spoken. */
        lostFragment: string;
        writeFragment: string;
        /** Putting right words a line already has, as opposed to filling in a blank. */
        correctLine: string;
        writeFragmentPlaceholder: string;
        writeFragmentSave: string;
        writeFragmentCancel: string;
        deleteFragment: string;
        deleteFragmentTitle: string;
        deleteFragmentQuestion: string;
        deleteFragmentConsequences: string;
        deleteAllSuspect: string;
        deleteAllSuspectTitle: string;
        deleteAllSuspectQuestion: (count: number) => string;
        unknownSpeaker: string;
        /** The transcript's own apparatus: the tools laid beside the document. */
        unnamedPlace: string;
        hoursMinutes: (hours: number, minutes: number) => string;
        lineCount: (count: number) => string;
        voiceCount: (count: number) => string;
        sceneCount: (count: number) => string;
        sessionBar: string;
        sceneJump: (place: string, at: string) => string;
        searchTranscript: string;
        searchMinimum: string;
        matchCount: (current: number, total: number) => string;
        noMatches: string;
        previousMatch: string;
        nextMatch: string;
        voicesLabel: string;
        nothingShown: string;
        clearFilters: string;
        transcriptHelp: string;
        lineActionsHint: string;
        listenFrom: string;
        stopListening: string;
        listenFragment: string;
        endOfChronicle: string;
        /** Act count on the session badge row. */
        acts: (count: number) => string;
        /** Token count on the session badge row; the figure arrives already formatted for the locale. */
        tokens: (formatted: string) => string;
        /** Diary page-flip controls. */
        pageNavigation: string;
        jumpToSection: string;
        turnHint: string;
        previousPageHint: string;
        nextPageHint: string;
        previousPage: string;
        nextPage: string;
        pageOf: (current: number, total: number) => string;
        pagesOf: (from: number, to: number, total: number) => string;
        /** Chronicle-events page: same facts the Discord publish and the recap email show. */
        worldAndFactions: string;
        reputationChanges: string;
        characterGrowth: string;
        partyAlignment: string;
        worldEvents: string;
        npcMoments: string;
        artifactEvents: string;
    };
    statuses: {
        OPEN: string;
        IN_PROGRESS: string;
        COMPLETED: string;
        FAILED: string;
        ACTIVE: string;
        DISBANDED: string;
        DESTROYED: string;
        ALIVE: string;
        DEAD: string;
        UNKNOWN: string;
        MISSING: string;
        FUNCTIONAL: string;
        LOST: string;
        SEALED: string;
        DORMANT: string;
        DEFEATED: string;
        FLED: string;
        ESCAPED: string;
    };
    quests: {
        confirmDelete: (title: string) => string;
        cancel: string;
        save: string;
        saving: string;
        deleting: string;
        created: string;
        aiKicker: string;
        aiSuggestions: string;
        evidence: string;
        apply: string;
        dismiss: string;
        auditHistory: string;
        auditing: string;
        /** The audit now runs on its own; the corner card reports the outcome. */
        auditStarted: string;
        types: {
            MAJOR: string;
            MINOR: string;
        };
    };
    aiCost: {
        indicatorLabel: string;
        indicatorDescription: string;
        kicker: string;
        modalTitle: string;
        intro: string;
        /** Under BYOK the spend happens on the user's provider account, not on ours. */
        byokNotice: string;
        costWithoutResults: string;
        action: string;
        questHistoryAudit: string;
        scope: string;
        scopeValue: (sessions: number, quests: number) => string;
        providerModel: string;
        inputTokens: string;
        outputTokens: string;
        estimatedCost: string;
        pricingUnavailable: string;
        localProviderCost: string;
        disclaimer: string;
        confirm: string;
        runningAction: string;
        loadingEstimate: string;
        auditAlreadyRunning: string;
        auditCooldown: string;
        auditNoSessions: string;
        auditNothingToAudit: string;
        actualCost: (tokens: number, cost: string) => string;
        /**
         * Saving a card does not call the AI right away, it marks it for
         * regeneration: at the next session's sync the Bardo rewrites its
         * description with the configured model.
         */
        deferredRegenLabel: string;
        deferredRegenDescription: string;
    };
    timeline: {
        subtitle: string;
        unknownYear: string;
        /** The party's own present, drawn among the events. */
        now: string;
        nowHint: string;
        types: {
            WAR: string;
            POLITICS: string;
            DISCOVERY: string;
            CALAMITY: string;
            DISASTER: string;
            SUPERNATURAL: string;
            RELIGION: string;
            MYTH: string;
            DEATH: string;
            BIRTH: string;
            CONSTRUCTION: string;
            GENERIC: string;
        };
    };
    inventory: {
        artifact: string;
        cursed: string;
        category: string;
        allCategories: string;
        allSessions: string;
        depleted: string;
        showDepleted: string;
        saveCategory: string;
        categorySaved: string;
        categories: {
            WEAPON: string;
            ARMOR: string;
            CONSUMABLE: string;
            TOOL: string;
            MATERIAL: string;
            TREASURE: string;
            QUEST_ITEM: string;
            OTHER: string;
        };
    };
    scenes: {
        nav: string;
        title: string;
        intro: string;
        promptLabel: string;
        promptPlaceholder: string;
        shape: string;
        shapes: { landscape: string; portrait: string; square: string };
        generate: string;
        gallery: string;
        galleryLoadError: string;
        mentionsLoadError: string;
        empty: string;
        untitled: string;
        kept: string;
        deleteTitle: string;
        deleteMessage: string;
        kind: string;
        invented: string;
        happened: string;
        /** Shown once, the moment a first `@mention` silently flips `kind` to
         *  "happened" for someone who may not be looking at that select. */
        happenedAutoHint: string;
        recordsFound: (count: number) => string;
        recordsEmpty: string;
        fromSessions: (sessions: string) => string;
        /** Under the preview, where three choices are open at once. */
        reviewHint: string;
        redraw: string;
        /** Names the two actions that buy another picture. */
        tryAgain: string;
        redrawing: string;
        correct: string;
        correcting: string;
        noMatches: string;
        discardTitle: string;
        discardMessage: string;
        correctTitle: string;
        correctHint: string;
        correctLabel: string;
        correctPlaceholder: string;
        discarded: string;

    };
    looks: {
        title: string;
        intro: string;
        empty: string;
        pictures: string;
        newTitle: string;
        editTitle: string;
        nameLabel: string;
        picturesHint: string;
        upload: string;
        deleteTitle: string;
        deleteMessage: string;
        originalHint: string;
    };
    media: {
        /** Visible AI Act Art. 50 label on a picture an image model drew. */
        aiBadge: string;
        aiBadgeTitle: string;
        image: string;
        imageActions: string;
        manageTitle: string;
        upload: string;
        replace: string;
        remove: string;
        confirmRemove: string;
        cancel: string;
        uploadHint: string;
        /** Shown next to every file picker: uploads are not screened, so the rights are the uploader's to hold. */
        rightsHint: string;
        invalidFile: string;
        tooLarge: string;
        updated: string;
        /** Accessible name of the button that opens a picture full screen. */
        enlarge: string;
        previousImage: string;
        nextImage: string;
        imageOfMany: (position: number, total: number) => string;

        /*
         * Generating a picture with the AI.
         *
         * It is the most expensive single action in the product, so the wording
         * carries the cost rather than hiding it, and `costUnknown` exists
         * because an unknown rate must never be shown as free.
         */
        generateTitle: string;
        generateHint: string;
        advancedTitle: string;
        advancedSummary: (count: number) => string;
        sourceTitle: string;
        sourceHint: string;
        modeAuto: string;
        modeAutoHint: string;
        modePrompt: string;
        modePromptHint: string;
        modeMixed: string;
        modeMixedHint: string;
        promptLabel: string;
        promptPlaceholder: string;
        mentionInsert: string;
        mentionHint: string;
        mentionNeedsAnalysis: string;
        mentionKind: {
            character: string;
            npc: string;
            location: string;
            artifact: string;
            monster: string;
            faction: string;
            party: string;
            look: string;
        };
        castTitle: string;
        castImage: string;
        castText: string;
        castNameOnly: string;
        castAnalyses: (count: number) => string;
        generate: string;
        regenerate: string;
        generating: string;
        preview: string;
        previewHint: string;
        keep: string;
        keeping: string;
        discard: string;
        /** Said after refusing a picture: the panel looks unchanged, so nothing else would. */
        discarded: string;
        generatedWith: (provider: string, model: string) => string;
        generatedFrom: string;
        actualCost: (cost: string) => string;
        costUnknown: string;
        /** Which record the picture was drawn from — the analysed one, or the weaker fallback. */
        drawnFromDossier: string;
        drawnWithoutDossier: string;
        drawnFromReferences: string;
        needsLikeness: string;
        needsPrompt: string;
        referencesUsed: (count: number) => string;

        /** The gallery: an entity holds several pictures, one of which the sheet shows. */
        gallery: string;
        galleryHint: string;
        makePrimary: string;
        primary: string;
        removeOne: string;
        confirmRemoveOne: string;

        /*
         * How the picture should be taken.
         *
         * Closed sets: each option maps to one phrase the model understands, so
         * they can be translated freely without changing what is asked for.
         */
        shot: string;
        shotHint: string;
        /** Why pose, light and background disappear when a reference sheet is chosen. */
        sheetHint: string;
        framing: string;
        pose: string;
        light: string;
        background: string;
        shotDefault: string;
        shotOptions: Record<string, string>;

        /** Which pictures to draw from. Nothing is sent unless it is ticked. */
        referencePicker: string;
        referencePickerHint: string;
        referenceScopes: Record<string, string>;
        noReferences: string;
        oneTimeReference: string;
        oneTimeReferenceHint: string;
        /** Shown while the picture is being drawn: leaving the page is safe. */
        drawingInBackground: string;
        /** A job a restart killed. It may already have been charged. */
        jobInterrupted: string;
    };

    /*
     * The appearance dossier: what the campaign records about how a subject
     * looks, with the evidence for each claim.
     *
     * The wording is deliberately plain about absence. A portrait drawn from an
     * invented description is wrong in a way that is hard to notice, so the
     * interface has to make "the records do not say" as visible as any other
     * answer.
     */
    profile: {
        title: string;
        hint: string;
        appearance: string;
        face: string;
        equipment: string;
        personality: string;
        empty: string;
        analyze: string;
        reanalyze: string;
        analyzing: string;
        analyzed: string;
        notRecorded: string;
        manualBadge: string;
        staleBadge: string;
        staleHint: string;
        confidence: string;
        confidences: { HIGH: string; MEDIUM: string; LOW: string };
        showEvidence: string;
        hideEvidence: string;
        evidenceTitle: string;
        sources: {
            sheet: string;
            history: string;
            faction: string;
            transcript: string;
            rag: string;
        };
        fromSession: (session: string) => string;
        analyzedWith: (provider: string, model: string) => string;
        edit: string;
        save: string;
        saving: string;
        saved: string;
        cancel: string;
        /** Names of the dossier fields; a missing one falls back to the raw path. */
        fieldNames: Record<string, string>;
        writeHint: string;
        byAi: string;
        byHand: string;
        listHint: string;
        keptFields: (count: number) => string;
    };

    /** Reference pictures the image model is told to draw from. */
    references: {
        title: string;
        campaignHint: string;
        factionHint: string;
        add: string;
        adding: string;
        chooseImage: string;
        chooseAnother: string;
        newReference: string;
        cancel: string;
        label: string;
        labelPlaceholder: string;
        remove: string;
        confirmRemove: string;
        empty: string;
        tags: string;
        tagsHint: string;
        addTag: string;
        roleNames: Record<string, string>;
        instruction: string;
        instructionPlaceholder: string;
        autoSelect: string;
        autoSelectHint: string;
        alwaysUsed: string;
        /** The badge on the picture a subject's own name resolves to. */
        defaultLookFor: (mention: string) => string;
        presetApply: string;
        presetSave: string;
        presetSaved: string;
        presetNamePlaceholder: string;
        presetPartial: string;
        editDefaults: string;
        saveDefaults: string;
        defaultsSaved: string;
        referenceLimit: string;
        artDirection: string;
        artDirectionHint: string;
        artDirectionPlaceholder: string;
    };
    /** Column headers and detail-view labels. Until now these were English literals in every locale. */
    fields: {
        id: string;
        /** Checkbox label: this description is mine, the AI must not rewrite it. */
        descriptionIsManual: string;
        name: string;
        title: string;
        type: string;
        race: string;
        class: string;
        status: string;
        role: string;
        region: string;
        place: string;
        item: string;
        quantity: string;
        count: string;
        number: string;
        date: string;
        alignment: string;
        reputation: string;
        description: string;
        effects: string;
        curse: string;
        owner: string;
        abilities: string;
        weaknesses: string;
        resistances: string;
        notes: string;
        variants: string;
        acquired: string;
        lastSeen: string;
        session: string;
        updated: string;
        history: string;
        aliases: string;
        year: string;
    };
    /** Entity editor, deletion and the shared validation messages. */
    crud: {
        /** E.g. "New NPC" — the family name comes from `entities`. */
        createTitle: (entity: string) => string;
        editTitle: (entity: string) => string;
        create: string;
        edit: string;
        delete: string;
        actions: string;
        save: string;
        saving: string;
        cancel: string;
        deleting: string;
        confirmDelete: (name: string) => string;
        /** What the cascade takes away, stated before asking for confirmation. */
        deleteCascade: string;
        irreversible: string;
        deleted: (name: string) => string;
        /** The empty choice of a session select. */
        noSession: string;
        listHint: string;
        fieldRequired: (field: string) => string;
        fieldTooLong: (field: string, max: number) => string;
        fieldNotInteger: (field: string) => string;
        fieldOutOfRange: (field: string, min: number, max: number) => string;
        /**
         * Who keeps this entity's description up to date.
         *
         * Saving one used to mark it hand-written every time, which took the entity away from
         * the AI permanently and said nothing about it. The badge answers «who owns this text»
         * on the card; the checkbox in the editor is the only place it can be decided.
         */
        descriptionByAi: string;
        descriptionByHand: string;
        descriptionOwnershipHint: string;
    };
    /** Editing the history: description, type and weight on the alignment. */
    events: {
        edit: string;
        delete: string;
        confirmDelete: string;
        eventType: string;
        moralWeight: string;
        ethicalWeight: string;
        /** Spiega la scala −10..+10 e cosa succede salvando. */
        weightHint: string;
        /** Heading of the delta shown on the event row. */
        alignmentImpact: string;
        /** Compact axis labels on an event's badge. */
        moralShort: string;
        ethicalShort: string;
        /** Prefix of a member's action shown on a faction's timeline; corrected on the member's page. */
        memberAction: string;
        recalculated: string;
    };
    /** Long-term memory (RAG) linked to an entity. */
    fragments: {
        title: string;
        subtitle: string;
        empty: string;
        count: (total: number) => string;
        show: string;
        hide: string;
        expand: string;
        collapse: string;
        /** The card regenerated by the pipeline, distinct from session memories. */
        snapshot: string;
        sessionMemory: string;
        delete: string;
        confirmDelete: string;
        /** A deleted session memory does not come back: the transcript is not reprocessed. */
        deleteWarning: string;
        /** The official card, on the other hand, is regenerated at the next sync. */
        deleteSnapshotWarning: string;
    };
    /**
     * The API ships alignment as enum keys ('CHAOTIC_GOOD'), never translated —
     * it stays locale-agnostic and the wording lives only here. These strings are
     * copied verbatim from the bot's own locales (src/i18n/locales/*.ts) so the
     * two surfaces name the same alignment the same way.
     */
    align: {
        moral: string;
        ethical: string;
        /** Single-axis words, used as the poles of each bar. */
        axis: {
            GOOD: string;
            EVIL: string;
            LAWFUL: string;
            CHAOTIC: string;
            NEUTRAL: string;
        };
        /** The nine cells, keyed `${ethical}_${moral}`. */
        pairs: {
            LAWFUL_GOOD: string;
            NEUTRAL_GOOD: string;
            CHAOTIC_GOOD: string;
            LAWFUL_NEUTRAL: string;
            NEUTRAL_NEUTRAL: string;
            CHAOTIC_NEUTRAL: string;
            LAWFUL_EVIL: string;
            NEUTRAL_EVIL: string;
            CHAOTIC_EVIL: string;
        };
    };
    /** How a member is affiliated to a faction — the `AffiliationRole` enum. */
    factionRoles: {
        LEADER: string;
        MEMBER: string;
        ALLY: string;
        ENEMY: string;
        CONTROLLED: string;
        HQ: string;
        PRESENCE: string;
        HOSTILE: string;
        PRISONER: string;
    };
    factionMembers: {
        places: string;
        add: string;
        addPlace: string;
        editRole: string;
        remove: string;
        confirmRemove: (name: string) => string;
        kind: string;
        search: string;
        choose: string;
        noResults: string;
        role: string;
        notes: string;
        /** Why a hand-set membership is marked: sessions leave it alone. */
        manual: string;
    };
    factionRebuild: {
        title: string;
        action: string;
        started: string;
        running: string;
        noFragments: string;
        scope: (count: number) => string;
        member: string;
        reputation: string;
        fragment: string;
    };
    party: {
        groupAlignment: string;
        /** The one campaign-scoped seat that narrates instead of owning a PC. */
        campaignDm: string;
        members: string;
        /** Where the group alignment came from — the party faction, or the campaign fallback. */
        fromFaction: string;
        fromCampaign: string;
        noBio: string;
        /** Empty roster. It points at the sheet below, because this is the page the
         *  bot names when it refuses to record for want of a character name. */
        noMembers: string;
    };
    reputation: {
        label: string;
        levels: {
            HOSTILE: string;
            DISTRUSTFUL: string;
            COLD: string;
            NEUTRAL: string;
            CORDIAL: string;
            FRIENDLY: string;
            ALLIED: string;
        };
    };
    entities: {
        characters: string;
        npcs: string;
        locations: string;
        factions: string;
        quests: string;
        inventory: string;
        artifacts: string;
        bestiary: string;
        timeline: string;
        sessions: string;
    };
    report: {
        /** Accessible name of the red header button. */
        buttonLabel: string;
        title: string;
        subtitle: string;
        type: string;
        types: {
            BUG: string;
            UI: string;
            UX: string;
            DATA: string;
            FLOW: string;
            PERFORMANCE: string;
            SECURITY: string;
            CONTENT: string;
            FEATURE: string;
            OTHER: string;
        };
        severity: string;
        severities: {
            low: string;
            medium: string;
            high: string;
            critical: string;
        };
        /** "No severity" option label for the optional severity select. */
        severityNone: string;
        description: string;
        descriptionHint: string;
        steps: string;
        stepsHint: string;
        screenshot: string;
        screenshotHint: string;
        screenshotChoose: string;
        /** Segmented control: choose how to provide the screenshot. */
        sourceUpload: string;
        sourceCapture: string;
        /** Capture mode. */
        captureStart: string;
        captureHint: string;
        /** Visible briefly while the browser shows its screen-source picker. */
        capturing: string;
        /** Shown (and toggle hidden) when getDisplayMedia is unavailable. */
        captureUnsupported: string;
        captureError: string;
        /** In-editor screenshot editor. */
        editorTitle: string;
        editorHint: string;
        toolCrop: string;
        toolPen: string;
        toolArrow: string;
        toolRect: string;
        toolHighlight: string;
        colorLabel: string;
        undo: string;
        clear: string;
        applyCrop: string;
        cropHint: string;
        annotateHint: string;
        confirm: string;
        retake: string;
        cancelEdit: string;
        /** Remove the attached screenshot (upload or capture) from the form. */
        removeScreenshot: string;
        send: string;
        sending: string;
        cancel: string;
        /** Success confirmation, e.g. "Report #000012 sent." */
        success: (number: string) => string;
        invalidFile: string;
        tooLarge: string;
        required: string;
        error: string;
    };
    merge: {
        /** Header button label (manage-gated). */
        button: string;
        title: string;
        /** Shown when no duplicate clusters were detected. */
        noDuplicates: string;
        /** Toggle to enable semantic (embedding-based) duplicate detection. */
        semanticToggle: string;
        /** List-page button: ask the server which records look like duplicates. */
        findDuplicates: string;
        /** Under the finder's title: these are proposals, nothing merges from here. */
        duplicatesHint: string;
        /** On each proposed group: open it in the merge wizard. */
        reviewCluster: string;
        /** Review step heading. */
        review: string;
        reviewHint: string;
        survives: string;
        dies: string;
        historyEvents: (count: number) => string;
        ragPresent: string;
        ragAbsent: string;
        manualBadge: string;
        scoreLabel: string;
        /** Override the survivor description. */
        descriptionOverride: string;
        descriptionPlaceholder: string;
        /** Confirm step heading. */
        confirm: string;
        confirmSummary: string;
        /** Warning when a drop is manual (is_manual=1). */
        manualWarning: string;
        /** Second-click confirm button. */
        confirmMerge: string;
        cancel: string;
        merging: string;
        /** Success step heading. */
        success: string;
        successSummary: (survivor: string) => string;
        reportMerged: (count: number) => string;
        reportHistory: (count: number) => string;
        reportRagDeleted: (count: number) => string;
        reportRagRefs: (count: number) => string;
        reportShortId: string;
        reportManual: string;
        reportBio: string;
        viewSurvivor: string;
        error: string;
        /** Disabled-merge hint when no drop is selected. */
        selectAtLeastOne: string;
        /** Empty state when fewer than 2 entities were selected from the list. */
        selectAtLeastTwo: string;
        /** Review → confirm button (verify the merge consequences). */
        verifyMerge: string;
        /** List-page button: merge the N entities selected via checkboxes. */
        mergeSelected: (count: number) => string;
        selectedCount: (count: number) => string;
        clearSelection: string;
        selectRecord: (name: string) => string;
        selectPage: string;
        /** Final survivor name input (confirm step). */
        finalName: string;
        finalNamePlaceholder: string;
        /** Diff section headings (confirm step). */
        diffRecord: string;
        diffEvents: string;
        diffRelations: string;
        diffRag: string;
        diffRename: string;
        /** Record field verdicts. */
        fieldDiscarded: string;
        fieldKept: string;
        fieldDiffers: string;
        /** Diff counts. */
        eventsRepointed: (count: number) => string;
        relationsPreserved: (count: number) => string;
        reportMedia: (count: number) => string;
        relationRepointed: string;
        relationDeduplicated: string;
        ragWillDelete: (count: number) => string;
        ragWillConsolidate: (count: number) => string;
        ragWillRewrite: (count: number) => string;
        ragWillKeep: (count: number) => string;
        /** Success report: survivor renamed. */
        reportRenamed: (from: string, to: string) => string;
    };
    bard: {
        /** AI Act Art. 50(1): whoever chats is told it is a machine. */
        aiDisclosure: string;
        title: string;
        navLabel: string;
        /** Empty state, before the first conversation exists. */
        intro: string;
        newConversation: string;
        conversations: string;
        noConversations: string;
        searchConversations: string;
        untitled: string;
        emptyThread: string;
        selectConversation: string;
        placeholder: string;
        send: string;
        /** Send button label with the price printed on it. */
        thinking: string;
        you: string;
        sharedBadge: string;
        sharedByOther: string;
        readOnly: string;
        share: string;
        unshare: string;
        rename: string;
        renameLabel: string;
        confirmRename: string;
        deleteConversation: string;
        deleteConfirm: (title: string) => string;
        /** Always-visible price line above the composer. */
        /** Provider and model the spend goes to, shown before sending. */
        costLine: (provider: string, model: string) => string;
        costVaries: string;
        charged: (cost: string) => string;
        answeredBy: (model: string) => string;
        errorProvider: string;
    };
    /**
     * The tarot card a campaign is shown as, and the two things about it a
     * table can change. The arcana names are a fixed deck of twenty-two: they
     * are translated rather than transliterated, because every language has
     * called these cards something for five centuries.
     */
    tarot: {
        sectionTitle: string;
        sectionIntro: string;
        arcanumLabel: string;
        coverHint: string;
        chooseCover: string;
        replaceCover: string;
        removeCover: string;
        removeCoverConfirm: string;
        coverSaved: string;
        coverAlt: (name: string) => string;
        arcana: Record<TarotArcanum, string>;
    };
    campaignAdmin: {
        settingsTitle: string;
        /** The row of tabs the campaign settings are divided into. */
        tabs: {
            campaign: string;
            members: string;
            card: string;
            images: string;
        };
        /** The world is filled in on the campaign's setup page, not here. */
        worldTitle: string;
        worldElsewhere: string;
        worldEdit: string;
        /** The two things this page does decide: what the AI may do at this table. */
        aiHereTitle: string;
        aiHereIntro: string;
        /** The section that says which campaign the next session records into. */
        activeTitle: string;
        activeYes: string;
        activeOther: string;
        activeNone: string;
        activate: string;
        activateHint: string;
        settingsNav: string;
        name: string;
        language: string;
        languageHint: string;
        /** The empty entry of the spoken-language select: it is asked, not guessed. */
        languageChoose: string;
        year: string;
        macroLocation: string;
        macroLocationHint: string;
        microLocation: string;
        microLocationHint: string;
        yearZeroPlaceholder: string;
        /** The calendar's origin, asked when the campaign is created. */
        originEvent: string;
        originEventHint: string;
        originYear: string;
        originYearHint: string;
        partyName: string;
        /** How many sit at this table, the one running it included. */
        expectedPlayers: string;
        expectedPlayersHint: string;
        autoCharacterUpdate: string;
        autoCharacterUpdateHint: string;
        save: string;
        saved: string;
        membersTitle: string;
        /** Says out loud that this is the campaign's roster, not the Discord server's. */
        membersIntro: string;
        membersEmpty: string;
        roleMaster: string;
        rolePlayer: string;
        removeMember: string;
        removeMemberConfirm: (who: string) => string;
        masterOnly: string;
        noCharacter: string;
        /** Discord would not tell us who this id is. */
        unknownMember: string;
        /** Has a character in the campaign but holds no seat. */
        notEnrolled: string;
        notEnrolledHint: string;
        enroll: string;
        createTitle: string;
        createCta: string;
        createIntro: string;
        emptyCta: string;
    };
    characterSheet: {
        title: string;
        name: string;
        race: string;
        class: string;
        biography: string;
        biographyOwnershipHint: string;
        joinBeforeCreate: string;
        save: string;
        create: string;
        none: string;
        manualBadge: string;
        /** Heading and explanation when the viewer runs the table: a master has no
         *  player character, and the name is only how their lines are attributed. */
        masterTitle: string;
        masterHint: string;
        /** Your own address for the recap, and the two lines the master needs. */
        email: string;
        emailHint: string;
        regenerate: string;
        regenerating: string;
        regenerated: string;
        /** A player can hold several characters here: one played now, the rest their past. */
        statusRetired: string;
        statusDead: string;
        statusInactive: string;
        makeCurrent: string;
        bringBack: string;
        bringBackHint: string;
        mineTitle: string;
        mineHint: string;
        minePlaying: string;
        editSheet: string;
        /** Names the character the death/retirement buttons act on. */
        succeedFor: (name: string) => string;
        /** Ending the character you play; creating the next is a separate choice. */
        succeed: string;
        succeedHint: string;
        succeedTitle: string;
        succeedDead: string;
        succeedRetired: string;
        succeedConfirm: (name: string) => string;
        succeeded: string;
    };

    /** Bringing somebody to a table already under way. */
    invite: {
        button: string;
        title: string;
        intro: string;
        appLabel: string;
        appHint: string;
        discordLabel: string;
        discordHint: string;
        /** Shown instead of the Discord link when the bot may not create one. */
        discordMissing: string;
        copy: string;
        copied: string;
    };
    aiSettings: {
        title: string;
        /** The row of tabs this page is divided into. Short: they are labels, not sentences. */
        tabs: {
            keys: string;
            models: string;
            transcription: string;
            storage: string;
            costs: string;
            phases: string;
        };
        nav: string;
        intro: string;
        notReady: string;
        ready: string;
        keysTitle: string;
        keysIntro: string;
        keyPlaceholder: string;
        keyConfigured: (hint: string) => string;
        keyMissing: string;
        /** Shown under a Gemini key: Google's free tier trains on what it receives. */
        freeTierTrainingWarning: string;
        saveKey: string;
        rotateKey: string;
        rotationProbeWarning: string;
        removeKey: string;
        removeKeyConfirm: (provider: string) => string;
        testKey: string;
        /** The probe call this button makes is real and billed, same as
         *  rotationProbeWarning describes for a candidate key — this is the
         *  disclosure for testing one already saved. */
        testKeyCostNote: string;
        /** A stored key is not selectable until its verification succeeds. */
        keyVerificationRequired: string;
        testOk: string;
        testAuthFailed: string;
        testQuotaExhausted: string;
        /** Link text for the provider's own billing page. Never the raw URL. */
        openBillingConsole: string;
        testUnreachable: string;
        testUndecryptable: string;
        localNoKey: string;
        modelsTitle: string;
        modelsIntro: string;
        /** Accessible name for a contextual explanation trigger. */
        explain: (subject: string) => string;
        modelsHelp: string;
        tierQuality: string;
        tierQualityHint: string;
        tierQualityHelp: string;
        tierFast: string;
        tierFastHint: string;
        tierFastHelp: string;
        provider: string;
        providerHelp: string;
        chooseVerifiedProvider: string;
        /** The model select's own «nothing chosen yet» entry. */
        chooseModel: string;
        noVerifiedProvider: string;
        verifiedProvidersOnly: string;
        /** Why a keyless provider is in a list that says "verified only". */
        ollamaNeedsNoKey: string;
        /**
         * The two groups sitting on different providers.
         *
         * Legitimate, and not a cost trap in itself — the phases of one group
         * share nothing with the other's, so no prompt cache is lost by
         * splitting them. What it does mean is two accounts to keep in credit.
         */
        mixedProviders: (quality: string, fast: string) => string;
        model: string;
        modelHelp: string;
        modelCustom: string;
        recommended: string;
        save: string;
        saved: string;
        effectiveTitle: string;
        effectiveIntro: string;
        phase: string;
        /** What a newly-created campaign on this server starts with, in plain terms. */
        defaultsTitle: string;
        defaultsIntro: string;
        defaultsQuality: (provider: string, model: string) => string;
        defaultsFast: (provider: string, model: string) => string;
        defaultsImage: (provider: string, model: string) => string;
        defaultsImageNone: string;
        campaignTitle: string;
        campaignIntro: string;
        campaignLink: string;
        campaignNav: string;
        manageLink: string;
        advancedTitle: string;
        advancedIntro: string;
        /** The two halves of the advanced section: how it is written, and with what. */
        advancedTabs: {
            flow: string;
            models: string;
        };
        /** Shown under the merged Analyst+Writer row when the explicit cache couples them. */
        cacheSharedNote: string;
        /** Indexing is not overridable here: it is pinned to the campaign and changed by a reindex. */
        embeddingElsewhere: string;

        /**
         * Readable names for the nine pipeline phases.
         *
         * They used to be printed as raw ids — `narrativeFilter` — which asks
         * the reader to know the pipeline in order to configure it.
         *
         * ⚠️ `transcription` is the phase that **corrects** the transcript with
         * AI, not the one that turns audio into text: that is a different
         * setting entirely, and naming it "transcription" here would send
         * someone to change the wrong model.
         */
        phaseNames: {
            /** Audio→text. Not an AiPhase: an engine, billed per minute. */
            speechToText: string;
            transcription: string;
            metadata: string;
            map: string;
            analyst: string;
            summary: string;
            chat: string;
            narrativeFilter: string;
            reconcile: string;
            embedding: string;
            /** Drawing an entity's portrait, and the brief written for it first. */
            image: string;
            'image-prompt': string;
            manifesto: string;
            bio_batch: string;
            moral_reassessment: string;
        };
        /**
         * What actually spends on a phase, for the four that are not obvious.
         *
         * A name says what a phase *is*; it does not say that pressing "Scena"
         * bills the analyst, which is what someone reading this table wants to
         * know before they change a model. The phases with no line here are the
         * session pipeline and nothing else.
         */
        phaseUses: {
            metadata: string;
            analyst: string;
            chat: string;
            image: string;
        };
        /**
         * Only the providers actually offered. A provider that is supported but
         * not on the list is named by `UNOFFERED_PROVIDER_NAMES` in
         * `components/aiLabels.ts` instead — trade names, not translations.
         */
        providerNames: {
            gemini: string;
            ollama: string;
        };
        /** Saved model that the refreshed catalogue no longer carries. */
        modelUnavailable: string;
        modelUnavailableHint: string;
        /** A rate we do not know. Never rendered as zero. */
        priceUnknown: string;
        onYourHardware: string;
        /**
         * Said only when the weights alone exceed the machine's free memory —
         * never the reverse, which the weights cannot establish on their own.
         */
        modelTooBig: string;
        /** What the table's machine is, so a size next to it means something. */
        nodeHardware: (accelerator: string, free: string) => string;
        /** The machine answered, but reports no graphics card. */
        nodeNoGpu: (cpu: string) => string;
        perMillionTokens: (input: string, output: string) => string;
        contextWindow: (tokens: string) => string;
        catalogRefreshed: (when: string) => string;
        catalogCurated: string;
        modelsLive: string;
        modelsCached: string;
        modelsUnreachable: string;
        /** Cost of this phase alone, on a session of the given length. */
        estimateFor: (cost: string, hours: string) => string;
        estimateUnknown: string;
        estimateFree: string;
        estimateFromHistory: string;
        estimateFromDefaults: string;
        groupRecommended: string;
        groupOthers: string;
        /** The model that draws entity portraits, and its per-picture rate. */
        imageTitle: string;
        imageIntro: string;
        imageHelp: string;
        imageNone: string;
        perImage: (price: string) => string;
        /** The thinking level, per phase, for the providers whose level a table may set. */
        reasoningEffort: string;
        reasoningDefault: string;
        reasoningLow: string;
        reasoningMedium: string;
        reasoningHigh: string;
        reasoningMax: string;
        /** The level in one word, for the column of the summary table. */
        reasoningShort: (level: string) => string;
        reasoningInForce: (level: string) => string;
        localTuning: string;
        localTuningHint: string;
        temperature: string;
        contextTokens: string;
        temperatureInForce: (value: number) => string;
        contextInForce: (tokens: number) => string;
    };

    /**
     * The table's own object store, and the deletion policy that comes with it.
     *
     * BYOB: the recordings and the generated images live on storage the table
     * owns, so the words here have to be honest about two things a settings page
     * does not usually say — that this software will delete from somebody else's
     * account, and that refusing to let it is a choice with consequences.
     */
    /** The two managed changes — the archive and a provider key — as wizards. */
    changeWizard: {
        cancel: string;
        stepDestination: string;
        stepProvider: string;
        stepKey: string;
        stepConfirm: string;
        needSecret: string;
        needStorageMode: string;
        needKey: string;
        needProvider: string;
        /** The box on the storage page that opens the archive wizard. */
        storageTitle: string;
        storageBody: string;
        storageCta: string;
        destinationIntro: string;
        keyIntro: string;
        fromTo: (from: string, to: string) => string;
        /** Same bucket, new secret: a key rotation, with nothing to copy. */
        sameLocation: string;
        copyPlan: (size: string, objects: number) => string;
        copyPlanUnknown: string;
        sourceKept: string;
        storageModeTitle: string;
        storageModes: Record<'copy' | 'keep_readonly' | 'detach', { label: string; description: string }>;
        detachWarning: (exclusive: number, conflicts: number) => string;
        emptyBucket: string;
        startChange: string;
        startRotation: string;
        /** The box on the keys page that opens the credential wizard. */
        keyTitle: string;
        keyBody: string;
        keyCta: string;
        providerIntro: string;
        keyPasteIntro: string;
        keyReview: (provider: string) => string;
        keyDrain: string;
        keyRetained: string;
        startKey: string;
    };
    storage: {
        title: string;
        nav: string;
        intro: string;
        /** Shown when nothing is configured: recording cannot start at all. */
        notConfigured: string;
        providerLabel: string;
        providerHelp: string;
        /** «10 GB free» beside a provider in the list. */
        freeTier: (gb: number) => string;
        noFreeTier: string;
        cardRequired: string;
        noCardRequired: string;
        openConsole: string;
        bucketLabel: string;
        bucketPlaceholder: string;
        accessKeyIdLabel: string;
        accessKeyIdHint: string;
        secretLabel: string;
        secretPlaceholder: string;
        secretConfigured: (hint: string) => string;
        secretMissing: string;
        endpointResolved: (url: string) => string;
        /** Which single piece is still missing, and which step holds it. */
        stillNeeded: {
            provider: string;
            bucket: string;
            accessKey: string;
        };
        saving: string;
        savedAutomatically: string;
        /** The cleanup policy is decided, not typed: this is the press that records it. */
        janitorDecide: string;
        saveSecret: string;
        removeSecret: string;
        removeSecretConfirm: string;
        test: string;
        testOk: string;
        testAuthFailed: string;
        testBucketInvalid: string;
        testUnreachable: string;
        testUndecryptable: string;
        /** The janitor switch: what it does, and what switching it off means. */
        janitorApply: string;
        janitorTitle: string;
        janitorIntro: string;
        janitorEnabled: string;
        janitorDisabled: string;
        janitorEnableConfirm: string;
        janitorDisableConfirm: string;
        janitorAlwaysRuns: string;
        quotaLabel: string;
        quotaHelp: string;
        retentionLabel: string;
        retentionHelp: string;
        retentionForever: string;
        decidedBy: (who: string, when: string) => string;
        usageTitle: string;
        usage: (used: string, objects: number) => string;
        usageOfQuota: (percent: string) => string;
        usageNearQuota: string;
        /** Recordings that have not reached the bucket yet. */
        backlogTitle: string;
        /** Simply queued: nothing is wrong and nobody has to do anything. */
        backlogWaiting: (count: number) => string;
        /** A provider's free daily allowance is spent; it resumes at a known time. */
        backlogCapped: (count: number, when: string) => string;
        /** Nothing will retry these until somebody fixes the archive. */
        backlogBlocked: (count: number) => string;
        usageUnknown: string;
        previousTitle: string;
        previousIntro: string;
        previousReplaced: (when: string) => string;
        previousStatusFallback: string;
        previousStatusActive: string;
        previousStatusDetached: string;
        previousExclusiveUnknown: string;
        previousDetach: string;
        previousReattach: string;
        previousDetachConfirm: string;
        inventoryMissing: string;
        inventoryRunning: string;
        inventoryRebuild: string;
        inventoryOwned: (objects: number, size: string) => string;
        inventoryCopies: (exclusive: number, probable: number, confirmed: number, conflicts: number) => string;
        inventoryUnassigned: (objects: number) => string;
        /**
         * What each store is called in this language, keyed by the registry's
         * own id.
         *
         * The provider list is server-side data on purpose — a contributor adds
         * a store by adding an entry — so the words that describe it arrive in
         * English. They are looked up here and fall back to what the server
         * sent, which keeps «add a provider without touching the UI» true while
         * translating the six that ship.
         */
        providers: Record<string, StorageProviderCopy>;
        /** Refusals from the storage endpoint, by the code it sends with them. */
        errors: {
            providerUnknown: string;
            bucketRequired: string;
            bucketInvalid: string;
            accessKeyRequired: string;
            fieldRequired: (field: string) => string;
            fieldNotAllowed: (field: string, value: string) => string;
            endpointInvalid: (address: string) => string;
            endpointScheme: string;
            endpointNotHttps: string;
            endpointWrongHost: (provider: string) => string;
            endpointPrivate: string;
            quotaInvalid: string;
            quotaRequired: string;
            retentionInvalid: (max: string) => string;
        };
    };

    /** The transcription model for one campaign. The engine belongs to the server. */
    campaignTranscription: {
        title: string;
        intro: string;
        engine: string;
        engineRemote: string;
        engineCloud: string;
        engineBatch: string;
        engineNone: string;
        engineHint: string;
        model: string;
        followGuild: string;
        perMinute: (usd: string) => string;
        freeOnYourPc: string;
        pcOff: string;
        pcUnauthorized: string;
        notConfigured: string;
        noKey: string;
        save: string;
        saved: string;
    };
    transcription: {
        title: string;
        intro: string;
        destinationTitle: string;
        destRemote: string;
        destRemoteHint: string;
        destRemoteNoAsr: string;
        machineNotConfigured: string;
        destGemini: string;
        destGeminiHint: string;
        destOpenai: string;
        destOpenaiHint: string;
        geminiModeTitle: string;
        batchTierHint: string;
        batchPaidConfirm: string;
        geminiFreePriceHint: string;
        experimental: string;
        configureRemote: string;
        engineRemote: string;
        engineCloud: string;
        engineCloudHint: string;
        engineNone: string;
        notUsable: string;
        noCloudKey: string;
        machineUrl: string;
        machineUrlHint: string;
        authToken: string;
        authTokenHint: string;
        authTokenConfigured: string;
        test: string;
        wake: string;
        testOk: string;
        testUnreachable: string;
        shutdown: string;
        shutdownHint: string;
        wakeTitle: string;
        wakeIntro: string;
        wakeMethod: string;
        macAddress: string;
        macAddressHint: string;
        /** The model select label for the "own machine" destination — distinct
         *  from cloudModel below, which labels the cloud-destination select. */
        model: string;
        /** The machine being off is its normal state, not an error: a choice
         *  made now still saves once it answers again. */
        pcOff: string;
        pcUnauthorized: string;
        /** Let lesta-penna-ai-server use its own WHISPER_MODEL setting. */
        machineModelDefault: string;
        cloudModel: string;
        cloudModelHint: string;
        cloudConcurrency: string;
        cloudConcurrencyHint: string;
        engineBatch: string;
        engineBatchHint: string;
        batchModel: string;
        batchModelHint: string;
        pricePerMinute: (usd: string) => string;
        priceUnknown: string;
        sessionEstimate: (hours: string, usd: string) => string;
        freeOnOwnMachine: string;
        save: string;
        saved: string;
    };
    sessionProcessing: {
        title: string;
        pausedTitle: string;
        retry: string;
        waitGeminiDaily: (time: string) => string;
        waitStorageDaily: (time: string) => string;
        waitStorageRate: (time: string) => string;
        /** Moving, but not at a stage worth naming. */
        working: string;
        stageRecording: string;
        stageMixing: string;
        stageTranscribing: string;
        stageWriting: string;
        stageFiling: string;
        stagePublishing: string;
        /** It stopped on something that is not the table's to fix. */
        stopped: string;
        /** What to do about a stop, with and without fragments to write out by hand. */
        howToFix: string;
        howToFixWithHoles: (count: number) => string;
        /** Fragments finished, out of the session's total. */
        /** Transcribed, and only that: the silences are counted on their own. */
        countDone: (done: number) => string;
        countWorking: (count: number) => string;
        /** Fragments the voice filter dropped: finished, but never read by an engine. */
        countSilent: (count: number) => string;
        countFailed: (count: number) => string;
        /** A batch transcription is outstanding: this is where the hours go. */
        batchWaiting: (fileCount: number) => string;
        /** The session stopped waiting for a repair only this table can make. */
        blocked: string;
    };
    /**
     * The guided first configuration, and the checklist that summarises it.
     *
     * A table cannot record without a key and a transcription engine, and until
     * now the settings page said so in one red line that pointed nowhere. The
     * four gaps are not interchangeable — each has its own remedy — so each gets
     * its own row, and the wizard walks them in the order they depend on.
     */
    setup: {
        nav: string;
        title: string;
        intro: string;

        checklistTitle: string;
        checklistReady: string;
        checklistOutstanding: (count: string) => string;
        resume: string;

        checkKeys: string;
        checkKeysDone: string;
        checkKeysMissing: (providers: string) => string;
        /** The key is there and correct; the account behind it is empty. */
        checkKeysSpent: (providers: string) => string;
        /** The key is there and the provider will not accept it. */
        checkKeysRejected: (providers: string) => string;
        checkModels: string;
        checkModelsDone: string;
        checkModelsMissing: string;
        /** The two wizards, and the gate that waits for both. */
        hubTitle: string;
        hubIntro: string;
        hubBlocked: string;
        /** The four steps of the setup page, in the order the welcome message lists them. */
        hubStepChannels: string;
        hubStepChannelsWhat: string;
        hubStepKeys: string;
        hubStepKeysWhat: string;
        hubStepCampaignWhat: string;
        hubStepCharacters: string;
        hubStepCharactersWhat: string;
        /** The same step, once the table has declared how big it is. */
        hubStepCharactersCount: (present: string, expected: string) => string;
        /** The voice channel, as the setup page reports it. */
        voiceTitle: string;
        voiceHint: string;
        voiceReady: string;
        voiceMissing: string;
        wizardKeys: string;
        wizardKeysWhat: string;
        wizardStorage: string;
        wizardStorageWhat: string;
        wizardDone: string;
        wizardTodo: string;
        wizardOpen: string;
        /** For a wizard already begun: «start» would read as an offer to throw it away. */
        wizardResume: string;
        wizardReview: string;
        hubReady: string;
        /** Said on the server's page once its own two steps are done. */
        serverDoneNext: string;
        serverDoneGo: string;
        /** The campaign's own page: its heading before it has a name, and its two lines. */
        campaignPageNew: string;
        campaignPageIntro: string;
        campaignPageReady: string;
        campaignPageBlocked: string;
        /** Said under step four when nobody, or more than one, says they run the table. */
        masterMissing: string;
        masterReady: string;
        masterNominationHint: string;
        /** Nobody to choose yet: says how the person reading becomes choosable. */
        masterNominationEmpty: string;
        nominateMaster: string;
        masterTwice: (count: string) => string;
        /** The dialog that closes the setup: the last thing to do is not on this site. */
        doneTitle: string;
        doneIntro: string;
        doneHow: string;
        doneGo: string;
        backToHub: string;
        checkStorage: string;
        checkStorageDone: string;
        checkStorageMissing: string;
        checkTranscription: string;
        checkTranscriptionDone: string;
        checkTranscriptionNoKey: string;
        checkTranscriptionMissing: string;
        checkCampaign: string;
        checkCampaignDone: string;
        checkCampaignMissing: string;

        stepKey: string;
        stepModels: string;
        stepTranscription: string;
        embeddingServerHint: string;
        /** The three steps of the storage wizard: bucket, keys, cleanup. */
        storageStepBucket: string;
        storageStepKeys: string;
        storageStepCleanup: string;
        storageTitle: string;
        storageIntro: string;
        back: string;
        next: string;
        finish: string;

        keyTitle: string;
        keyIntro: string;
        keySaveAndVerify: string;
        keyVerified: string;
        keyStored: (hint: string) => string;

        modelsTitle: string;
        modelsIntro: string;
        /** What the models step is still waiting for before it can be saved. */
        modelStillNeeded: string;
        /** The third model of the step, the one that belongs to a campaign and not to the server. */
        embeddingScope: (name: string) => string;
        transcriptionTitle: string;
        transcriptionIntro: string;

        campaignTitle: string;
        campaignIntro: string;
        /** Reopening the campaign form on the setup page, and why every field of it matters. */
        campaignEdit: string;
        campaignAllRequired: string;
        campaignAlready: (name: string) => string;
        readyNickname: string;
        readyNicknameHint: string;
    };

    /**
     * The table's own transcription machine.
     *
     * Being switched off is its normal state, not a fault: it is somebody's home
     * computer. Everything here says so — the status is a fact with a timestamp,
     * waking it is its own button, and shutting it down asks first.
     */
    remoteServer: {
        machineTitle: string;
        shutdownTitle: string;
        machineHelp: string;
        nav: string;
        title: string;
        intro: string;
        companionLink: string;
        saved: string;
        save: string;
    };
    remotePc: {
        title: string;
        intro: string;
        statusOnline: string;
        statusOffline: string;
        capabilityApp: string;
        capabilityAsr: string;
        capabilityOllama: string;
        statusIncompatible: string;
        statusBooting: string;
        statusUnauthorized: string;
        statusNotConfigured: string;
        lastChecked: (time: string) => string;
        neverChecked: string;
        recheck: string;
        wake: string;
        shutdown: string;
        hardware: (gpu: string, model: string) => string;
        uptime: (duration: string) => string;
        booting: (elapsed: string, total: string) => string;
        bootTimedOut: string;
        shutdownQuestion: string;
        shutdownConsequence: string;
        shutdownScheduled: (seconds: string) => string;
        /** Refusals that are not errors: they say what to configure. */
        shutdownNoToken: string;
        shutdownDisabled: string;
        shutdownBusy: string;
        shutdownToken: string;
        shutdownTokenHint: string;
    };
    /**
     * The server's own explanations, keyed by `detail_key`.
     *
     * The API sends a key plus an English `detail`; the wording is the viewer's,
     * because the web app's language is the browser's and not the guild's. A
     * `detail` with no key is a provider's or a machine's own words and is shown
     * as it came.
     */
    /** The editorial notes on a model, keyed by `label_key` of an AiModelOption. */
    modelLabel: {
        mostCapable: string;
        mostCapableMostExpensive: string;
        balanced: string;
        lightAndFast: string;
        cheap: string;
        cheapest: string;
        fastWideContext: string;
        fastAndCheap: string;
        goodOn12GbGpu: string;
        lighter: string;
        alternative: string;
        newest: string;
        previousStillGood: string;
        mostFaithfulMostExpensive: string;
        legacy: string;
    };
    serverDetail: {
        remoteNotConfigured: string;
        remoteIncompatible: string;
        remoteBadToken: string;
        wakeNoMac: string;
        shutdownRefused: string;
        providerNoKey: string;
        changeCandidateGone: string;
        changeActiveMoved: string;
        changeCandidateUndecryptable: string;
        changeMetadataIncomplete: string;
        changeVerificationTimedOut: string;
        archiveRoundTripFailed: string;
        archiveCandidateUndecryptable: string;
        archiveDestinationOccupied: string;
        archiveSourceUnreadable: string;
        archiveSourceRemoved: string;
        archiveProfilesMismatch: string;
    };
    summaryFlow: {
        title: string;
        intro: string;
        legacy: string;
        legacyHint: string;
        agentic: string;
        agenticHint: string;
        toolsTitle: string;
        toolsJson: string;
        toolsJsonHint: string;
        toolsCode: string;
        toolsCodeHint: string;
        toolsOnlyAgentic: string;
        cacheTitle: string;
        cacheLabel: string;
        cacheHint: string;
        cacheNote: string;
        sweepTitle: string;
        sweepLabel: string;
        sweepHint: string;
        sweepNote: string;
        cacheUnsupported: string;
        cacheNotOnInteractions: string;
        /** Which of Gemini's two APIs this table speaks, and what it buys. */
        transportTitle: string;
        transportChats: string;
        transportChatsHint: string;
        transportInteractions: string;
        transportInteractionsHint: string;
        transportUnsupported: string;
        /** What the table pays for capacity. The multiplier belongs in the option label. */
        tierTitle: string;
        tierFlex: string;
        tierStandard: string;
        tierPriority: string;
        tierNote: string;
        costWarning: string;
        save: string;
        saved: string;
    };
    embedding: {
        title: string;
        intro: string;
        /** Why the choice is a provider choice, and why it is not the one made elsewhere. */
        help: string;
        currentModel: (model: string, fragments: string) => string;
        notIndexed: string;
        noOptions: string;
        /** Picking a model for the first time: free, nothing to recalculate. */
        chooseFirst: string;
        chooseFirstHint: string;
        confirmExistingHint: string;
        chooseFirstCta: string;
        choosing: string;
        chosen: (model: string) => string;
        /** Replacing the pinned model, which costs a full reindex. */
        change: string;
        estimate: (fragments: string, usd: string) => string;
        estimateFree: (fragments: string) => string;
        estimateUnknown: (fragments: string) => string;
        warning: string;
        reindex: string;
        reindexing: string;
        done: (reindexed: string) => string;
        partial: (failed: string) => string;
        free: string;
        /** The pass is a job now: accepted, moving, stopped, or waiting out a provider. */
        jobQueued: string;
        jobRunning: (done: string, total: string) => string;
        jobFailed: (reason: string) => string;
        jobWaiting: (attempts: string) => string;
        retry: string;
    };
    costs: {
        title: string;
        intro: string;
        sessionLength: string;
        total: (usd: string) => string;
        totalFree: string;
        incomplete: string;
        calibrated: string;
        notCalibrated: string;
        phase: string;
        tokens: string;
        tokensIn: string;
        tokensOut: string;
        cost: string;
        sourceBuiltin: string;
        sourceOverride: string;
        sourceFree: string;
        sourceSubscription: string;
        sourceUnknown: string;
        resourceIntensive: string;
        pricingTitle: string;
        pricingIntro: string;
        pricingModel: string;
        pricingInput: string;
        pricingOutput: string;
        /** Image models are billed per picture; the two per-token fields cannot express that. */
        pricingPerImage: string;
        pricingAdd: string;
        pricingRemove: string;
        save: string;
        saved: string;
    };
    legal: {
        title: string;
        intro: string;
        declareAdult: string;
        acceptTerms: string;
        acknowledgePrivacy: string;
        recordingWarning: string;
        continueLabel: string;
        updated: string;
        readTerms: string;
        readPrivacy: string;
    };
    /**
     * The «my data» page: a copy of it, or its erasure.
     *
     * Distinct from `legal`, which is about accepting documents. This is about
     * acting on what those documents describe — the rights Discord's Developer
     * Terms §5(b) require to be «easily accessible», and which existed only as
     * Discord commands before this page.
     */
    privacy: {
        nav: string;
        title: string;
        intro: string;
        exportTitle: string;
        exportBody: string;
        exportButton: string;
        eraseTitle: string;
        eraseBody: string;
        eraseButton: string;
        erasing: string;
        eraseConfirmQuestion: string;
        eraseConfirmConsequences: string;
        eraseDone: (rows: number, files: number) => string;
        erasePartial: string;
        readPolicy: string;
        readTerms: string;
    };
}
