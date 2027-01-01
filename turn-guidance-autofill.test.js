const test = require('node:test');
const assert = require('node:assert/strict');

const {
    SYMBOLS,
    CLASSIFIED_ROAD_REGEX,
    HIGHLIGHT_FROM_ROAD_TYPES,
    isClassifiedRoadText,
    extractClassifiedRoadNumber,
    getShieldCategory,
    findAvailableRoadShields,
    findDefaultExitSignId,
    getMissingShieldSuggestions,
    applyStreetShield,
    isClassifiedFromSegment,
    shouldHighlightFromSegment,
    isExcludedPathTurn,
    isUnnamedSegment,
    findActualDownstreamTurnForPath,
    extractRampHintInfo,
    collectRoundaboutExitShields,
    getFarTurnKind,
    resolveShieldTargetsForTurn,
    getPrimaryRoadShield,
    hasExistingVisualOrTts,
    expandSymbolsForTts,
    insertSymbolAtSelection,
    formatDefaultTts,
    buildTurnGuidance,
    cloneAndSanitizeTurnGuidance,
    extractEditableFieldsFromGuidance,
    formatGuidanceEntriesText,
    findSuggestedTurnGuidance,
    computeTurnAngleDegrees,
    computeTurnDotPoint,
    collectMissingTioDotFeatures,
    describeTurnDirection,
    hasHardInstruction,
    isRoundaboutExit,
    isSameRoadAndType,
    isStraightWithoutHardInstruction,
    getOutgoingTurnCandidates,
    collectMapTioPreviewEntries,
    applyTurnAutofill,
    computeSegmentStreetViewTarget,
    openStreetViewForSegment,
    getShieldImageUrl,
} = require('./turn-guidance-autofill.js');

function createMockSdk({
    segments = {},
    streets = {},
    turns = {},
    signs = [],
    countryId = 235,
    permissions = {},
    editingAllowed = true,
    saveMode = null,
    snapshotMode = false,
    regionCode = 'row',
} = {}) {
    const updateCalls = [];
    const streetUpdateCalls = [];
    const streetViewOpenCalls = [];

    const sdk = {
        Editing: {
            isEditingAllowed: () => editingAllowed,
            isSnapshotModeOn: () => snapshotMode,
            ...(saveMode ? { getCurrentSaveMode: () => saveMode } : {}),
        },
        StreetView: {
            open: async (args) => {
                streetViewOpenCalls.push(args);
            },
        },
        Settings: {
            getRegionCode: () => regionCode,
        },
        DataModel: {
            Countries: {
                getTopCountry: () => ({ id: countryId, isLeftHandTraffic: true }),
            },
            Signs: {
                getAll: ({ type } = {}) => (
                    type ? signs.filter((s) => s.type === type) : signs
                ),
            },
            Segments: {
                getAll: () => Object.values(segments),
                getById: ({ segmentId }) => segments[segmentId] ?? null,
                getAddress: ({ segmentId }) => ({
                    country: { id: countryId },
                    street: segments[segmentId]?.primaryStreetId != null
                        ? (streets[segments[segmentId].primaryStreetId] ?? null)
                        : null,
                }),
                hasPermissions: ({ segmentId, permission }) => {
                    const segPerms = permissions[segmentId];
                    if (segPerms === undefined) {
                        return true;
                    }
                    return typeof segPerms === 'boolean' ? segPerms : Boolean(segPerms[permission]);
                },
            },
            Streets: {
                getById: ({ streetId }) => streets[streetId] ?? null,
                updateStreet: (args) => {
                    streetUpdateCalls.push(args);
                    if (streets[args.streetId]) {
                        streets[args.streetId] = {
                            ...streets[args.streetId],
                            signType: args.signType ?? streets[args.streetId].signType,
                            signText: args.signText ?? streets[args.streetId].signText,
                            direction: args.direction !== undefined ? args.direction : streets[args.streetId].direction,
                        };
                    }
                },
            },
            Turns: {
                getById: ({ turnId }) => turns[turnId] ?? null,
                getTurnsFromSegment: ({ segmentId }) => (
                    Object.values(turns).filter((turn) => turn.fromSegmentId === segmentId)
                ),
                getTurnsToSegment: ({ segmentId }) => (
                    Object.values(turns).filter((turn) => turn.toSegmentId === segmentId)
                ),
                updateTurn: (args) => {
                    updateCalls.push(args);
                    if (turns[args.turnId]) {
                        turns[args.turnId] = {
                            ...turns[args.turnId],
                            turnGuidance: args.turnGuidance,
                            hasTurnGuidance: Boolean(args.turnGuidance),
                            hasVisualInstruction: Boolean(args.turnGuidance?.visualInstruction?.length),
                            hasCustomTTS: Boolean(args.turnGuidance?.tts),
                        };
                    }
                },
            },
        },
    };

    return { sdk, updateCalls, streetUpdateCalls, streetViewOpenCalls };
}

test('getPrimaryRoadShield returns shield only when primary street has signType and non-empty signText', () => {
    const { sdk } = createMockSdk({
        segments: {
            1: { id: 1, primaryStreetId: 10, alternateStreetIds: [11] },
            2: { id: 2, primaryStreetId: 12, alternateStreetIds: [11] },
            3: { id: 3, primaryStreetId: 13 },
            4: { id: 4, primaryStreetId: null },
        },
        streets: {
            10: { id: 10, name: 'A1234', signType: 1085, signText: ' A1234 ', direction: 'N' },
            11: { id: 11, name: 'M1', signType: 1086, signText: 'M1', direction: null },
            12: { id: 12, name: 'High Street', signType: null, signText: null, direction: null },
            13: { id: 13, name: 'Blank Shield', signType: 1085, signText: '   ', direction: null },
        },
    });

    assert.deepEqual(getPrimaryRoadShield(sdk, 1), {
        id: 1085,
        signText: 'A1234',
        direction: 'N',
        streetName: 'A1234',
    });
    // Does not fall back to alternate streets when primary street has no shield
    assert.equal(getPrimaryRoadShield(sdk, 2), null);
    assert.equal(getPrimaryRoadShield(sdk, 3), null);
    assert.equal(getPrimaryRoadShield(sdk, 4), null);
});

test('hasExistingVisualOrTts detects visual instructions or TTS but ignores towards-only guidance', () => {
    assert.equal(hasExistingVisualOrTts({ hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null }), false);
    assert.equal(hasExistingVisualOrTts({
        hasVisualInstruction: false,
        hasCustomTTS: false,
        turnGuidance: {
            exitSigns: [{ id: 1, description: 'J10' }],
            towards: ['Manchester'],
            visualInstruction: [],
            tts: null,
        },
    }), false);
    assert.equal(hasExistingVisualOrTts({
        hasVisualInstruction: true,
        hasCustomTTS: false,
        turnGuidance: null,
    }), true);
    assert.equal(hasExistingVisualOrTts({
        hasVisualInstruction: false,
        hasCustomTTS: false,
        turnGuidance: { exitSigns: [], towards: [], visualInstruction: ['A1'], tts: null },
    }), true);
    assert.equal(hasExistingVisualOrTts({
        hasVisualInstruction: false,
        hasCustomTTS: false,
        turnGuidance: { exitSigns: [], towards: [], visualInstruction: [], tts: 'A1234 > ' },
    }), true);
});

test('buildTurnGuidance sets visual shield and TTS with trailing space while normalizing null direction to empty string and preserving towards/exitSigns', () => {
    const turn = {
        turnGuidance: {
            exitSigns: [{ id: 2, description: 'Exit 4' }, { id: null, description: 'Exit 5' }],
            towards: ['Leeds', { id: 1086, signText: 'M1', direction: null }],
            visualInstruction: [],
            tts: null,
        },
    };
    const shield = { id: 1085, signText: 'A1234', direction: null, streetName: 'Great North Road' };

    const result = buildTurnGuidance(turn, shield);

    assert.deepEqual(result, {
        exitSigns: [{ id: 2, description: 'Exit 4' }, { description: 'Exit 5' }],
        towards: ['Leeds', { id: 1086, signText: 'M1', direction: '' }],
        visualInstruction: [{ id: 1085, signText: 'A1234', direction: '' }],
        tts: 'A1234 > ',
    });

    const directedResult = buildTurnGuidance({ turnGuidance: null }, {
        id: 1085,
        signText: 'A1234',
        direction: 'N',
    });
    assert.deepEqual(directedResult.visualInstruction, [{ id: 1085, signText: 'A1234', direction: 'N' }]);
});

test('computeTurnAngleDegrees and describeTurnDirection classify left, straight, and right turns', () => {
    const northBoundFrom = {
        geometry: { type: 'LineString', coordinates: [[0, 51.5], [0, 51.501]] },
    };
    const westBoundTo = {
        geometry: { type: 'LineString', coordinates: [[0, 51.501], [-0.001, 51.501]] },
    };
    const eastBoundTo = {
        geometry: { type: 'LineString', coordinates: [[0, 51.501], [0.001, 51.501]] },
    };
    const northBoundTo = {
        geometry: { type: 'LineString', coordinates: [[0, 51.501], [0, 51.502]] },
    };

    const leftAngle = computeTurnAngleDegrees(northBoundFrom, westBoundTo, { fromSegmentFwd: true, toSegmentFwd: true });
    const rightAngle = computeTurnAngleDegrees(northBoundFrom, eastBoundTo, { fromSegmentFwd: true, toSegmentFwd: true });
    const straightAngle = computeTurnAngleDegrees(northBoundFrom, northBoundTo, { fromSegmentFwd: true, toSegmentFwd: true });

    assert.ok(leftAngle > 80 && leftAngle < 100, `expected ~90deg left, got ${leftAngle}`);
    assert.ok(rightAngle < -80 && rightAngle > -100, `expected ~-90deg right, got ${rightAngle}`);
    assert.ok(Math.abs(straightAngle) < 1, `expected ~0deg straight, got ${straightAngle}`);

    assert.equal(describeTurnDirection(northBoundFrom, westBoundTo, { fromSegmentFwd: true, toSegmentFwd: true }).label, 'Left');
    assert.equal(describeTurnDirection(northBoundFrom, eastBoundTo, { fromSegmentFwd: true, toSegmentFwd: true }).label, 'Right');
    assert.equal(describeTurnDirection(northBoundFrom, northBoundTo, { fromSegmentFwd: true, toSegmentFwd: true }).label, 'Straight');
});

test('getOutgoingTurnCandidates filters disallowed, U-turns, and unshielded targets, and applyTurnAutofill skips already-filled turns', () => {
    const { sdk, updateCalls } = createMockSdk({
        segments: {
            100: {
                id: 100,
                primaryStreetId: 1,
                geometry: { type: 'LineString', coordinates: [[0, 51.5], [0, 51.501]] },
            },
            201: {
                id: 201,
                primaryStreetId: 2,
                geometry: { type: 'LineString', coordinates: [[0, 51.501], [-0.001, 51.501]] },
            },
            202: {
                id: 202,
                primaryStreetId: 3,
                geometry: { type: 'LineString', coordinates: [[0, 51.501], [0.001, 51.501]] },
            },
            203: {
                id: 203,
                primaryStreetId: 4,
                geometry: { type: 'LineString', coordinates: [[0, 51.501], [0, 51.502]] },
            },
        },
        streets: {
            1: { id: 1, name: 'Side Road', signType: null, signText: null, direction: null },
            2: { id: 2, name: 'A1234', signType: 1085, signText: 'A1234', direction: null },
            3: { id: 3, name: 'B567', signType: 1087, signText: 'B567', direction: null },
            4: { id: 4, name: 'Unshielded St', signType: null, signText: null, direction: null },
        },
        turns: {
            't-left': {
                id: 't-left',
                fromSegmentId: 100,
                toSegmentId: 201,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-right-filled': {
                id: 't-right-filled',
                fromSegmentId: 100,
                toSegmentId: 202,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                hasVisualInstruction: true,
                hasCustomTTS: false,
                turnGuidance: {
                    exitSigns: [],
                    towards: [],
                    visualInstruction: [{ id: 1087, signText: 'B567', direction: null }],
                    tts: null,
                },
            },
            't-disallowed': {
                id: 't-disallowed',
                fromSegmentId: 100,
                toSegmentId: 201,
                fromSegmentFwd: false,
                toSegmentFwd: true,
                isAllowed: false,
                isUTurn: false,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-uturn': {
                id: 't-uturn',
                fromSegmentId: 100,
                toSegmentId: 100,
                fromSegmentFwd: true,
                toSegmentFwd: false,
                isAllowed: true,
                isUTurn: true,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-unshielded': {
                id: 't-unshielded',
                fromSegmentId: 100,
                toSegmentId: 203,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    const candidates = getOutgoingTurnCandidates(sdk, [100]);
    assert.deepEqual(candidates.map((c) => c.turn.id), ['t-left', 't-right-filled']);
    assert.equal(candidates[0].alreadyFilled, false);
    assert.equal(candidates[1].alreadyFilled, true);

    const firstRun = applyTurnAutofill(sdk, 't-left');
    assert.equal(firstRun.updated, true);
    assert.deepEqual(applyTurnAutofill(sdk, 't-right-filled'), { updated: false, reason: 'already-filled' });
    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0], {
        turnId: 't-left',
        turnGuidance: {
            exitSigns: [],
            towards: [],
            visualInstruction: [{ id: 1085, signText: 'A1234', direction: '' }],
            tts: 'A1234 > ',
        },
    });

    // Running again skips the newly filled turn
    const secondRun = applyTurnAutofill(sdk, 't-left');
    assert.deepEqual(secondRun, { updated: false, reason: 'already-filled' });
});

test('applyTurnAutofill allows edits below segment lock level (for edit suggestions) while respecting snapshot/disabled editing, and getShieldImageUrl uses region code', () => {
    const { sdk, updateCalls } = createMockSdk({
        segments: {
            100: { id: 100, primaryStreetId: 1 },
            201: { id: 201, primaryStreetId: 2 },
        },
        streets: {
            1: { id: 1, name: 'Side Road', signType: null, signText: null, direction: null },
            2: { id: 2, name: 'A1234', signType: 1085, signText: 'A1234', direction: null },
        },
        turns: {
            't-1': {
                id: 't-1',
                fromSegmentId: 100,
                toSegmentId: 201,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
        permissions: {
            100: { EDIT_TURN_GUIDANCE: false },
        },
        saveMode: 'SUGGESTING',
        regionCode: 'row',
    });

    const candidates = getOutgoingTurnCandidates(sdk, [100]);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].canEdit, true);

    const result = applyTurnAutofill(sdk, 't-1');
    assert.equal(result.updated, true);
    assert.equal(updateCalls.length, 1);

    // Snapshot / read-only mode still blocks editing
    const { sdk: snapshotSdk, updateCalls: snapshotCalls } = createMockSdk({
        segments: {
            100: { id: 100, primaryStreetId: 1 },
            201: { id: 201, primaryStreetId: 2 },
        },
        streets: {
            1: { id: 1, name: 'Side Road', signType: null, signText: null, direction: null },
            2: { id: 2, name: 'A1234', signType: 1085, signText: 'A1234', direction: null },
        },
        turns: {
            't-1': {
                id: 't-1',
                fromSegmentId: 100,
                toSegmentId: 201,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
        snapshotMode: true,
    });
    assert.deepEqual(applyTurnAutofill(snapshotSdk, 't-1'), { updated: false, reason: 'editing-disabled' });
    assert.equal(snapshotCalls.length, 0);

    assert.equal(
        getShieldImageUrl(sdk, { id: 1085, signText: 'A1234' }),
        'https://renderer-row.waze.com/renderer/v1/signs/1085?text=A1234'
    );
});

test('straight turns (including road name changes) are excluded unless hard instruction or roundabout exit', () => {
    const { sdk, updateCalls } = createMockSdk({
        segments: {
            100: {
                id: 100,
                primaryStreetId: 1,
                roadType: 6,
                junctionId: null,
                geometry: { type: 'LineString', coordinates: [[0, 51.5], [0, 51.501]] },
            },
            110: {
                id: 110,
                primaryStreetId: 1,
                roadType: 6,
                junctionId: 900,
                geometry: { type: 'LineString', coordinates: [[0, 51.5], [0, 51.501]] },
            },
            120: {
                id: 120,
                primaryStreetId: 3,
                roadType: 6,
                junctionId: null,
                geometry: { type: 'LineString', coordinates: [[0, 51.5], [0, 51.501]] },
            },
            201: {
                id: 201,
                primaryStreetId: 2,
                roadType: 6,
                junctionId: null,
                geometry: { type: 'LineString', coordinates: [[0, 51.501], [0, 51.502]] },
            },
            202: {
                id: 202,
                primaryStreetId: 2,
                roadType: 6,
                junctionId: null,
                geometry: { type: 'LineString', coordinates: [[0, 51.501], [0, 51.502]] },
            },
            203: {
                id: 203,
                primaryStreetId: 2,
                roadType: 6,
                junctionId: null,
                geometry: { type: 'LineString', coordinates: [[0, 51.501], [0, 51.502]] },
            },
            204: {
                id: 204,
                primaryStreetId: 2,
                roadType: 6,
                junctionId: 900,
                geometry: { type: 'LineString', coordinates: [[0, 51.501], [0, 51.502]] },
            },
        },
        streets: {
            1: { id: 1, name: 'A1234', signType: 1085, signText: 'A1234', direction: null },
            2: { id: 2, name: 'A1234 - New Name', signType: 1085, signText: 'A1234', direction: null },
            3: { id: 3, name: 'Old Road Name', signType: null, signText: null, direction: null },
        },
        turns: {
            't-straight-default': {
                id: 't-straight-default',
                fromSegmentId: 100,
                toSegmentId: 201,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-straight-none': {
                id: 't-straight-none',
                fromSegmentId: 100,
                toSegmentId: 202,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: 'NONE',
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-straight-continue': {
                id: 't-straight-continue',
                fromSegmentId: 100,
                toSegmentId: 203,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: 'CONTINUE',
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-roundabout-exit-straight': {
                id: 't-roundabout-exit-straight',
                fromSegmentId: 110,
                toSegmentId: 201,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-roundabout-continue-ring': {
                id: 't-roundabout-continue-ring',
                fromSegmentId: 110,
                toSegmentId: 204,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-straight-name-change': {
                id: 't-straight-name-change',
                fromSegmentId: 120,
                toSegmentId: 201,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    assert.equal(hasHardInstruction({ instructionOpCode: null }), false);
    assert.equal(hasHardInstruction({ instructionOpCode: 'NONE' }), false);
    assert.equal(hasHardInstruction({ instructionOpCode: 'CONTINUE' }), true);
    assert.equal(
        isRoundaboutExit(
            sdk.DataModel.Segments.getById({ segmentId: 110 }),
            sdk.DataModel.Segments.getById({ segmentId: 201 })
        ),
        true
    );
    assert.equal(
        isRoundaboutExit(
            sdk.DataModel.Segments.getById({ segmentId: 110 }),
            sdk.DataModel.Segments.getById({ segmentId: 204 })
        ),
        false
    );
    assert.equal(
        isSameRoadAndType(
            sdk,
            sdk.DataModel.Segments.getById({ segmentId: 100 }),
            sdk.DataModel.Segments.getById({ segmentId: 201 })
        ),
        true
    );
    assert.equal(
        isSameRoadAndType(
            sdk,
            sdk.DataModel.Segments.getById({ segmentId: 120 }),
            sdk.DataModel.Segments.getById({ segmentId: 201 })
        ),
        false
    );
    assert.equal(
        isStraightWithoutHardInstruction(
            sdk,
            sdk.DataModel.Segments.getById({ segmentId: 100 }),
            sdk.DataModel.Segments.getById({ segmentId: 201 }),
            sdk.DataModel.Turns.getById({ turnId: 't-straight-default' })
        ),
        true
    );
    assert.equal(
        isStraightWithoutHardInstruction(
            sdk,
            sdk.DataModel.Segments.getById({ segmentId: 120 }),
            sdk.DataModel.Segments.getById({ segmentId: 201 }),
            sdk.DataModel.Turns.getById({ turnId: 't-straight-name-change' })
        ),
        true
    );

    const candidates = getOutgoingTurnCandidates(sdk, [100]);
    assert.deepEqual(candidates.map((c) => c.turn.id), ['t-straight-continue']);
    assert.equal(candidates[0].direction.label, 'Continue');

    const roundaboutCandidates = getOutgoingTurnCandidates(sdk, [110]);
    assert.deepEqual(roundaboutCandidates.map((c) => c.turn.id), ['t-roundabout-exit-straight']);
    assert.equal(roundaboutCandidates[0].direction.label, 'Roundabout exit');

    // Straight continuation where street name changes is excluded
    assert.deepEqual(getOutgoingTurnCandidates(sdk, [120]), []);

    assert.deepEqual(applyTurnAutofill(sdk, 't-straight-default'), {
        updated: false,
        reason: 'straight-no-instruction',
    });
    assert.deepEqual(applyTurnAutofill(sdk, 't-straight-none'), {
        updated: false,
        reason: 'straight-no-instruction',
    });
    assert.deepEqual(applyTurnAutofill(sdk, 't-straight-name-change'), {
        updated: false,
        reason: 'straight-no-instruction',
    });

    assert.equal(applyTurnAutofill(sdk, 't-straight-continue').updated, true);
    assert.equal(applyTurnAutofill(sdk, 't-roundabout-exit-straight').updated, true);
    assert.equal(updateCalls.length, 2);
    assert.deepEqual(
        updateCalls.map((c) => c.turnId),
        ['t-straight-continue', 't-roundabout-exit-straight']
    );
});

test('buildTurnGuidance populates shield direction, TTS, and optional towards from user prompt options', () => {
    const shield = { id: 1085, signText: 'A6', direction: null, streetName: 'A6 - Garden St' };

    const withDestAndTowards = buildTurnGuidance(
        { turnGuidance: null },
        shield,
        { destination: 'Stockport', towards: 'Cheadle, Didsbury' }
    );
    assert.deepEqual(withDestAndTowards, {
        exitSigns: [],
        towards: ['Cheadle, Didsbury'],
        visualInstruction: [{ id: 1085, signText: 'A6', direction: 'Stockport' }],
        tts: 'A6 > Stockport',
    });

    const withCustomTts = buildTurnGuidance(
        { turnGuidance: null },
        { id: 1085, signText: 'A5145', direction: null },
        { destination: "M'cr ✈", towards: 'Cheadle', tts: 'A5145 > Manchester Airport' }
    );
    assert.deepEqual(withCustomTts, {
        exitSigns: [],
        towards: ['Cheadle'],
        visualInstruction: [{ id: 1085, signText: 'A5145', direction: "M'cr ✈" }],
        tts: 'A5145 > Manchester Airport',
    });
});

test('findSuggestedTurnGuidance matches same-direction turns into the target segment and ignores opposite-direction turns', () => {
    const { sdk, updateCalls } = createMockSdk({
        segments: {
            100: {
                id: 100,
                primaryStreetId: 1,
                geometry: { type: 'LineString', coordinates: [[0, 51.5], [0, 51.501]] },
            },
            101: {
                id: 101,
                primaryStreetId: 3,
                geometry: { type: 'LineString', coordinates: [[0.001, 51.501], [0, 51.501]] },
            },
            102: {
                id: 102,
                primaryStreetId: 4,
                geometry: { type: 'LineString', coordinates: [[-0.001, 51.502], [0, 51.502]] },
            },
            200: {
                id: 200,
                primaryStreetId: 2,
                geometry: { type: 'LineString', coordinates: [[0, 51.501], [-0.001, 51.501]] },
            },
        },
        streets: {
            1: { id: 1, name: 'Garden St', signType: null, signText: null, direction: null },
            2: { id: 2, name: 'A6', signType: 1085, signText: 'A6', direction: null },
            3: { id: 3, name: 'High St', signType: null, signText: null, direction: null },
            4: { id: 4, name: 'South St', signType: null, signText: null, direction: null },
        },
        turns: {
            't-target': {
                id: 't-target',
                fromSegmentId: 100,
                toSegmentId: 200,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-same-dir': {
                id: 't-same-dir',
                fromSegmentId: 101,
                toSegmentId: 200,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: true,
                hasCustomTTS: true,
                turnGuidance: {
                    exitSigns: [{ id: 5, description: 'Exit 2' }],
                    towards: ['Cheadle', { id: 1086, signText: 'M60', direction: null }],
                    visualInstruction: [{ id: 1085, signText: 'A6', direction: 'Stockport' }],
                    tts: 'A6 > Stockport',
                },
            },
            't-opposite-dir': {
                id: 't-opposite-dir',
                fromSegmentId: 102,
                toSegmentId: 200,
                fromSegmentFwd: true,
                toSegmentFwd: false,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: true,
                hasCustomTTS: true,
                turnGuidance: {
                    exitSigns: [],
                    towards: ['Wrong Direction'],
                    visualInstruction: [{ id: 1085, signText: 'A6', direction: 'Manchester' }],
                    tts: 'A6 > Manchester',
                },
            },
        },
    });

    const candidates = getOutgoingTurnCandidates(sdk, [100]);
    assert.equal(candidates.length, 1);
    assert.ok(candidates[0].suggestion);
    assert.equal(candidates[0].suggestion.sourceTurnId, 't-same-dir');
    assert.equal(candidates[0].suggestion.sourceStreetName, 'High St');
    assert.deepEqual(candidates[0].suggestion.fields, {
        destination: 'Stockport',
        towards: 'Cheadle M60',
        tts: 'A6 > Stockport',
        exitSign: 'Exit 2',
        exitSignId: 5,
    });
    assert.equal(
        formatGuidanceEntriesText(candidates[0].suggestion.turnGuidance.visualInstruction),
        'A6 (Stockport)'
    );

    const applied = applyTurnAutofill(sdk, 't-target', {
        suggestedGuidance: candidates[0].suggestion.turnGuidance,
    });
    assert.equal(applied.updated, true);
    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0], {
        turnId: 't-target',
        turnGuidance: {
            exitSigns: [{ id: 5, description: 'Exit 2' }],
            towards: ['Cheadle', { id: 1086, signText: 'M60', direction: '' }],
            visualInstruction: [{ id: 1085, signText: 'A6', direction: 'Stockport' }],
            tts: 'A6 > Stockport',
        },
    });

    // Verify helper exports work standalone
    assert.deepEqual(
        extractEditableFieldsFromGuidance(cloneAndSanitizeTurnGuidance(updateCalls[0].turnGuidance)),
        { destination: 'Stockport', towards: 'Cheadle M60', tts: 'A6 > Stockport', exitSign: 'Exit 2', exitSignId: 5 }
    );
    assert.equal(
        findSuggestedTurnGuidance(sdk, { id: 't-none', toSegmentId: 999, toSegmentFwd: true }),
        null
    );
});

test('insertSymbolAtSelection and expandSymbolsForTts handle quick-insert symbols cleanly', () => {
    assert.ok(Array.isArray(SYMBOLS) && SYMBOLS.some((s) => s.symbol === '✈'));

    assert.deepEqual(insertSymbolAtSelection('Manchester', 10, 10, '✈'), {
        value: 'Manchester ✈',
        cursorPos: 12,
    });
    assert.deepEqual(insertSymbolAtSelection('Manchester ', 11, 11, '✈'), {
        value: 'Manchester ✈',
        cursorPos: 12,
    });
    assert.deepEqual(insertSymbolAtSelection('', 0, 0, '✈'), {
        value: '✈',
        cursorPos: 1,
    });
    assert.deepEqual(insertSymbolAtSelection('ManchesterNorth', 10, 10, '✈'), {
        value: 'Manchester ✈ North',
        cursorPos: 13,
    });

    assert.equal(expandSymbolsForTts('Manchester ✈'), 'Manchester Airport');
    assert.equal(formatDefaultTts('A5145', 'Manchester ✈'), 'A5145 > Manchester Airport');

    const customSymbols = [
        { symbol: '✈', label: 'Airport', ttsText: 'Airport' },
        { symbol: '⛴', label: 'Ferry', ttsText: 'Ferry' },
    ];
    assert.equal(expandSymbolsForTts('Dover ⛴', customSymbols), 'Dover Ferry');
});

test('H-junction right turn through an unnamed crossover resolves downstream road shield and suggestion', () => {
    const { sdk, updateCalls } = createMockSdk({
        segments: {
            // Side road heading East into an H-junction
            10: {
                id: 10,
                primaryStreetId: 1,
                roadType: 1,
                length: 80,
                geometry: { type: 'LineString', coordinates: [[-0.001, 51.5], [0, 51.5]] },
            },
            // Short unnamed central crossover segment heading East across dual carriageway
            20: {
                id: 20,
                primaryStreetId: 99,
                roadType: 6,
                length: 20,
                geometry: { type: 'LineString', coordinates: [[0, 51.5], [0.0002, 51.5]] },
            },
            // Far carriageway: A6 Southbound
            30: {
                id: 30,
                primaryStreetId: 2,
                roadType: 6,
                length: 120,
                geometry: { type: 'LineString', coordinates: [[0.0002, 51.5], [0.0002, 51.499]] },
            },
            // Another approach already turning onto A6 Southbound with existing guidance
            40: {
                id: 40,
                primaryStreetId: 3,
                roadType: 1,
                length: 70,
                geometry: { type: 'LineString', coordinates: [[0.001, 51.5], [0.0002, 51.5]] },
            },
        },
        streets: {
            1: { id: 1, name: 'Side Rd', isEmpty: false, signType: null, signText: null, direction: null },
            2: { id: 2, name: 'A6', isEmpty: false, signType: 1085, signText: 'A6', direction: null },
            3: { id: 3, name: 'East Rd', isEmpty: false, signType: null, signText: null, direction: null },
            99: { id: 99, name: '', isEmpty: true, signType: null, signText: null, direction: null },
        },
        turns: {
            't-enter-crossover': {
                id: 't-enter-crossover',
                fromSegmentId: 10,
                toSegmentId: 20,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-crossover-to-a6': {
                id: 't-crossover-to-a6',
                fromSegmentId: 20,
                toSegmentId: 30,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-east-to-a6': {
                id: 't-east-to-a6',
                fromSegmentId: 40,
                toSegmentId: 30,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: true,
                hasCustomTTS: true,
                turnGuidance: {
                    exitSigns: [],
                    towards: ['Buxton'],
                    visualInstruction: [{ id: 1085, signText: 'A6', direction: 'Hazel Grove' }],
                    tts: 'A6 > Hazel Grove',
                },
            },
        },
    });

    assert.equal(isUnnamedSegment(sdk, sdk.DataModel.Segments.getById({ segmentId: 20 })), true);
    assert.equal(isUnnamedSegment(sdk, sdk.DataModel.Segments.getById({ segmentId: 10 })), false);

    const candidates = getOutgoingTurnCandidates(sdk, [10]);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].turn.id, 't-enter-crossover');
    assert.equal(candidates[0].shield.signText, 'A6');
    assert.deepEqual(candidates[0].viaSegmentIds, [20]);
    assert.ok(candidates[0].suggestion);
    assert.equal(candidates[0].suggestion.sourceTurnId, 't-east-to-a6');
    assert.equal(candidates[0].suggestion.fields.destination, 'Hazel Grove');

    const result = applyTurnAutofill(sdk, 't-enter-crossover');
    assert.equal(result.updated, true);
    assert.equal(updateCalls.length, 1);
    assert.equal(updateCalls[0].turnId, 't-enter-crossover');
    assert.deepEqual(updateCalls[0].turnGuidance.visualInstruction, [
        { id: 1085, signText: 'A6', direction: '' },
    ]);
});

test('#-junction handles 2 unnamed hops, skips straight same-road continuation, and requires explicit shield when ambiguous', () => {
    const { sdk, updateCalls } = createMockSdk({
        segments: {
            // A6 NB approaching a #-junction
            100: {
                id: 100,
                primaryStreetId: 1,
                roadType: 6,
                length: 100,
                geometry: { type: 'LineString', coordinates: [[0, 51.5], [0, 51.501]] },
            },
            // Unnamed internal segment 1 (straight North)
            101: {
                id: 101,
                primaryStreetId: null,
                roadType: 6,
                length: 18,
                geometry: { type: 'LineString', coordinates: [[0, 51.501], [0, 51.5012]] },
            },
            // Unnamed internal segment 2 (right turn East inside #-junction)
            102: {
                id: 102,
                primaryStreetId: null,
                roadType: 6,
                length: 18,
                geometry: { type: 'LineString', coordinates: [[0, 51.5012], [0.0002, 51.5012]] },
            },
            // A6 NB continuing straight out the other side (same road & roadType -> should skip!)
            200: {
                id: 200,
                primaryStreetId: 1,
                roadType: 6,
                length: 100,
                geometry: { type: 'LineString', coordinates: [[0, 51.5012], [0, 51.502]] },
            },
            // A5145 EB reachable after 2 unnamed hops
            201: {
                id: 201,
                primaryStreetId: 2,
                roadType: 6,
                length: 100,
                geometry: { type: 'LineString', coordinates: [[0.0002, 51.5012], [0.001, 51.5012]] },
            },
            // B567 SB also reachable from unnamed segment 2 (creates multi-shield ambiguity)
            202: {
                id: 202,
                primaryStreetId: 3,
                roadType: 7,
                length: 100,
                geometry: { type: 'LineString', coordinates: [[0.0002, 51.5012], [0.0002, 51.5005]] },
            },
        },
        streets: {
            1: { id: 1, name: 'A6', isEmpty: false, signType: 1085, signText: 'A6', direction: null },
            2: { id: 2, name: 'A5145', isEmpty: false, signType: 1085, signText: 'A5145', direction: null },
            3: { id: 3, name: 'B567', isEmpty: false, signType: 1087, signText: 'B567', direction: null },
        },
        turns: {
            't-100-101': {
                id: 't-100-101',
                fromSegmentId: 100,
                toSegmentId: 101,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-101-200': {
                id: 't-101-200',
                fromSegmentId: 101,
                toSegmentId: 200,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-101-102': {
                id: 't-101-102',
                fromSegmentId: 101,
                toSegmentId: 102,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-102-201': {
                id: 't-102-201',
                fromSegmentId: 102,
                toSegmentId: 201,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-102-202': {
                id: 't-102-202',
                fromSegmentId: 102,
                toSegmentId: 202,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    const resolved = resolveShieldTargetsForTurn(
        sdk,
        sdk.DataModel.Segments.getById({ segmentId: 100 }),
        sdk.DataModel.Turns.getById({ turnId: 't-100-101' })
    );
    // Straight-through A6 (200) is skipped; A5145 (201) and B567 (202) are resolved via [101, 102]
    assert.deepEqual(
        resolved.map((r) => r.shield.signText).sort(),
        ['A5145', 'B567']
    );
    assert.deepEqual(resolved[0].viaSegmentIds, [101, 102]);

    // Calling without an explicit shield skips ambiguous multi-shield turn rather than guessing
    assert.deepEqual(applyTurnAutofill(sdk, 't-100-101'), {
        updated: false,
        reason: 'ambiguous-shield',
    });
    assert.equal(updateCalls.length, 0);

    // Individual selection with explicit shield fills cleanly
    const singleResult = applyTurnAutofill(sdk, 't-100-101', {
        shield: resolved.find((r) => r.shield.signText === 'A5145').shield,
        destination: 'Altrincham',
    });
    assert.equal(singleResult.updated, true);
    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0], {
        turnId: 't-100-101',
        turnGuidance: {
            exitSigns: [],
            towards: [],
            visualInstruction: [{ id: 1085, signText: 'A5145', direction: 'Altrincham' }],
            tts: 'A5145 > Altrincham',
        },
    });
});

test('unnamed traversal does not traverse through roundabouts', () => {
    const { sdk } = createMockSdk({
        segments: {
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 2,
                junctionId: null,
                length: 80,
                geometry: { type: 'LineString', coordinates: [[0, 51.5], [0, 51.501]] },
            },
            // Unnamed roundabout ring segment
            2: {
                id: 2,
                primaryStreetId: null,
                roadType: 2,
                junctionId: 500,
                length: 25,
                geometry: { type: 'LineString', coordinates: [[0, 51.501], [0.0002, 51.5012]] },
            },
            // Shielded exit from roundabout
            3: {
                id: 3,
                primaryStreetId: 11,
                roadType: 6,
                junctionId: null,
                length: 120,
                geometry: { type: 'LineString', coordinates: [[0.0002, 51.5012], [0.001, 51.5012]] },
            },
        },
        streets: {
            10: { id: 10, name: 'Approach Rd', isEmpty: false, signType: null, signText: null, direction: null },
            11: { id: 11, name: 'A6', isEmpty: false, signType: 1085, signText: 'A6', direction: null },
        },
        turns: {
            't-enter-rb': {
                id: 't-enter-rb',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-exit-rb': {
                id: 't-exit-rb',
                fromSegmentId: 2,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    // Approach road entering roundabout must NOT pull A6 from the roundabout exit
    assert.deepEqual(getOutgoingTurnCandidates(sdk, [1]), []);
    // Selecting the roundabout segment itself DOES offer the exit onto A6
    const rbCandidates = getOutgoingTurnCandidates(sdk, [2]);
    assert.equal(rbCandidates.length, 1);
    assert.equal(rbCandidates[0].shield.signText, 'A6');
    assert.equal(rbCandidates[0].direction.label, 'Roundabout exit');
});

test('turn onto a multi-segment ramp pulls shield from destination road, skips mid-ramp straight splits, and resolves roundabout exits at ramp end', () => {
    const { sdk, updateCalls } = createMockSdk({
        segments: {
            // Approach highway A6
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 6,
                junctionId: null,
                length: 150,
                geometry: { type: 'LineString', coordinates: [[0, 51.5], [0, 51.501]] },
            },
            // Roundabout segment exiting onto the same ramp
            5: {
                id: 5,
                primaryStreetId: null,
                roadType: 6,
                junctionId: 777,
                length: 30,
                geometry: { type: 'LineString', coordinates: [[-0.0002, 51.501], [0, 51.501]] },
            },
            // Named multi-segment ramp (> 150m each)
            2: {
                id: 2,
                primaryStreetId: 12,
                roadType: 4,
                junctionId: null,
                length: 220,
                geometry: { type: 'LineString', coordinates: [[0, 51.501], [0.001, 51.501]] },
            },
            3: {
                id: 3,
                primaryStreetId: 12,
                roadType: 4,
                junctionId: null,
                length: 250,
                geometry: { type: 'LineString', coordinates: [[0.001, 51.501], [0.002, 51.501]] },
            },
            // Motorway M60 at the end of the ramp
            4: {
                id: 4,
                primaryStreetId: 11,
                roadType: 3,
                junctionId: null,
                length: 500,
                geometry: { type: 'LineString', coordinates: [[0.002, 51.501], [0.004, 51.501]] },
            },
            // Off-ramp leading into a roundabout (should NOT traverse roundabout)
            6: {
                id: 6,
                primaryStreetId: 12,
                roadType: 4,
                junctionId: null,
                length: 200,
                geometry: { type: 'LineString', coordinates: [[0, 51.501], [-0.001, 51.501]] },
            },
            7: {
                id: 7,
                primaryStreetId: null,
                roadType: 6,
                junctionId: 888,
                length: 25,
                geometry: { type: 'LineString', coordinates: [[-0.001, 51.501], [-0.0012, 51.5012]] },
            },
            8: {
                id: 8,
                primaryStreetId: 11,
                roadType: 3,
                junctionId: null,
                length: 300,
                geometry: { type: 'LineString', coordinates: [[-0.0012, 51.5012], [-0.002, 51.5012]] },
            },
        },
        streets: {
            10: { id: 10, name: 'A6', isEmpty: false, signType: 1085, signText: 'A6', direction: null },
            11: { id: 11, name: 'M60', isEmpty: false, signType: 1086, signText: 'M60', direction: null },
            12: { id: 12, name: 'Slip Road', isEmpty: false, signType: null, signText: null, direction: null },
        },
        turns: {
            't-a6-to-ramp': {
                id: 't-a6-to-ramp',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-rb-to-ramp': {
                id: 't-rb-to-ramp',
                fromSegmentId: 5,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-ramp-mid': {
                id: 't-ramp-mid',
                fromSegmentId: 2,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-ramp-to-m60': {
                id: 't-ramp-to-m60',
                fromSegmentId: 3,
                toSegmentId: 4,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-a6-to-offramp': {
                id: 't-a6-to-offramp',
                fromSegmentId: 1,
                toSegmentId: 6,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-offramp-to-rb': {
                id: 't-offramp-to-rb',
                fromSegmentId: 6,
                toSegmentId: 7,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-rb888-to-m60': {
                id: 't-rb888-to-m60',
                fromSegmentId: 7,
                toSegmentId: 8,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    // A6 turning onto ramp (2 -> 3 -> 4) resolves M60 directly, and off-ramp into roundabout (6 -> 7 -> 8) resolves M60 via ramp-roundabout
    const a6Candidates = getOutgoingTurnCandidates(sdk, [1]);
    assert.equal(a6Candidates.length, 2);
    const directRamp = a6Candidates.find((c) => c.turn.id === 't-a6-to-ramp');
    const rbRamp = a6Candidates.find((c) => c.turn.id === 't-a6-to-offramp');
    assert.ok(directRamp);
    assert.equal(directRamp.shield.signText, 'M60');
    assert.equal(directRamp.viaType, 'ramp');
    assert.deepEqual(directRamp.viaSegmentIds, [2, 3]);
    assert.ok(rbRamp);
    assert.equal(rbRamp.shield.signText, 'M60');
    assert.equal(rbRamp.viaType, 'ramp-roundabout');

    // Roundabout exit onto ramp also resolves M60
    const rbCandidates = getOutgoingTurnCandidates(sdk, [5]);
    assert.equal(rbCandidates.length, 1);
    assert.equal(rbCandidates[0].shield.signText, 'M60');
    assert.equal(rbCandidates[0].direction.label, 'Roundabout exit');
    assert.equal(rbCandidates[0].viaType, 'ramp');

    // Straight mid-ramp continuation (2 -> 3) is skipped without a hard instruction
    assert.deepEqual(getOutgoingTurnCandidates(sdk, [2]), []);

    // Filling the turn onto the ramp resolves and applies M60
    const rampResult = applyTurnAutofill(sdk, 't-a6-to-ramp');
    assert.equal(rampResult.updated, true);
    assert.equal(updateCalls[0].turnId, 't-a6-to-ramp');
    assert.deepEqual(updateCalls[0].turnGuidance.visualInstruction, [
        { id: 1086, signText: 'M60', direction: '' },
    ]);
});

test('computeTurnDotPoint offsets to the driving side and staggers multiple turns cleanly', () => {
    const northBoundSeg = {
        geometry: { type: 'LineString', coordinates: [[0, 51.5], [0, 51.501]] },
    };

    const lhtFwd0 = computeTurnDotPoint(northBoundSeg, { fromSegmentFwd: true }, {
        isLeftHandTraffic: true,
        zoomLevel: 18,
        slotIndex: 0,
    });
    const lhtFwd1 = computeTurnDotPoint(northBoundSeg, { fromSegmentFwd: true }, {
        isLeftHandTraffic: true,
        zoomLevel: 18,
        slotIndex: 1,
    });
    const rhtFwd0 = computeTurnDotPoint(northBoundSeg, { fromSegmentFwd: true }, {
        isLeftHandTraffic: false,
        zoomLevel: 18,
        slotIndex: 0,
    });
    const lhtRev0 = computeTurnDotPoint(northBoundSeg, { fromSegmentFwd: false }, {
        isLeftHandTraffic: true,
        zoomLevel: 18,
        slotIndex: 0,
    });

    // LHT northbound: West of lon 0 (left side) and slightly South of the North node (51.501)
    assert.ok(lhtFwd0[0] < 0, `expected West offset for LHT NB, got ${lhtFwd0[0]}`);
    assert.ok(lhtFwd0[1] < 51.501 && lhtFwd0[1] > 51.5);
    // Second slot sits slightly further back from the junction
    assert.ok(lhtFwd1[1] < lhtFwd0[1]);
    // RHT northbound: East of lon 0 (right side)
    assert.ok(rhtFwd0[0] > 0, `expected East offset for RHT NB, got ${rhtFwd0[0]}`);
    // LHT southbound (reverse): East of lon 0 (left side facing South) and slightly North of the South node (51.5)
    assert.ok(lhtRev0[0] > 0, `expected East offset for LHT SB, got ${lhtRev0[0]}`);
    assert.ok(lhtRev0[1] > 51.5 && lhtRev0[1] < 51.501);
});

test('collectMissingTioDotFeatures highlights only visible unfilled turns from allowed road types onto shielded roads', () => {
    assert.deepEqual([...HIGHLIGHT_FROM_ROAD_TYPES].sort((a, b) => a - b), [2, 3, 4, 6, 7]);

    const { sdk } = createMockSdk({
        segments: {
            // Primary street (allowed)
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 2,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 51.5], [0, 51.501]] },
            },
            2: {
                id: 2,
                primaryStreetId: 11,
                roadType: 6,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 51.501], [0.001, 51.501]] },
            },
            3: {
                id: 3,
                primaryStreetId: 11,
                roadType: 6,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 51.501], [-0.001, 51.501]] },
            },
            // Outside map extent (Primary street)
            4: {
                id: 4,
                primaryStreetId: 10,
                roadType: 2,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[5, 55], [5, 55.001]] },
            },
            5: {
                id: 5,
                primaryStreetId: 11,
                roadType: 6,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[5, 55.001], [5.001, 55.001]] },
            },
            // Local street (roadType 1 -> excluded from highlights)
            6: {
                id: 6,
                primaryStreetId: 12,
                roadType: 1,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 51.502], [0, 51.501]] },
            },
        },
        streets: {
            10: { id: 10, name: 'Primary Rd', isEmpty: false, signType: null, signText: null, direction: null },
            11: { id: 11, name: 'A6', isEmpty: false, signType: 1085, signText: 'A6', direction: null },
            12: { id: 12, name: 'Residential St', isEmpty: false, signType: null, signText: null, direction: null },
        },
        turns: {
            't-missing': {
                id: 't-missing',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-already-filled': {
                id: 't-already-filled',
                fromSegmentId: 1,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: true,
                hasCustomTTS: true,
                turnGuidance: {
                    exitSigns: [],
                    towards: [],
                    visualInstruction: [{ id: 1085, signText: 'A6', direction: '' }],
                    tts: 'A6 > ',
                },
            },
            't-out-of-view': {
                id: 't-out-of-view',
                fromSegmentId: 4,
                toSegmentId: 5,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-from-local-street': {
                id: 't-from-local-street',
                fromSegmentId: 6,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    const features = collectMissingTioDotFeatures(sdk, {
        extent: [-0.01, 51.49, 0.01, 51.51],
        zoomLevel: 18,
        isLeftHandTraffic: true,
    });

    assert.equal(features.length, 1);
    assert.equal(features[0].id, 'tga-missing-t-missing');
    assert.equal(features[0].geometry.type, 'Point');
    assert.equal(features[0].properties.role, 'missing-tio-dot');
    assert.equal(features[0].properties.turnId, 't-missing');
});

test('unnamed traversal ignores parking lot / private road loops and two-way layby loops off a highway', () => {
    const { sdk } = createMockSdk({
        segments: {
            // A53 two-way highway approaching service station
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 6,
                isTwoWay: true,
                isDrivable: true,
                length: 100,
                geometry: { type: 'LineString', coordinates: [[0, 52.79], [0.001, 52.79]] },
            },
            // A53 continuing past service station
            2: {
                id: 2,
                primaryStreetId: 10,
                roadType: 6,
                isTwoWay: true,
                isDrivable: true,
                length: 100,
                geometry: { type: 'LineString', coordinates: [[0.001, 52.79], [0.002, 52.79]] },
            },
            // Unnamed Parking Lot Road (roadType 20) looping off A53 and back onto A53
            3: {
                id: 3,
                primaryStreetId: null,
                roadType: 20,
                isTwoWay: true,
                isDrivable: true,
                length: 25,
                geometry: { type: 'LineString', coordinates: [[0.001, 52.79], [0.001, 52.7897]] },
            },
            4: {
                id: 4,
                primaryStreetId: null,
                roadType: 20,
                isTwoWay: true,
                isDrivable: true,
                length: 25,
                geometry: { type: 'LineString', coordinates: [[0.001, 52.7897], [0.0015, 52.79]] },
            },
            // Unnamed Street (roadType 1) layby looping off two-way A53 and back onto two-way A53
            5: {
                id: 5,
                primaryStreetId: null,
                roadType: 1,
                isTwoWay: true,
                isDrivable: true,
                length: 25,
                geometry: { type: 'LineString', coordinates: [[0.001, 52.79], [0.0012, 52.7902]] },
            },
        },
        streets: {
            10: { id: 10, name: 'A53 - Shrewsbury Rd', isEmpty: false, signType: 1085, signText: 'A53', direction: null },
        },
        turns: {
            't-a53-straight': {
                id: 't-a53-straight',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-a53-to-plr': {
                id: 't-a53-to-plr',
                fromSegmentId: 1,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-plr-mid': {
                id: 't-plr-mid',
                fromSegmentId: 3,
                toSegmentId: 4,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-plr-to-a53': {
                id: 't-plr-to-a53',
                fromSegmentId: 4,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-a53-to-layby': {
                id: 't-a53-to-layby',
                fromSegmentId: 1,
                toSegmentId: 5,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-layby-to-a53': {
                id: 't-layby-to-a53',
                fromSegmentId: 5,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    assert.deepEqual(getOutgoingTurnCandidates(sdk, [1]), []);
    assert.deepEqual(
        collectMissingTioDotFeatures(sdk, {
            extent: [-0.01, 52.78, 0.01, 52.80],
            zoomLevel: 18,
            isLeftHandTraffic: true,
        }),
        []
    );
});

test('unnamed traversal ignores unnamed Street (roadType 1) cut-throughs connecting two shielded roads', () => {
    const { sdk } = createMockSdk({
        segments: {
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 6,
                isTwoWay: true,
                isDrivable: true,
                length: 120,
                geometry: { type: 'LineString', coordinates: [[0, 52.7], [0, 52.701]] },
            },
            // Unnamed Street (roadType 1) connecting A442 to B5062
            2: {
                id: 2,
                primaryStreetId: null,
                roadType: 1,
                isTwoWay: true,
                isDrivable: true,
                length: 35,
                geometry: { type: 'LineString', coordinates: [[0, 52.701], [0.0005, 52.7005]] },
            },
            3: {
                id: 3,
                primaryStreetId: 11,
                roadType: 2,
                isTwoWay: true,
                isDrivable: true,
                length: 120,
                geometry: { type: 'LineString', coordinates: [[0.0005, 52.7005], [0.0015, 52.7005]] },
            },
        },
        streets: {
            10: { id: 10, name: 'A442', isEmpty: false, signType: 1085, signText: 'A442', direction: null },
            11: { id: 11, name: 'B5062', isEmpty: false, signType: 1087, signText: 'B5062', direction: null },
        },
        turns: {
            't-a442-to-street': {
                id: 't-a442-to-street',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-street-to-b5062': {
                id: 't-street-to-b5062',
                fromSegmentId: 2,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    assert.deepEqual(getOutgoingTurnCandidates(sdk, [1]), []);
    assert.deepEqual(
        collectMissingTioDotFeatures(sdk, {
            extent: [-0.01, 52.69, 0.01, 52.71],
            zoomLevel: 18,
            isLeftHandTraffic: true,
        }),
        []
    );
});

test('entering or continuing on a shielded roundabout gets no TIO, and only classified road shields match', () => {
    assert.equal(isClassifiedRoadText('A442'), true);
    assert.equal(isClassifiedRoadText('A1(M)'), true);
    assert.equal(isClassifiedRoadText('A1 (M)'), true);
    assert.equal(isClassifiedRoadText('B5062'), true);
    assert.equal(isClassifiedRoadText('M60'), true);
    assert.equal(isClassifiedRoadText('Leegate Ave'), false);
    assert.equal(isClassifiedRoadText('Ring Road'), false);
    assert.ok(CLASSIFIED_ROAD_REGEX instanceof RegExp);

    const { sdk } = createMockSdk({
        segments: {
            // Unclassified Primary Street entering roundabout
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 2,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.7], [0, 52.701]] },
            },
            // Shielded roundabout ring segments (Minor Highway with A442 shield)
            2: {
                id: 2,
                primaryStreetId: 11,
                roadType: 7,
                junctionId: 600,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.701], [0.0003, 52.7012]] },
            },
            3: {
                id: 3,
                primaryStreetId: 11,
                roadType: 7,
                junctionId: 600,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0.0003, 52.7012], [0.0003, 52.7016]] },
            },
            // Classified A442 exit from roundabout
            4: {
                id: 4,
                primaryStreetId: 11,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0.0003, 52.7012], [0.0012, 52.7012]] },
            },
            // Exit with a non-classified shield text (should be excluded)
            5: {
                id: 5,
                primaryStreetId: 12,
                roadType: 2,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0.0003, 52.7012], [0.0008, 52.7005]] },
            },
        },
        streets: {
            10: { id: 10, name: 'Leegate Ave', isEmpty: false, signType: null, signText: null, direction: null },
            11: { id: 11, name: 'A442 - Queensway', isEmpty: false, signType: 1085, signText: 'A442', direction: null },
            12: { id: 12, name: 'Okehampton Rd', isEmpty: false, signType: 1085, signText: 'Local', direction: null },
        },
        turns: {
            't-enter-shielded-rb': {
                id: 't-enter-shielded-rb',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-rb-ring-continue': {
                id: 't-rb-ring-continue',
                fromSegmentId: 2,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-rb-exit-a442': {
                id: 't-rb-exit-a442',
                fromSegmentId: 2,
                toSegmentId: 4,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-rb-exit-non-classified': {
                id: 't-rb-exit-non-classified',
                fromSegmentId: 2,
                toSegmentId: 5,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    // Entering the shielded roundabout gets no candidates or dots
    assert.deepEqual(getOutgoingTurnCandidates(sdk, [1]), []);
    assert.deepEqual(applyTurnAutofill(sdk, 't-enter-shielded-rb'), {
        updated: false,
        reason: 'roundabout-target',
    });

    // On the roundabout ring, ONLY the classified A442 exit is offered (not ring continuation, not non-classified exit)
    const rbCandidates = getOutgoingTurnCandidates(sdk, [2]);
    assert.deepEqual(rbCandidates.map((c) => c.turn.id), ['t-rb-exit-a442']);

    const features = collectMissingTioDotFeatures(sdk, {
        extent: [-0.01, 52.69, 0.01, 52.71],
        zoomLevel: 18,
        isLeftHandTraffic: true,
    });
    assert.deepEqual(features.map((f) => f.properties.turnId), ['t-rb-exit-a442']);
});

test('roundabout entry-to-exit path turns (isPathTurn) do not get pink dots or autofill candidates', () => {
    const { sdk } = createMockSdk({
        segments: {
            // Leegate Ave entering roundabout from South
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 2,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.7], [0, 52.701]] },
            },
            // Roundabout ring segment
            2: {
                id: 2,
                primaryStreetId: null,
                roadType: 7,
                junctionId: 600,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.701], [0.0003, 52.7012]] },
            },
            // A442 West exit
            3: {
                id: 3,
                primaryStreetId: 11,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.7012], [-0.001, 52.7012]] },
            },
            // A442 East exit
            4: {
                id: 4,
                primaryStreetId: 11,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0.0003, 52.7012], [0.0013, 52.7012]] },
            },
        },
        streets: {
            10: { id: 10, name: 'Leegate Ave', isEmpty: false, signType: null, signText: null, direction: null },
            11: { id: 11, name: 'A442 - Queensway', isEmpty: false, signType: 1085, signText: 'A442', direction: null },
        },
        turns: {
            't-path-to-a442-west': {
                id: 't-path-to-a442-west',
                fromSegmentId: 1,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: true,
                isJunctionBoxTurn: false,
                segmentPath: [2],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-path-to-a442-east': {
                id: 't-path-to-a442-east',
                fromSegmentId: 1,
                toSegmentId: 4,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: true,
                isJunctionBoxTurn: false,
                segmentPath: [2],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    assert.equal(isExcludedPathTurn(sdk, sdk.DataModel.Turns.getById({ turnId: 't-path-to-a442-west' })), true);
    assert.deepEqual(getOutgoingTurnCandidates(sdk, [1]), []);
    assert.deepEqual(applyTurnAutofill(sdk, 't-path-to-a442-west'), {
        updated: false,
        reason: 'not-eligible',
    });
    assert.deepEqual(
        collectMissingTioDotFeatures(sdk, {
            extent: [-0.01, 52.69, 0.01, 52.71],
            zoomLevel: 18,
            isLeftHandTraffic: true,
        }),
        []
    );
});

test('single-option shallow ramp merges (e.g. 27deg onto A442) are skipped as continuations while 90deg turns and forks remain included', () => {
    // At lat 52.7, cos(52.7deg) ≈ 0.606. Construct a ~27deg merge onto A442.
    const cosLat = Math.cos((52.7 * Math.PI) / 180);
    const angleRad = (27.24 * Math.PI) / 180;
    const dx27 = (Math.sin(angleRad) * 0.001) / cosLat;
    const dy27 = Math.cos(angleRad) * 0.001;

    const { sdk } = createMockSdk({
        segments: {
            // On-ramp heading North, merging at 27.24deg onto A442
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 4,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.7], [0, 52.701]] },
            },
            // A442 angled 27.24deg left of North
            2: {
                id: 2,
                primaryStreetId: 11,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.701], [-dx27, 52.701 + dy27]] },
            },
            // Off-ramp ending at a 90deg T-junction onto a one-way A442
            3: {
                id: 3,
                primaryStreetId: 10,
                roadType: 4,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0.002, 52.7], [0.002, 52.701]] },
            },
            4: {
                id: 4,
                primaryStreetId: 11,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0.002, 52.701], [0.003, 52.701]] },
            },
        },
        streets: {
            10: { id: 10, name: 'A442 > Bridgnorth', isEmpty: false, signType: null, signText: null, direction: null },
            11: { id: 11, name: 'A442 - Queensway', isEmpty: false, signType: 1085, signText: 'A442', direction: null },
        },
        turns: {
            't-ramp-merge-27': {
                id: 't-ramp-merge-27',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-offramp-90': {
                id: 't-offramp-90',
                fromSegmentId: 3,
                toSegmentId: 4,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    // 27.24deg single-option ramp merge is skipped
    assert.deepEqual(getOutgoingTurnCandidates(sdk, [1]), []);
    assert.deepEqual(applyTurnAutofill(sdk, 't-ramp-merge-27'), {
        updated: false,
        reason: 'straight-no-instruction',
    });

    // 90deg forced turn off a ramp onto a one-way highway is still offered
    const offrampCandidates = getOutgoingTurnCandidates(sdk, [3]);
    assert.deepEqual(offrampCandidates.map((c) => c.turn.id), ['t-offramp-90']);

    const features = collectMissingTioDotFeatures(sdk, {
        extent: [-0.01, 52.69, 0.01, 52.71],
        zoomLevel: 18,
        isLeftHandTraffic: true,
    });
    assert.deepEqual(features.map((f) => f.properties.turnId), ['t-offramp-90']);
});

test('straight highway continuation onto a ramp without a hard instruction is skipped, while CONTINUE/EXIT_LEFT or roundabout exit onto a ramp is kept', () => {
    const { sdk } = createMockSdk({
        segments: {
            // A442 Major Highway heading straight North into a loop ramp (0 deg)
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.65], [0, 52.651]] },
            },
            // Loop ramp continuing straight North then looping back to A442
            2: {
                id: 2,
                primaryStreetId: 11,
                roadType: 4,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.651], [0, 52.652]] },
            },
            // Downstream A442
            3: {
                id: 3,
                primaryStreetId: 10,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.652], [-0.001, 52.652]] },
            },
            // Second highway with hard CONTINUE instruction onto ramp
            4: {
                id: 4,
                primaryStreetId: 10,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0.002, 52.65], [0.002, 52.651]] },
            },
            5: {
                id: 5,
                primaryStreetId: 11,
                roadType: 4,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0.002, 52.651], [0.002, 52.652]] },
            },
        },
        streets: {
            10: { id: 10, name: 'A442 - Brockton Way', isEmpty: false, signType: 1085, signText: 'A442', direction: null },
            11: { id: 11, name: 'A442 > Bridgnorth', isEmpty: false, signType: null, signText: null, direction: null },
        },
        turns: {
            't-straight-onto-ramp': {
                id: 't-straight-onto-ramp',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-ramp-to-a442': {
                id: 't-ramp-to-a442',
                fromSegmentId: 2,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-hard-continue-onto-ramp': {
                id: 't-hard-continue-onto-ramp',
                fromSegmentId: 4,
                toSegmentId: 5,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: 'CONTINUE',
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-ramp5-to-a442': {
                id: 't-ramp5-to-a442',
                fromSegmentId: 5,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    // 0deg straight Major Highway -> Ramp without hard instruction is skipped
    assert.deepEqual(getOutgoingTurnCandidates(sdk, [1]), []);
    assert.deepEqual(
        collectMissingTioDotFeatures(sdk, {
            extent: [-0.01, 52.64, 0.01, 52.66],
            zoomLevel: 18,
            isLeftHandTraffic: true,
        }).map((f) => f.properties.turnId),
        ['t-ramp-to-a442', 't-hard-continue-onto-ramp', 't-ramp5-to-a442']
    );

    // Same straight geometry WITH hard CONTINUE instruction is kept
    const hardCandidates = getOutgoingTurnCandidates(sdk, [4]);
    assert.deepEqual(hardCandidates.map((c) => c.turn.id), ['t-hard-continue-onto-ramp']);
    assert.equal(hardCandidates[0].shield.signText, 'A442');
    assert.equal(hardCandidates[0].direction.label, 'Continue');
});

test('shallow Y-fork onto a different classified road (e.g. B4379 at 19.3deg vs A4169 at 7.28deg) is offered while main continuation is skipped', () => {
    const cosLat = Math.cos((52.6 * Math.PI) / 180);
    const makeRay = (deg) => {
        const rad = (deg * Math.PI) / 180;
        // Southbound base vector is (0, -1); left (East) is +x, right (West) is -x.
        return [(Math.sin(rad) * 0.001) / cosLat, -Math.cos(rad) * 0.001];
    };
    const [dxA, dyA] = makeRay(-7.28); // A4169 continuing 7.28deg right
    const [dxB, dyB] = makeRay(19.3);  // B4379 forking 19.3deg left

    const { sdk } = createMockSdk({
        segments: {
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 7,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.601], [0, 52.6]] },
            },
            2: {
                id: 2,
                primaryStreetId: 10,
                roadType: 7,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.6], [dxA, 52.6 + dyA]] },
            },
            3: {
                id: 3,
                primaryStreetId: 11,
                roadType: 2,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.6], [dxB, 52.6 + dyB]] },
            },
        },
        streets: {
            10: { id: 10, name: 'A4169', isEmpty: false, signType: 1085, signText: 'A4169', direction: null },
            11: { id: 11, name: 'B4379', isEmpty: false, signType: 1087, signText: 'B4379', direction: null },
        },
        turns: {
            't-a4169-continue': {
                id: 't-a4169-continue',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-fork-b4379': {
                id: 't-fork-b4379',
                fromSegmentId: 1,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    const candidates = getOutgoingTurnCandidates(sdk, [1]);
    assert.deepEqual(candidates.map((c) => c.turn.id), ['t-fork-b4379']);
    assert.equal(candidates[0].shield.signText, 'B4379');
    assert.equal(candidates[0].direction.label, 'Keep left');

    const features = collectMissingTioDotFeatures(sdk, {
        extent: [-0.01, 52.59, 0.01, 52.61],
        zoomLevel: 18,
        isLeftHandTraffic: true,
    });
    assert.deepEqual(features.map((f) => f.properties.turnId), ['t-fork-b4379']);
});

test('gentle same-roadType best continuation (< 45deg, e.g. A529 at 29.67deg past 99deg Marsh Ln) is skipped even with different street IDs, while symmetric Y-forks are kept', () => {
    const cosLat = Math.cos((52.8 * Math.PI) / 180);
    const makeNorthRay = (degLeft) => {
        const rad = (degLeft * Math.PI) / 180;
        // Northbound base vector is (0, 1); left (West) is -x, right (East) is +x.
        return [-(Math.sin(rad) * 0.001) / cosLat, Math.cos(rad) * 0.001];
    };
    const [dxCont, dyCont] = makeNorthRay(29.67);
    const [dxSide, dySide] = makeNorthRay(-99.21);
    const [dxForkL, dyForkL] = makeNorthRay(30);
    const [dxForkR, dyForkR] = makeNorthRay(-30);

    const { sdk } = createMockSdk({
        segments: {
            // A529 (town A) approaching node B
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 7,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.8], [0, 52.801]] },
            },
            // A529 (town B, different street ID) curving 29.67deg left
            2: {
                id: 2,
                primaryStreetId: 11,
                roadType: 7,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.801], [dxCont, 52.801 + dyCont]] },
            },
            // Marsh Ln turning 99.21deg right
            3: {
                id: 3,
                primaryStreetId: 12,
                roadType: 1,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.801], [dxSide, 52.801 + dySide]] },
            },
            // Symmetric 30deg / 30deg Y-fork should still be offered
            4: {
                id: 4,
                primaryStreetId: 10,
                roadType: 7,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0.004, 52.8], [0.004, 52.801]] },
            },
            5: {
                id: 5,
                primaryStreetId: 11,
                roadType: 7,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0.004, 52.801], [0.004 + dxForkL, 52.801 + dyForkL]] },
            },
            6: {
                id: 6,
                primaryStreetId: 13,
                roadType: 7,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0.004, 52.801], [0.004 + dxForkR, 52.801 + dyForkR]] },
            },
        },
        streets: {
            10: { id: 10, name: 'A529', isEmpty: false, signType: 1085, signText: 'A529', direction: null },
            11: { id: 11, name: 'A529', isEmpty: false, signType: 1085, signText: 'A529', direction: null },
            12: { id: 12, name: 'Marsh Ln', isEmpty: false, signType: null, signText: null, direction: null },
            13: { id: 13, name: 'A41', isEmpty: false, signType: 1085, signText: 'A41', direction: null },
        },
        turns: {
            't-a529-bend-29': {
                id: 't-a529-bend-29',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-marsh-ln': {
                id: 't-marsh-ln',
                fromSegmentId: 1,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-sym-left': {
                id: 't-sym-left',
                fromSegmentId: 4,
                toSegmentId: 5,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-sym-right': {
                id: 't-sym-right',
                fromSegmentId: 4,
                toSegmentId: 6,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    // A529 29.67deg continuation past 99.21deg Marsh Ln is skipped
    assert.deepEqual(getOutgoingTurnCandidates(sdk, [1]), []);

    // Symmetric 30deg / 30deg Y-fork still offers both classified branches
    const forkCandidates = getOutgoingTurnCandidates(sdk, [4]);
    assert.deepEqual(forkCandidates.map((c) => c.turn.id).sort(), ['t-sym-left', 't-sym-right']);
});

test('sidebar highlight filter settings support classified-roads-only and include-street modes', () => {
    const { sdk } = createMockSdk({
        segments: {
            // Unclassified Primary Street (no road number)
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 2,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.8], [0, 52.801]] },
            },
            // Classified Primary Street (B4379)
            2: {
                id: 2,
                primaryStreetId: 11,
                roadType: 2,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0.002, 52.8], [0.002, 52.801]] },
            },
            // Local Street (roadType 1)
            3: {
                id: 3,
                primaryStreetId: 12,
                roadType: 1,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0.004, 52.8], [0.004, 52.801]] },
            },
            // Unnamed roundabout segment exiting onto A6
            4: {
                id: 4,
                primaryStreetId: null,
                roadType: 7,
                junctionId: 999,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0.006, 52.8], [0.006, 52.801]] },
            },
            // Target shielded highway A6
            100: {
                id: 100,
                primaryStreetId: 20,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.801], [0.007, 52.801]] },
            },
        },
        streets: {
            10: { id: 10, name: 'Okehampton Rd', isEmpty: false, signType: null, signText: null, direction: null },
            11: { id: 11, name: 'B4379', isEmpty: false, signType: 1087, signText: 'B4379', direction: null },
            12: { id: 12, name: 'High St', isEmpty: false, signType: null, signText: null, direction: null },
            20: { id: 20, name: 'A6', isEmpty: false, signType: 1085, signText: 'A6', direction: null },
        },
        turns: {
            't-unclassified-ps': {
                id: 't-unclassified-ps',
                fromSegmentId: 1,
                toSegmentId: 100,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-classified-ps': {
                id: 't-classified-ps',
                fromSegmentId: 2,
                toSegmentId: 100,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-street': {
                id: 't-street',
                fromSegmentId: 3,
                toSegmentId: 100,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-roundabout': {
                id: 't-roundabout',
                fromSegmentId: 4,
                toSegmentId: 100,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    assert.equal(isClassifiedFromSegment(sdk, sdk.DataModel.Segments.getById({ segmentId: 1 })), false);
    assert.equal(isClassifiedFromSegment(sdk, sdk.DataModel.Segments.getById({ segmentId: 2 })), true);
    assert.equal(
        shouldHighlightFromSegment(sdk, sdk.DataModel.Segments.getById({ segmentId: 4 }), {
            classifiedFromRoadsOnly: true,
        }),
        true
    );

    const extent = [-0.01, 52.79, 0.02, 52.81];

    // Default: unclassified PS + classified PS + roundabout (excludes Street)
    const defaultIds = collectMissingTioDotFeatures(sdk, { extent })
        .map((f) => f.properties.turnId)
        .sort();
    assert.deepEqual(defaultIds, ['t-classified-ps', 't-roundabout', 't-unclassified-ps']);

    // Classified roads only: skips unclassified PS & Street, keeps classified PS & roundabout
    const classifiedIds = collectMissingTioDotFeatures(sdk, { extent, classifiedFromRoadsOnly: true })
        .map((f) => f.properties.turnId)
        .sort();
    assert.deepEqual(classifiedIds, ['t-classified-ps', 't-roundabout']);

    // Include Street segments: includes Street along with PS & roundabout
    const withStreetsIds = collectMissingTioDotFeatures(sdk, { extent, includeStreetsInHighlights: true })
        .map((f) => f.properties.turnId)
        .sort();
    assert.deepEqual(withStreetsIds, ['t-classified-ps', 't-roundabout', 't-street', 't-unclassified-ps']);
});

test('missing road shield suggestions detect classified streets without shields and apply via Streets.updateStreet', () => {
    assert.equal(extractClassifiedRoadNumber('A529 - Market Drayton Rd'), 'A529');
    assert.equal(extractClassifiedRoadNumber('A1 (M) - Great North Rd'), 'A1(M)');
    assert.equal(extractClassifiedRoadNumber('A442 (N) - Queensway'), 'A442');
    assert.equal(extractClassifiedRoadNumber('B4379'), 'B4379');
    assert.equal(extractClassifiedRoadNumber('M60'), 'M60');
    assert.equal(extractClassifiedRoadNumber('A442 > Bridgnorth'), null);
    assert.equal(extractClassifiedRoadNumber('High Street'), null);

    const ukSigns = [
        { id: 1084, countryId: 235, type: 'ROAD_SHIELD', description: 'UK Motorway (Blue)', minTextLength: 2, maxTextLength: 6 },
        { id: 1087, countryId: 235, type: 'ROAD_SHIELD', description: 'UK Motorway Wide (Blue)', minTextLength: 2, maxTextLength: 6 },
        { id: 1085, countryId: 235, type: 'ROAD_SHIELD', description: 'UK Primary A-road (Green)', minTextLength: 2, maxTextLength: 5 },
        { id: 1086, countryId: 235, type: 'ROAD_SHIELD', description: 'UK Non-primary A/B road (White)', minTextLength: 2, maxTextLength: 5 },
    ];

    const { sdk, streetUpdateCalls } = createMockSdk({
        signs: ukSigns,
        countryId: 235,
        segments: {
            // Selected Major Highway A529 missing its shield
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.8], [0, 52.801]] },
            },
            // Outgoing B4379 Primary Street also missing its shield
            2: {
                id: 2,
                primaryStreetId: 11,
                roadType: 2,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.801], [0.001, 52.801]] },
            },
            // Outgoing Motorway M60 missing its shield
            3: {
                id: 3,
                primaryStreetId: 12,
                roadType: 3,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0, 52.801], [-0.001, 52.801]] },
            },
            // Ramp named "A442 > Bridgnorth" should NOT suggest a shield
            4: {
                id: 4,
                primaryStreetId: 13,
                roadType: 4,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0.002, 52.8], [0.002, 52.801]] },
            },
            // Minor Highway A518 missing its shield (should use white sign with no selector)
            5: {
                id: 5,
                primaryStreetId: 14,
                roadType: 7,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[0.003, 52.8], [0.003, 52.801]] },
            },
        },
        streets: {
            10: { id: 10, name: 'A529 - Market Drayton Rd', isEmpty: false, signType: null, signText: null, direction: null },
            11: { id: 11, name: 'B4379', isEmpty: false, signType: null, signText: null, direction: null },
            12: { id: 12, name: 'M60', isEmpty: false, signType: null, signText: null, direction: null },
            13: { id: 13, name: 'A442 > Bridgnorth', isEmpty: false, signType: null, signText: null, direction: null },
            14: { id: 14, name: 'A518 - Newport Rd', isEmpty: false, signType: null, signText: null, direction: null },
        },
        turns: {
            't-to-b4379': {
                id: 't-to-b4379',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-to-m60': {
                id: 't-to-m60',
                fromSegmentId: 1,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    assert.equal(getShieldCategory({ roadType: 3 }, 'M60'), 'motorway');
    assert.equal(getShieldCategory({ roadType: 6 }, 'A529'), 'primary-a');
    assert.equal(getShieldCategory({ roadType: 7 }, 'A529'), 'non-primary-a');
    assert.equal(getShieldCategory({ roadType: 2 }, 'B4379'), 'b-road');

    // Major Highway -> green sign only, no selector
    const a529Signs = findAvailableRoadShields(sdk, sdk.DataModel.Segments.getById({ segmentId: 1 }), 'A529');
    assert.equal(a529Signs.bestSign.id, 1085);
    assert.equal(a529Signs.allowSignSelection, false);
    assert.deepEqual(a529Signs.signs.map((s) => s.id), [1085]);

    // Primary Street -> white sign only, no selector
    const b4379Signs = findAvailableRoadShields(sdk, sdk.DataModel.Segments.getById({ segmentId: 2 }), 'B4379');
    assert.equal(b4379Signs.bestSign.id, 1086);
    assert.equal(b4379Signs.allowSignSelection, false);
    assert.deepEqual(b4379Signs.signs.map((s) => s.id), [1086]);

    // Minor Highway -> white sign only, no selector
    const a518Signs = findAvailableRoadShields(sdk, sdk.DataModel.Segments.getById({ segmentId: 5 }), 'A518');
    assert.equal(a518Signs.bestSign.id, 1086);
    assert.equal(a518Signs.allowSignSelection, false);
    assert.deepEqual(a518Signs.signs.map((s) => s.id), [1086]);

    // Motorway -> retains selector with regular + wide blue shields only (no green/white)
    const m60Signs = findAvailableRoadShields(sdk, sdk.DataModel.Segments.getById({ segmentId: 3 }), 'M60');
    assert.equal(m60Signs.bestSign.id, 1084);
    assert.equal(m60Signs.allowSignSelection, true);
    assert.deepEqual(m60Signs.signs.map((s) => s.id), [1084, 1087]);

    // Longer motorway road number (e.g. A1(M)) defaults to wide blue shield while keeping regular blue selectable
    const a1mSigns = findAvailableRoadShields(sdk, sdk.DataModel.Segments.getById({ segmentId: 3 }), 'A1(M)');
    assert.equal(a1mSigns.bestSign.id, 1087);
    assert.equal(a1mSigns.allowSignSelection, true);
    assert.deepEqual(a1mSigns.signs.map((s) => s.id), [1087, 1084]);

    // Ramp does not get missing-shield suggestions
    assert.deepEqual(getMissingShieldSuggestions(sdk, [4]), []);

    // Selecting segment 1 surfaces selected street A529 + outgoing B4379 & M60
    const suggestions = getMissingShieldSuggestions(sdk, [1]);
    assert.deepEqual(
        suggestions.map((s) => ({
            roadNumber: s.roadNumber,
            source: s.source,
            signId: s.bestSign.id,
            allowSignSelection: s.allowSignSelection,
            signIds: s.signs.map((sign) => sign.id),
        })),
        [
            { roadNumber: 'A529', source: 'selected', signId: 1085, allowSignSelection: false, signIds: [1085] },
            { roadNumber: 'B4379', source: 'outgoing-turn', signId: 1086, allowSignSelection: false, signIds: [1086] },
            { roadNumber: 'M60', source: 'outgoing-turn', signId: 1084, allowSignSelection: true, signIds: [1084, 1087] },
        ]
    );

    // Applying shield to B4379 updates the street and makes it immediately available for turn autofill
    const applied = applyStreetShield(sdk, 11, 1086, 'B4379', 2);
    assert.equal(applied.updated, true);
    assert.deepEqual(streetUpdateCalls, [{ streetId: 11, signType: 1086, signText: 'B4379' }]);

    const turnCandidates = getOutgoingTurnCandidates(sdk, [1]);
    assert.deepEqual(turnCandidates.map((c) => c.shield.signText), ['B4379']);
});

test('only path and junction box turns are separated into the path-turns group while near/via-unnamed turns remain in the main list, and actual downstream turn point is resolved', () => {
    const { sdk, updateCalls } = createMockSdk({
        segments: {
            // A555 (E) entering # junction box
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                length: 100,
                geometry: { type: 'LineString', coordinates: [[0.002, 53.35], [0.001, 53.35]] },
            },
            // Immediate direct turn onto A34 at node A
            2: {
                id: 2,
                primaryStreetId: 12,
                roadType: 7,
                junctionId: null,
                isDrivable: true,
                length: 100,
                geometry: { type: 'LineString', coordinates: [[0.001, 53.35], [0.001, 53.349]] },
            },
            // Two internal unnamed # segments
            10: {
                id: 10,
                primaryStreetId: null,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                length: 20,
                geometry: { type: 'LineString', coordinates: [[0.001, 53.35], [0.0005, 53.35]] },
            },
            11: {
                id: 11,
                primaryStreetId: null,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                length: 20,
                geometry: { type: 'LineString', coordinates: [[0.0005, 53.35], [0, 53.35]] },
            },
            // B5166 NB at the top of the # (two segments ahead!)
            20: {
                id: 20,
                primaryStreetId: 11,
                roadType: 2,
                junctionId: null,
                isDrivable: true,
                length: 120,
                geometry: { type: 'LineString', coordinates: [[0, 53.35], [0, 53.351]] },
            },
        },
        streets: {
            10: { id: 10, name: 'A555 (E)', isEmpty: false, signType: 1085, signText: 'A555', direction: null },
            11: { id: 11, name: 'B5166 - Styal Rd', isEmpty: false, signType: 1086, signText: 'B5166', direction: null },
            12: { id: 12, name: 'A34', isEmpty: false, signType: 1085, signText: 'A34', direction: null },
        },
        turns: {
            // Immediate direct turn onto A34
            't-immediate': {
                id: 't-immediate',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: false,
                isJunctionBoxTurn: false,
                segmentPath: [],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            // Native JB path turn across [10, 11] onto B5166 NB (20)
            't-jb-right-b5166': {
                id: 't-jb-right-b5166',
                fromSegmentId: 1,
                toSegmentId: 20,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: true,
                isJunctionBoxTurn: true,
                segmentPath: [10, 11],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            // Regular non-path entry into unnamed crossover (stays in main near-turns list!)
            't-1-to-10': {
                id: 't-1-to-10',
                fromSegmentId: 1,
                toSegmentId: 10,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: false,
                isJunctionBoxTurn: false,
                segmentPath: [],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-10-to-11': {
                id: 't-10-to-11',
                fromSegmentId: 10,
                toSegmentId: 11,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: false,
                isJunctionBoxTurn: false,
                segmentPath: [],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            // The actual right turn at the top of the # two segments ahead (11 -> 20)
            't-actual-right-b5166': {
                id: 't-actual-right-b5166',
                fromSegmentId: 11,
                toSegmentId: 20,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: false,
                isJunctionBoxTurn: false,
                segmentPath: [],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    assert.equal(getFarTurnKind({ isJunctionBoxTurn: true }), 'junction-box');
    assert.equal(getFarTurnKind({ isPathTurn: true }), 'path');
    assert.equal(getFarTurnKind({ isPathTurn: false, isJunctionBoxTurn: false }), null);

    const downstream = findActualDownstreamTurnForPath(
        sdk,
        sdk.DataModel.Segments.getById({ segmentId: 1 }),
        sdk.DataModel.Turns.getById({ turnId: 't-jb-right-b5166' })
    );
    assert.ok(downstream);
    assert.equal(downstream.turn.id, 't-actual-right-b5166');
    assert.equal(downstream.hopsAhead, 2);

    const candidates = getOutgoingTurnCandidates(sdk, [1]);
    // Near/regular turns (immediate A34 + via-unnamed entry) stay in main list; JB path turn is separated
    const near = candidates.filter((c) => !c.isFarTurn);
    const pathTurns = candidates.filter((c) => c.isFarTurn);
    assert.deepEqual(near.map((c) => c.turn.id).sort(), ['t-1-to-10', 't-immediate']);
    assert.deepEqual(pathTurns.map((c) => c.turn.id), ['t-jb-right-b5166']);
    assert.equal(pathTurns[0].farTurnKind, 'junction-box');
    assert.equal(pathTurns[0].hopsAhead, 2);
    assert.equal(pathTurns[0].actualTurn.id, 't-actual-right-b5166');
    assert.equal(pathTurns[0].alreadyFilled, false);

    // User chooses to apply the TIO to the actual downstream turn point (two segments ahead)
    const applied = applyTurnAutofill(sdk, pathTurns[0].actualTurn.id, {
        shield: pathTurns[0].shield,
        destination: 'Wilmslow',
    });
    assert.equal(applied.updated, true);
    assert.equal(updateCalls[0].turnId, 't-actual-right-b5166');
    assert.equal(updateCalls[0].turnGuidance.tts, 'B5166 > Wilmslow');

    // Filling the actual downstream turn marks the JB path card as filled too
    const afterOne = getOutgoingTurnCandidates(sdk, [1]).find((c) => c.turn.id === 't-jb-right-b5166');
    assert.equal(afterOne.actualAlreadyFilled, true);
    assert.equal(afterOne.primaryAlreadyFilled, false);
    assert.equal(afterOne.alreadyFilled, true);
});

test('findActualDownstreamTurnForPath picks the first real turning node in a 4-segment # junction instead of the straight exit segments later', () => {
    const { sdk } = createMockSdk({
        segments: {
            // Westbound approach A555 (E)
            1: { id: 1, primaryStreetId: 10, roadType: 6, geometry: { type: 'LineString', coordinates: [[0.004, 53.35], [0.003, 53.35]] } },
            // Straight internal seg 1 (0deg)
            2: { id: 2, primaryStreetId: 10, roadType: 6, geometry: { type: 'LineString', coordinates: [[0.003, 53.35], [0.002, 53.35]] } },
            // Straight internal seg 2 (0deg)
            3: { id: 3, primaryStreetId: 10, roadType: 6, geometry: { type: 'LineString', coordinates: [[0.002, 53.35], [0.001, 53.35]] } },
            // 90deg RIGHT TURN North (first actual turn point, 2 segs ahead!)
            4: { id: 4, primaryStreetId: null, roadType: 2, geometry: { type: 'LineString', coordinates: [[0.001, 53.35], [0.001, 53.351]] } },
            // Straight North internal seg 4 (0deg)
            5: { id: 5, primaryStreetId: null, roadType: 2, geometry: { type: 'LineString', coordinates: [[0.001, 53.351], [0.001, 53.352]] } },
            // Straight North B5166 exit (0deg, 4 segs ahead)
            6: { id: 6, primaryStreetId: 11, roadType: 2, geometry: { type: 'LineString', coordinates: [[0.001, 53.352], [0.001, 53.353]] } },
        },
        streets: {
            10: { id: 10, name: 'A555 (E)', signType: 1085, signText: 'A555', direction: null },
            11: { id: 11, name: 'B5166 - Styal Rd', signType: 1086, signText: 'B5166', direction: null },
        },
        turns: {
            't-jb': {
                id: 't-jb',
                fromSegmentId: 1,
                toSegmentId: 6,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: true,
                isJunctionBoxTurn: true,
                segmentPath: [2, 3, 4, 5],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-1-2': { id: 't-1-2', fromSegmentId: 1, toSegmentId: 2, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: false, isJunctionBoxTurn: false, segmentPath: [] },
            't-2-3': { id: 't-2-3', fromSegmentId: 2, toSegmentId: 3, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: false, isJunctionBoxTurn: false, segmentPath: [] },
            't-3-4-right': { id: 't-3-4-right', fromSegmentId: 3, toSegmentId: 4, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: false, isJunctionBoxTurn: false, segmentPath: [] },
            't-4-5': { id: 't-4-5', fromSegmentId: 4, toSegmentId: 5, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: false, isJunctionBoxTurn: false, segmentPath: [] },
            't-5-6': { id: 't-5-6', fromSegmentId: 5, toSegmentId: 6, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: false, isJunctionBoxTurn: false, segmentPath: [] },
        },
    });

    const firstTurn = findActualDownstreamTurnForPath(
        sdk,
        sdk.DataModel.Segments.getById({ segmentId: 1 }),
        sdk.DataModel.Turns.getById({ turnId: 't-jb' })
    );
    assert.ok(firstTurn);
    assert.equal(firstTurn.turn.id, 't-3-4-right');
    assert.equal(firstTurn.hopsAhead, 2);
});

test('junction box drops disabled-step path turns, offers straight JB turns in panel only, and deduplicates pink dots to exact left+right count', () => {
    const { sdk } = createMockSdk({
        segments: {
            // A555 (E) westbound approaching # junction
            1: { id: 1, primaryStreetId: 10, roadType: 6, isDrivable: true, length: 100, geometry: { type: 'LineString', coordinates: [[0.004, 53.35], [0.003, 53.35]] } },
            // Unnamed immediate left slip to B5166 SB
            2: { id: 2, primaryStreetId: null, roadType: 6, isDrivable: true, length: 20, geometry: { type: 'LineString', coordinates: [[0.003, 53.35], [0.0025, 53.3495]] } },
            // B5166 SB
            3: { id: 3, primaryStreetId: 11, roadType: 2, isDrivable: true, length: 100, geometry: { type: 'LineString', coordinates: [[0.0025, 53.3495], [0.0025, 53.3485]] } },
            // Internal A555 (E) segments going straight West
            4: { id: 4, primaryStreetId: 10, roadType: 6, isDrivable: true, length: 20, geometry: { type: 'LineString', coordinates: [[0.003, 53.35], [0.002, 53.35]] } },
            5: { id: 5, primaryStreetId: 10, roadType: 6, isDrivable: true, length: 20, geometry: { type: 'LineString', coordinates: [[0.002, 53.35], [0.001, 53.35]] } },
            // A555 (W) continuing straight West
            6: { id: 6, primaryStreetId: 12, roadType: 6, isDrivable: true, length: 100, geometry: { type: 'LineString', coordinates: [[0.001, 53.35], [0, 53.35]] } },
            // B5166 NB turning right North from segment 5
            7: { id: 7, primaryStreetId: 11, roadType: 2, isDrivable: true, length: 100, geometry: { type: 'LineString', coordinates: [[0.001, 53.35], [0.001, 53.351]] } },
        },
        streets: {
            10: { id: 10, name: 'A555 (E)', signType: 1085, signText: 'A555', direction: null },
            11: { id: 11, name: 'B5166 - Styal Rd', signType: 1086, signText: 'B5166', direction: null },
            12: { id: 12, name: 'A555 (W)', signType: 1085, signText: 'A555', direction: null },
        },
        turns: {
            // Immediate allowed left slip (1 -> 2 -> 3)
            't-left-slip': { id: 't-left-slip', fromSegmentId: 1, toSegmentId: 2, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: false, isJunctionBoxTurn: false, segmentPath: [], instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-2-to-3': { id: 't-2-to-3', fromSegmentId: 2, toSegmentId: 3, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: false, isJunctionBoxTurn: false, segmentPath: [], instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            // Direct straight hops inside #
            't-1-to-4': { id: 't-1-to-4', fromSegmentId: 1, toSegmentId: 4, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: false, isJunctionBoxTurn: false, segmentPath: [], instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-4-to-5': { id: 't-4-to-5', fromSegmentId: 4, toSegmentId: 5, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: false, isJunctionBoxTurn: false, segmentPath: [], instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-5-to-6': { id: 't-5-to-6', fromSegmentId: 5, toSegmentId: 6, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: false, isJunctionBoxTurn: false, segmentPath: [], instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-5-to-7': { id: 't-5-to-7', fromSegmentId: 5, toSegmentId: 7, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: false, isJunctionBoxTurn: false, segmentPath: [], instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            // DISABLED direct left turn at internal node (4 -> 3 is RED/disallowed!)
            't-4-to-3-disabled': { id: 't-4-to-3-disabled', fromSegmentId: 4, toSegmentId: 3, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: false, isUTurn: false, isPathTurn: false, isJunctionBoxTurn: false, segmentPath: [], instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            // JB path turn through disabled 4 -> 3 step (must be dropped!)
            't-jb-disabled-left': { id: 't-jb-disabled-left', fromSegmentId: 1, toSegmentId: 3, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: true, isJunctionBoxTurn: true, segmentPath: [4], instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            // JB path turn duplicating left slip (1 -> [2] -> 3)
            't-jb-left-slip': { id: 't-jb-left-slip', fromSegmentId: 1, toSegmentId: 3, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: true, isJunctionBoxTurn: true, segmentPath: [2], instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            // Straight JB path turn onto A555 (W)
            't-jb-straight-a555': { id: 't-jb-straight-a555', fromSegmentId: 1, toSegmentId: 6, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: true, isJunctionBoxTurn: true, segmentPath: [4, 5], instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            // Right JB path turn onto B5166 NB
            't-jb-right-b5166': { id: 't-jb-right-b5166', fromSegmentId: 1, toSegmentId: 7, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: true, isJunctionBoxTurn: true, segmentPath: [4, 5], instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
        },
    });

    const candidates = getOutgoingTurnCandidates(sdk, [1]);
    // Disabled-step JB left turn is dropped; straight A555 JB turn IS offered in Path turns as Straight
    assert.equal(candidates.some((c) => c.turn.id === 't-jb-disabled-left'), false);
    const straightJb = candidates.find((c) => c.turn.id === 't-jb-straight-a555');
    assert.ok(straightJb);
    assert.equal(straightJb.isStraightPathTurn, true);
    assert.equal(straightJb.direction.label, 'Straight');

    // Pink dots on segment 1: ONLY 2 (Left onto B5166 SB deduplicated, Right onto B5166 NB; straight A555 skipped!)
    const seg1Dots = collectMissingTioDotFeatures(sdk, {
        extent: [-0.01, 53.34, 0.01, 53.36],
        zoomLevel: 18,
        isLeftHandTraffic: true,
    }).filter((f) => f.properties.fromSegmentId === 1);
    assert.equal(seg1Dots.length, 2);

    // Filling the actual left slip (t-left-slip) and actual right turn (t-5-to-7) clears BOTH dots and marks JB path cards filled
    assert.equal(applyTurnAutofill(sdk, 't-left-slip', { destination: 'Styal' }).updated, true);
    assert.equal(applyTurnAutofill(sdk, 't-5-to-7', { destination: 'Wilmslow' }).updated, true);

    const seg1DotsAfter = collectMissingTioDotFeatures(sdk, {
        extent: [-0.01, 53.34, 0.01, 53.36],
        zoomLevel: 18,
        isLeftHandTraffic: true,
    }).filter((f) => f.properties.fromSegmentId === 1);
    assert.equal(seg1DotsAfter.length, 0);

    const candidatesAfter = getOutgoingTurnCandidates(sdk, [1]);
    assert.equal(candidatesAfter.find((c) => c.turn.id === 't-jb-left-slip').alreadyFilled, true);
    assert.equal(candidatesAfter.find((c) => c.turn.id === 't-jb-right-b5166').alreadyFilled, true);
});

test('exit sign input adds UK EXIT_SIGN when filled and omits exitSigns when blank, and long unnamed junction-box slip lanes appear as immediate turns', () => {
    const { sdk, updateCalls } = createMockSdk({
        countryId: 235,
        signs: [
            { id: 2050, countryId: 235, type: 'EXIT_SIGN', description: 'UK Exit Sign', minTextLength: 1, maxTextLength: 5 },
        ],
        segments: {
            1: { id: 1, primaryStreetId: 10, roadType: 6, isDrivable: true, length: 120, geometry: { type: 'LineString', coordinates: [[0, 53.35], [0.001, 53.35]] } },
            // 85m unnamed Primary Street left-slip lane inside a junction box
            2: { id: 2, primaryStreetId: null, roadType: 2, isDrivable: true, length: 85, geometry: { type: 'LineString', coordinates: [[0.001, 53.35], [0.0018, 53.3503]] } },
            3: { id: 3, primaryStreetId: 11, roadType: 2, isDrivable: true, length: 120, geometry: { type: 'LineString', coordinates: [[0.0018, 53.3503], [0.0022, 53.3513]] } },
        },
        streets: {
            10: { id: 10, name: 'A555 (E)', signType: 1085, signText: 'A555', direction: null },
            11: { id: 11, name: 'B5166 - Styal Rd', signType: 1086, signText: 'B5166', direction: null },
        },
        turns: {
            't-slip': { id: 't-slip', fromSegmentId: 1, toSegmentId: 2, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: false, isJunctionBoxTurn: false, segmentPath: [], instructionOpCode: 'TURN_LEFT', hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-slip-to-b5166': { id: 't-slip-to-b5166', fromSegmentId: 2, toSegmentId: 3, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: false, isJunctionBoxTurn: false, segmentPath: [], instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
        },
    });

    assert.equal(findDefaultExitSignId(sdk, 1), 2050);

    // 85m unnamed junction-box slip lane with TURN_LEFT override surfaces as an immediate "Left" turn (not Slight left)
    const candidates = getOutgoingTurnCandidates(sdk, [1]);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].turn.id, 't-slip');
    assert.equal(candidates[0].isFarTurn, false);
    assert.equal(candidates[0].shield.signText, 'B5166');
    assert.equal(candidates[0].direction.label, 'Left');
    assert.equal(candidates[0].actualTurn.id, 't-slip');

    // Blank exit sign omits exitSigns and uses standard "shield > destination" TTS
    const blankGuidance = buildTurnGuidance({ turnGuidance: null }, candidates[0].shield, {
        destination: 'Styal',
        exitSign: '   ',
        exitSignId: 2050,
    });
    assert.deepEqual(blankGuidance.exitSigns, []);
    assert.equal(blankGuidance.tts, 'B5166 > Styal');

    // Filled exit sign adds UK EXIT_SIGN and formats TTS as "J<exit> to <road>"
    assert.equal(formatDefaultTts('A444', 'Coventry', '9'), 'J9 to A444');
    assert.equal(formatDefaultTts('A444', '', 'J9'), 'J9 to A444');
    assert.equal(formatDefaultTts('A49', 'Northwich', '10'), 'J10 to A49');

    const applied = applyTurnAutofill(sdk, 't-slip', {
        shield: candidates[0].shield,
        destination: 'Styal',
        exitSign: '12',
    });
    assert.equal(applied.updated, true);
    assert.deepEqual(updateCalls[0].turnGuidance.exitSigns, [{ id: 2050, description: '12' }]);
    assert.equal(updateCalls[0].turnGuidance.tts, 'J12 to B5166');
});

test('dual-carriageway U-turn through an unnamed median gap back onto the opposite carriageway of the same road is skipped', () => {
    const { sdk } = createMockSdk({
        segments: {
            // A555 Eastbound
            1: { id: 1, primaryStreetId: 10, roadType: 6, isTwoWay: false, isDrivable: true, length: 120, geometry: { type: 'LineString', coordinates: [[0, 53.35], [0.002, 53.35]] } },
            // Short unnamed central-reservation crossover going South
            2: { id: 2, primaryStreetId: null, roadType: 2, isTwoWay: false, isDrivable: true, length: 12, geometry: { type: 'LineString', coordinates: [[0.002, 53.35], [0.002, 53.3499]] } },
            // A555 Westbound (opposite carriageway, ~180deg U-turn)
            3: { id: 3, primaryStreetId: 10, roadType: 6, isTwoWay: false, isDrivable: true, length: 120, geometry: { type: 'LineString', coordinates: [[0.002, 53.3499], [0, 53.3499]] } },
        },
        streets: {
            10: { id: 10, name: 'A555 - Ringway Rd W', signType: 1085, signText: 'A555', direction: null },
        },
        turns: {
            't-eb-to-gap': { id: 't-eb-to-gap', fromSegmentId: 1, toSegmentId: 2, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: false, isJunctionBoxTurn: false, segmentPath: [], instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-gap-to-wb': { id: 't-gap-to-wb', fromSegmentId: 2, toSegmentId: 3, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, isPathTurn: false, isJunctionBoxTurn: false, segmentPath: [], instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
        },
    });

    assert.deepEqual(getOutgoingTurnCandidates(sdk, [1]), []);
    assert.deepEqual(
        collectMissingTioDotFeatures(sdk, {
            extent: [-0.01, 53.34, 0.01, 53.36],
            zoomLevel: 18,
            isLeftHandTraffic: true,
        }).filter((f) => f.properties.fromSegmentId === 1),
        []
    );
});

test('off-ramp leading to a multi-exit roundabout (e.g. M56 J10 -> Stretton Roundabout) offers selectable exit shields and prefills J-exit', () => {
    const cosLat = Math.cos((53.33 * Math.PI) / 180);
    const makeWestRay = (degLeft) => {
        const rad = (degLeft * Math.PI) / 180;
        // Westbound base vector is (-1, 0); left (South) is -y.
        return [-(Math.cos(rad) * 0.001) / cosLat, -Math.sin(rad) * 0.001];
    };
    const [dxCont, dyCont] = makeWestRay(2.45);
    const [dxRamp, dyRamp] = makeWestRay(18.96);

    const { sdk, updateCalls } = createMockSdk({
        countryId: 235,
        signs: [
            { id: 2050, countryId: 235, type: 'EXIT_SIGN', description: 'UK Exit', minTextLength: 1, maxTextLength: 5 },
        ],
        segments: {
            // M56 (W) approaching J10
            1: { id: 1, primaryStreetId: 10, roadType: 3, isDrivable: true, geometry: { type: 'LineString', coordinates: [[0.004, 53.33], [0.003, 53.33]] } },
            // M56 (W) continuing straight (2.45deg)
            2: { id: 2, primaryStreetId: 10, roadType: 3, isDrivable: true, geometry: { type: 'LineString', coordinates: [[0.003, 53.33], [0.003 + dxCont, 53.33 + dyCont]] } },
            // Off-ramp "J10 to A49" diverging 18.96deg left
            3: { id: 3, primaryStreetId: 11, roadType: 4, isDrivable: true, geometry: { type: 'LineString', coordinates: [[0.003, 53.33], [0.003 + dxRamp, 53.33 + dyRamp]] } },
            // Stretton Roundabout ring segments (junctionId 1010)
            4: { id: 4, primaryStreetId: null, roadType: 6, junctionId: 1010, isDrivable: true, geometry: { type: 'LineString', coordinates: [[0.002, 53.329], [0.0015, 53.329]] } },
            5: { id: 5, primaryStreetId: null, roadType: 6, junctionId: 1010, isDrivable: true, geometry: { type: 'LineString', coordinates: [[0.0015, 53.329], [0.0015, 53.3295]] } },
            // Exits from Stretton Roundabout: A49, A559, and M56 (same road as fromSegment)
            6: { id: 6, primaryStreetId: 12, roadType: 6, junctionId: null, isDrivable: true, geometry: { type: 'LineString', coordinates: [[0.0015, 53.329], [0.001, 53.328]] } },
            7: { id: 7, primaryStreetId: 13, roadType: 7, junctionId: null, isDrivable: true, geometry: { type: 'LineString', coordinates: [[0.002, 53.329], [0.0022, 53.328]] } },
            8: { id: 8, primaryStreetId: 10, roadType: 3, junctionId: null, isDrivable: true, geometry: { type: 'LineString', coordinates: [[0.0015, 53.3295], [0.0025, 53.3305]] } },
        },
        streets: {
            10: { id: 10, name: 'M56 (W)', signType: 1084, signText: 'M56', direction: null },
            11: { id: 11, name: 'J10 to A49', signType: null, signText: null, direction: null },
            12: { id: 12, name: 'A49 - Tarporley Rd', signType: 1085, signText: 'A49', direction: null },
            13: { id: 13, name: 'A559', signType: 1086, signText: 'A559', direction: null },
        },
        turns: {
            't-m56-straight': { id: 't-m56-straight', fromSegmentId: 1, toSegmentId: 2, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-m56-to-j10': { id: 't-m56-to-j10', fromSegmentId: 1, toSegmentId: 3, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-j10-to-rb': { id: 't-j10-to-rb', fromSegmentId: 3, toSegmentId: 4, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-rb-to-a559': { id: 't-rb-to-a559', fromSegmentId: 4, toSegmentId: 7, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-rb-to-a49': { id: 't-rb-to-a49', fromSegmentId: 5, toSegmentId: 6, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-rb-to-m56': { id: 't-rb-to-m56', fromSegmentId: 5, toSegmentId: 8, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
        },
    });

    assert.deepEqual(
        extractRampHintInfo(sdk, [sdk.DataModel.Segments.getById({ segmentId: 3 })]),
        { hintedRoadNumber: 'A49', hintedExitNumber: '10' }
    );

    const rbShields = collectRoundaboutExitShields(sdk, 1010, sdk.DataModel.Segments.getById({ segmentId: 1 }), 'A49');
    assert.deepEqual(rbShields.map((e) => e.shield.signText), ['A49', 'A559']);

    const candidates = getOutgoingTurnCandidates(sdk, [1]);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].turn.id, 't-m56-to-j10');
    assert.equal(candidates[0].viaType, 'ramp-roundabout');
    assert.equal(candidates[0].shield.signText, 'A49');
    assert.equal(candidates[0].hintedExitNumber, '10');
    assert.deepEqual(candidates[0].availableShields.map((s) => s.signText), ['A49', 'A559']);

    // Applying with chosen A49 shield + J10 exit produces "J10 to A49"
    const res = applyTurnAutofill(sdk, 't-m56-to-j10', {
        shield: candidates[0].availableShields[0],
        destination: 'Northwich',
        towards: 'Warrington',
        exitSign: '10',
    });
    assert.equal(res.updated, true);
    assert.deepEqual(updateCalls[0].turnGuidance, {
        exitSigns: [{ id: 2050, description: '10' }],
        towards: ['Warrington'],
        visualInstruction: [{ id: 1085, signText: 'A49', direction: 'Northwich' }],
        tts: 'J10 to A49',
    });
});

test('right turn via unnamed crossover keeps Right direction even when downstream target segment has reversed geometry orientation', () => {
    // Reproduces A4123 (S) heading SE turning 52deg right into an unnamed crossover (A->B South)
    // which connects straight onto A4037 - Tipton Rd whose geometry is stored B->A (toSegmentFwd: false).
    const { sdk } = createMockSdk({
        segments: {
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.0821, 52.521], [-2.08, 52.52]] }, // ~52deg SE
            },
            2: {
                id: 2,
                primaryStreetId: null, // short unnamed crossover heading South (A->B)
                roadType: 7,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.08, 52.52], [-2.08, 52.51985]] }, // South
            },
            3: {
                id: 3,
                primaryStreetId: 11, // A4037 - Tipton Rd stored Northward (South->North), travelled B->A (South)
                roadType: 7,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.08, 52.518], [-2.08, 52.51985]] }, // B->A is South
            },
            4: {
                id: 4,
                primaryStreetId: 12, // A4037 - Dudley Rd heading North (127deg left)
                roadType: 7,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.08, 52.52], [-2.08, 52.5215]] }, // North
            },
        },
        streets: {
            10: { id: 10, name: 'A4123 (S) - Birmingham New Rd', signType: 1085, signText: 'A4123', direction: null },
            11: { id: 11, name: 'A4037 - Tipton Rd', signType: 1086, signText: 'A4037', direction: null },
            12: { id: 12, name: 'A4037 - Dudley Rd', signType: 1086, signText: 'A4037', direction: null },
        },
        turns: {
            't-right-unnamed': {
                id: 't-right-unnamed',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true, // unnamed crossover travelled A->B (South)
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-unnamed-to-tipton': {
                id: 't-unnamed-to-tipton',
                fromSegmentId: 2,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: false, // Tipton Rd travelled B->A (South) - opposite boolean to t-right-unnamed!
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-left-dudley': {
                id: 't-left-dudley',
                fromSegmentId: 1,
                toSegmentId: 4,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    const candidates = getOutgoingTurnCandidates(sdk, [1]);
    const tipton = candidates.find((c) => c.targetSegmentId === 3);
    const dudley = candidates.find((c) => c.targetSegmentId === 4);

    assert.ok(tipton, 'expected A4037 - Tipton Rd candidate via unnamed crossover');
    assert.equal(tipton.direction.label, 'Right');
    assert.equal(tipton.direction.arrow, '↱');

    assert.ok(dudley, 'expected A4037 - Dudley Rd left turn candidate');
    assert.equal(dudley.direction.label, 'Left');
    assert.equal(dudley.direction.arrow, '↰');
});

test('minor alignment bend (~31deg) into an unnamed crossover resolves the downstream ~110deg right turn as Right and targets that turn', () => {
    // Reproduces A4126 - Rookery Rd heading South entering an unnamed crossover at ~31deg left,
    // followed by a ~110deg right turn onto A4123 (N) - Birmingham New Rd heading NW.
    const { sdk } = createMockSdk({
        segments: {
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 7,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.11, 52.572], [-2.1098, 52.571]] }, // ~South
            },
            2: {
                id: 2,
                primaryStreetId: null, // short unnamed crossover angled ~31deg left (SSE)
                roadType: 7,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.1098, 52.571], [-2.10945, 52.5707]] }, // ~31deg left of South
            },
            3: {
                id: 3,
                primaryStreetId: 11, // A4123 (N) heading WNW (~125deg right from crossover)
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.10945, 52.5707], [-2.1115, 52.5709]] }, // WNW
            },
            4: {
                id: 4,
                primaryStreetId: 12, // A4123 (S) heading SE (~65deg left from Rookery Rd)
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.1098, 52.571], [-2.108, 52.5703]] }, // SE
            },
        },
        streets: {
            10: { id: 10, name: 'A4126 - Rookery Rd', signType: 1086, signText: 'A4126', direction: null },
            11: { id: 11, name: 'A4123 (N) - Birmingham New Rd', signType: 1085, signText: 'A4123', direction: null },
            12: { id: 12, name: 'A4123 (S) - Birmingham New Rd', signType: 1085, signText: 'A4123', direction: null },
        },
        turns: {
            't-rookery-to-unnamed': {
                id: 't-rookery-to-unnamed',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-unnamed-to-a4123n': {
                id: 't-unnamed-to-a4123n',
                fromSegmentId: 2,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-rookery-to-a4123s': {
                id: 't-rookery-to-a4123s',
                fromSegmentId: 1,
                toSegmentId: 4,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    const candidates = getOutgoingTurnCandidates(sdk, [1]);
    const a4123n = candidates.find((c) => c.targetSegmentId === 3);
    const a4123s = candidates.find((c) => c.targetSegmentId === 4);

    assert.ok(a4123n, 'expected A4123 (N) candidate via unnamed crossover');
    assert.equal(a4123n.direction.label, 'Right');
    assert.equal(a4123n.direction.arrow, '↱');
    assert.equal(a4123n.actualTurn.id, 't-unnamed-to-a4123n');
    assert.equal(a4123n.hopsAhead, 1);

    assert.ok(a4123s, 'expected A4123 (S) direct left turn candidate');
    assert.equal(a4123s.direction.label, 'Left');
    assert.equal(a4123s.direction.arrow, '↰');
});

test('shallow same-road continuation (~10deg) is skipped even when a different road peels off at a straighter angle (~2.4deg)', () => {
    // Reproduces A4150 -> A4150 (~10deg right toward roundabout) vs A4150 -> A449 (~2.4deg straight bypass)
    const { sdk } = createMockSdk({
        segments: {
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.129, 52.58], [-2.13, 52.58]] }, // West
            },
            2: {
                id: 2,
                primaryStreetId: 11, // A449 - Penn Rd (~2.4deg left of West)
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.13, 52.58], [-2.131, 52.57997]] },
            },
            3: {
                id: 3,
                primaryStreetId: 10, // A4150 - Ring Road St. John's (~10deg right of West)
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.13, 52.58], [-2.131, 52.58011]] },
            },
        },
        streets: {
            10: { id: 10, name: "A4150 - Ring Road St. John's", signType: 1085, signText: 'A4150', direction: null },
            11: { id: 11, name: 'A449 - Penn Rd', signType: 1085, signText: 'A449', direction: null },
        },
        turns: {
            't-to-a449': {
                id: 't-to-a449',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-to-a4150': {
                id: 't-to-a4150',
                fromSegmentId: 1,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    const candidates = getOutgoingTurnCandidates(sdk, [1]);
    assert.deepEqual(candidates.map((c) => c.shield.signText), ['A449']);
    assert.equal(candidates[0].direction.label, 'Slight left');
    assert.equal(candidates[0].direction.arrow, '↖');

    const dots = collectMissingTioDotFeatures(sdk, { zoomLevel: 18 });
    assert.deepEqual(dots.map((f) => f.properties.turnId), ['t-to-a449']);
});

test('findSuggestedTurnGuidance ignores TIOs on shared unnamed crossover for other roads (e.g. B5011 when turning right onto A5)', () => {
    const { sdk } = createMockSdk({
        segments: {
            // Selected road heading South into node B
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-1.94, 52.662], [-1.94, 52.661]] }, // South
            },
            // Short unnamed central-reservation crossover heading South
            2: {
                id: 2,
                primaryStreetId: null,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-1.94, 52.661], [-1.94, 52.66085]] }, // South
            },
            // A5 - Watling St westbound (target of the right turn from unnamed crossover)
            3: {
                id: 3,
                primaryStreetId: 11,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-1.94, 52.66085], [-1.942, 52.66085]] }, // West
            },
            // A5 - Watling St eastbound entering node B from the West (turns right into unnamed crossover for B5011)
            4: {
                id: 4,
                primaryStreetId: 11,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-1.942, 52.661], [-1.94, 52.661]] }, // East
            },
            // B5011 - Chase Rd continuing South from unnamed crossover
            5: {
                id: 5,
                primaryStreetId: 12,
                roadType: 2,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-1.94, 52.66085], [-1.94, 52.659]] }, // South
            },
        },
        streets: {
            10: { id: 10, name: 'A452 - Chester Rd', signType: 1085, signText: 'A452', direction: null },
            11: { id: 11, name: 'A5 - Watling St', signType: 1085, signText: 'A5', direction: null },
            12: { id: 12, name: 'B5011 - Chase Rd', signType: 1086, signText: 'B5011', direction: null },
        },
        turns: {
            // Selected segment going straight South into unnamed crossover
            't-entry-unnamed': {
                id: 't-entry-unnamed',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            // Right turn from unnamed crossover onto A5 westbound
            't-unnamed-right-a5': {
                id: 't-unnamed-right-a5',
                fromSegmentId: 2,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            // Straight from unnamed crossover onto B5011 southbound
            't-unnamed-straight-b5011': {
                id: 't-unnamed-straight-b5011',
                fromSegmentId: 2,
                toSegmentId: 5,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            // A5 eastbound turning right into unnamed crossover with a B5011 (Brownhills) TIO!
            't-a5-to-unnamed-b5011': {
                id: 't-a5-to-unnamed-b5011',
                fromSegmentId: 4,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: true,
                hasCustomTTS: true,
                turnGuidance: {
                    exitSigns: [],
                    towards: [],
                    visualInstruction: [{ id: 1086, signText: 'B5011', direction: 'Brownhills' }],
                    tts: 'B5011 > Brownhills',
                },
            },
        },
    });

    const candidates = getOutgoingTurnCandidates(sdk, [1]);
    const a5Right = candidates.find((c) => c.targetSegmentId === 3);
    assert.ok(a5Right, 'expected A5 right-turn candidate via unnamed crossover');
    assert.equal(a5Right.direction.label, 'Right');
    assert.equal(a5Right.actualTurn.id, 't-unnamed-right-a5');
    // Must NOT pull B5011 (Brownhills) from the unrelated turn into the unnamed crossover
    assert.equal(a5Right.suggestion, null);
});

test('multi-segment selection suppresses turn suggestions and Street View helper targets approach toward segment end', async () => {
    const { sdk, streetViewOpenCalls } = createMockSdk({
        segments: {
            // One-way A->B heading North (~111m long)
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                isAtoB: true,
                isBtoA: false,
                isTwoWay: false,
                geometry: { type: 'LineString', coordinates: [[-2.0, 52.5], [-2.0, 52.501]] },
            },
            // One-way B->A heading South (~111m long)
            2: {
                id: 2,
                primaryStreetId: 10,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                isAtoB: false,
                isBtoA: true,
                isTwoWay: false,
                geometry: { type: 'LineString', coordinates: [[-2.001, 52.5], [-2.001, 52.501]] },
            },
            // Target road heading East
            3: {
                id: 3,
                primaryStreetId: 11,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.0, 52.501], [-1.999, 52.501]] },
            },
        },
        streets: {
            10: { id: 10, name: 'A449', signType: 1085, signText: 'A449', direction: null },
            11: { id: 11, name: 'A5', signType: 1085, signText: 'A5', direction: null },
        },
        turns: {
            't-1-to-3': {
                id: 't-1-to-3',
                fromSegmentId: 1,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    // Single segment returns turn candidate; multiple selected segments return none
    assert.equal(getOutgoingTurnCandidates(sdk, [1]).length, 1);
    assert.deepEqual(getOutgoingTurnCandidates(sdk, [1, 2]), []);

    // One-way A->B segment heading North: end of segment is Node B (-2.0, 52.501), heading ~0deg
    const seg1 = sdk.DataModel.Segments.getById({ segmentId: 1 });
    const target1 = computeSegmentStreetViewTarget(seg1);
    assert.equal(target1.fwd, true);
    assert.deepEqual(target1.lonLat, { lon: -2.0, lat: 52.501 });
    assert.ok(target1.heading < 1 || target1.heading > 359, `expected North heading (~0), got ${target1.heading}`);

    // One-way B->A segment heading South: end of segment is Node A (-2.001, 52.5), heading ~180deg
    const seg2 = sdk.DataModel.Segments.getById({ segmentId: 2 });
    const target2 = computeSegmentStreetViewTarget(seg2);
    assert.equal(target2.fwd, false);
    assert.deepEqual(target2.lonLat, { lon: -2.001, lat: 52.5 });
    assert.ok(Math.abs(target2.heading - 180) < 1, `expected South heading (~180), got ${target2.heading}`);

    // openStreetViewForSegment invokes sdk.StreetView.open with lonLat and radius
    const res = await openStreetViewForSegment(sdk, seg1);
    assert.equal(res.opened, true);
    assert.equal(streetViewOpenCalls.length, 1);
    assert.deepEqual(streetViewOpenCalls[0].lonLat, target1.lonLat);
    assert.equal(streetViewOpenCalls[0].radius, 50);
});

test('35.8deg exit-left slip lane past straight continuation targets the entry turn rather than a downstream 42.4deg single-option merge', () => {
    // Reproduces A555 (W) -> 35.82deg left unnamed slip lane (past 0.9deg straight continuation)
    // followed by a 42.44deg single-option merge onto B5166 - Styal Rd.
    const cosLat = Math.cos((53.36 * Math.PI) / 180);
    const makeRay = (startLon, startLat, bearingDeg, lenM) => {
        const rad = (bearingDeg * Math.PI) / 180;
        const dLat = (lenM * Math.cos(rad)) / 111320;
        const dLon = (lenM * Math.sin(rad)) / (111320 * cosLat);
        return [startLon + dLon, startLat + dLat];
    };

    const nodeA = [-2.24, 53.36];
    const startA555 = makeRay(nodeA[0], nodeA[1], 130, 80); // incoming bearing 310deg (NW)
    const straightEnd = makeRay(nodeA[0], nodeA[1], 310.9, 60); // 0.9deg straight
    const slipMid = makeRay(nodeA[0], nodeA[1], 274.2, 25); // 35.8deg left off 310deg
    const nodeB = makeRay(slipMid[0], slipMid[1], 240, 25); // curving SW into node B
    const b5166End = makeRay(nodeB[0], nodeB[1], 197.6, 60); // 42.4deg left single-option merge

    const { sdk } = createMockSdk({
        segments: {
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [startA555, nodeA] },
            },
            2: {
                id: 2,
                primaryStreetId: 10, // straight continuation A555 (W)
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [nodeA, straightEnd] },
            },
            3: {
                id: 3,
                primaryStreetId: null, // unnamed left-turn slip lane
                roadType: 2,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [nodeA, slipMid, nodeB] },
            },
            4: {
                id: 4,
                primaryStreetId: 11, // B5166 - Styal Rd
                roadType: 2,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [nodeB, b5166End] },
            },
        },
        streets: {
            10: { id: 10, name: 'A555 (W)', signType: 1085, signText: 'A555', direction: null },
            11: { id: 11, name: 'B5166 - Styal Rd', signType: 1086, signText: 'B5166', direction: null },
        },
        turns: {
            't-a555-straight': {
                id: 't-a555-straight',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-a555-to-slip': {
                id: 't-a555-to-slip',
                fromSegmentId: 1,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-slip-to-b5166': {
                id: 't-slip-to-b5166',
                fromSegmentId: 3,
                toSegmentId: 4,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    const candidates = getOutgoingTurnCandidates(sdk, [1]);
    const b5166 = candidates.find((c) => c.targetSegmentId === 4);
    assert.ok(b5166, 'expected B5166 candidate via unnamed slip lane');
    assert.equal(b5166.turn.id, 't-a555-to-slip');
    assert.equal(b5166.actualTurn.id, 't-a555-to-slip');
    assert.equal(b5166.hopsAhead, 0);
});

test('non-roundabout manual path turns (isPathTurn without junction box) are detected and target the downstream turn point', () => {
    // Reproduces A665 - Cheetham Hill Rd (no JB) with manual Path Turns Exits:
    // straight onto A665 and right onto A6010 - Queens Rd through a named middle A665 segment.
    const { sdk } = createMockSdk({
        segments: {
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.238, 53.503], [-2.238, 53.502]] }, // South
            },
            2: {
                id: 2,
                primaryStreetId: 10, // named middle A665 segment (not unnamed, not a roundabout)
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.238, 53.502], [-2.238, 53.5017]] }, // South
            },
            3: {
                id: 3,
                primaryStreetId: 10, // A665 continuing South
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.238, 53.5017], [-2.238, 53.5005]] }, // South
            },
            4: {
                id: 4,
                primaryStreetId: 11, // A6010 - Queens Rd heading WSW (~65deg right)
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.238, 53.5017], [-2.2395, 53.5013]] }, // WSW
            },
        },
        streets: {
            10: { id: 10, name: 'A665 - Cheetham Hill Rd', signType: 1085, signText: 'A665', direction: null },
            11: { id: 11, name: 'A6010 - Queens Rd', signType: 1085, signText: 'A6010', direction: null },
        },
        turns: {
            // Direct step 0: straight South onto middle A665
            't-1-to-2': {
                id: 't-1-to-2',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: false,
                isJunctionBoxTurn: false,
                segmentPath: [],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            // Direct step 1a: straight South onto A665
            't-2-to-3': {
                id: 't-2-to-3',
                fromSegmentId: 2,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: false,
                isJunctionBoxTurn: false,
                segmentPath: [],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            // Direct step 1b: right turn onto A6010 - Queens Rd (the actual turn point)
            't-2-to-4': {
                id: 't-2-to-4',
                fromSegmentId: 2,
                toSegmentId: 4,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: false,
                isJunctionBoxTurn: false,
                segmentPath: [],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            // Manual Path Turn straight onto A665
            't-path-a665': {
                id: 't-path-a665',
                fromSegmentId: 1,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: true,
                isJunctionBoxTurn: false,
                segmentPath: [2],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            // Manual Path Turn right onto A6010 - Queens Rd
            't-path-a6010': {
                id: 't-path-a6010',
                fromSegmentId: 1,
                toSegmentId: 4,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: true,
                isJunctionBoxTurn: false,
                segmentPath: [2],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    assert.equal(isExcludedPathTurn(sdk, sdk.DataModel.Turns.getById({ turnId: 't-path-a6010' })), false);

    const candidates = getOutgoingTurnCandidates(sdk, [1]);
    const pathRight = candidates.find((c) => c.turn.id === 't-path-a6010');
    assert.ok(pathRight, 'expected manual Path Turn onto A6010 - Queens Rd');
    assert.equal(pathRight.isFarTurn, true);
    assert.equal(pathRight.farTurnKind, 'path');
    assert.equal(pathRight.direction.label, 'Right');
    assert.equal(pathRight.actualTurn.id, 't-2-to-4');
    assert.equal(pathRight.hopsAhead, 1);

    // Filling the actual turn point marks the manual Path Turn as filled too
    const filled = applyTurnAutofill(sdk, pathRight.actualTurn.id, { destination: 'Ancoats' });
    assert.equal(filled.updated, true);
    const after = getOutgoingTurnCandidates(sdk, [1]).find((c) => c.turn.id === 't-path-a6010');
    assert.equal(after.alreadyFilled, true);
});

test('applyTurnAutofill supports overwriting an already-filled turn when allowOverwrite is true and clearing towards', () => {
    const { sdk, updateCalls } = createMockSdk({
        signs: [{ id: 2050, countryId: 235, type: 'EXIT_SIGN', description: 'UK Exit' }],
        segments: {
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 3,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.25, 53.4], [-2.25, 53.401]] },
            },
            2: {
                id: 2,
                primaryStreetId: 11,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.25, 53.401], [-2.251, 53.401]] },
            },
        },
        streets: {
            10: { id: 10, name: 'M56', signType: 1084, signText: 'M56', direction: null },
            11: { id: 11, name: 'A5103 - Princess Pkwy', signType: 1085, signText: 'A5103', direction: null },
        },
        turns: {
            't-exit': {
                id: 't-exit',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: true,
                hasCustomTTS: true,
                turnGuidance: {
                    exitSigns: [{ id: 2050, description: '3' }],
                    towards: ['Wythenshawe'],
                    visualInstruction: [{ id: 1085, signText: 'A5103', direction: 'Manchester' }],
                    tts: 'J3 to A5103',
                },
            },
        },
    });

    // Default call still skips already-filled turns
    assert.deepEqual(applyTurnAutofill(sdk, 't-exit', { destination: 'City Centre' }), {
        updated: false,
        reason: 'already-filled',
    });
    assert.equal(updateCalls.length, 0);

    // Interactive edit with allowOverwrite updates destination, exitSign, and clears towards when passed ''
    const updated = applyTurnAutofill(sdk, 't-exit', {
        destination: 'City Centre',
        towards: '',
        exitSign: '3A',
        allowOverwrite: true,
    });
    assert.equal(updated.updated, true);
    assert.deepEqual(updateCalls[0].turnGuidance, {
        exitSigns: [{ id: 2050, description: '3A' }],
        towards: [],
        visualInstruction: [{ id: 1085, signText: 'A5103', direction: 'City Centre' }],
        tts: 'J3A to A5103',
    });
});

test('exit sign number is only prefilled when turning ONTO a ramp from a non-ramp, not when already on a ramp', () => {
    const { sdk } = createMockSdk({
        segments: {
            // Selected segment is ALREADY a ramp named "J9 to A5081"
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 4,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.35, 53.47], [-2.35, 53.469]] }, // South
            },
            // Downstream ramp segment also named "J9 to A5081" turning left
            2: {
                id: 2,
                primaryStreetId: 10,
                roadType: 4,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.35, 53.469], [-2.349, 53.469]] }, // East (90deg left)
            },
            // Target road A5081 - Park Way
            3: {
                id: 3,
                primaryStreetId: 11,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.349, 53.469], [-2.348, 53.469]] }, // East
            },
        },
        streets: {
            10: { id: 10, name: 'J9 to A5081', signType: null, signText: null, direction: null },
            11: { id: 11, name: 'A5081 - Park Way', signType: 1085, signText: 'A5081', direction: null },
        },
        turns: {
            't-ramp-left': {
                id: 't-ramp-left',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-ramp-to-a5081': {
                id: 't-ramp-to-a5081',
                fromSegmentId: 2,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    const candidates = getOutgoingTurnCandidates(sdk, [1]);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].shield.signText, 'A5081');
    assert.equal(candidates[0].hintedExitNumber, null);
});

test('collectMissingTioDotFeatures deduplicates JB/path turns that share the same actual turn point or pass through a non-path turn target', () => {
    // Reproduces A580 / Carr Mill Rd junction box:
    // - Left direct turn onto A580 EB (seg 2)
    // - Right via-unnamed turn onto A580 WB inside JB (seg 4, actual turn: seg 3 -> seg 4)
    // - JB path turn continuing past seg 4 onto A580 WB outside JB (seg 5, same actual turn: seg 3 -> seg 4)
    // Should produce strictly 2 pink dots on seg 1, not 3.
    const { sdk } = createMockSdk({
        segments: {
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 7,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.71, 53.472], [-2.71, 53.471]] }, // South
            },
            2: {
                id: 2,
                primaryStreetId: 11, // A580 EB (90deg left)
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.71, 53.471], [-2.708, 53.471]] }, // East
            },
            3: {
                id: 3,
                primaryStreetId: null, // short unnamed vertical crossover inside JB
                roadType: 7,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.71, 53.471], [-2.71, 53.4708]] }, // South
            },
            4: {
                id: 4,
                primaryStreetId: 11, // A580 WB segment inside JB (90deg right from seg 3)
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.71, 53.4708], [-2.711, 53.4708]] }, // West
            },
            5: {
                id: 5,
                primaryStreetId: 11, // A580 WB segment outside JB (straight west from seg 4)
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.711, 53.4708], [-2.713, 53.4708]] }, // West
            },
        },
        streets: {
            10: { id: 10, name: 'A571 - Carr Mill Rd', signType: 1086, signText: 'A571', direction: null },
            11: { id: 11, name: 'A580 - East Lancashire Rd', signType: 1085, signText: 'A580', direction: null },
        },
        turns: {
            // Put JB path turn FIRST in iteration order to verify order-independence
            't-jb-right-a580-wb': {
                id: 't-jb-right-a580-wb',
                fromSegmentId: 1,
                toSegmentId: 5,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: true,
                isJunctionBoxTurn: true,
                segmentPath: [3, 4],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-left-a580-eb': {
                id: 't-left-a580-eb',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: false,
                isJunctionBoxTurn: false,
                segmentPath: [],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-straight-unnamed': {
                id: 't-straight-unnamed',
                fromSegmentId: 1,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: false,
                isJunctionBoxTurn: false,
                segmentPath: [],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-unnamed-right-a580-wb': {
                id: 't-unnamed-right-a580-wb',
                fromSegmentId: 3,
                toSegmentId: 4,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: false,
                isJunctionBoxTurn: false,
                segmentPath: [],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-a580-wb-straight': {
                id: 't-a580-wb-straight',
                fromSegmentId: 4,
                toSegmentId: 5,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: false,
                isJunctionBoxTurn: false,
                segmentPath: [],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    const seg1Dots = collectMissingTioDotFeatures(sdk, {
        extent: [-2.72, 53.46, -2.7, 53.48],
        zoomLevel: 18,
        isLeftHandTraffic: true,
    }).filter((f) => f.properties.fromSegmentId === 1);

    assert.equal(seg1Dots.length, 2);
    assert.deepEqual(
        seg1Dots.map((f) => f.properties.turnId).sort(),
        ['t-left-a580-eb', 't-straight-unnamed']
    );
});

test('two-way TOTSO left turn via unnamed slip lane onto the same road turning ~90deg (e.g. A617 Pleasley) is detected', () => {
    const { sdk } = createMockSdk({
        segments: {
            // A617 two-way Major Highway heading NE into node B
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 6,
                isTwoWay: true,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-1.236, 53.165], [-1.2355, 53.1655]] }, // NE
            },
            // Straight ahead continuation (6.8deg) onto another street
            2: {
                id: 2,
                primaryStreetId: 12,
                roadType: 6,
                isTwoWay: true,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-1.2355, 53.1655], [-1.235, 53.166]] }, // NE
            },
            // Unnamed ("No street") left-turn slip lane curving ~55deg left then merging NW (~50m)
            3: {
                id: 3,
                primaryStreetId: null,
                roadType: 6,
                isTwoWay: false,
                junctionId: null,
                isDrivable: true,
                length: 55,
                geometry: {
                    type: 'LineString',
                    coordinates: [
                        [-1.2355, 53.1655],
                        [-1.2357, 53.1659],
                        [-1.2361, 53.1661],
                    ],
                },
            },
            // A617 - Chesterfield Rd N (two-way Major Highway heading NW, ~90deg left of seg 1)
            4: {
                id: 4,
                primaryStreetId: 11,
                roadType: 6,
                isTwoWay: true,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-1.2361, 53.1661], [-1.2371, 53.1666]] }, // NW
            },
        },
        streets: {
            10: { id: 10, name: 'A617', signType: 1085, signText: 'A617', direction: null },
            11: { id: 11, name: 'A617 - Chesterfield Rd N', signType: 1085, signText: 'A617', direction: null },
            12: { id: 12, name: 'B6417', signType: 1086, signText: 'B6417', direction: null },
        },
        turns: {
            't-straight': {
                id: 't-straight',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-left-unnamed-slip': {
                id: 't-left-unnamed-slip',
                fromSegmentId: 1,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-slip-to-a617': {
                id: 't-slip-to-a617',
                fromSegmentId: 3,
                toSegmentId: 4,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    const candidates = getOutgoingTurnCandidates(sdk, [1]);
    const a617Left = candidates.find((c) => c.turn.id === 't-left-unnamed-slip');
    assert.ok(a617Left, 'expected A617 TOTSO left turn via unnamed slip lane');
    assert.equal(a617Left.shield.signText, 'A617');
    assert.equal(a617Left.viaType, 'unnamed');
    assert.equal(a617Left.actualTurn.id, 't-left-unnamed-slip');
    assert.equal(a617Left.hopsAhead, 0);

    // Also works when the two-way road continues < 45deg left (shallow TOTSO) OR ~155deg sharp left (hairpin TOTSO)
    for (const targetCoords of [
        [[-1.2361, 53.1661], [-1.2361, 53.1671]], // ~30deg left of NE (shallow TOTSO < 45deg)
        [[-1.2361, 53.1661], [-1.2371, 53.1654]], // ~155deg sharp left of NE (hairpin TOTSO)
    ]) {
        sdk.DataModel.Segments.getById({ segmentId: 4 }).geometry.coordinates = targetCoords;
        const cands = getOutgoingTurnCandidates(sdk, [1]);
        assert.ok(
            cands.some((c) => c.turn.id === 't-left-unnamed-slip' && c.shield.signText === 'A617'),
            `expected A617 TOTSO to remain detected for target ${JSON.stringify(targetCoords)}`
        );
    }
});

test('single highway off-ramp reaching a roundabout and direct branches to the same/crossing roads produces one deduplicated card and filters same-road shields', () => {
    const { sdk, updateCalls } = createMockSdk({
        countryId: 235,
        signs: [
            { id: 2050, countryId: 235, type: 'EXIT_SIGN', description: 'UK Exit', minTextLength: 1, maxTextLength: 5 },
        ],
        segments: {
            // M66 (N) approaching J2
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 3,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.27, 53.59], [-2.27, 53.591]] },
            },
            // M66 (N) continuing straight
            2: {
                id: 2,
                primaryStreetId: 10,
                roadType: 3,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.27, 53.591], [-2.27, 53.592]] },
            },
            // Off-ramp "J2 to A58" diverging ~25deg left
            3: {
                id: 3,
                primaryStreetId: 11,
                roadType: 4,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.27, 53.591], [-2.2708, 53.592]] },
            },
            // Branching ramp segment reaching direct exits
            4: {
                id: 4,
                primaryStreetId: 11,
                roadType: 4,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.2708, 53.592], [-2.2712, 53.5928]] },
            },
            // Roundabout ring segment (junctionId 202)
            5: {
                id: 5,
                primaryStreetId: null,
                roadType: 6,
                junctionId: 202,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.2708, 53.592], [-2.2705, 53.5928]] },
            },
            // A58 - Rochdale Rd (reachable from BOTH roundabout AND direct ramp branch)
            6: {
                id: 6,
                primaryStreetId: 12,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.2712, 53.5928], [-2.273, 53.593]] },
            },
            // A58 - Bury New Rd (same A58 shield, opposite direction)
            7: {
                id: 7,
                primaryStreetId: 13,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.2705, 53.5928], [-2.269, 53.593]] },
            },
            // M66 > Burnley (same road as M66 (N))
            8: {
                id: 8,
                primaryStreetId: 14,
                roadType: 4,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.2705, 53.5928], [-2.27, 53.594]] },
            },
            // M66 > Manchester (same road as M66 (N))
            9: {
                id: 9,
                primaryStreetId: 15,
                roadType: 4,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.2705, 53.5928], [-2.2698, 53.591]] },
            },
        },
        streets: {
            10: { id: 10, name: 'M66 (N)', signType: 1084, signText: 'M66', direction: null },
            11: { id: 11, name: 'J2 to A58', signType: null, signText: null, direction: null },
            12: { id: 12, name: 'A58 - Rochdale Rd', signType: 1085, signText: 'A58', direction: null },
            13: { id: 13, name: 'A58 - Bury New Rd', signType: 1085, signText: 'A58', direction: null },
            14: { id: 14, name: 'M66 > Burnley', signType: 1084, signText: 'M66', direction: null },
            15: { id: 15, name: 'M66 > Manchester', signType: 1084, signText: 'M66', direction: null },
        },
        turns: {
            't-straight': { id: 't-straight', fromSegmentId: 1, toSegmentId: 2, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-m66-exit': { id: 't-m66-exit', fromSegmentId: 1, toSegmentId: 3, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-ramp-to-rb': { id: 't-ramp-to-rb', fromSegmentId: 3, toSegmentId: 5, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-ramp-to-slip': { id: 't-ramp-to-slip', fromSegmentId: 3, toSegmentId: 4, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-slip-to-a58-w': { id: 't-slip-to-a58-w', fromSegmentId: 4, toSegmentId: 6, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-slip-to-a58-e': { id: 't-slip-to-a58-e', fromSegmentId: 4, toSegmentId: 7, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-slip-to-m66-n': { id: 't-slip-to-m66-n', fromSegmentId: 4, toSegmentId: 8, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-slip-to-m66-s': { id: 't-slip-to-m66-s', fromSegmentId: 4, toSegmentId: 9, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-rb-to-a58-w': {
                id: 't-rb-to-a58-w',
                fromSegmentId: 5,
                toSegmentId: 6,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: true,
                hasCustomTTS: true,
                turnGuidance: {
                    exitSigns: [],
                    towards: ['Bury'],
                    visualInstruction: [{ id: 1085, signText: 'A58', direction: 'Bolton' }],
                    tts: 'A58 > Bolton',
                },
            },
            't-rb-to-a58-e': { id: 't-rb-to-a58-e', fromSegmentId: 5, toSegmentId: 7, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-rb-to-m66-n': { id: 't-rb-to-m66-n', fromSegmentId: 5, toSegmentId: 8, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
        },
    });

    const candidates = getOutgoingTurnCandidates(sdk, [1]);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].turn.id, 't-m66-exit');
    assert.equal(candidates[0].shield.signText, 'A58');
    assert.deepEqual(candidates[0].availableShields.map((s) => s.signText), ['A58']);
    assert.deepEqual(candidates[0].targets.map((t) => t.segment.id).sort((a, b) => a - b), [6, 7]);
    assert.equal(candidates[0].hintedExitNumber, '2');

    // Matching the roundabout's A58 > Bolton / Towards Bury TIO keeps Bolton & Bury
    // while prioritizing this motorway junction's exit sign ("2") and "J2 to A58" TTS.
    assert.ok(candidates[0].suggestion);
    assert.deepEqual(candidates[0].suggestion.fields, {
        destination: 'Bolton',
        towards: 'Bury',
        tts: 'J2 to A58',
        exitSign: '2',
        exitSignId: 2050,
    });
    assert.deepEqual(candidates[0].suggestion.turnGuidance.exitSigns, [{ id: 2050, description: '2' }]);
    assert.equal(candidates[0].suggestion.turnGuidance.tts, 'J2 to A58');

    const applied = applyTurnAutofill(sdk, 't-m66-exit', {
        suggestedGuidance: candidates[0].suggestion.turnGuidance,
    });
    assert.equal(applied.updated, true);
    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0].turnGuidance, {
        exitSigns: [{ id: 2050, description: '2' }],
        towards: ['Bury'],
        visualInstruction: [{ id: 1085, signText: 'A58', direction: 'Bolton' }],
        tts: 'J2 to A58',
    });
});

test('single highway off-ramp reaching multiple distinct crossing shields merges them into one card for the shield picker', () => {
    const { sdk, updateCalls } = createMockSdk({
        segments: {
            // M66 (N) approaching exit
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 3,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.27, 53.59], [-2.27, 53.591]] },
            },
            // M66 (N) continuing straight
            2: {
                id: 2,
                primaryStreetId: 10,
                roadType: 3,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.27, 53.591], [-2.27, 53.592]] },
            },
            // Off-ramp splitting to two distinct crossing roads (A58 and B6222) plus same-road M66
            3: {
                id: 3,
                primaryStreetId: 11,
                roadType: 4,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.27, 53.591], [-2.2708, 53.592]] },
            },
            4: {
                id: 4,
                primaryStreetId: 12,
                roadType: 6,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.2708, 53.592], [-2.272, 53.592]] },
            },
            5: {
                id: 5,
                primaryStreetId: 13,
                roadType: 2,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.2708, 53.592], [-2.2708, 53.593]] },
            },
            6: {
                id: 6,
                primaryStreetId: 14,
                roadType: 3,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.2708, 53.592], [-2.27, 53.593]] },
            },
            // Another turn into A58 (4) and another turn into B6222 (5) with distinct TIOs
            7: {
                id: 7,
                primaryStreetId: 11,
                roadType: 2,
                junctionId: null,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.2708, 53.591], [-2.2708, 53.592]] },
            },
        },
        streets: {
            10: { id: 10, name: 'M66 (N)', signType: 1084, signText: 'M66', direction: null },
            11: { id: 11, name: 'J3 to A58', signType: null, signText: null, direction: null },
            12: { id: 12, name: 'A58 - Rochdale Rd', signType: 1085, signText: 'A58', direction: null },
            13: { id: 13, name: 'B6222 - Bury Rd', signType: 1086, signText: 'B6222', direction: null },
            14: { id: 14, name: 'M66 (S)', signType: 1084, signText: 'M66', direction: null },
        },
        turns: {
            't-straight': { id: 't-straight', fromSegmentId: 1, toSegmentId: 2, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-exit': { id: 't-exit', fromSegmentId: 1, toSegmentId: 3, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-ramp-to-a58': { id: 't-ramp-to-a58', fromSegmentId: 3, toSegmentId: 4, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-ramp-to-b6222': { id: 't-ramp-to-b6222', fromSegmentId: 3, toSegmentId: 5, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-ramp-to-m66': { id: 't-ramp-to-m66', fromSegmentId: 3, toSegmentId: 6, fromSegmentFwd: true, toSegmentFwd: true, isAllowed: true, isUTurn: false, instructionOpCode: null, hasVisualInstruction: false, hasCustomTTS: false, turnGuidance: null },
            't-other-to-a58': {
                id: 't-other-to-a58',
                fromSegmentId: 7,
                toSegmentId: 4,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: true,
                hasCustomTTS: true,
                turnGuidance: {
                    exitSigns: [],
                    towards: ['Bury'],
                    visualInstruction: [{ id: 1085, signText: 'A58', direction: 'Bolton' }],
                    tts: 'A58 > Bolton',
                },
            },
            't-other-to-b6222': {
                id: 't-other-to-b6222',
                fromSegmentId: 7,
                toSegmentId: 5,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: true,
                hasCustomTTS: true,
                turnGuidance: {
                    exitSigns: [],
                    towards: ['Rochdale'],
                    visualInstruction: [{ id: 1086, signText: 'B6222', direction: 'Heywood' }],
                    tts: 'B6222 > Heywood',
                },
            },
        },
    });

    const candidates = getOutgoingTurnCandidates(sdk, [1]);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].turn.id, 't-exit');
    assert.equal(candidates[0].shield.signText, 'A58');
    assert.deepEqual(candidates[0].availableShields.map((s) => s.signText), ['A58', 'B6222']);
    assert.deepEqual(
        candidates[0].shieldTargets.map((entry) => ({
            signText: entry.shield.signText,
            targetIds: entry.targets.map((t) => t.segment.id),
            suggestionDest: entry.suggestion?.fields?.destination ?? null,
            suggestionTowards: entry.suggestion?.fields?.towards ?? null,
            suggestionTts: entry.suggestion?.fields?.tts ?? null,
        })),
        [
            {
                signText: 'A58',
                targetIds: [4],
                suggestionDest: 'Bolton',
                suggestionTowards: 'Bury',
                suggestionTts: 'J3 to A58',
            },
            {
                signText: 'B6222',
                targetIds: [5],
                suggestionDest: 'Heywood',
                suggestionTowards: 'Rochdale',
                suggestionTts: 'J3 to B6222',
            },
        ]
    );

    // Without an explicit shield, autofill flags ambiguity rather than guessing
    assert.deepEqual(applyTurnAutofill(sdk, 't-exit'), {
        updated: false,
        reason: 'ambiguous-shield',
    });
    assert.equal(updateCalls.length, 0);

    // Picking B6222 from availableShields applies cleanly to the single exit turn
    const res = applyTurnAutofill(sdk, 't-exit', {
        shield: candidates[0].availableShields[1],
        destination: 'Heywood',
    });
    assert.equal(res.updated, true);
    assert.equal(updateCalls.length, 1);
    assert.deepEqual(updateCalls[0].turnGuidance.visualInstruction, [
        { id: 1086, signText: 'B6222', direction: 'Heywood' },
    ]);
});

test('collectMapTioPreviewEntries returns immediate, deduplicated downstream, and unshielded filled TIOs while omitting unfilled turns', () => {
    const { sdk } = createMockSdk({
        segments: {
            // Approach segment heading South
            1: {
                id: 1,
                primaryStreetId: 10,
                roadType: 2,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.73, 53.462], [-2.73, 53.461]] },
            },
            // Immediate Left onto A580 (E)
            2: {
                id: 2,
                primaryStreetId: 11,
                roadType: 6,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.73, 53.461], [-2.728, 53.461]] },
            },
            // Short unnamed median crossover continuing South
            3: {
                id: 3,
                primaryStreetId: null,
                roadType: 2,
                isDrivable: true,
                length: 20,
                geometry: { type: 'LineString', coordinates: [[-2.73, 53.461], [-2.73, 53.4608]] },
            },
            // Downstream Right onto A580 (W) from crossover
            4: {
                id: 4,
                primaryStreetId: 11,
                roadType: 6,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.73, 53.4608], [-2.732, 53.4608]] },
            },
            // Unshielded side street heading straight South with text-only TIO
            5: {
                id: 5,
                primaryStreetId: 12,
                roadType: 1,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.73, 53.461], [-2.73, 53.46]] },
            },
            // Unfilled shielded turn (should be omitted from preview)
            6: {
                id: 6,
                primaryStreetId: 13,
                roadType: 7,
                isDrivable: true,
                geometry: { type: 'LineString', coordinates: [[-2.73, 53.461], [-2.731, 53.4605]] },
            },
        },
        streets: {
            10: { id: 10, name: 'Carr Mill Rd', signType: null, signText: null, direction: null },
            11: { id: 11, name: 'A580 - East Lancashire Rd', signType: 1085, signText: 'A580', direction: null },
            12: { id: 12, name: 'Town Centre Link', signType: null, signText: null, direction: null },
            13: { id: 13, name: 'B5201', signType: 1086, signText: 'B5201', direction: null },
        },
        turns: {
            't-left-a580': {
                id: 't-left-a580',
                fromSegmentId: 1,
                toSegmentId: 2,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: true,
                hasCustomTTS: true,
                turnGuidance: {
                    exitSigns: [],
                    towards: ['Leigh'],
                    visualInstruction: [{ id: 1085, signText: 'A580', direction: 'Manchester' }],
                    tts: 'A580 > Manchester',
                },
            },
            't-enter-crossover': {
                id: 't-enter-crossover',
                fromSegmentId: 1,
                toSegmentId: 3,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-downstream-right-a580': {
                id: 't-downstream-right-a580',
                fromSegmentId: 3,
                toSegmentId: 4,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: true,
                hasCustomTTS: true,
                turnGuidance: {
                    exitSigns: [],
                    towards: ['St Helens'],
                    visualInstruction: [{ id: 1085, signText: 'A580', direction: 'Liverpool' }],
                    tts: 'A580 > Liverpool',
                },
            },
            // JB path turn sharing the same downstream turn (must deduplicate!)
            't-jb-right-a580': {
                id: 't-jb-right-a580',
                fromSegmentId: 1,
                toSegmentId: 4,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                isPathTurn: true,
                isJunctionBoxTurn: true,
                segmentPath: [3],
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
            't-unshielded-tio': {
                id: 't-unshielded-tio',
                fromSegmentId: 1,
                toSegmentId: 5,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: true,
                hasCustomTTS: true,
                turnGuidance: {
                    exitSigns: [],
                    towards: [],
                    visualInstruction: ['Town Centre'],
                    tts: 'Town Centre',
                },
            },
            't-unfilled-b5201': {
                id: 't-unfilled-b5201',
                fromSegmentId: 1,
                toSegmentId: 6,
                fromSegmentFwd: true,
                toSegmentFwd: true,
                isAllowed: true,
                isUTurn: false,
                instructionOpCode: null,
                hasVisualInstruction: false,
                hasCustomTTS: false,
                turnGuidance: null,
            },
        },
    });

    assert.deepEqual(collectMapTioPreviewEntries(sdk, [1, 2]), []);

    const entries = collectMapTioPreviewEntries(sdk, [1]);
    assert.deepEqual(
        entries.map((e) => ({
            turnId: e.guidanceTurn.id,
            dir: e.direction.label,
            isDownstream: e.isDownstream,
            tts: e.guidance.tts,
            hasCandidateKey: Boolean(e.candidateKey),
        })),
        [
            { turnId: 't-left-a580', dir: 'Left', isDownstream: false, tts: 'A580 > Manchester', hasCandidateKey: true },
            { turnId: 't-unshielded-tio', dir: 'Straight', isDownstream: false, tts: 'Town Centre', hasCandidateKey: false },
            { turnId: 't-downstream-right-a580', dir: 'Right', isDownstream: true, tts: 'A580 > Liverpool', hasCandidateKey: true },
        ]
    );
});
