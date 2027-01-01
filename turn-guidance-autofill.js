// ==UserScript==
// @name         WME Turn Guidance Autofill
// @namespace    tbrks
// @version      0.1.8
// @description  Autofill turn guidance road shield, destination, towards, and TTS with smart suggestions and missing-TIO highlights
// @author       tbrks
// @license      GPL-3.0-or-later
// @include      /^https:\/\/(www|beta)\.waze\.com\/(?!user\/)(.{2,6}\/)?editor\/?.*$/
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const SCRIPT_ID = 'turn-guidance-autofill';
    const SCRIPT_NAME = 'WME Turn Guidance Autofill';
    const CONTAINER_ID = 'tga-panel';
    const MAP_PREVIEW_ID = 'tga-map-hud';
    const STYLE_ID = 'tga-styles';
    const HOVER_LAYER_NAME = 'turn-guidance-autofill-hover';
    const HIGHLIGHT_LAYER_NAME = 'turn-guidance-autofill-missing';
    const ROADS_LAYER_NAME = 'roads';
    const SETTINGS_STORAGE_KEY = 'turn-guidance-autofill-settings';
    const DEFAULT_SETTINGS = {
        showMissingTioDots: true,
        classifiedFromRoadsOnly: true,
        includeStreetsInHighlights: false,
        showMapTioPreview: false,
    };
    const MIN_HIGHLIGHT_ZOOM = 15;
    const HIGHLIGHT_DEBOUNCE_MS = 100;
    const METERS_PER_DEGREE_LAT = 111320;
    const STREET_VIEW_SEARCH_RADIUS_M = 50;
    const STRAIGHT_ANGLE_THRESHOLD_DEG = 25;
    const SINGLE_CONTINUATION_ANGLE_THRESHOLD_DEG = 45;
    const RAMP_MERGE_ANGLE_THRESHOLD_DEG = 60;
    const UTURN_ANGLE_THRESHOLD_DEG = 150;
    const MAX_UNNAMED_HOPS = 2;
    const MAX_UNNAMED_SEGMENT_LENGTH_M = 150;
    const MAX_RAMP_HOPS = 12;
    const ROAD_TYPE_STREET = 1;
    const ROAD_TYPE_PRIMARY_STREET = 2;
    const ROAD_TYPE_FREEWAY = 3;
    const ROAD_TYPE_RAMP = 4;
    const ROAD_TYPE_MAJOR_HIGHWAY = 6;
    const ROAD_TYPE_MINOR_HIGHWAY = 7;
    const CLASSIFIED_ROAD_REGEX = /\b[ABM]\d{1,4}(?![A-Za-z0-9])/;
    const CLASSIFIED_ROAD_NUMBER_REGEX = /\b([ABM]\d{1,4}(?:\s?\(M\))?)(?![A-Za-z0-9])/;
    const RAMP_EXIT_NUMBER_REGEX = /\bJ(\d{1,3}[A-Za-z]?)(?![A-Za-z0-9])/i;
    const HIGHLIGHT_FROM_ROAD_TYPES = new Set([
        ROAD_TYPE_PRIMARY_STREET,
        ROAD_TYPE_FREEWAY,
        ROAD_TYPE_RAMP,
        ROAD_TYPE_MAJOR_HIGHWAY,
        ROAD_TYPE_MINOR_HIGHWAY,
    ]);
    const TRAVERSABLE_UNNAMED_ROAD_TYPES = HIGHLIGHT_FROM_ROAD_TYPES;

    // Add more entries here to expose additional quick-insert symbols in the turn editor.
    const SYMBOLS = [
        { symbol: '✈', label: 'Airport', ttsText: 'Airport' },
    ];

    const OPCODE_LABELS = {
        TURN_LEFT: { arrow: '↰', label: 'Left', order: 1 },
        KEEP_LEFT: { arrow: '↖', label: 'Keep left', order: 2 },
        EXIT_LEFT: { arrow: '↖', label: 'Exit left', order: 2 },
        CONTINUE: { arrow: '↑', label: 'Continue', order: 3 },
        ROUNDABOUT_ENTER: { arrow: '↻', label: 'Roundabout', order: 3 },
        KEEP_RIGHT: { arrow: '↗', label: 'Keep right', order: 4 },
        EXIT_RIGHT: { arrow: '↗', label: 'Exit right', order: 4 },
        TURN_RIGHT: { arrow: '↱', label: 'Right', order: 5 },
        UTURN: { arrow: '↶', label: 'U-turn', order: 6 },
    };

    let sdk = null;
    let editPanelObserver = null;
    let observedEditPanel = null;
    let renderScheduled = false;
    let highlightDebounceTimer = null;
    let activeCandidateKey = null;
    let activeCandidate = null;
    let preserveSelectionStateForSegmentId = null;
    let farTurnsExpanded = false;
    let settings = loadSettings();
    let isLeftHandTraffic = null;
    let sidebarCountEl = null;

    if (typeof window !== 'undefined' && window.SDK_INITIALIZED) {
        window.SDK_INITIALIZED.then(initScript);
    }

    // =========================================================================
    // Bootstrap, Settings & Events
    // =========================================================================

    async function initScript() {
        sdk = window.getWmeSdk({
            scriptId: SCRIPT_ID,
            scriptName: SCRIPT_NAME,
        });

        injectStyles();
        setupHighlightLayer();
        setupHoverLayer();
        syncLayerZIndexes();
        await registerSidebarTab();
        setupEvents();
        ensureEditPanelObserver();
        scheduleRender();
        scheduleHighlightRender();
    }

    function loadSettings() {
        try {
            if (typeof localStorage === 'undefined') {
                return { ...DEFAULT_SETTINGS };
            }
            const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
            if (!raw) {
                return { ...DEFAULT_SETTINGS };
            }
            const parsed = JSON.parse(raw);
            return {
                ...DEFAULT_SETTINGS,
                showMissingTioDots: typeof parsed?.showMissingTioDots === 'boolean'
                    ? parsed.showMissingTioDots
                    : DEFAULT_SETTINGS.showMissingTioDots,
                classifiedFromRoadsOnly: typeof parsed?.classifiedFromRoadsOnly === 'boolean'
                    ? parsed.classifiedFromRoadsOnly
                    : DEFAULT_SETTINGS.classifiedFromRoadsOnly,
                includeStreetsInHighlights: typeof parsed?.includeStreetsInHighlights === 'boolean'
                    ? parsed.includeStreetsInHighlights
                    : DEFAULT_SETTINGS.includeStreetsInHighlights,
                showMapTioPreview: typeof parsed?.showMapTioPreview === 'boolean'
                    ? parsed.showMapTioPreview
                    : DEFAULT_SETTINGS.showMapTioPreview,
            };
        } catch {
            return { ...DEFAULT_SETTINGS };
        }
    }

    function saveSettings() {
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
            }
        } catch {
            // Ignore storage quota or privacy-mode errors.
        }
    }

    function setupEvents() {
        const panelEvents = [
            'wme-ready',
            'wme-selection-changed',
            'wme-feature-editor-opened',
            'wme-after-edit',
            'wme-after-undo',
            'wme-no-edits',
            'wme-save-finished',
        ];

        for (const eventName of panelEvents) {
            sdk.Events.on({
                eventName,
                eventHandler: () => {
                    if (eventName === 'wme-selection-changed') {
                        const sel = sdk?.Editing?.getSelection?.();
                        const keepingState = preserveSelectionStateForSegmentId != null && (
                            !sel?.ids?.length ||
                            (
                                sel.objectType === 'segment' &&
                                sel.ids.length === 1 &&
                                Number(sel.ids[0]) === preserveSelectionStateForSegmentId
                            )
                        );
                        if (keepingState) {
                            if (sel?.ids?.length === 1) {
                                preserveSelectionStateForSegmentId = null;
                            }
                        } else {
                            preserveSelectionStateForSegmentId = null;
                            farTurnsExpanded = false;
                            clearActiveCandidate();
                        }
                    }
                    ensureEditPanelObserver();
                    scheduleRender();
                    if (eventName !== 'wme-selection-changed' && eventName !== 'wme-feature-editor-opened') {
                        scheduleHighlightRender();
                    }
                },
            });
        }

        const mapHighlightEvents = [
            'wme-map-move-end',
            'wme-map-zoom-changed',
            'wme-map-data-loaded',
            'wme-map-initial-data-loaded',
        ];

        for (const eventName of mapHighlightEvents) {
            sdk.Events.on({
                eventName,
                eventHandler: () => {
                    scheduleHighlightRender();
                },
            });
        }
    }

    function ensureEditPanelObserver() {
        const editPanel = document.getElementById('edit-panel');
        if (!editPanel || editPanel === observedEditPanel) {
            return;
        }

        if (editPanelObserver) {
            editPanelObserver.disconnect();
        }

        observedEditPanel = editPanel;
        editPanelObserver = new MutationObserver(() => {
            const generalPanel = document.querySelector('#segment-edit-general');
            if (generalPanel && !document.getElementById(CONTAINER_ID)) {
                scheduleRender();
            }
        });

        editPanelObserver.observe(editPanel, {
            childList: true,
            subtree: true,
        });
    }

    // =========================================================================
    // Road, Street, Shield & Permission Helpers
    // =========================================================================

    function mergeUniqueBy(items, getKey) {
        const merged = [];
        const seen = new Set();
        for (const item of items) {
            const key = item ? getKey(item) : null;
            if (key != null && !seen.has(key)) {
                seen.add(key);
                merged.push(item);
            }
        }
        return merged;
    }

    function isClassifiedRoadText(text) {
        return typeof text === 'string' && CLASSIFIED_ROAD_REGEX.test(text);
    }

    function extractClassifiedRoadNumber(streetName) {
        if (typeof streetName !== 'string' || streetName.includes('>')) {
            return null;
        }
        const match = CLASSIFIED_ROAD_NUMBER_REGEX.exec(streetName);
        if (!match) {
            return null;
        }
        return match[1].replace(/\s+\(M\)$/, '(M)');
    }

    function getSegmentPrimaryStreetName(wmeSdk, segmentId) {
        const segment = wmeSdk.DataModel.Segments.getById({ segmentId });
        if (!segment || segment.primaryStreetId == null) {
            return null;
        }
        const street = wmeSdk.DataModel.Streets.getById({ streetId: segment.primaryStreetId });
        return street?.name?.trim() || null;
    }

    function getSegmentCountryId(wmeSdk, segmentId) {
        try {
            const address = wmeSdk.DataModel.Segments.getAddress?.({ segmentId });
            if (address?.country?.id != null) {
                return address.country.id;
            }
        } catch {
            // Fall through to top country.
        }
        try {
            return wmeSdk.DataModel.Countries?.getTopCountry?.()?.id ?? null;
        } catch {
            return null;
        }
    }

    function getPrimaryRoadShield(wmeSdk, segmentId) {
        const segment = wmeSdk.DataModel.Segments.getById({ segmentId });
        if (!segment || segment.primaryStreetId == null) {
            return null;
        }

        const street = wmeSdk.DataModel.Streets.getById({ streetId: segment.primaryStreetId });
        if (!street || street.signType == null) {
            return null;
        }

        const signText = typeof street.signText === 'string' ? street.signText.trim() : '';
        if (!signText || !isClassifiedRoadText(signText)) {
            return null;
        }

        return {
            id: street.signType,
            signText,
            direction: street.direction ?? null,
            streetName: street.name ?? null,
        };
    }

    function getRoadTypePriority(roadType) {
        if (roadType === ROAD_TYPE_FREEWAY) return 5;
        if (roadType === ROAD_TYPE_MAJOR_HIGHWAY) return 4;
        if (roadType === ROAD_TYPE_MINOR_HIGHWAY) return 3;
        if (roadType === ROAD_TYPE_PRIMARY_STREET) return 2;
        return 1;
    }

    function isEditingAllowedInWme(wmeSdk) {
        if (typeof wmeSdk.Editing?.isSnapshotModeOn === 'function' && wmeSdk.Editing.isSnapshotModeOn()) {
            return false;
        }
        if (typeof wmeSdk.Editing?.getCurrentSaveMode === 'function') {
            const saveMode = wmeSdk.Editing.getCurrentSaveMode();
            if (saveMode === 'SUGGESTING' || saveMode === 'EDITING' || saveMode === 'IDLE') {
                return true;
            }
            if (saveMode === 'DISALLOWED') {
                return false;
            }
        }
        if (typeof wmeSdk.Editing?.isEditingAllowed === 'function' && !wmeSdk.Editing.isEditingAllowed()) {
            return false;
        }
        return true;
    }

    function isUnnamedSegment(wmeSdk, segment) {
        if (!segment) {
            return false;
        }
        if (segment.primaryStreetId == null) {
            return true;
        }
        const street = wmeSdk.DataModel.Streets.getById({ streetId: segment.primaryStreetId });
        if (!street || street.isEmpty) {
            return true;
        }
        const hasName = typeof street.name === 'string' && street.name.trim() !== '';
        const hasShield = street.signType != null && typeof street.signText === 'string' && street.signText.trim() !== '';
        return !hasName && !hasShield;
    }

    function isTraversableUnnamedSegment(wmeSdk, segment) {
        if (!segment || segment.junctionId != null) {
            return false;
        }
        if (segment.roadType != null && !TRAVERSABLE_UNNAMED_ROAD_TYPES.has(segment.roadType)) {
            return false;
        }
        if (!isUnnamedSegment(wmeSdk, segment)) {
            return false;
        }
        const inBigJunction = Boolean(
            wmeSdk.DataModel.Segments?.isContainedInBigJunction?.({ segmentId: segment.id })
        );
        if (!inBigJunction && typeof segment.length === 'number' && segment.length > MAX_UNNAMED_SEGMENT_LENGTH_M) {
            return false;
        }
        return true;
    }

    function isTraversableRampSegment(segment) {
        return Boolean(segment && segment.roadType === ROAD_TYPE_RAMP && segment.junctionId == null);
    }

    function isSameRoad(wmeSdk, fromSegment, toSegment) {
        if (!fromSegment || !toSegment) {
            return false;
        }
        if (
            fromSegment.primaryStreetId != null &&
            fromSegment.primaryStreetId === toSegment.primaryStreetId
        ) {
            return true;
        }

        const fromShield = getPrimaryRoadShield(wmeSdk, fromSegment.id);
        const toShield = getPrimaryRoadShield(wmeSdk, toSegment.id);
        if (fromShield && toShield && fromShield.signText === toShield.signText) {
            return true;
        }

        const fromName = getSegmentPrimaryStreetName(wmeSdk, fromSegment.id);
        const toName = getSegmentPrimaryStreetName(wmeSdk, toSegment.id);
        return Boolean(fromName && toName && fromName.toLowerCase() === toName.toLowerCase());
    }

    function isSameRoadAndType(wmeSdk, fromSegment, toSegment) {
        if (!fromSegment || !toSegment) {
            return false;
        }
        if (fromSegment.roadType !== toSegment.roadType) {
            return false;
        }
        return isSameRoad(wmeSdk, fromSegment, toSegment);
    }

    function hasExistingVisualOrTts(turn) {
        if (!turn) {
            return false;
        }

        const guidance = turn.turnGuidance;
        const hasVisual = Boolean(
            turn.hasVisualInstruction ||
            (Array.isArray(guidance?.visualInstruction) && guidance.visualInstruction.length > 0)
        );
        const hasTts = Boolean(
            turn.hasCustomTTS ||
            (typeof guidance?.tts === 'string' && guidance.tts.trim() !== '')
        );

        return hasVisual || hasTts;
    }

    function hasHardInstruction(turn) {
        return Boolean(turn?.instructionOpCode && turn.instructionOpCode !== 'NONE');
    }

    function isRoundaboutExit(fromSegment, toSegment) {
        return Boolean(
            fromSegment?.junctionId != null &&
            toSegment?.junctionId !== fromSegment.junctionId
        );
    }

    function getFarTurnKind(turn) {
        if (turn?.isJunctionBoxTurn) {
            return 'junction-box';
        }
        if (turn?.isPathTurn || (Array.isArray(turn?.segmentPath) && turn.segmentPath.length > 0)) {
            return 'path';
        }
        return null;
    }

    function isExcludedPathTurn(wmeSdk, turn) {
        if (!turn) {
            return false;
        }
        const pathIds = Array.isArray(turn.segmentPath) ? turn.segmentPath : [];
        if (pathIds.length > 0) {
            return pathIds.some((segId) => {
                const seg = wmeSdk.DataModel.Segments.getById({ segmentId: segId });
                return Boolean(seg && seg.junctionId != null);
            });
        }
        // Exclude degenerate path turns with no segmentPath (e.g. synthetic roundabout path entries).
        if (turn.isPathTurn && !turn.isJunctionBoxTurn) {
            return true;
        }
        return false;
    }

    function getShieldImageUrl(wmeSdk, shield) {
        const region = wmeSdk.Settings?.getRegionCode?.() || 'row';
        return `https://renderer-${encodeURIComponent(region)}.waze.com/renderer/v1/signs/${encodeURIComponent(shield.id)}?text=${encodeURIComponent(shield.signText)}`;
    }

    // =========================================================================
    // Turn Geometry, Direction & Straight / Fork Heuristics
    // =========================================================================

    function getTurnJunctionPoint(fromSegment, turn) {
        const coords = fromSegment?.geometry?.coordinates;
        if (!Array.isArray(coords) || coords.length < 2) {
            return null;
        }

        return turn.fromSegmentFwd ? coords[coords.length - 1] : coords[0];
    }

    function computeTurnAngleDegrees(fromSegment, toSegment, turn) {
        const fromCoords = fromSegment?.geometry?.coordinates;
        const toCoords = toSegment?.geometry?.coordinates;
        if (
            !Array.isArray(fromCoords) || fromCoords.length < 2 ||
            !Array.isArray(toCoords) || toCoords.length < 2
        ) {
            return null;
        }

        const [fromStart, fromEnd] = turn.fromSegmentFwd
            ? [fromCoords[fromCoords.length - 2], fromCoords[fromCoords.length - 1]]
            : [fromCoords[1], fromCoords[0]];

        const [toStart, toEnd] = turn.toSegmentFwd
            ? [toCoords[0], toCoords[1]]
            : [toCoords[toCoords.length - 1], toCoords[toCoords.length - 2]];

        const refLat = (fromEnd[1] + toStart[1]) / 2;
        const cosLat = Math.cos((refLat * Math.PI) / 180) || 1;

        const v1x = (fromEnd[0] - fromStart[0]) * cosLat;
        const v1y = fromEnd[1] - fromStart[1];
        const v2x = (toEnd[0] - toStart[0]) * cosLat;
        const v2y = toEnd[1] - toStart[1];

        if ((v1x === 0 && v1y === 0) || (v2x === 0 && v2y === 0)) {
            return null;
        }

        const cross = v1x * v2y - v1y * v2x;
        const dot = v1x * v2x + v1y * v2y;
        return (Math.atan2(cross, dot) * 180) / Math.PI;
    }

    function isAngleStraight(fromSegment, toSegment, turn) {
        const angle = computeTurnAngleDegrees(fromSegment, toSegment, turn);
        return angle != null && Math.abs(angle) < STRAIGHT_ANGLE_THRESHOLD_DEG;
    }

    function describeTurnDirection(fromSegment, toSegment, turn) {
        if (turn?.instructionOpCode && OPCODE_LABELS[turn.instructionOpCode]) {
            return OPCODE_LABELS[turn.instructionOpCode];
        }

        const isRbExit = isRoundaboutExit(fromSegment, toSegment);
        const angle = computeTurnAngleDegrees(fromSegment, toSegment, turn);
        if (angle == null) {
            return { arrow: '→', label: isRbExit ? 'Roundabout exit' : 'Turn', order: 3 };
        }

        let dir;
        if (Math.abs(angle) < STRAIGHT_ANGLE_THRESHOLD_DEG) {
            dir = { arrow: '↑', label: 'Straight', order: 3 };
        } else if (angle >= STRAIGHT_ANGLE_THRESHOLD_DEG && angle < 45) {
            dir = { arrow: '↖', label: 'Slight left', order: 2 };
        } else if (angle >= 45 && angle < 145) {
            dir = { arrow: '↰', label: 'Left', order: 1 };
        } else if (angle >= 145) {
            dir = { arrow: '↶', label: 'Sharp left', order: 0 };
        } else if (angle <= -STRAIGHT_ANGLE_THRESHOLD_DEG && angle > -45) {
            dir = { arrow: '↗', label: 'Slight right', order: 4 };
        } else if (angle <= -45 && angle > -145) {
            dir = { arrow: '↱', label: 'Right', order: 5 };
        } else {
            dir = { arrow: '↷', label: 'Sharp right', order: 6 };
        }

        return isRbExit ? { ...dir, label: 'Roundabout exit' } : dir;
    }

    function describeShallowForkDirection(wmeSdk, fromSegment, toSegment, turn, fallback) {
        const angle = computeTurnAngleDegrees(fromSegment, toSegment, turn);
        if (angle == null) {
            return fallback;
        }

        // If a sibling continues shallowly on the same road & road type, classify this fork
        // relative to that continuation (e.g. A449 at 2.37° to the left of an A4150 continuation at -10° -> Slight left).
        if (wmeSdk && !isSameRoadAndType(wmeSdk, fromSegment, toSegment)) {
            const siblings = getAllowedNonUTurnsInDirection(
                wmeSdk,
                turn.fromSegmentId,
                turn.fromSegmentFwd,
                getFarTurnKind(turn) !== null
            );
            let contAngle = null;
            for (const other of siblings) {
                if (other.id === turn.id) {
                    continue;
                }
                const otherToSeg = wmeSdk.DataModel.Segments.getById({ segmentId: other.toSegmentId });
                if (!otherToSeg || !isSameRoadAndType(wmeSdk, fromSegment, otherToSeg)) {
                    continue;
                }
                const otherAngle = computeTurnAngleDegrees(fromSegment, otherToSeg, other);
                if (otherAngle != null && Math.abs(otherAngle) < STRAIGHT_ANGLE_THRESHOLD_DEG) {
                    if (contAngle == null || Math.abs(otherAngle) < Math.abs(contAngle)) {
                        contAngle = otherAngle;
                    }
                }
            }
            if (contAngle != null) {
                const relAngle = angle - contAngle;
                if (relAngle > 1) {
                    return { arrow: '↖', label: Math.abs(angle) > 5 ? 'Keep left' : 'Slight left', order: 2 };
                }
                if (relAngle < -1) {
                    return { arrow: '↗', label: Math.abs(angle) > 5 ? 'Keep right' : 'Slight right', order: 4 };
                }
            }
        }

        if (angle > 5) {
            return { arrow: '↖', label: 'Keep left', order: 2 };
        }
        if (angle < -5) {
            return { arrow: '↗', label: 'Keep right', order: 4 };
        }
        return fallback;
    }

    function getAllowedNonUTurnsInDirection(wmeSdk, fromSegmentId, fromSegmentFwd, pathGroupOnly = null) {
        let turns;
        try {
            turns = wmeSdk.DataModel.Turns.getTurnsFromSegment({ segmentId: fromSegmentId });
        } catch {
            return [];
        }

        const result = [];
        for (const t of turns) {
            if (
                t &&
                t.isAllowed &&
                !t.isUTurn &&
                t.toSegmentId !== t.fromSegmentId &&
                Boolean(t.fromSegmentFwd) === Boolean(fromSegmentFwd) &&
                !isExcludedPathTurn(wmeSdk, t)
            ) {
                const isPathOrJb = getFarTurnKind(t) !== null;
                if (pathGroupOnly !== null && isPathOrJb !== pathGroupOnly) {
                    continue;
                }
                result.push(t);
            }
        }
        return result;
    }

    function isDivergingForkBranch(wmeSdk, fromSegment, toSegment, turn, absAngle, siblingTurns) {
        if (siblingTurns.length < 2) {
            return false;
        }

        const thisIsSameRoad = isSameRoad(wmeSdk, fromSegment, toSegment);
        const thisIsSameRoadAndType = isSameRoadAndType(wmeSdk, fromSegment, toSegment);

        for (const other of siblingTurns) {
            if (other.id === turn.id) {
                continue;
            }
            const otherToSeg = wmeSdk.DataModel.Segments.getById({ segmentId: other.toSegmentId });
            if (!otherToSeg) {
                continue;
            }
            const otherAngle = computeTurnAngleDegrees(fromSegment, otherToSeg, other);
            const otherAbsAngle = otherAngle != null ? Math.abs(otherAngle) : Infinity;
            const otherIsSameRoad = isSameRoad(wmeSdk, fromSegment, otherToSeg);

            // Another branch continues straighter (e.g. A4169 at 7.3° while B4379 forks at 19.3°).
            // Don't treat continuing shallowly on the same road & road type (e.g. A4150 -> A4150) as a
            // fork just because a different road (e.g. A449 bypass) peels off at a slightly straighter angle.
            if (otherAbsAngle + 1 < absAngle && (!thisIsSameRoadAndType || otherIsSameRoad)) {
                return true;
            }
            // Or another shallow branch continues on the same road while this turn leaves onto a different road.
            if (
                !thisIsSameRoad &&
                otherAbsAngle < STRAIGHT_ANGLE_THRESHOLD_DEG &&
                otherIsSameRoad
            ) {
                return true;
            }
        }

        return false;
    }

    function isStraightWithoutHardInstruction(wmeSdk, fromSegment, toSegment, turn) {
        if (hasHardInstruction(turn) || isRoundaboutExit(fromSegment, toSegment)) {
            return false;
        }

        const angle = computeTurnAngleDegrees(fromSegment, toSegment, turn);
        if (angle == null) {
            return false;
        }

        const absAngle = Math.abs(angle);
        const siblingTurns = getAllowedNonUTurnsInDirection(
            wmeSdk,
            turn.fromSegmentId,
            turn.fromSegmentFwd,
            getFarTurnKind(turn) !== null
        );

        // Single-option merges / continuations (e.g. a slip road merging onto a highway at ~27°).
        if (siblingTurns.length === 1) {
            const threshold = fromSegment?.roadType === ROAD_TYPE_RAMP
                ? RAMP_MERGE_ANGLE_THRESHOLD_DEG
                : SINGLE_CONTINUATION_ANGLE_THRESHOLD_DEG;
            return absAngle < threshold;
        }

        if (absAngle < STRAIGHT_ANGLE_THRESHOLD_DEG) {
            return !isDivergingForkBranch(wmeSdk, fromSegment, toSegment, turn, absAngle, siblingTurns);
        }

        // Best continuation through a gentle bend (< 45°) on the same road type (or an unnamed junction crossover)
        // past sharper side turns (>= 45°), e.g. A529 curving 29.67° past a 99.21° side road or A4126 continuing
        // 30.9° into an unnamed dual-carriageway crossover past a 65.68° left turn.
        if (
            absAngle < SINGLE_CONTINUATION_ANGLE_THRESHOLD_DEG &&
            (fromSegment?.roadType === toSegment?.roadType || isUnnamedSegment(wmeSdk, toSegment)) &&
            siblingTurns.length >= 2
        ) {
            const allOtherBranchesAreTurns = siblingTurns.every((other) => {
                if (other.id === turn.id) {
                    return true;
                }
                const otherToSeg = wmeSdk.DataModel.Segments.getById({ segmentId: other.toSegmentId });
                if (!otherToSeg) {
                    return true;
                }
                const otherAngle = computeTurnAngleDegrees(fromSegment, otherToSeg, other);
                return otherAngle != null && Math.abs(otherAngle) >= SINGLE_CONTINUATION_ANGLE_THRESHOLD_DEG;
            });
            if (allOtherBranchesAreTurns) {
                return true;
            }
        }

        return false;
    }

    // =========================================================================
    // Junction, Ramp & Path Traversal
    // =========================================================================

    function extractRampHintInfo(wmeSdk, viaSegments) {
        let hintedRoadNumber = null;
        let hintedExitNumber = null;

        for (const seg of viaSegments || []) {
            if (!seg || seg.primaryStreetId == null) {
                continue;
            }
            const street = wmeSdk.DataModel.Streets.getById({ streetId: seg.primaryStreetId });
            if (!street) {
                continue;
            }
            const name = street.name?.trim() || '';
            if (!hintedExitNumber) {
                const signText = typeof street.signText === 'string' ? street.signText.trim() : '';
                if (street.signType != null && /^\d{1,3}[A-Za-z]?$/.test(signText)) {
                    hintedExitNumber = signText.toUpperCase();
                } else if (name) {
                    const exitMatch = RAMP_EXIT_NUMBER_REGEX.exec(name);
                    if (exitMatch) {
                        hintedExitNumber = exitMatch[1].toUpperCase();
                    }
                }
            }
            if (!hintedRoadNumber && name) {
                const roadMatch = CLASSIFIED_ROAD_NUMBER_REGEX.exec(name);
                if (roadMatch) {
                    hintedRoadNumber = roadMatch[1].replace(/\s+\(M\)$/, '(M)');
                }
            }
        }

        return { hintedRoadNumber, hintedExitNumber };
    }

    function makeRampShieldEntry(wmeSdk, fromSegment, fromShield, shield, segment, fwd, hintedRoadNumber, extra) {
        return {
            shield,
            segment,
            fwd: Boolean(fwd),
            priority: getRoadTypePriority(segment.roadType),
            isSameAsFrom: Boolean(
                (fromShield && fromShield.signText === shield.signText) ||
                (fromSegment && isSameRoad(wmeSdk, fromSegment, segment))
            ),
            matchesHint: Boolean(
                hintedRoadNumber &&
                shield.signText.toUpperCase() === hintedRoadNumber.toUpperCase()
            ),
            ...extra,
        };
    }

    function rankRampShieldEntries(entries) {
        const byShieldKey = new Map();
        const entryScore = (e) => (
            Number(e.matchesHint) * 100 +
            e.priority * 10 +
            Number(e.viaType === 'ramp')
        );

        for (const entry of entries) {
            const key = `${entry.shield.id}:${entry.shield.signText}`;
            const existing = byShieldKey.get(key);
            const entryTargets = Array.isArray(entry.targets) && entry.targets.length > 0
                ? entry.targets
                : (entry.segment ? [{ segment: entry.segment, fwd: Boolean(entry.fwd) }] : []);
            if (!existing) {
                byShieldKey.set(key, { ...entry, targets: [...entryTargets] });
            } else {
                const winner = entryScore(entry) > entryScore(existing) ? entry : existing;
                byShieldKey.set(key, {
                    ...winner,
                    targets: mergeUniqueBy(
                        [...existing.targets, ...entryTargets],
                        (t) => `${t.segment?.id}:${Boolean(t.fwd)}`
                    ),
                    viaSegments: winner.viaSegments
                        ? mergeUniqueBy([...(existing.viaSegments || []), ...(entry.viaSegments || [])], (s) => s.id)
                        : winner.viaSegments,
                });
            }
        }

        let ranked = Array.from(byShieldKey.values());
        const nonSame = ranked.filter((e) => !e.isSameAsFrom);
        if (nonSame.length > 0) {
            ranked = nonSame;
        }

        return ranked.sort((a, b) => (
            Number(b.matchesHint) - Number(a.matchesHint) ||
            b.priority - a.priority ||
            a.shield.signText.localeCompare(b.shield.signText, undefined, { numeric: true })
        ));
    }

    function collectRoundaboutExitShields(wmeSdk, junctionId, fromSegment, hintedRoadNumber = null) {
        if (junctionId == null) {
            return [];
        }

        let ringSegmentIds = null;
        try {
            const junction = wmeSdk.DataModel.Junctions?.getById?.({ junctionId });
            if (Array.isArray(junction?.segmentIds) && junction.segmentIds.length > 0) {
                ringSegmentIds = junction.segmentIds;
            }
        } catch {
            // Fall back to scanning loaded segments.
        }

        if (!ringSegmentIds) {
            const allSegs = wmeSdk.DataModel.Segments?.getAll?.() || [];
            ringSegmentIds = allSegs
                .filter((s) => s && s.junctionId === junctionId)
                .map((s) => s.id);
        }

        const fromShield = fromSegment ? getPrimaryRoadShield(wmeSdk, fromSegment.id) : null;
        const entries = [];

        for (const ringSegId of ringSegmentIds) {
            let turns;
            try {
                turns = wmeSdk.DataModel.Turns.getTurnsFromSegment({ segmentId: ringSegId });
            } catch {
                continue;
            }

            for (const t of turns) {
                if (!t || !t.isAllowed || t.isUTurn || t.isPathTurn || t.isJunctionBoxTurn) {
                    continue;
                }
                const exitSeg = wmeSdk.DataModel.Segments.getById({ segmentId: t.toSegmentId });
                if (!exitSeg || exitSeg.junctionId != null) {
                    continue;
                }

                const shield = getPrimaryRoadShield(wmeSdk, exitSeg.id);
                if (!shield) {
                    continue;
                }

                entries.push(makeRampShieldEntry(
                    wmeSdk, fromSegment, fromShield, shield, exitSeg, t.toSegmentFwd, hintedRoadNumber
                ));
            }
        }

        return rankRampShieldEntries(entries);
    }

    function inspectPathSteps(wmeSdk, fromSegment, turn) {
        const pathIds = Array.isArray(turn?.segmentPath) ? turn.segmentPath : [];
        if (pathIds.length === 0 || !fromSegment) {
            return { steps: [], hasDisallowedStep: false };
        }

        const chainIds = [turn.fromSegmentId, ...pathIds, turn.toSegmentId];
        const steps = [];
        let currFwd = Boolean(turn.fromSegmentFwd);

        for (let i = 0; i < chainIds.length - 1; i++) {
            const currSegId = chainIds[i];
            const nextSegId = chainIds[i + 1];
            const currSeg = wmeSdk.DataModel.Segments.getById({ segmentId: currSegId });
            const nextSeg = wmeSdk.DataModel.Segments.getById({ segmentId: nextSegId });
            if (!currSeg || !nextSeg) {
                break;
            }

            let turns;
            try {
                turns = wmeSdk.DataModel.Turns.getTurnsFromSegment({ segmentId: currSegId });
            } catch {
                break;
            }

            const isLastStep = i === chainIds.length - 2;
            const directMatches = turns.filter((t) => (
                t &&
                !t.isUTurn &&
                !t.isPathTurn &&
                !t.isJunctionBoxTurn &&
                Boolean(t.fromSegmentFwd) === currFwd &&
                t.toSegmentId === nextSegId &&
                (!isLastStep || Boolean(t.toSegmentFwd) === Boolean(turn.toSegmentFwd))
            ));

            const allowedStep = directMatches.find((t) => t.isAllowed);
            if (!allowedStep) {
                // If turns exist for this segment and the required direct hop is disabled or missing, this path is disallowed.
                if (directMatches.length > 0 || turns.length > 0) {
                    return { steps: [], hasDisallowedStep: true };
                }
                break;
            }

            const angle = computeTurnAngleDegrees(currSeg, nextSeg, allowedStep);
            const absAngle = angle != null ? Math.abs(angle) : 0;
            steps.push({
                stepIndex: i,
                turn: allowedStep,
                fromSegment: currSeg,
                toSegment: nextSeg,
                absAngle,
            });

            currFwd = Boolean(allowedStep.toSegmentFwd);
        }

        return { steps, hasDisallowedStep: false };
    }

    function chooseActualTurnStep(wmeSdk, steps) {
        if (!Array.isArray(steps) || steps.length === 0) {
            return null;
        }
        // Prefer the first step where WME actually produces a turn/exit instruction (not a straight
        // continuation, best-continuation bend, or single-option merge).
        if (wmeSdk) {
            const firstInstructedStep = steps.find(
                (s) => !isStraightWithoutHardInstruction(wmeSdk, s.fromSegment, s.toSegment, s.turn)
            );
            if (firstInstructedStep) {
                return firstInstructedStep;
            }
        }
        const majorTurn = steps.find(
            (s) => s.absAngle >= SINGLE_CONTINUATION_ANGLE_THRESHOLD_DEG || hasHardInstruction(s.turn)
        );
        if (majorTurn) {
            return majorTurn;
        }
        return steps.reduce((best, s) => (s.absAngle > best.absAngle ? s : best), steps[0]);
    }

    function findActualDownstreamTurnForPath(wmeSdk, fromSegment, turn, inspected = null) {
        const { steps, hasDisallowedStep } = inspected || inspectPathSteps(wmeSdk, fromSegment, turn);
        if (hasDisallowedStep || steps.length === 0) {
            return null;
        }

        const chosen = chooseActualTurnStep(wmeSdk, steps);

        return {
            turn: chosen.turn,
            fromSegment: chosen.fromSegment,
            toSegment: chosen.toSegment,
            hopsAhead: chosen.stepIndex,
        };
    }

    function isPathTurnStraight(wmeSdk, fromSegment, toSegment, turn, steps = []) {
        if (hasHardInstruction(turn) || isRoundaboutExit(fromSegment, toSegment)) {
            return false;
        }

        if (steps.length > 0) {
            const allStepsStraight = steps.every(
                (s) => s.absAngle < STRAIGHT_ANGLE_THRESHOLD_DEG && !hasHardInstruction(s.turn)
            );
            if (allStepsStraight) {
                return true;
            }
        }

        return isStraightWithoutHardInstruction(wmeSdk, fromSegment, toSegment, turn);
    }

    function resolveShieldTargetsForTurn(wmeSdk, fromSegment, turn, { includeStraightPathTurns = false } = {}) {
        if (!turn || turn.toSegmentId == null || isExcludedPathTurn(wmeSdk, turn)) {
            return [];
        }

        const directSegment = wmeSdk.DataModel.Segments.getById({ segmentId: turn.toSegmentId });
        // Never target a roundabout segment (neither entering a roundabout nor continuing around its ring).
        if (!directSegment || directSegment.junctionId != null) {
            return [];
        }

        const directShield = getPrimaryRoadShield(wmeSdk, turn.toSegmentId);
        if (directShield) {
            const pathSegIds = Array.isArray(turn.segmentPath) ? [...turn.segmentPath] : [];
            const isPathOrJb = getFarTurnKind(turn) !== null;

            if (isPathOrJb) {
                const inspected = inspectPathSteps(wmeSdk, fromSegment, turn);
                if (inspected.hasDisallowedStep) {
                    return [];
                }

                const straightPath = isPathTurnStraight(wmeSdk, fromSegment, directSegment, turn, inspected.steps);
                if (straightPath && !includeStraightPathTurns) {
                    return [];
                }

                const pathSegments = pathSegIds
                    .map((id) => wmeSdk.DataModel.Segments.getById({ segmentId: id }))
                    .filter(Boolean);
                const actualDownstream = findActualDownstreamTurnForPath(wmeSdk, fromSegment, turn, inspected);
                const anyPathStepFilled = inspected.steps.some((s) => hasExistingVisualOrTts(s.turn));

                return [{
                    shield: directShield,
                    targetSegmentId: turn.toSegmentId,
                    targetSegmentFwd: turn.toSegmentFwd,
                    targetSegment: directSegment,
                    viaSegmentIds: pathSegIds,
                    viaSegments: pathSegments,
                    viaType: null,
                    actualTurn: actualDownstream?.turn ?? null,
                    actualFromSegment: actualDownstream?.fromSegment ?? null,
                    actualToSegment: actualDownstream?.toSegment ?? null,
                    hopsAhead: actualDownstream ? actualDownstream.hopsAhead : pathSegIds.length,
                    isStraightPathTurn: straightPath,
                    anyPathStepFilled,
                }];
            }

            if (isStraightWithoutHardInstruction(wmeSdk, fromSegment, directSegment, turn)) {
                return [];
            }

            return [{
                shield: directShield,
                targetSegmentId: turn.toSegmentId,
                targetSegmentFwd: turn.toSegmentFwd,
                targetSegment: directSegment,
                viaSegmentIds: [],
                viaSegments: [],
                viaType: null,
                actualTurn: null,
                actualFromSegment: null,
                actualToSegment: null,
                hopsAhead: 0,
                isStraightPathTurn: false,
            }];
        }

        const directIsRamp = isTraversableRampSegment(directSegment);
        const directIsUnnamed = isTraversableUnnamedSegment(wmeSdk, directSegment);
        if (!directIsRamp && !directIsUnnamed) {
            return [];
        }

        // Skip straight / single-continuation entries onto a ramp unless a hard instruction or roundabout exit applies.
        if (directIsRamp && isStraightWithoutHardInstruction(wmeSdk, fromSegment, directSegment, turn)) {
            return [];
        }

        const resultsByTargetKey = new Map();
        const rampEntries = [];
        const fromShield = fromSegment ? getPrimaryRoadShield(wmeSdk, fromSegment.id) : null;
        let rampHintedExitNumber = null;
        const visitedStates = new Set([`${turn.toSegmentId}:${turn.toSegmentFwd}`]);
        const firstHopAngle = computeTurnAngleDegrees(fromSegment, directSegment, turn);
        const firstHopAbsAngle = firstHopAngle != null ? Math.abs(firstHopAngle) : 0;
        const firstHopIsTurn = firstHopAbsAngle >= STRAIGHT_ANGLE_THRESHOLD_DEG || hasHardInstruction(turn);
        const queue = [{
            segmentId: turn.toSegmentId,
            segment: directSegment,
            fwd: turn.toSegmentFwd,
            viaSegmentIds: [turn.toSegmentId],
            viaSegments: [directSegment],
            viaRamp: directIsRamp,
            allStepsStraight: !firstHopIsTurn,
            steps: [{
                turn,
                fromSegment,
                toSegment: directSegment,
                hopsAhead: 0,
                absAngle: firstHopAbsAngle,
            }],
            unnamedHops: directIsRamp ? 0 : 1,
            rampHops: directIsRamp ? 1 : 0,
        }];

        while (queue.length > 0) {
            const state = queue.shift();
            let nextTurns;
            try {
                nextTurns = wmeSdk.DataModel.Turns.getTurnsFromSegment({ segmentId: state.segmentId });
            } catch {
                continue;
            }

            for (const nextTurn of nextTurns) {
                if (!nextTurn || !nextTurn.isAllowed || nextTurn.isUTurn) {
                    continue;
                }
                if (nextTurn.fromSegmentFwd !== state.fwd) {
                    continue;
                }
                if (
                    nextTurn.toSegmentId === turn.fromSegmentId ||
                    state.viaSegmentIds.includes(nextTurn.toSegmentId)
                ) {
                    continue;
                }

                const nextSegment = wmeSdk.DataModel.Segments.getById({ segmentId: nextTurn.toSegmentId });
                if (!nextSegment) {
                    continue;
                }

                // When a ramp leads to a roundabout (e.g. motorway off-ramp -> interchange roundabout),
                // collect the roundabout's classified exit shields so the editor can choose the desired shield.
                if (nextSegment.junctionId != null) {
                    if (state.viaRamp && nextSegment.junctionId !== fromSegment?.junctionId) {
                        const { hintedRoadNumber, hintedExitNumber } = extractRampHintInfo(wmeSdk, state.viaSegments);
                        rampHintedExitNumber ||= hintedExitNumber;
                        const via = {
                            viaSegmentIds: [...state.viaSegmentIds],
                            viaSegments: [...state.viaSegments],
                            viaType: 'ramp-roundabout',
                        };
                        for (const entry of collectRoundaboutExitShields(wmeSdk, nextSegment.junctionId, fromSegment, hintedRoadNumber)) {
                            rampEntries.push({ ...entry, ...via });
                        }
                    }
                    continue;
                }

                const stepAngle = computeTurnAngleDegrees(state.segment, nextSegment, nextTurn);
                const stepAbsAngle = stepAngle != null ? Math.abs(stepAngle) : 0;
                const stepIsTurn = stepAbsAngle >= STRAIGHT_ANGLE_THRESHOLD_DEG || hasHardInstruction(nextTurn);
                const nextAllStraight = state.allStepsStraight && !stepIsTurn;
                const nextSteps = [
                    ...state.steps,
                    {
                        turn: nextTurn,
                        fromSegment: state.segment,
                        toSegment: nextSegment,
                        hopsAhead: state.viaSegmentIds.length,
                        absAngle: stepAbsAngle,
                    },
                ];
                const nextShield = getPrimaryRoadShield(wmeSdk, nextTurn.toSegmentId);

                if (nextShield) {
                    if (state.viaRamp) {
                        const { hintedRoadNumber, hintedExitNumber } = extractRampHintInfo(wmeSdk, state.viaSegments);
                        rampHintedExitNumber ||= hintedExitNumber;
                        rampEntries.push(makeRampShieldEntry(
                            wmeSdk, fromSegment, fromShield, nextShield, nextSegment, nextTurn.toSegmentFwd, hintedRoadNumber,
                            { viaSegmentIds: [...state.viaSegmentIds], viaSegments: [...state.viaSegments], viaType: 'ramp' }
                        ));
                        continue;
                    }

                    const skipStraightThrough = (
                        nextAllStraight &&
                        !hasHardInstruction(turn) &&
                        !isRoundaboutExit(fromSegment, directSegment)
                    );
                    const overallAngle = computeTurnAngleDegrees(fromSegment, nextSegment, {
                        fromSegmentFwd: turn.fromSegmentFwd,
                        toSegmentFwd: nextTurn.toSegmentFwd,
                    });
                    const skipDualCarriagewayUTurn = (
                        !hasHardInstruction(turn) &&
                        !fromSegment?.isTwoWay &&
                        !nextSegment?.isTwoWay &&
                        overallAngle != null &&
                        Math.abs(overallAngle) >= UTURN_ANGLE_THRESHOLD_DEG &&
                        isSameRoad(wmeSdk, fromSegment, nextSegment)
                    );
                    if (skipStraightThrough || skipDualCarriagewayUTurn) {
                        continue;
                    }

                    const chosenStep = chooseActualTurnStep(wmeSdk, nextSteps);
                    const targetKey = `${nextTurn.toSegmentId}:${nextTurn.toSegmentFwd}`;
                    if (!resultsByTargetKey.has(targetKey)) {
                        resultsByTargetKey.set(targetKey, {
                            shield: nextShield,
                            targetSegmentId: nextTurn.toSegmentId,
                            targetSegmentFwd: nextTurn.toSegmentFwd,
                            targetSegment: nextSegment,
                            viaSegmentIds: [...state.viaSegmentIds],
                            viaSegments: [...state.viaSegments],
                            viaType: 'unnamed',
                            actualTurn: chosenStep.turn,
                            actualFromSegment: chosenStep.fromSegment,
                            actualToSegment: chosenStep.toSegment,
                            hopsAhead: chosenStep.hopsAhead,
                        });
                    }
                    continue;
                }

                const stateKey = `${nextTurn.toSegmentId}:${nextTurn.toSegmentFwd}`;
                if (visitedStates.has(stateKey)) {
                    continue;
                }

                if (isTraversableRampSegment(nextSegment) && state.rampHops < MAX_RAMP_HOPS) {
                    visitedStates.add(stateKey);
                    queue.push({
                        segmentId: nextTurn.toSegmentId,
                        segment: nextSegment,
                        fwd: nextTurn.toSegmentFwd,
                        viaSegmentIds: [...state.viaSegmentIds, nextTurn.toSegmentId],
                        viaSegments: [...state.viaSegments, nextSegment],
                        viaRamp: true,
                        allStepsStraight: nextAllStraight,
                        steps: nextSteps,
                        unnamedHops: state.unnamedHops,
                        rampHops: state.rampHops + 1,
                    });
                } else if (isTraversableUnnamedSegment(wmeSdk, nextSegment) && state.unnamedHops < MAX_UNNAMED_HOPS) {
                    visitedStates.add(stateKey);
                    queue.push({
                        segmentId: nextTurn.toSegmentId,
                        segment: nextSegment,
                        fwd: nextTurn.toSegmentFwd,
                        viaSegmentIds: [...state.viaSegmentIds, nextTurn.toSegmentId],
                        viaSegments: [...state.viaSegments, nextSegment],
                        viaRamp: state.viaRamp,
                        allStepsStraight: nextAllStraight,
                        steps: nextSteps,
                        unnamedHops: state.unnamedHops + 1,
                        rampHops: state.rampHops,
                    });
                }
            }
        }

        const results = Array.from(resultsByTargetKey.values());
        const rankedRamp = rankRampShieldEntries(rampEntries);
        if (rankedRamp.length > 0) {
            const primary = rankedRamp[0];
            results.push({
                shield: primary.shield,
                availableShields: rankedRamp.map((e) => e.shield),
                shieldTargets: rankedRamp.map((e) => ({
                    shield: e.shield,
                    targets: e.targets,
                    viaSegments: e.viaSegments,
                })),
                hintedExitNumber: fromSegment?.roadType !== ROAD_TYPE_RAMP ? rampHintedExitNumber : null,
                targetSegmentId: primary.segment.id,
                targetSegmentFwd: primary.fwd,
                targetSegment: primary.segment,
                targets: primary.targets,
                viaSegmentIds: primary.viaSegmentIds,
                viaSegments: primary.viaSegments,
                viaType: primary.viaType,
                actualTurn: null,
                actualFromSegment: null,
                actualToSegment: null,
                hopsAhead: primary.viaSegmentIds.length,
            });
        }

        return results;
    }

    // =========================================================================
    // Turn Guidance Sanitisation, Symbols, TTS & Suggestions
    // =========================================================================

    function sanitizeRoadShield(shield) {
        const roadShield = {
            direction: typeof shield.direction === 'string' ? shield.direction.trim() : '',
        };
        if (shield.id != null) {
            roadShield.id = shield.id;
        }
        if (typeof shield.signText === 'string' && shield.signText.trim() !== '') {
            roadShield.signText = shield.signText.trim();
        }
        return roadShield;
    }

    function sanitizeGuidanceEntry(entry) {
        if (typeof entry === 'string') {
            return entry;
        }
        if (entry && typeof entry === 'object') {
            return sanitizeRoadShield(entry);
        }
        return entry;
    }

    function sanitizeExitSign(sign) {
        if (!sign || typeof sign !== 'object') {
            return sign;
        }
        const cleaned = { description: sign.description ?? '' };
        if (sign.id != null) {
            cleaned.id = sign.id;
        }
        return cleaned;
    }

    function expandSymbolsForTts(text, symbols = SYMBOLS) {
        if (typeof text !== 'string') {
            return '';
        }

        let expanded = text;
        for (const entry of symbols) {
            if (!entry?.symbol || typeof entry.ttsText !== 'string') {
                continue;
            }
            const replacement = entry.ttsText ? ` ${entry.ttsText} ` : ' ';
            expanded = expanded.split(entry.symbol).join(replacement);
        }

        return expanded.replace(/\s+/g, ' ').trim();
    }

    function insertSymbolAtSelection(value, selectionStart, selectionEnd, symbol) {
        const text = typeof value === 'string' ? value : '';
        const start = typeof selectionStart === 'number' ? selectionStart : text.length;
        const end = typeof selectionEnd === 'number' ? selectionEnd : start;

        const before = text.slice(0, start);
        const after = text.slice(end);
        const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
        const needsTrailingSpace = after.length > 0 && !/^\s/.test(after);
        const inserted = `${needsLeadingSpace ? ' ' : ''}${symbol}${needsTrailingSpace ? ' ' : ''}`;

        return {
            value: `${before}${inserted}${after}`,
            cursorPos: before.length + inserted.length,
        };
    }

    function formatDefaultTts(signText, destination, exitSign = '') {
        const trimmedExit = typeof exitSign === 'string' ? exitSign.trim() : '';
        if (trimmedExit) {
            const cleaned = trimmedExit.replace(/^(?:exit\s+|j)/i, '').trim();
            const exitLabel = cleaned ? `J${cleaned}` : trimmedExit;
            return `${exitLabel} to ${signText}`;
        }
        const spokenDest = expandSymbolsForTts(destination);
        return spokenDest ? `${signText} > ${spokenDest}` : `${signText} > `;
    }

    function findDefaultExitSignId(wmeSdk, segmentId) {
        const exitSigns = wmeSdk.DataModel.Signs?.getAll?.({ type: 'EXIT_SIGN' }) || [];
        if (exitSigns.length === 0) {
            return null;
        }

        const countryId = segmentId != null ? getSegmentCountryId(wmeSdk, segmentId) : null;
        const countryMatches = countryId != null
            ? exitSigns.filter((sign) => sign.countryId === countryId)
            : exitSigns;
        const pool = countryMatches.length > 0 ? countryMatches : exitSigns;
        return pool[0]?.id ?? null;
    }

    function buildTurnGuidance(turn, shield, options = {}) {
        const existing = turn?.turnGuidance;
        const destination = typeof options.destination === 'string' ? options.destination.trim() : '';
        const direction = destination || (typeof shield.direction === 'string' ? shield.direction.trim() : '');

        const roadShield = sanitizeRoadShield({
            id: shield.id,
            signText: shield.signText,
            direction,
        });

        let towards;
        if (typeof options.towards === 'string') {
            const trimmedTowards = options.towards.trim();
            towards = trimmedTowards ? [trimmedTowards] : [];
        } else {
            towards = Array.isArray(existing?.towards) ? existing.towards.map(sanitizeGuidanceEntry) : [];
        }

        let exitSigns;
        if (typeof options.exitSign === 'string') {
            const trimmedExit = options.exitSign.trim();
            if (trimmedExit) {
                const exitId = options.exitSignId ?? existing?.exitSigns?.[0]?.id ?? null;
                exitSigns = [sanitizeExitSign({ id: exitId, description: trimmedExit })];
            } else {
                exitSigns = [];
            }
        } else {
            exitSigns = Array.isArray(existing?.exitSigns) ? existing.exitSigns.map(sanitizeExitSign) : [];
        }

        const customTts = typeof options.tts === 'string' ? options.tts : null;
        const enteredExitText = typeof options.exitSign === 'string' ? options.exitSign.trim() : '';
        const tts = customTts !== null && customTts.trim() !== ''
            ? customTts
            : formatDefaultTts(shield.signText, destination, enteredExitText);

        return {
            exitSigns,
            towards,
            visualInstruction: [roadShield],
            tts,
        };
    }

    function cloneAndSanitizeTurnGuidance(guidance, existingGuidance = null, fallbackShield = null) {
        if (!guidance) {
            return null;
        }

        const visualInstruction = Array.isArray(guidance.visualInstruction)
            ? guidance.visualInstruction.map(sanitizeGuidanceEntry)
            : [];
        const suggestedTowards = Array.isArray(guidance.towards)
            ? guidance.towards.map(sanitizeGuidanceEntry)
            : [];
        const existingTowards = Array.isArray(existingGuidance?.towards)
            ? existingGuidance.towards.map(sanitizeGuidanceEntry)
            : [];
        const suggestedExitSigns = Array.isArray(guidance.exitSigns)
            ? guidance.exitSigns.map(sanitizeExitSign)
            : [];
        const existingExitSigns = Array.isArray(existingGuidance?.exitSigns)
            ? existingGuidance.exitSigns.map(sanitizeExitSign)
            : [];

        let tts = typeof guidance.tts === 'string' && guidance.tts.trim() !== ''
            ? guidance.tts
            : null;
        if (tts == null && fallbackShield?.signText) {
            const firstShield = visualInstruction.find((item) => item && typeof item === 'object');
            tts = formatDefaultTts(fallbackShield.signText, firstShield?.direction || '');
        }

        return {
            exitSigns: suggestedExitSigns.length > 0 ? suggestedExitSigns : existingExitSigns,
            towards: suggestedTowards.length > 0 ? suggestedTowards : existingTowards,
            visualInstruction,
            tts: tts ?? '',
        };
    }

    function formatGuidanceEntriesText(entries) {
        if (!Array.isArray(entries) || entries.length === 0) {
            return '';
        }

        return entries
            .map((entry) => {
                if (typeof entry === 'string') {
                    return entry.trim();
                }
                if (entry && typeof entry === 'object') {
                    const text = entry.signText || '';
                    const dir = typeof entry.direction === 'string' ? entry.direction.trim() : '';
                    return dir ? `${text} (${dir})` : text;
                }
                return '';
            })
            .filter(Boolean)
            .join(' ');
    }

    function extractEditableFieldsFromGuidance(guidance) {
        if (!guidance) {
            return { destination: '', towards: '', tts: '', exitSign: '', exitSignId: null };
        }

        const visual = Array.isArray(guidance.visualInstruction) ? guidance.visualInstruction : [];
        const firstShield = visual.find((entry) => entry && typeof entry === 'object');
        const destination = typeof firstShield?.direction === 'string' ? firstShield.direction.trim() : '';

        const towards = Array.isArray(guidance.towards)
            ? guidance.towards
                .map((entry) => (typeof entry === 'string' ? entry.trim() : (entry?.signText || '')))
                .filter(Boolean)
                .join(' ')
            : '';

        const tts = typeof guidance.tts === 'string' ? guidance.tts : '';
        const firstExit = Array.isArray(guidance.exitSigns) ? guidance.exitSigns[0] : null;
        const exitSign = typeof firstExit?.description === 'string' ? firstExit.description.trim() : '';
        const exitSignId = firstExit?.id ?? null;

        return { destination, towards, tts, exitSign, exitSignId };
    }

    function scoreSuggestedGuidance(guidance, targetShield) {
        if (!guidance) {
            return 0;
        }

        let score = 0;
        const visual = Array.isArray(guidance.visualInstruction) ? guidance.visualInstruction : [];
        const towards = Array.isArray(guidance.towards) ? guidance.towards : [];
        const exitSigns = Array.isArray(guidance.exitSigns) ? guidance.exitSigns : [];

        if (visual.length > 0) {
            const shieldEntries = visual.filter(
                (entry) => entry && typeof entry === 'object' && typeof entry.signText === 'string' && entry.signText.trim() !== ''
            );
            const targetSignText = typeof targetShield?.signText === 'string' ? targetShield.signText.trim().toLowerCase() : '';
            const matchingShield = targetSignText
                ? shieldEntries.find((entry) => entry.signText.trim().toLowerCase() === targetSignText)
                : null;

            // Never suggest a TIO whose visual road shield(s) belong to a different road (e.g. B5011 when turning onto A5).
            if (targetSignText && shieldEntries.length > 0 && !matchingShield) {
                return 0;
            }

            score += 4;
            if (matchingShield) {
                score += 2;
                if (typeof matchingShield.direction === 'string' && matchingShield.direction.trim() !== '') {
                    score += 2;
                }
            } else if (visual.some((entry) => entry && typeof entry === 'object' && entry.direction?.trim())) {
                score += 1;
            }
        }

        if (typeof guidance.tts === 'string' && guidance.tts.trim() !== '') {
            score += 3;
        }
        if (towards.length > 0) {
            score += 2;
        }
        if (exitSigns.length > 0) {
            score += 1;
        }

        return score;
    }

    function findSuggestedTurnGuidance(wmeSdk, targetTurn, targetShield = null, resolvedTarget = null) {
        if (!targetTurn || targetTurn.toSegmentId == null) {
            return null;
        }

        // When a turn resolves via an unnamed crossover or ramp to a downstream target road,
        // only look up existing TIOs turning onto that final target road — never turns into the
        // shared intermediate unnamed segment (which may belong to a different destination road).
        const lookups = Array.isArray(resolvedTarget?.targets) && resolvedTarget.targets.length > 0
            ? resolvedTarget.targets.map((t) => ({ segmentId: t.segment.id, fwd: Boolean(t.fwd) }))
            : [
                resolvedTarget?.targetSegmentId != null
                    ? { segmentId: resolvedTarget.targetSegmentId, fwd: resolvedTarget.targetSegmentFwd }
                    : { segmentId: targetTurn.toSegmentId, fwd: targetTurn.toSegmentFwd },
            ];

        const excludedTurnIds = new Set([targetTurn.id]);
        if (resolvedTarget?.actualTurn?.id != null) {
            excludedTurnIds.add(resolvedTarget.actualTurn.id);
        }

        let best = null;
        let bestScore = 0;

        for (const lookup of lookups) {
            let incomingTurns;
            try {
                incomingTurns = wmeSdk.DataModel.Turns.getTurnsToSegment({ segmentId: lookup.segmentId });
            } catch {
                continue;
            }

            for (const otherTurn of incomingTurns) {
                if (!otherTurn || excludedTurnIds.has(otherTurn.id)) {
                    continue;
                }
                if (!otherTurn.isAllowed || otherTurn.isUTurn) {
                    continue;
                }
                if (otherTurn.toSegmentId !== lookup.segmentId || otherTurn.toSegmentFwd !== lookup.fwd) {
                    continue;
                }
                if (!otherTurn.turnGuidance || !hasExistingVisualOrTts(otherTurn)) {
                    continue;
                }

                const score = scoreSuggestedGuidance(otherTurn.turnGuidance, targetShield);
                if (score > bestScore) {
                    bestScore = score;
                    best = otherTurn;
                }
            }
        }

        if (!best) {
            return null;
        }

        const sanitized = cloneAndSanitizeTurnGuidance(
            best.turnGuidance,
            targetTurn.turnGuidance,
            targetShield
        );

        const existingExit = targetTurn?.turnGuidance?.exitSigns?.[0];
        const targetExitNumber = existingExit?.description?.trim() || resolvedTarget?.hintedExitNumber || '';
        if (targetExitNumber) {
            const matchedExit = sanitized.exitSigns?.[0]?.description?.trim() || '';
            if (matchedExit.toLowerCase() !== targetExitNumber.toLowerCase()) {
                const exitId = existingExit?.id ?? findDefaultExitSignId(wmeSdk, targetTurn.fromSegmentId);
                sanitized.exitSigns = [sanitizeExitSign({ id: exitId, description: targetExitNumber })];
                const firstShield = sanitized.visualInstruction.find((item) => item && typeof item === 'object');
                const signText = targetShield?.signText || firstShield?.signText || '';
                if (signText) {
                    sanitized.tts = formatDefaultTts(signText, firstShield?.direction || '', targetExitNumber);
                }
            }
        }

        return {
            sourceTurnId: best.id,
            sourceFromSegmentId: best.fromSegmentId,
            sourceStreetName: getSegmentPrimaryStreetName(wmeSdk, best.fromSegmentId),
            turnGuidance: sanitized,
            fields: extractEditableFieldsFromGuidance(sanitized),
        };
    }

    // =========================================================================
    // Outgoing Turn Candidates & Autofill Application
    // =========================================================================

    function getOutgoingTurnCandidates(wmeSdk, segmentIds) {
        if (!Array.isArray(segmentIds) || segmentIds.length !== 1) {
            return [];
        }

        const seenTurnIds = new Set();
        const candidates = [];

        segmentIds.forEach((segmentId, selectionIndex) => {
            const fromSegment = wmeSdk.DataModel.Segments.getById({ segmentId });
            if (!fromSegment) {
                return;
            }

            let turns;
            try {
                turns = wmeSdk.DataModel.Turns.getTurnsFromSegment({ segmentId });
            } catch {
                return;
            }

            const canEdit = isEditingAllowedInWme(wmeSdk);

            for (const turn of turns) {
                if (!turn || seenTurnIds.has(turn.id)) {
                    continue;
                }
                seenTurnIds.add(turn.id);

                if (!turn.isAllowed || turn.isUTurn || turn.toSegmentId === turn.fromSegmentId) {
                    continue;
                }

                const toSegment = wmeSdk.DataModel.Segments.getById({ segmentId: turn.toSegmentId });
                // Offer all allowed JB/path turns in the Path turns accordion (including straight ones).
                const resolvedTargets = resolveShieldTargetsForTurn(wmeSdk, fromSegment, turn, {
                    includeStraightPathTurns: true,
                });
                if (resolvedTargets.length === 0) {
                    continue;
                }

                const direction = describeTurnDirection(fromSegment, toSegment, turn);
                const primaryAlreadyFilled = hasExistingVisualOrTts(turn);

                for (const resolved of resolvedTargets) {
                    const farTurnKind = getFarTurnKind(turn);
                    const isFarTurn = farTurnKind !== null;
                    const resolvedDirection = (
                        direction.label === 'Straight' &&
                        !turn.instructionOpCode &&
                        !resolved.isStraightPathTurn
                    )
                        ? describeShallowForkDirection(wmeSdk, fromSegment, toSegment, turn, direction)
                        : direction;
                    const actualTurn = resolved.actualTurn || null;
                    const actualFromSegment = resolved.actualFromSegment || null;
                    const actualAlreadyFilled = actualTurn ? hasExistingVisualOrTts(actualTurn) : false;
                    const actualCanEdit = actualTurn ? canEdit : false;

                    // A turn is considered filled once either the path/entry turn OR its actual turning point
                    // (or any step along its path) already has a visual instruction or TTS.
                    const alreadyFilled = Boolean(
                        primaryAlreadyFilled || actualAlreadyFilled || resolved.anyPathStepFilled
                    );
                    const cardCanEdit = actualTurn
                        ? (canEdit || actualCanEdit)
                        : canEdit;

                    const actualToSegment = resolved.actualToSegment || null;
                    const displayDirection = (
                        !hasHardInstruction(turn) &&
                        resolved.viaType === 'unnamed' &&
                        !isFarTurn &&
                        actualTurn &&
                        actualTurn.id !== turn.id &&
                        actualFromSegment &&
                        actualToSegment
                    )
                        ? describeTurnDirection(actualFromSegment, actualToSegment, actualTurn)
                        : resolvedDirection;

                    const shieldTargets = Array.isArray(resolved.shieldTargets)
                        ? resolved.shieldTargets.map((entry) => ({
                            ...entry,
                            suggestion: alreadyFilled
                                ? null
                                : findSuggestedTurnGuidance(wmeSdk, turn, entry.shield, {
                                    ...resolved,
                                    targets: entry.targets,
                                }),
                        }))
                        : null;

                    const suggestion = alreadyFilled
                        ? null
                        : (
                            shieldTargets?.[0]?.suggestion ??
                            findSuggestedTurnGuidance(wmeSdk, turn, resolved.shield, resolved)
                        );

                    const hintedExitNumber = fromSegment?.roadType !== ROAD_TYPE_RAMP
                        ? (resolved.hintedExitNumber || null)
                        : null;

                    candidates.push({
                        candidateKey: `${turn.id}::${resolved.viaType || 'direct'}::${resolved.targetSegmentId}:${resolved.targetSegmentFwd}`,
                        turn,
                        fromSegment,
                        toSegment,
                        targetSegmentId: resolved.targetSegmentId,
                        targetSegmentFwd: resolved.targetSegmentFwd,
                        targetSegment: resolved.targetSegment,
                        targets: resolved.targets || (resolved.targetSegment ? [{ segment: resolved.targetSegment, fwd: Boolean(resolved.targetSegmentFwd) }] : []),
                        viaSegmentIds: resolved.viaSegmentIds,
                        viaSegments: resolved.viaSegments,
                        viaType: resolved.viaType,
                        availableShields: Array.isArray(resolved.availableShields) && resolved.availableShields.length > 0
                            ? resolved.availableShields
                            : [resolved.shield],
                        shieldTargets,
                        hintedExitNumber: hintedExitNumber || null,
                        farTurnKind,
                        isFarTurn,
                        isStraightPathTurn: Boolean(resolved.isStraightPathTurn),
                        hopsAhead: resolved.hopsAhead || 0,
                        actualTurn,
                        actualFromSegment,
                        actualToSegment: resolved.actualToSegment || null,
                        actualAlreadyFilled,
                        actualCanEdit,
                        primaryAlreadyFilled,
                        primaryCanEdit: canEdit,
                        shield: resolved.shield,
                        direction: displayDirection,
                        alreadyFilled,
                        canEdit: cardCanEdit,
                        suggestion,
                        selectionIndex,
                    });
                }
            }
        });

        candidates.sort((a, b) => (
            a.selectionIndex - b.selectionIndex ||
            Number(a.isFarTurn) - Number(b.isFarTurn) ||
            Number(b.turn.fromSegmentFwd) - Number(a.turn.fromSegmentFwd) ||
            a.direction.order - b.direction.order ||
            a.shield.signText.localeCompare(b.shield.signText, undefined, { numeric: true })
        ));

        return candidates;
    }

    function collectMapTioPreviewEntries(wmeSdk, segmentIds, precomputedCandidates = null) {
        if (!Array.isArray(segmentIds) || segmentIds.length !== 1) {
            return [];
        }
        const segmentId = segmentIds[0];
        const fromSegment = wmeSdk.DataModel.Segments.getById({ segmentId });
        if (!fromSegment) {
            return [];
        }

        const candidates = precomputedCandidates ?? getOutgoingTurnCandidates(wmeSdk, segmentIds);
        const byTurnId = new Map();

        const pickHighlight = (candidate, guidanceTurn) => {
            if (guidanceTurn.id === candidate.actualTurn?.id) {
                const targetSeg = candidate.actualToSegment || candidate.targetSegment;
                return {
                    ...candidate,
                    viaSegments: targetSeg && targetSeg.id !== candidate.targetSegment?.id ? [targetSeg] : [],
                    highlightFromSegment: candidate.actualFromSegment,
                    highlightTurn: candidate.actualTurn,
                };
            }
            const visualShield = Array.isArray(guidanceTurn.turnGuidance?.visualInstruction)
                ? guidanceTurn.turnGuidance.visualInstruction.find((item) => item?.signText)
                : null;
            const match = visualShield && candidate.shieldTargets?.find(
                (st) => st.shield.signText.toLowerCase() === visualShield.signText.trim().toLowerCase()
            );
            return match ? { ...candidate, targets: match.targets, viaSegments: match.viaSegments } : candidate;
        };

        for (const candidate of candidates) {
            let guidanceTurn = null;
            let direction = candidate.direction;

            if (hasExistingVisualOrTts(candidate.turn)) {
                guidanceTurn = candidate.turn;
            } else if (candidate.actualTurn && hasExistingVisualOrTts(candidate.actualTurn)) {
                guidanceTurn = candidate.actualTurn;
                direction = describeTurnDirection(candidate.actualFromSegment, candidate.actualToSegment || candidate.targetSegment, guidanceTurn);
            } else if (candidate.isFarTurn) {
                const filledStep = inspectPathSteps(wmeSdk, fromSegment, candidate.turn).steps.find((s) => hasExistingVisualOrTts(s.turn));
                if (filledStep) {
                    guidanceTurn = filledStep.turn;
                    direction = describeTurnDirection(filledStep.fromSegment, filledStep.toSegment, guidanceTurn);
                }
            }

            if (guidanceTurn && !byTurnId.has(guidanceTurn.id)) {
                byTurnId.set(guidanceTurn.id, {
                    guidanceTurn,
                    entryTurn: candidate.turn,
                    candidateKey: candidate.canEdit ? candidate.candidateKey : null,
                    direction,
                    guidance: guidanceTurn.turnGuidance,
                    isDownstream: guidanceTurn.id !== candidate.turn.id,
                    isFarTurn: candidate.isFarTurn,
                    highlightCandidate: pickHighlight(candidate, guidanceTurn),
                });
            }
        }

        let directTurns = [];
        try {
            directTurns = wmeSdk.DataModel.Turns.getTurnsFromSegment({ segmentId });
        } catch {
            // Ignore when turns cannot be queried.
        }

        for (const turn of directTurns) {
            if (
                !turn?.isAllowed || turn.isUTurn || turn.toSegmentId === turn.fromSegmentId ||
                isExcludedPathTurn(wmeSdk, turn) || byTurnId.has(turn.id) || !hasExistingVisualOrTts(turn)
            ) {
                continue;
            }
            const toSegment = wmeSdk.DataModel.Segments.getById({ segmentId: turn.toSegmentId });
            if (!toSegment) {
                continue;
            }
            const viaSegments = (turn.segmentPath || [])
                .map((id) => wmeSdk.DataModel.Segments.getById({ segmentId: id }))
                .filter(Boolean);

            byTurnId.set(turn.id, {
                guidanceTurn: turn,
                entryTurn: turn,
                candidateKey: null,
                direction: describeTurnDirection(fromSegment, toSegment, turn),
                guidance: turn.turnGuidance,
                isDownstream: false,
                isFarTurn: getFarTurnKind(turn) !== null,
                highlightCandidate: {
                    fromSegment,
                    toSegment,
                    targetSegment: toSegment,
                    targets: [{ segment: toSegment, fwd: Boolean(turn.toSegmentFwd) }],
                    viaSegments,
                    turn,
                },
            });
        }

        return Array.from(byTurnId.values()).sort((a, b) => (
            Number(b.entryTurn.fromSegmentFwd) - Number(a.entryTurn.fromSegmentFwd) ||
            a.direction.order - b.direction.order ||
            Number(a.isDownstream) - Number(b.isDownstream) ||
            String(a.guidanceTurn.id).localeCompare(String(b.guidanceTurn.id))
        ));
    }

    function applyTurnAutofill(wmeSdk, turnId, options = {}) {
        const turn = wmeSdk.DataModel.Turns.getById({ turnId });
        if (
            !turn ||
            !turn.isAllowed ||
            turn.isUTurn ||
            turn.toSegmentId === turn.fromSegmentId ||
            isExcludedPathTurn(wmeSdk, turn)
        ) {
            return { updated: false, reason: 'not-eligible' };
        }

        const fromSegment = wmeSdk.DataModel.Segments.getById({ segmentId: turn.fromSegmentId });
        const toSegment = wmeSdk.DataModel.Segments.getById({ segmentId: turn.toSegmentId });
        if (!toSegment || toSegment.junctionId != null) {
            return { updated: false, reason: 'roundabout-target' };
        }
        const isPathOrJb = getFarTurnKind(turn) !== null;
        const directShield = getPrimaryRoadShield(wmeSdk, turn.toSegmentId);
        if (!isPathOrJb && directShield && isStraightWithoutHardInstruction(wmeSdk, fromSegment, toSegment, turn)) {
            return { updated: false, reason: 'straight-no-instruction' };
        }

        if (!options.allowOverwrite && hasExistingVisualOrTts(turn)) {
            return { updated: false, reason: 'already-filled' };
        }

        if (!isEditingAllowedInWme(wmeSdk)) {
            return { updated: false, reason: 'editing-disabled' };
        }

        let shield = options.shield || directShield;
        if (!shield) {
            const resolvedTargets = resolveShieldTargetsForTurn(wmeSdk, fromSegment, turn);
            const uniqueShields = new Map(
                resolvedTargets
                    .flatMap((r) => (Array.isArray(r.availableShields) && r.availableShields.length > 0 ? r.availableShields : [r.shield]))
                    .map((s) => [`${s.id}:${s.signText}`, s])
            );
            if (uniqueShields.size === 1) {
                shield = uniqueShields.values().next().value;
            } else if (uniqueShields.size > 1) {
                return { updated: false, reason: 'ambiguous-shield' };
            }
        }
        if (!shield) {
            return { updated: false, reason: 'no-shield' };
        }

        const buildOptions = (typeof options.exitSign === 'string' && options.exitSign.trim() !== '' && options.exitSignId == null)
            ? { ...options, exitSignId: findDefaultExitSignId(wmeSdk, turn.fromSegmentId) }
            : options;

        const turnGuidance = options.suggestedGuidance
            ? cloneAndSanitizeTurnGuidance(options.suggestedGuidance, turn.turnGuidance, shield)
            : buildTurnGuidance(turn, shield, buildOptions);

        wmeSdk.DataModel.Turns.updateTurn({
            turnId: turn.id,
            turnGuidance,
        });

        return { updated: true, shield, turnGuidance };
    }

    // =========================================================================
    // Missing Street Road-Shield Detection & Application
    // =========================================================================

    function normalizeSignDescription(sign) {
        return String(sign?.description || '').toLowerCase().replace(/[_-]+/g, ' ');
    }

    function getShieldCategory(segment, roadNumber) {
        if (
            roadNumber.startsWith('M') ||
            /\(M\)$/i.test(roadNumber) ||
            segment?.roadType === ROAD_TYPE_FREEWAY
        ) {
            return 'motorway';
        }
        if (segment?.roadType === ROAD_TYPE_MAJOR_HIGHWAY) {
            return 'primary-a';
        }
        if (roadNumber.startsWith('A')) {
            return 'non-primary-a';
        }
        if (roadNumber.startsWith('B')) {
            return 'b-road';
        }
        return 'other';
    }

    function getShieldStyleGroup(category) {
        if (category === 'motorway') {
            return 'blue';
        }
        if (category === 'primary-a') {
            return 'green';
        }
        if (category === 'non-primary-a' || category === 'b-road') {
            return 'white';
        }
        return 'other';
    }

    function isMotorwaySignDescription(sign) {
        const desc = normalizeSignDescription(sign);
        return /\b(motorway|motorways|freeway|freeways|blue)\b/.test(desc);
    }

    function isNonMotorwaySignDescription(sign) {
        if (isMotorwaySignDescription(sign)) {
            return false;
        }
        const desc = normalizeSignDescription(sign);
        return /\b(non primary|b road|a road|white|green|local|minor|primary|major|secondary|regional|trunk)\b/.test(desc);
    }

    function scoreSignForCategory(sign, category, roadNumberLength = 0) {
        const desc = normalizeSignDescription(sign);
        let score = 0;

        if (category === 'motorway') {
            if (isMotorwaySignDescription(sign)) score += 10;
            if (/\b(non primary|b road|white|green|local|minor)\b/.test(desc)) score -= 8;
            if (/\bprimary\b/.test(desc) && !isMotorwaySignDescription(sign)) score -= 6;
            if (roadNumberLength > 0) {
                if (/\b(wide|long|large|extended)\b/.test(desc)) {
                    score += roadNumberLength >= 4 ? 2 : -1;
                } else if (/\b(regular|standard|short|narrow|normal)\b/.test(desc)) {
                    score += roadNumberLength <= 3 ? 2 : -1;
                }
            }
        } else if (category === 'primary-a') {
            if (/\bnon primary\b/.test(desc)) {
                score -= 10;
            } else if (/\b(primary|green|major|trunk)\b/.test(desc)) {
                score += 10;
            }
            if (/\b(motorway|motorways|freeway|freeways|blue|b road|white|minor|local)\b/.test(desc)) score -= 8;
        } else if (category === 'non-primary-a') {
            if (/\b(non primary|white|minor|local|other|b road|secondary|regional)\b/.test(desc)) score += 10;
            if (/\b(motorway|motorways|freeway|freeways|blue|green|major)\b/.test(desc)) score -= 8;
            if (/\bprimary\b/.test(desc) && !/\bnon primary\b/.test(desc)) score -= 6;
        } else if (category === 'b-road') {
            if (/\b(b road|non primary|white|local|minor|other|secondary|regional)\b/.test(desc)) score += 10;
            if (/\b(motorway|motorways|freeway|freeways|blue|green|major)\b/.test(desc)) score -= 8;
            if (/\bprimary\b/.test(desc) && !/\bnon primary\b/.test(desc)) score -= 6;
        }

        // Prefer tighter length-range signs (e.g. standard vs wide shields).
        const minLen = typeof sign.minTextLength === 'number' ? sign.minTextLength : 0;
        const maxLen = typeof sign.maxTextLength === 'number' && sign.maxTextLength > 0 ? sign.maxTextLength : 20;
        const span = Math.max(0, maxLen - minLen);
        score += Math.max(0, 5 - span * 0.25);

        return score;
    }

    function getEmpiricalSignTypeCounts(wmeSdk, category, roadNumberLength) {
        const counts = new Map();
        const targetGroup = getShieldStyleGroup(category);
        const allSegments = wmeSdk.DataModel.Segments?.getAll?.() || [];

        for (const seg of allSegments) {
            if (!seg || seg.primaryStreetId == null || seg.roadType === ROAD_TYPE_RAMP || seg.junctionId != null) {
                continue;
            }
            const street = wmeSdk.DataModel.Streets.getById({ streetId: seg.primaryStreetId });
            if (!street || street.signType == null) {
                continue;
            }
            const signText = typeof street.signText === 'string' ? street.signText.trim() : '';
            if (!signText || !isClassifiedRoadText(signText)) {
                continue;
            }
            if (getShieldStyleGroup(getShieldCategory(seg, signText)) !== targetGroup) {
                continue;
            }
            // Give extra weight when text length also matches (distinguishes standard vs wide shields).
            const weight = signText.length === roadNumberLength ? 3 : 1;
            counts.set(street.signType, (counts.get(street.signType) || 0) + weight);
        }

        return counts;
    }

    function findAvailableRoadShields(wmeSdk, segment, roadNumber) {
        const allSigns = wmeSdk.DataModel.Signs?.getAll?.({ type: 'ROAD_SHIELD' }) || [];
        const countryId = getSegmentCountryId(wmeSdk, segment.id);

        let countrySigns = countryId != null
            ? allSigns.filter((sign) => sign.countryId === countryId)
            : allSigns;
        if (countrySigns.length === 0) {
            countrySigns = allSigns;
        }

        const compatibleSigns = countrySigns.filter((sign) => {
            const minOk = !sign.minTextLength || roadNumber.length >= sign.minTextLength;
            const maxOk = !sign.maxTextLength || roadNumber.length <= sign.maxTextLength;
            return minOk && maxOk;
        });

        const candidateSigns = compatibleSigns.length > 0 ? compatibleSigns : countrySigns;
        const category = getShieldCategory(segment, roadNumber);
        const empiricalCounts = getEmpiricalSignTypeCounts(wmeSdk, category, roadNumber.length);

        const ranked = [...candidateSigns].sort((a, b) => {
            const empA = empiricalCounts.get(a.id) || 0;
            const empB = empiricalCounts.get(b.id) || 0;
            const totalA = (empA > 0 ? 100 + empA : 0) + scoreSignForCategory(a, category, roadNumber.length);
            const totalB = (empB > 0 ? 100 + empB : 0) + scoreSignForCategory(b, category, roadNumber.length);
            return totalB - totalA || a.id - b.id;
        });

        // If Signs.getAll wasn't populated (e.g. minimal environment) but empirical map data has a signType, synthesise it.
        if (ranked.length === 0 && empiricalCounts.size > 0) {
            const sortedEmp = [...empiricalCounts.entries()].sort((a, b) => b[1] - a[1]);
            for (const [id] of sortedEmp) {
                ranked.push({ id, description: `Sign ${id}`, type: 'ROAD_SHIELD' });
            }
        }

        // Only motorways retain a selector (for regular vs wide blue shields).
        // Primary Street & Minor Highway auto-pick the white sign; Major Highway auto-picks the green sign.
        if (category === 'motorway') {
            const anyDescribedMotorway = ranked.some((sign) => isMotorwaySignDescription(sign));
            let motorwaySigns;
            if (anyDescribedMotorway) {
                motorwaySigns = ranked.filter(
                    (sign) => isMotorwaySignDescription(sign) || (empiricalCounts.has(sign.id) && !isNonMotorwaySignDescription(sign))
                );
            } else {
                const greenEmp = getEmpiricalSignTypeCounts(wmeSdk, 'primary-a', roadNumber.length);
                const whiteEmp = getEmpiricalSignTypeCounts(wmeSdk, 'non-primary-a', roadNumber.length);
                motorwaySigns = ranked.filter((sign) => {
                    if (isNonMotorwaySignDescription(sign)) {
                        return false;
                    }
                    const knownOther = (greenEmp.has(sign.id) || whiteEmp.has(sign.id)) && !empiricalCounts.has(sign.id);
                    return !knownOther;
                });
            }
            const finalSigns = motorwaySigns.length > 0 ? motorwaySigns : ranked;
            return {
                category,
                bestSign: finalSigns[0] || null,
                signs: finalSigns,
                allowSignSelection: finalSigns.length > 1,
            };
        }

        const bestSign = ranked[0] || null;
        return {
            category,
            bestSign,
            signs: bestSign ? [bestSign] : [],
            allowSignSelection: false,
        };
    }

    function getMissingShieldSuggestionForSegment(wmeSdk, segment) {
        if (!segment || segment.primaryStreetId == null) {
            return null;
        }
        if (segment.roadType === ROAD_TYPE_RAMP || segment.junctionId != null) {
            return null;
        }

        const street = wmeSdk.DataModel.Streets.getById({ streetId: segment.primaryStreetId });
        if (!street || street.isEmpty) {
            return null;
        }

        // Already has a shield.
        if (street.signType != null && typeof street.signText === 'string' && street.signText.trim() !== '') {
            return null;
        }

        const roadNumber = extractClassifiedRoadNumber(street.name);
        if (!roadNumber) {
            return null;
        }

        const { bestSign, signs, category, allowSignSelection } = findAvailableRoadShields(wmeSdk, segment, roadNumber);
        if (!bestSign) {
            return null;
        }

        return {
            street,
            segment,
            roadNumber,
            category,
            bestSign,
            signs,
            allowSignSelection,
            canEdit: isEditingAllowedInWme(wmeSdk),
        };
    }

    function getMissingShieldSuggestions(wmeSdk, segmentIds) {
        if (!Array.isArray(segmentIds) || segmentIds.length === 0) {
            return [];
        }

        const seenStreetIds = new Set();
        const suggestions = [];

        // 1. Check the selected segment(s) themselves.
        for (const segmentId of segmentIds) {
            const segment = wmeSdk.DataModel.Segments.getById({ segmentId });
            const info = getMissingShieldSuggestionForSegment(wmeSdk, segment);
            if (info && !seenStreetIds.has(info.street.id)) {
                seenStreetIds.add(info.street.id);
                suggestions.push({
                    ...info,
                    source: 'selected',
                    turn: null,
                    fromSegment: segment,
                    toSegment: segment,
                    direction: null,
                });
            }
        }

        // 2. Check eligible outgoing turn target segments whose primary street is classified but missing a shield
        //    (only when a single segment is selected).
        if (segmentIds.length !== 1) {
            return suggestions;
        }
        for (const segmentId of segmentIds) {
            const fromSegment = wmeSdk.DataModel.Segments.getById({ segmentId });
            if (!fromSegment) {
                continue;
            }

            let turns;
            try {
                turns = wmeSdk.DataModel.Turns.getTurnsFromSegment({ segmentId });
            } catch {
                continue;
            }

            for (const turn of turns) {
                if (
                    !turn ||
                    !turn.isAllowed ||
                    turn.isUTurn ||
                    turn.toSegmentId === turn.fromSegmentId ||
                    isExcludedPathTurn(wmeSdk, turn)
                ) {
                    continue;
                }

                const toSegment = wmeSdk.DataModel.Segments.getById({ segmentId: turn.toSegmentId });
                if (!toSegment || toSegment.junctionId != null) {
                    continue;
                }
                if (isStraightWithoutHardInstruction(wmeSdk, fromSegment, toSegment, turn)) {
                    continue;
                }

                const info = getMissingShieldSuggestionForSegment(wmeSdk, toSegment);
                if (info && !seenStreetIds.has(info.street.id)) {
                    seenStreetIds.add(info.street.id);
                    suggestions.push({
                        ...info,
                        source: 'outgoing-turn',
                        turn,
                        fromSegment,
                        toSegment,
                        direction: describeTurnDirection(fromSegment, toSegment, turn),
                    });
                }
            }
        }

        return suggestions;
    }

    function applyStreetShield(wmeSdk, streetId, signType, signText, segmentId = null) {
        if (streetId == null || signType == null) {
            return { updated: false, reason: 'invalid-args' };
        }
        const trimmedText = typeof signText === 'string' ? signText.trim() : '';
        if (!trimmedText) {
            return { updated: false, reason: 'invalid-args' };
        }
        if (!isEditingAllowedInWme(wmeSdk)) {
            return { updated: false, reason: 'editing-disabled' };
        }
        if (typeof wmeSdk.DataModel.Streets?.updateStreet !== 'function') {
            return { updated: false, reason: 'unsupported' };
        }

        wmeSdk.DataModel.Streets.updateStreet({
            streetId,
            signType,
            signText: trimmedText,
        });

        return { updated: true, streetId, signType, signText: trimmedText };
    }

    // =========================================================================
    // Missing-TIO Dot Geometry & Collection
    // =========================================================================

    function lineStringIntersectsBBox(coordinates, bbox) {
        if (!Array.isArray(coordinates) || coordinates.length === 0 || !Array.isArray(bbox)) {
            return true;
        }

        const [minX, minY, maxX, maxY] = bbox;
        let segMinX = Infinity;
        let segMinY = Infinity;
        let segMaxX = -Infinity;
        let segMaxY = -Infinity;

        for (let i = 0; i < coordinates.length; i++) {
            const x = coordinates[i][0];
            const y = coordinates[i][1];
            if (x >= minX && x <= maxX && y >= minY && y <= maxY) {
                return true;
            }
            if (x < segMinX) segMinX = x;
            if (x > segMaxX) segMaxX = x;
            if (y < segMinY) segMinY = y;
            if (y > segMaxY) segMaxY = y;
        }

        return segMaxX >= minX && segMinX <= maxX && segMaxY >= minY && segMinY <= maxY;
    }

    function computeTurnDotPoint(fromSegment, turn, {
        isLeftHandTraffic: lht = true,
        zoomLevel = 18,
        slotIndex = 0,
    } = {}) {
        const coords = fromSegment?.geometry?.coordinates;
        if (!Array.isArray(coords) || coords.length < 2) {
            return null;
        }

        const walkCoords = turn.fromSegmentFwd ? [...coords].reverse() : coords;
        const refLat = walkCoords[0][1];
        const cosLat = Math.max(Math.cos((refLat * Math.PI) / 180), 1e-6);
        const metersPerDegLon = METERS_PER_DEGREE_LAT * cosLat;
        const metersPerPixel = (156543.03392 * cosLat) / Math.pow(2, zoomLevel);

        const segLengths = [];
        let totalLength = 0;
        for (let i = 0; i < walkCoords.length - 1; i++) {
            const dx = (walkCoords[i + 1][0] - walkCoords[i][0]) * metersPerDegLon;
            const dy = (walkCoords[i + 1][1] - walkCoords[i][1]) * METERS_PER_DEGREE_LAT;
            const len = Math.hypot(dx, dy);
            segLengths.push(len);
            totalLength += len;
        }
        if (totalLength <= 0) {
            return null;
        }

        const clampedZoom = Math.max(MIN_HIGHLIGHT_ZOOM, Math.min(22, zoomLevel));
        const sideOffsetPx = 10 + (clampedZoom - MIN_HIGHLIGHT_ZOOM) * 0.7;
        const backOffsetPx = 16 + (clampedZoom - MIN_HIGHLIGHT_ZOOM) * 1.2;
        const slotSpacingPx = 11;

        const desiredBackMeters = (backOffsetPx + slotIndex * slotSpacingPx) * metersPerPixel;
        const maxFraction = Math.min(0.75, 0.45 + slotIndex * 0.12);
        const targetDist = totalLength < 2
            ? totalLength * 0.5
            : Math.min(desiredBackMeters, totalLength * maxFraction);

        let walked = 0;
        let baseLon = walkCoords[0][0];
        let baseLat = walkCoords[0][1];
        let tx = 0;
        let ty = 0;

        for (let i = 0; i < segLengths.length; i++) {
            const segLen = segLengths[i];
            if (segLen <= 0) {
                continue;
            }
            const a = walkCoords[i];
            const b = walkCoords[i + 1];
            const isTargetSegment = walked + segLen >= targetDist || i === segLengths.length - 1;
            if (isTargetSegment) {
                const remain = Math.max(0, Math.min(segLen, targetDist - walked));
                const ratio = remain / segLen;
                baseLon = a[0] + (b[0] - a[0]) * ratio;
                baseLat = a[1] + (b[1] - a[1]) * ratio;
                // Forward tangent points from b towards a (towards the junction node).
                const fwdDx = (a[0] - b[0]) * metersPerDegLon;
                const fwdDy = (a[1] - b[1]) * METERS_PER_DEGREE_LAT;
                tx = fwdDx / segLen;
                ty = fwdDy / segLen;
                break;
            }
            walked += segLen;
        }

        if (tx === 0 && ty === 0) {
            return null;
        }

        // Left normal for LHT (-ty, tx), right normal for RHT (ty, -tx).
        const nx = lht ? -ty : ty;
        const ny = lht ? tx : -tx;
        const sideMeters = sideOffsetPx * metersPerPixel;

        return [
            baseLon + (nx * sideMeters) / metersPerDegLon,
            baseLat + (ny * sideMeters) / METERS_PER_DEGREE_LAT,
        ];
    }

    function isClassifiedFromSegment(wmeSdk, segment) {
        if (!segment || segment.primaryStreetId == null) {
            return false;
        }
        const street = wmeSdk.DataModel.Streets.getById({ streetId: segment.primaryStreetId });
        if (!street) {
            return false;
        }
        if (typeof street.signText === 'string' && isClassifiedRoadText(street.signText.trim())) {
            return true;
        }
        if (typeof street.name === 'string' && isClassifiedRoadText(street.name.trim())) {
            return true;
        }
        return false;
    }

    function shouldHighlightFromSegment(wmeSdk, fromSegment, {
        classifiedFromRoadsOnly = false,
        includeStreetsInHighlights = false,
    } = {}) {
        if (!fromSegment || fromSegment.isDrivable === false) {
            return false;
        }

        const isAllowedRoadType = (
            HIGHLIGHT_FROM_ROAD_TYPES.has(fromSegment.roadType) ||
            (!classifiedFromRoadsOnly && includeStreetsInHighlights && fromSegment.roadType === ROAD_TYPE_STREET)
        );
        if (!isAllowedRoadType) {
            return false;
        }

        if (classifiedFromRoadsOnly) {
            // Keep roundabout exits and ramp turns; require A/B/M classification on other roads.
            if (fromSegment.junctionId != null || fromSegment.roadType === ROAD_TYPE_RAMP) {
                return true;
            }
            return isClassifiedFromSegment(wmeSdk, fromSegment);
        }

        return true;
    }

    function collectMissingTioDotFeatures(wmeSdk, {
        extent = null,
        zoomLevel = 18,
        isLeftHandTraffic: lht = true,
        classifiedFromRoadsOnly = false,
        includeStreetsInHighlights = false,
    } = {}) {
        const allSegments = wmeSdk.DataModel.Segments.getAll();
        const features = [];

        for (const fromSegment of allSegments) {
            if (!shouldHighlightFromSegment(wmeSdk, fromSegment, {
                classifiedFromRoadsOnly,
                includeStreetsInHighlights,
            })) {
                continue;
            }
            if (extent && !lineStringIntersectsBBox(fromSegment.geometry?.coordinates, extent)) {
                continue;
            }

            let turns;
            try {
                turns = wmeSdk.DataModel.Turns.getTurnsFromSegment({ segmentId: fromSegment.id });
            } catch {
                continue;
            }

            const missingByDir = { true: [], false: [] };
            const seenTargetKeysByDir = { true: new Set(), false: new Set() };
            const seenTargetSegIdsByDir = { true: new Set(), false: new Set() };
            const seenActualTurnIdsByDir = { true: new Set(), false: new Set() };

            const orderedTurns = [...turns].sort(
                (a, b) => Number(getFarTurnKind(a) !== null) - Number(getFarTurnKind(b) !== null)
            );

            for (const turn of orderedTurns) {
                if (!turn || !turn.isAllowed || turn.isUTurn || turn.toSegmentId === turn.fromSegmentId) {
                    continue;
                }
                if (hasExistingVisualOrTts(turn)) {
                    continue;
                }
                // Keep straight heuristics when determining map dot / pill counts.
                const resolvedTargets = resolveShieldTargetsForTurn(wmeSdk, fromSegment, turn, {
                    includeStraightPathTurns: false,
                }).filter((r) => (
                    !r.anyPathStepFilled &&
                    (!r.actualTurn || !hasExistingVisualOrTts(r.actualTurn))
                ));
                if (resolvedTargets.length === 0) {
                    continue;
                }

                const dirKey = String(Boolean(turn.fromSegmentFwd));
                const seenTargets = seenTargetKeysByDir[dirKey];
                const seenTargetSegIds = seenTargetSegIdsByDir[dirKey];
                const seenActualTurnIds = seenActualTurnIdsByDir[dirKey];
                const isFar = getFarTurnKind(turn) !== null;

                const hasNewDestination = resolvedTargets.some((r) => {
                    const destKey = `${r.targetSegmentId}:${r.targetSegmentFwd}`;
                    const actualTurnId = (r.actualTurn || turn).id;
                    if (seenTargets.has(destKey) || seenActualTurnIds.has(actualTurnId)) {
                        return false;
                    }
                    if (
                        isFar &&
                        Array.isArray(r.viaSegmentIds) &&
                        r.viaSegmentIds.some((segId) => seenTargetSegIds.has(segId))
                    ) {
                        return false;
                    }
                    return true;
                });
                if (!hasNewDestination) {
                    continue;
                }
                for (const r of resolvedTargets) {
                    seenTargets.add(`${r.targetSegmentId}:${r.targetSegmentFwd}`);
                    seenActualTurnIds.add((r.actualTurn || turn).id);
                    if (!isFar) {
                        seenTargetSegIds.add(r.targetSegmentId);
                    }
                }
                missingByDir[dirKey].push(turn);
            }

            for (const dirKey of ['true', 'false']) {
                const dirTurns = missingByDir[dirKey];
                for (let slotIndex = 0; slotIndex < dirTurns.length; slotIndex++) {
                    const turn = dirTurns[slotIndex];
                    const point = computeTurnDotPoint(fromSegment, turn, {
                        isLeftHandTraffic: lht,
                        zoomLevel,
                        slotIndex,
                    });
                    if (!point) {
                        continue;
                    }
                    features.push({
                        id: `tga-missing-${turn.id}`,
                        type: 'Feature',
                        geometry: {
                            type: 'Point',
                            coordinates: point,
                        },
                        properties: {
                            role: 'missing-tio-dot',
                            turnId: turn.id,
                            fromSegmentId: fromSegment.id,
                        },
                    });
                }
            }
        }

        return features;
    }

    // =========================================================================
    // Map Layers (Missing-TIO & Hover Highlights)
    // =========================================================================

    function setupHighlightLayer() {
        try {
            sdk.Map.addLayer({
                layerName: HIGHLIGHT_LAYER_NAME,
                styleRules: [
                    {
                        predicate: (properties, zoomLevel) => (
                            zoomLevel >= MIN_HIGHLIGHT_ZOOM && properties.role === 'missing-tio-dot'
                        ),
                        style: {
                            fill: true,
                            fillColor: '#ff4da6',
                            fillOpacity: 0.95,
                            stroke: true,
                            strokeColor: '#ffffff',
                            strokeOpacity: 0.95,
                            strokeWidth: 1.5,
                            pointRadius: 4.5,
                        },
                    },
                ],
            });
        } catch (err) {
            console.warn(`[${SCRIPT_NAME}] Could not create missing-TIO highlight layer:`, err);
        }
    }

    function setupHoverLayer() {
        try {
            sdk.Map.addLayer({
                layerName: HOVER_LAYER_NAME,
                styleRules: [
                    {
                        predicate: (properties) => properties.role === 'outline',
                        style: {
                            stroke: true,
                            strokeColor: '#ffffff',
                            strokeOpacity: 0.95,
                            strokeWidth: 14,
                            strokeLinecap: 'round',
                            fill: true,
                            fillColor: '#ffffff',
                            fillOpacity: 0.9,
                            pointRadius: 11,
                        },
                    },
                    {
                        predicate: (properties) => properties.role === 'via',
                        style: {
                            stroke: true,
                            strokeColor: '#ff9800',
                            strokeOpacity: 0.95,
                            strokeWidth: 8,
                            strokeLinecap: 'round',
                            fill: true,
                            fillColor: '#ff9800',
                            fillOpacity: 0.95,
                            pointRadius: 7,
                        },
                    },
                    {
                        predicate: (properties) => properties.role === 'target',
                        style: {
                            stroke: true,
                            strokeColor: '#00a8ff',
                            strokeOpacity: 0.95,
                            strokeWidth: 8,
                            strokeLinecap: 'round',
                            fill: true,
                            fillColor: '#00a8ff',
                            fillOpacity: 0.95,
                            pointRadius: 7,
                        },
                    },
                ],
            });
        } catch (err) {
            console.warn(`[${SCRIPT_NAME}] Could not create hover layer:`, err);
        }
    }

    function syncLayerZIndexes() {
        if (!sdk?.Map?.getLayerZIndex || !sdk?.Map?.setLayerZIndex) {
            return;
        }
        try {
            const roadsZIndex = sdk.Map.getLayerZIndex({ layerName: ROADS_LAYER_NAME });
            if (typeof roadsZIndex === 'number') {
                sdk.Map.setLayerZIndex({ layerName: HIGHLIGHT_LAYER_NAME, zIndex: roadsZIndex + 2 });
                sdk.Map.setLayerZIndex({ layerName: HOVER_LAYER_NAME, zIndex: roadsZIndex + 3 });
            }
        } catch {
            // Ignore if roads layer is not yet initialised.
        }
    }

    function clearMissingTioHighlights() {
        if (!sdk) {
            return;
        }
        try {
            sdk.Map.removeAllFeaturesFromLayer({ layerName: HIGHLIGHT_LAYER_NAME });
        } catch {
            // Ignore when the layer has no features or is unavailable.
        }
    }

    function updateDrivingSide() {
        if (isLeftHandTraffic !== null || !sdk?.DataModel?.Countries?.getTopCountry) {
            return;
        }
        try {
            const topCountry = sdk.DataModel.Countries.getTopCountry();
            if (topCountry && typeof topCountry.isLeftHandTraffic === 'boolean') {
                isLeftHandTraffic = topCountry.isLeftHandTraffic;
            }
        } catch {
            // Fall back to default driving side.
        }
    }

    function scheduleHighlightRender(immediate = false) {
        if (highlightDebounceTimer !== null) {
            clearTimeout(highlightDebounceTimer);
            highlightDebounceTimer = null;
        }
        if (immediate) {
            renderMissingTioHighlights();
            return;
        }
        highlightDebounceTimer = setTimeout(() => {
            highlightDebounceTimer = null;
            renderMissingTioHighlights();
        }, HIGHLIGHT_DEBOUNCE_MS);
    }

    function renderMissingTioHighlights() {
        if (!sdk?.Map) {
            return;
        }

        syncLayerZIndexes();
        updateDrivingSide();

        const zoomLevel = sdk.Map.getZoomLevel();
        const shouldShow = Boolean(settings.showMissingTioDots && zoomLevel >= MIN_HIGHLIGHT_ZOOM);

        try {
            if (sdk.Map.isLayerVisible({ layerName: HIGHLIGHT_LAYER_NAME }) !== shouldShow) {
                sdk.Map.setLayerVisibility({ layerName: HIGHLIGHT_LAYER_NAME, visibility: shouldShow });
            }
        } catch {
            // Ignore if layer visibility cannot be queried yet.
        }

        if (!shouldShow) {
            clearMissingTioHighlights();
            updateSidebarStatus(null);
            return;
        }

        const extent = sdk.Map.getMapExtent();
        const features = collectMissingTioDotFeatures(sdk, {
            extent,
            zoomLevel,
            isLeftHandTraffic: isLeftHandTraffic !== false,
            classifiedFromRoadsOnly: settings.classifiedFromRoadsOnly,
            includeStreetsInHighlights: settings.includeStreetsInHighlights,
        });

        clearMissingTioHighlights();
        if (features.length > 0) {
            try {
                sdk.Map.addFeaturesToLayer({
                    layerName: HIGHLIGHT_LAYER_NAME,
                    features,
                });
            } catch (err) {
                console.warn(`[${SCRIPT_NAME}] Could not render missing-TIO dots:`, err);
            }
        }
        updateSidebarStatus(features.length);
    }

    function highlightTurn(candidate) {
        if (!sdk || !candidate) {
            return;
        }

        clearHoverHighlight();

        const features = [];
        if (Array.isArray(candidate.viaSegments)) {
            candidate.viaSegments.forEach((viaSeg, idx) => {
                const viaGeom = viaSeg?.geometry;
                if (viaGeom?.type === 'LineString') {
                    features.push(
                        {
                            id: `tga-via-outline-${idx}`,
                            type: 'Feature',
                            geometry: viaGeom,
                            properties: { role: 'outline' },
                        },
                        {
                            id: `tga-via-line-${idx}`,
                            type: 'Feature',
                            geometry: viaGeom,
                            properties: { role: 'via' },
                        }
                    );
                }
            });
        }

        const targetSegments = Array.isArray(candidate.targets) && candidate.targets.length > 0
            ? mergeUniqueBy(candidate.targets.map((t) => t.segment), (s) => s.id)
            : [candidate.targetSegment || candidate.toSegment].filter(Boolean);
        targetSegments.forEach((targetSeg, idx) => {
            const targetGeom = targetSeg?.geometry;
            if (targetGeom?.type === 'LineString') {
                features.push(
                    {
                        id: `tga-target-outline-${idx}`,
                        type: 'Feature',
                        geometry: targetGeom,
                        properties: { role: 'outline' },
                    },
                    {
                        id: `tga-target-line-${idx}`,
                        type: 'Feature',
                        geometry: targetGeom,
                        properties: { role: 'target' },
                    }
                );
            }
        });

        const highlightFromSeg = candidate.highlightFromSegment || candidate.fromSegment;
        const highlightTurnObj = candidate.highlightTurn || candidate.turn;
        const junctionPoint = getTurnJunctionPoint(highlightFromSeg, highlightTurnObj);
        if (junctionPoint) {
            const pointGeometry = { type: 'Point', coordinates: junctionPoint };
            features.push(
                {
                    id: 'tga-node-outline',
                    type: 'Feature',
                    geometry: pointGeometry,
                    properties: { role: 'outline' },
                },
                {
                    id: 'tga-node-point',
                    type: 'Feature',
                    geometry: pointGeometry,
                    properties: { role: 'target' },
                }
            );
        }

        if (features.length === 0) {
            return;
        }

        try {
            sdk.Map.addFeaturesToLayer({
                layerName: HOVER_LAYER_NAME,
                features,
            });
        } catch (err) {
            console.warn(`[${SCRIPT_NAME}] Could not highlight turn:`, err);
        }
    }

    function clearHoverHighlight() {
        if (!sdk) {
            return;
        }

        try {
            sdk.Map.removeAllFeaturesFromLayer({ layerName: HOVER_LAYER_NAME });
        } catch {
            // Ignore when the layer has no features or is unavailable.
        }
    }

    function clearActiveCandidate() {
        activeCandidateKey = null;
        activeCandidate = null;
        clearHoverHighlight();
    }

    function restoreOrClearHighlight() {
        if (activeCandidate) {
            highlightTurn(activeCandidate);
        } else {
            clearHoverHighlight();
        }
    }

    // =========================================================================
    // UI: Sidebar Tab
    // =========================================================================

    async function registerSidebarTab() {
        if (!sdk?.Sidebar?.registerScriptTab) {
            return;
        }
        try {
            const { tabLabel, tabPane } = await sdk.Sidebar.registerScriptTab();
            tabLabel.textContent = 'TIO Autofill';
            tabPane.replaceChildren(createSidebarContent());
        } catch (err) {
            console.warn(`[${SCRIPT_NAME}] Could not register sidebar tab:`, err);
        }
    }

    function createSidebarContent() {
        const container = document.createElement('div');
        container.className = 'tga-sidebar';

        const heading = document.createElement('div');
        heading.className = 'tga-sidebar-heading';
        heading.textContent = 'Turn Guidance Autofill';
        container.appendChild(heading);

        const toggleRow = document.createElement('label');
        toggleRow.className = 'tga-sidebar-toggle';

        const showDotsCheckbox = document.createElement('input');
        showDotsCheckbox.type = 'checkbox';
        showDotsCheckbox.checked = settings.showMissingTioDots;

        const swatch = document.createElement('span');
        swatch.className = 'tga-pink-swatch';

        const labelText = document.createElement('span');
        labelText.textContent = 'Highlight turns missing TIO';

        toggleRow.appendChild(showDotsCheckbox);
        toggleRow.appendChild(swatch);
        toggleRow.appendChild(labelText);
        container.appendChild(toggleRow);

        const subOptions = document.createElement('div');
        subOptions.className = 'tga-sidebar-suboptions';

        const classifiedRow = document.createElement('label');
        classifiedRow.className = 'tga-sidebar-subtoggle';
        const classifiedCheckbox = document.createElement('input');
        classifiedCheckbox.type = 'checkbox';
        classifiedCheckbox.checked = settings.classifiedFromRoadsOnly;
        const classifiedText = document.createElement('span');
        classifiedText.textContent = 'Classified roads only';
        classifiedRow.title = 'Only highlight turns from roads with an A/B/M road number (roundabouts and ramps are still included)';
        classifiedRow.appendChild(classifiedCheckbox);
        classifiedRow.appendChild(classifiedText);
        subOptions.appendChild(classifiedRow);

        const streetsRow = document.createElement('label');
        streetsRow.className = 'tga-sidebar-subtoggle';
        const streetsCheckbox = document.createElement('input');
        streetsCheckbox.type = 'checkbox';
        streetsCheckbox.checked = settings.includeStreetsInHighlights;
        const streetsText = document.createElement('span');
        streetsText.textContent = 'Include Street segments';
        streetsRow.title = 'Also highlight turns originating from Street (white) segments';
        streetsRow.appendChild(streetsCheckbox);
        streetsRow.appendChild(streetsText);
        subOptions.appendChild(streetsRow);

        container.appendChild(subOptions);

        const syncSubOptionStates = () => {
            const dotsEnabled = settings.showMissingTioDots;
            classifiedCheckbox.disabled = !dotsEnabled;
            classifiedRow.classList.toggle('is-disabled', !dotsEnabled);

            const streetsDisabled = !dotsEnabled || settings.classifiedFromRoadsOnly;
            streetsCheckbox.disabled = streetsDisabled;
            streetsRow.classList.toggle('is-disabled', streetsDisabled);
        };

        showDotsCheckbox.addEventListener('change', () => {
            settings.showMissingTioDots = showDotsCheckbox.checked;
            saveSettings();
            syncSubOptionStates();
            scheduleHighlightRender(true);
        });

        classifiedCheckbox.addEventListener('change', () => {
            settings.classifiedFromRoadsOnly = classifiedCheckbox.checked;
            saveSettings();
            syncSubOptionStates();
            scheduleHighlightRender(true);
        });

        streetsCheckbox.addEventListener('change', () => {
            settings.includeStreetsInHighlights = streetsCheckbox.checked;
            saveSettings();
            scheduleHighlightRender(true);
        });

        syncSubOptionStates();

        const hint = document.createElement('div');
        hint.className = 'tga-sidebar-hint';
        hint.textContent = `Shows a small pink dot beside turns onto classified shielded roads (zoom ${MIN_HIGHLIGHT_ZOOM}+) that do not have a visual instruction or TTS yet.`;
        container.appendChild(hint);

        sidebarCountEl = document.createElement('div');
        sidebarCountEl.className = 'tga-sidebar-status';
        updateSidebarStatus(null);
        container.appendChild(sidebarCountEl);

        const expSection = document.createElement('div');
        expSection.className = 'tga-sidebar-section';

        const previewRow = document.createElement('label');
        previewRow.className = 'tga-sidebar-toggle';

        const previewCheckbox = document.createElement('input');
        previewCheckbox.type = 'checkbox';
        previewCheckbox.checked = settings.showMapTioPreview;

        const previewLabel = document.createElement('span');
        previewLabel.textContent = 'Preview turn instructions on map';

        const expPill = document.createElement('span');
        expPill.className = 'tga-exp-pill';
        expPill.textContent = 'Beta';

        previewRow.appendChild(previewCheckbox);
        previewRow.appendChild(previewLabel);
        previewRow.appendChild(expPill);
        expSection.appendChild(previewRow);

        const previewHint = document.createElement('div');
        previewHint.className = 'tga-sidebar-hint';
        previewHint.textContent = 'Shows Waze-style turn banners (including downstream turns with guidance and TTS) in the top-left of the map when a segment is selected.';
        expSection.appendChild(previewHint);

        previewCheckbox.addEventListener('change', () => {
            settings.showMapTioPreview = previewCheckbox.checked;
            saveSettings();
            scheduleRender();
        });

        container.appendChild(expSection);

        return container;
    }

    function updateSidebarStatus(dotCount) {
        if (!sidebarCountEl) {
            return;
        }
        if (!settings.showMissingTioDots) {
            sidebarCountEl.textContent = 'Highlights disabled';
            return;
        }
        const zoom = sdk?.Map?.getZoomLevel?.();
        if (typeof zoom === 'number' && zoom < MIN_HIGHLIGHT_ZOOM) {
            sidebarCountEl.textContent = `Zoom in to level ${MIN_HIGHLIGHT_ZOOM}+ to show highlights`;
            return;
        }
        if (typeof dotCount === 'number') {
            sidebarCountEl.textContent = dotCount === 1
                ? 'Showing 1 turn in view'
                : `Showing ${dotCount} turns in view`;
        } else {
            sidebarCountEl.textContent = 'Ready';
        }
    }

    // =========================================================================
    // UI: Map Turn Instruction Preview HUD
    // =========================================================================

    const HUD_ARROW_SVGS = {
        roundabout: '<circle cx="14" cy="15" r="5.5"/><path d="M14 25V20.5M18 11L22 7M17.5 6.5H22.5V11.5"/>',
        uturn: '<path d="M19 24V11A5 5 0 0 0 9 11V19M5 15L9 19L13 15"/>',
        left: '<path d="M19 24V13A3 3 0 0 0 16 10H7M11 6L7 10L11 14"/>',
        right: '<path d="M9 24V13A3 3 0 0 1 12 10H21M17 6L21 10L17 14"/>',
        slightLeft: '<path d="M18 24V16L9 7M9 13V7H15"/>',
        slightRight: '<path d="M10 24V16L19 7M13 7H19V13"/>',
        sharpLeft: '<path d="M19 24V11L7 19M8 13L7 19L13 19"/>',
        sharpRight: '<path d="M9 24V11L21 19M15 19L21 19L20 13"/>',
        straight: '<path d="M14 24V6M9 11L14 6L19 11"/>',
    };
    const HUD_SPEAKER_SVG = '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M2 6v4h2.8L8.5 13V3L4.8 6H2zm9.3-1.4a.75.75 0 0 0-1.06 1.06 3.5 3.5 0 0 1 0 4.56.75.75 0 1 0 1.06 1.06 5 5 0 0 0 0-6.68zm1.9-1.9a.75.75 0 0 0-1.06 1.06 6.2 6.2 0 0 1 0 8.48.75.75 0 1 0 1.06 1.06 7.7 7.7 0 0 0 0-10.6z"/></svg>';

    function getManeuverArrowHtml(direction, opCode) {
        const label = direction?.label || '';
        const key = (opCode === 'ROUNDABOUT_ENTER' || label === 'Roundabout' || label === 'Roundabout exit') ? 'roundabout'
            : opCode === 'UTURN' ? 'uturn'
            : (opCode === 'TURN_LEFT' || label === 'Left') ? 'left'
            : (opCode === 'TURN_RIGHT' || label === 'Right') ? 'right'
            : (opCode === 'KEEP_LEFT' || opCode === 'EXIT_LEFT' || label === 'Keep left' || label === 'Slight left') ? 'slightLeft'
            : (opCode === 'KEEP_RIGHT' || opCode === 'EXIT_RIGHT' || label === 'Keep right' || label === 'Slight right') ? 'slightRight'
            : label === 'Sharp left' ? 'sharpLeft'
            : label === 'Sharp right' ? 'sharpRight'
            : 'straight';
        return `<svg viewBox="0 0 28 28" width="26" height="26" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${HUD_ARROW_SVGS[key]}</svg>`;
    }

    function appendGuidanceEntries(container, entries, textClass, shieldClass) {
        const addSpan = (text) => {
            if (!text) return;
            const span = document.createElement('span');
            span.className = textClass;
            span.textContent = text;
            container.appendChild(span);
        };
        for (const item of entries || []) {
            if (typeof item === 'string') {
                addSpan(item.trim());
            } else if (item && typeof item === 'object') {
                const signText = typeof item.signText === 'string' ? item.signText.trim() : '';
                if (item.id != null && signText) {
                    const img = document.createElement('img');
                    img.className = shieldClass;
                    img.src = getShieldImageUrl(sdk, { id: item.id, signText });
                    img.alt = signText;
                    img.addEventListener('error', () => img.remove());
                    container.appendChild(img);
                } else {
                    addSpan(signText);
                }
                addSpan(typeof item.direction === 'string' ? item.direction.trim() : '');
            }
        }
    }

    function handleHudTtsClick(ttsText, entry) {
        // Hook point for WME's native TTS reader once wired up.
        void ttsText;
        void entry;
    }

    function openFeatureEditorForSegment(segmentId) {
        if (segmentId == null || typeof sdk?.Editing?.setSelection !== 'function') {
            return;
        }
        preserveSelectionStateForSegmentId = segmentId;
        setTimeout(() => {
            if (preserveSelectionStateForSegmentId === segmentId) {
                preserveSelectionStateForSegmentId = null;
            }
        }, 400);
        try {
            sdk.Editing.clearSelection?.();
            sdk.Editing.setSelection({ selection: { objectType: 'segment', ids: [segmentId] } });
        } catch (err) {
            preserveSelectionStateForSegmentId = null;
            console.warn(`[${SCRIPT_NAME}] Could not switch to feature editor:`, err);
        }
    }

    function buildMapTioPreviewCard(entry) {
        const card = document.createElement('div');
        card.className = 'tga-hud-card';
        if (entry.candidateKey && entry.candidateKey === activeCandidateKey) {
            card.classList.add('is-active');
        }
        if (entry.candidateKey) {
            card.classList.add('is-clickable');
            card.title = 'Click to edit this turn instruction in the sidebar';
        }

        const main = document.createElement('div');
        main.className = 'tga-hud-main';

        const iconBox = document.createElement('div');
        iconBox.className = 'tga-hud-icon';
        iconBox.title = entry.direction?.label || 'Turn';
        iconBox.innerHTML = getManeuverArrowHtml(entry.direction, entry.guidanceTurn?.instructionOpCode);

        const body = document.createElement('div');
        body.className = 'tga-hud-body';

        const topRow = document.createElement('div');
        topRow.className = 'tga-hud-top-row';
        const dist = document.createElement('span');
        dist.className = 'tga-hud-dist';
        dist.textContent = '200 yd';
        topRow.appendChild(dist);

        const exitText = entry.guidance?.exitSigns?.[0]?.description?.trim() || '';
        if (exitText) {
            const exitBadge = document.createElement('span');
            exitBadge.className = 'tga-hud-exit';
            exitBadge.textContent = exitText;
            exitBadge.title = `Exit ${exitText}`;
            topRow.appendChild(exitBadge);
        }
        body.appendChild(topRow);

        for (const [items, rowCls, textCls, shieldCls] of [
            [entry.guidance?.visualInstruction, 'tga-hud-visual', 'tga-hud-dest', 'tga-hud-shield'],
            [entry.guidance?.towards, 'tga-hud-towards', 'tga-hud-towards-text', 'tga-hud-towards-shield'],
        ]) {
            if (Array.isArray(items) && items.length > 0) {
                const row = document.createElement('div');
                row.className = rowCls;
                appendGuidanceEntries(row, items, textCls, shieldCls);
                if (row.childNodes.length > 0) {
                    body.appendChild(row);
                }
            }
        }

        main.append(iconBox, body);
        card.appendChild(main);

        const ttsText = typeof entry.guidance?.tts === 'string' ? entry.guidance.tts.trim() : '';
        if (ttsText) {
            const ttsBtn = document.createElement('button');
            ttsBtn.type = 'button';
            ttsBtn.className = 'tga-hud-tts';
            ttsBtn.dataset.ttsText = ttsText;
            ttsBtn.title = `TTS: ${ttsText}`;
            ttsBtn.innerHTML = HUD_SPEAKER_SVG;
            const ttsSpan = document.createElement('span');
            ttsSpan.className = 'tga-hud-tts-text';
            ttsSpan.textContent = ttsText;
            ttsBtn.appendChild(ttsSpan);
            ttsBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                handleHudTtsClick(ttsText, entry);
            });
            card.appendChild(ttsBtn);
        }

        card.addEventListener('mouseenter', () => highlightTurn(entry.highlightCandidate));
        card.addEventListener('mouseleave', restoreOrClearHighlight);

        if (entry.candidateKey) {
            card.addEventListener('click', () => {
                const gp = document.querySelector('#segment-edit-general');
                const editorVisible = Boolean(gp && gp.offsetParent !== null);
                if (editorVisible && activeCandidateKey === entry.candidateKey) {
                    clearActiveCandidate();
                } else {
                    activeCandidateKey = entry.candidateKey;
                    activeCandidate = entry.highlightCandidate;
                    if (entry.isFarTurn) {
                        farTurnsExpanded = true;
                    }
                    highlightTurn(entry.highlightCandidate);
                    if (!editorVisible) {
                        openFeatureEditorForSegment(entry.entryTurn?.fromSegmentId);
                    }
                }
                scheduleRender();
            });
        }

        return card;
    }

    function clearMapTioPreview() {
        document.getElementById(MAP_PREVIEW_ID)?.remove();
    }

    function renderMapTioPreview(segmentIds, candidates = null) {
        if (!settings.showMapTioPreview || !Array.isArray(segmentIds) || segmentIds.length !== 1) {
            clearMapTioPreview();
            return;
        }
        const entries = collectMapTioPreviewEntries(sdk, segmentIds, candidates);
        let host = null;
        try {
            host = sdk?.Map?.getMapViewportElement?.() || null;
        } catch {
            // Fall through to DOM query.
        }
        host ||= document.querySelector('#WazeMap, .olMapViewport');
        if (entries.length === 0 || !host) {
            clearMapTioPreview();
            return;
        }

        const hud = document.createElement('div');
        hud.id = MAP_PREVIEW_ID;
        for (const eventType of ['mousedown', 'pointerdown', 'mouseup', 'pointerup', 'click', 'dblclick', 'wheel']) {
            hud.addEventListener(eventType, (e) => e.stopPropagation());
        }
        for (const entry of entries) {
            hud.appendChild(buildMapTioPreviewCard(entry));
        }

        const existing = document.getElementById(MAP_PREVIEW_ID);
        if (existing) {
            existing.replaceWith(hud);
        } else {
            host.appendChild(hud);
        }
    }

    // =========================================================================
    // UI: Edit Panel, Missing-Shield Card & Inline Editor
    // =========================================================================

    function getFarTurnBadgeLabel(candidate) {
        if (candidate.farTurnKind === 'junction-box') {
            return 'JB path';
        }
        if (candidate.farTurnKind === 'path') {
            return 'Path';
        }
        return null;
    }

    function getPrimaryTurnOptionLabel(candidate) {
        if (candidate.farTurnKind === 'junction-box') {
            return 'JB path turn';
        }
        if (candidate.farTurnKind === 'path') {
            return 'Path turn';
        }
        return 'Entry turn';
    }

    function formatHopsAhead(hopsAhead) {
        if (!hopsAhead || hopsAhead <= 0) {
            return '';
        }
        return hopsAhead === 1 ? '1 seg ahead' : `${hopsAhead} segs ahead`;
    }

    function findPanelInsertTarget(generalPanel) {
        const attrForm = generalPanel.querySelector('.attributes-form');
        if (!attrForm) {
            return { parent: generalPanel, before: null };
        }

        const formGroups = attrForm.querySelectorAll('.form-group');
        for (const group of formGroups) {
            const label = group.querySelector('wz-label, label');
            if (label && /^routing\b/i.test(label.textContent.trim())) {
                return { parent: group.parentElement, before: group };
            }
        }

        const restrictions = attrForm.querySelector('.restriction-editing');
        if (restrictions) {
            const prev = restrictions.previousElementSibling;
            if (prev && prev.classList.contains('form-group') && /\brouting\b/i.test(prev.textContent || '')) {
                return { parent: prev.parentElement, before: prev };
            }
            return { parent: restrictions.parentElement, before: restrictions };
        }

        return { parent: attrForm.parentElement, before: attrForm };
    }

    function buildMissingShieldCard(item) {
        let selectedSign = item.bestSign;

        const card = document.createElement('div');
        card.className = 'tga-shield-card';

        if (item.source === 'outgoing-turn' && item.turn) {
            card.addEventListener('mouseenter', () => highlightTurn({
                fromSegment: item.fromSegment,
                toSegment: item.toSegment,
                targetSegment: item.toSegment,
                turn: item.turn,
            }));
            card.addEventListener('mouseleave', restoreOrClearHighlight);
        }

        const topRow = document.createElement('div');
        topRow.className = 'tga-shield-card-row';

        if (item.direction) {
            const arrowSpan = document.createElement('span');
            arrowSpan.className = 'tga-arrow';
            arrowSpan.textContent = item.direction.arrow;
            arrowSpan.title = item.direction.label;
            topRow.appendChild(arrowSpan);
        }

        const previewImg = document.createElement('img');
        previewImg.className = 'tga-shield-img';
        previewImg.src = getShieldImageUrl(sdk, { id: selectedSign.id, signText: item.roadNumber });
        previewImg.alt = item.roadNumber;
        previewImg.title = selectedSign.description || item.roadNumber;
        topRow.appendChild(previewImg);

        const textWrap = document.createElement('span');
        textWrap.className = 'tga-text';

        const primaryLabel = document.createElement('span');
        primaryLabel.className = 'tga-primary-label';
        primaryLabel.textContent = `Add ${item.roadNumber} shield`;
        textWrap.appendChild(primaryLabel);

        const subParts = [item.source === 'selected' ? 'This street' : `${item.direction?.label || 'Turn'} · missing shield`];
        if (item.street?.name && item.street.name.trim() !== item.roadNumber) {
            subParts.push(item.street.name.trim());
        }
        const subLabel = document.createElement('span');
        subLabel.className = 'tga-sub-label';
        subLabel.textContent = subParts.join(' · ');
        textWrap.appendChild(subLabel);

        topRow.appendChild(textWrap);

        if (item.canEdit) {
            const addBtn = document.createElement('button');
            addBtn.type = 'button';
            addBtn.className = 'tga-btn tga-btn-primary';
            addBtn.textContent = 'Add';
            addBtn.title = `Add ${item.roadNumber} road shield to street "${item.street.name}"`;
            addBtn.addEventListener('click', () => {
                try {
                    const result = applyStreetShield(
                        sdk,
                        item.street.id,
                        selectedSign.id,
                        item.roadNumber,
                        item.segment.id
                    );
                    if (result.updated) {
                        clearHoverHighlight();
                        scheduleRender();
                        scheduleHighlightRender();
                    }
                } catch (err) {
                    console.error(`[${SCRIPT_NAME}] Failed to add road shield to street ${item.street.id}:`, err);
                }
            });
            topRow.appendChild(addBtn);
        } else {
            const lockBadge = document.createElement('span');
            lockBadge.className = 'tga-badge';
            lockBadge.textContent = '🔒';
            lockBadge.title = 'Editing is currently disabled';
            topRow.appendChild(lockBadge);
        }

        card.appendChild(topRow);

        if (item.canEdit && item.allowSignSelection && item.signs.length > 1) {
            const picker = document.createElement('div');
            picker.className = 'tga-shield-picker';

            const pickerButtons = [];
            for (const sign of item.signs.slice(0, 6)) {
                const optBtn = document.createElement('button');
                optBtn.type = 'button';
                optBtn.className = 'tga-shield-option';
                if (sign.id === selectedSign.id) {
                    optBtn.classList.add('is-selected');
                }
                optBtn.title = sign.description || `Sign ${sign.id}`;

                const optImg = document.createElement('img');
                optImg.className = 'tga-shield-option-img';
                optImg.src = getShieldImageUrl(sdk, { id: sign.id, signText: item.roadNumber });
                optImg.alt = sign.description || item.roadNumber;
                optImg.addEventListener('error', () => optBtn.remove());
                optBtn.appendChild(optImg);

                optBtn.addEventListener('click', () => {
                    selectedSign = sign;
                    previewImg.src = getShieldImageUrl(sdk, { id: sign.id, signText: item.roadNumber });
                    previewImg.title = sign.description || item.roadNumber;
                    for (const b of pickerButtons) {
                        b.classList.toggle('is-selected', b === optBtn);
                    }
                });

                pickerButtons.push(optBtn);
                picker.appendChild(optBtn);
            }

            card.appendChild(picker);
        }

        return card;
    }

    function buildInlineEditor(candidate) {
        const editor = document.createElement('div');
        editor.className = 'tga-editor';

        const suggestion = candidate.suggestion;
        const availableShields = Array.isArray(candidate.availableShields) && candidate.availableShields.length > 0
            ? candidate.availableShields
            : [candidate.shield];
        const hasActualTurn = Boolean(candidate.actualTurn && candidate.actualTurn.id !== candidate.turn.id);
        const primarySelectable = candidate.primaryCanEdit;
        const actualSelectable = hasActualTurn && candidate.actualCanEdit;

        // Default to whichever turn already holds guidance when editing an existing turn;
        // otherwise default to the first actual turning point when selectable.
        let selectedTargetMode;
        if (candidate.alreadyFilled) {
            if (hasActualTurn && candidate.actualAlreadyFilled && actualSelectable) {
                selectedTargetMode = 'actual';
            } else if (candidate.primaryAlreadyFilled && primarySelectable) {
                selectedTargetMode = 'primary';
            } else {
                selectedTargetMode = actualSelectable ? 'actual' : 'primary';
            }
        } else {
            selectedTargetMode = actualSelectable ? 'actual' : (primarySelectable ? 'primary' : 'actual');
        }

        const existingTurn = (selectedTargetMode === 'actual' && hasActualTurn)
            ? candidate.actualTurn
            : candidate.turn;
        const existingGuidance = existingTurn?.turnGuidance || null;
        const existingFields = hasExistingVisualOrTts(existingTurn)
            ? extractEditableFieldsFromGuidance(existingGuidance)
            : null;
        const existingVisualShield = Array.isArray(existingGuidance?.visualInstruction)
            ? existingGuidance.visualInstruction.find((entry) => entry && typeof entry === 'object' && entry.signText)
            : null;
        let selectedShield = (existingVisualShield && availableShields.find(
            (s) => s.signText.toLowerCase() === existingVisualShield.signText.trim().toLowerCase()
        )) || availableShields[0];

        const getSelectedTargetTurnId = () => (
            selectedTargetMode === 'actual' && hasActualTurn
                ? candidate.actualTurn.id
                : candidate.turn.id
        );

        const highlightActualTurn = () => {
            const targetSeg = candidate.actualToSegment || candidate.targetSegment;
            highlightTurn({
                ...candidate,
                viaSegments: targetSeg && targetSeg.id !== candidate.targetSegment?.id
                    ? [targetSeg]
                    : [],
                targetSegment: candidate.targetSegment,
                highlightFromSegment: candidate.actualFromSegment,
                highlightTurn: candidate.actualTurn,
            });
        };

        const getShieldTarget = (shield) => (
            Array.isArray(candidate.shieldTargets)
                ? candidate.shieldTargets.find(
                    (entry) => entry.shield.id === shield?.id && entry.shield.signText === shield?.signText
                ) || null
                : null
        );

        const getHighlightCandidateForShield = (shield) => {
            const match = getShieldTarget(shield);
            return match
                ? { ...candidate, targets: match.targets, viaSegments: match.viaSegments }
                : candidate;
        };

        const getSuggestionForShield = (shield) => (
            Array.isArray(candidate.shieldTargets)
                ? (getShieldTarget(shield)?.suggestion ?? null)
                : suggestion
        );

        const highlightSelectedTarget = () => {
            if (selectedTargetMode === 'actual' && hasActualTurn) {
                highlightActualTurn();
            } else {
                const targetCandidate = getHighlightCandidateForShield(selectedShield);
                if (activeCandidate?.candidateKey === candidate.candidateKey) {
                    activeCandidate = targetCandidate;
                }
                highlightTurn(targetCandidate);
            }
        };

        const sugContainer = document.createElement('div');
        sugContainer.hidden = true;
        editor.appendChild(sugContainer);

        const renderSuggestionBox = (activeSug) => {
            sugContainer.replaceChildren();
            if (!activeSug) {
                sugContainer.hidden = true;
                return;
            }
            sugContainer.hidden = false;

            const sugBox = document.createElement('div');
            sugBox.className = 'tga-suggestion-box';

            const sugHeader = document.createElement('div');
            sugHeader.className = 'tga-suggestion-header';

            const sugTitle = document.createElement('span');
            sugTitle.className = 'tga-suggestion-title';
            sugTitle.textContent = activeSug.sourceStreetName
                ? `Match from ${activeSug.sourceStreetName}`
                : 'Match from another turn';
            sugHeader.appendChild(sugTitle);

            const applySugBtn = document.createElement('button');
            applySugBtn.type = 'button';
            applySugBtn.className = 'tga-btn tga-btn-primary';
            applySugBtn.textContent = 'Apply full match';
            applySugBtn.addEventListener('click', () => {
                const targetTurnId = getSelectedTargetTurnId();
                try {
                    applyTurnAutofill(sdk, targetTurnId, {
                        shield: selectedShield,
                        suggestedGuidance: activeSug.turnGuidance,
                        allowOverwrite: true,
                    });
                    clearActiveCandidate();
                } catch (err) {
                    console.error(`[${SCRIPT_NAME}] Failed to apply suggested turn ${targetTurnId}:`, err);
                }
                scheduleRender();
            });
            sugHeader.appendChild(applySugBtn);
            sugBox.appendChild(sugHeader);

            const sugDetails = document.createElement('div');
            sugDetails.className = 'tga-suggestion-details';

            const visualText = formatGuidanceEntriesText(activeSug.turnGuidance.visualInstruction);
            if (visualText) {
                const line = document.createElement('div');
                line.textContent = `Visual: ${visualText}`;
                sugDetails.appendChild(line);
            }
            const towardsText = formatGuidanceEntriesText(activeSug.turnGuidance.towards);
            if (towardsText) {
                const line = document.createElement('div');
                line.textContent = `Towards: ${towardsText}`;
                sugDetails.appendChild(line);
            }
            if (activeSug.turnGuidance.tts) {
                const line = document.createElement('div');
                line.textContent = `TTS: ${activeSug.turnGuidance.tts}`;
                sugDetails.appendChild(line);
            }
            if (activeSug.turnGuidance.exitSigns?.length) {
                const exits = activeSug.turnGuidance.exitSigns
                    .map((s) => s.description)
                    .filter(Boolean)
                    .join(', ');
                if (exits) {
                    const line = document.createElement('div');
                    line.textContent = `Exit: ${exits}`;
                    sugDetails.appendChild(line);
                }
            }

            sugBox.appendChild(sugDetails);
            sugContainer.appendChild(sugBox);
        };

        const existingExit = existingGuidance?.exitSigns?.[0] || candidate.turn?.turnGuidance?.exitSigns?.[0];
        let activeExitSignId = null;
        let ttsCustom = false;
        const edited = { dest: false, towards: false, exit: false, tts: false };

        const form = document.createElement('div');
        form.className = 'tga-form';

        let shieldBar = null;
        const shieldButtons = [];
        if (availableShields.length > 1) {
            shieldBar = document.createElement('div');
            shieldBar.className = 'tga-symbol-bar';

            const shieldLabel = document.createElement('span');
            shieldLabel.className = 'tga-symbol-label';
            shieldLabel.textContent = 'Shield';
            shieldBar.appendChild(shieldLabel);

            const shieldPicker = document.createElement('div');
            shieldPicker.className = 'tga-shield-picker';
            shieldBar.appendChild(shieldPicker);
            form.appendChild(shieldBar);
        }

        // Waze app-style black turn instruction preview with direct inline inputs.
        const banner = document.createElement('div');
        banner.className = 'tga-banner';

        const iconBox = document.createElement('div');
        iconBox.className = 'tga-banner-icon';
        if (candidate.turn?.instructionOpCode && OPCODE_LABELS[candidate.turn.instructionOpCode]) {
            const opArrow = document.createElement('span');
            opArrow.className = 'tga-banner-op-arrow';
            opArrow.textContent = candidate.direction.arrow;
            const opLabel = document.createElement('span');
            opLabel.className = 'tga-banner-op-label';
            opLabel.textContent = candidate.direction.label;
            iconBox.appendChild(opArrow);
            iconBox.appendChild(opLabel);
        } else {
            const line1 = document.createElement('span');
            line1.textContent = 'Waze';
            const line2 = document.createElement('span');
            line2.textContent = 'Selected';
            iconBox.appendChild(line1);
            iconBox.appendChild(line2);
        }
        banner.appendChild(iconBox);

        const bannerBody = document.createElement('div');
        bannerBody.className = 'tga-banner-body';

        const topRow = document.createElement('div');
        topRow.className = 'tga-banner-top-row';

        const distLine = document.createElement('div');
        distLine.className = 'tga-banner-dist';
        distLine.textContent = 'XXX feet';
        topRow.appendChild(distLine);

        const exitInput = document.createElement('input');
        exitInput.type = 'text';
        exitInput.className = 'tga-banner-exit-input';
        exitInput.placeholder = 'Exit';
        exitInput.setAttribute('aria-label', 'Exit sign');
        exitInput.title = 'Optional exit sign number (leave blank to omit)';
        exitInput.addEventListener('input', () => {
            edited.exit = true;
            exitInput.classList.toggle('has-value', exitInput.value.trim() !== '');
            if (!edited.tts && !ttsCustom) {
                ttsField.input.value = formatDefaultTts(selectedShield.signText, destInput.value, exitInput.value);
            }
        });
        topRow.appendChild(exitInput);

        bannerBody.appendChild(topRow);

        const visualRow = document.createElement('div');
        visualRow.className = 'tga-banner-visual-row';

        const bannerShield = document.createElement('img');
        bannerShield.className = 'tga-banner-shield';
        visualRow.appendChild(bannerShield);

        const destInput = document.createElement('input');
        destInput.type = 'text';
        destInput.className = 'tga-banner-dest-input';
        destInput.placeholder = 'Destination';
        destInput.setAttribute('aria-label', 'Main destination');
        visualRow.appendChild(destInput);
        bannerBody.appendChild(visualRow);

        const towardsInput = document.createElement('input');
        towardsInput.type = 'text';
        towardsInput.className = 'tga-banner-towards-input';
        towardsInput.placeholder = 'Towards (optional)';
        towardsInput.setAttribute('aria-label', 'Towards');
        bannerBody.appendChild(towardsInput);

        banner.appendChild(bannerBody);
        form.appendChild(banner);

        const overflowWarning = document.createElement('div');
        overflowWarning.className = 'tga-overflow-warning';
        overflowWarning.hidden = true;
        form.appendChild(overflowWarning);

        function updateOverflowState() {
            const destOver = destInput.scrollWidth > destInput.clientWidth + 1;
            const towardsOver = towardsInput.scrollWidth > towardsInput.clientWidth + 1;
            destInput.classList.toggle('is-overflowing', destOver);
            towardsInput.classList.toggle('is-overflowing', towardsOver);

            if (destOver && towardsOver) {
                overflowWarning.textContent = 'Destination and Towards may clip in app';
                overflowWarning.hidden = false;
            } else if (destOver) {
                overflowWarning.textContent = 'Destination may clip in app';
                overflowWarning.hidden = false;
            } else if (towardsOver) {
                overflowWarning.textContent = 'Towards may clip in app';
                overflowWarning.hidden = false;
            } else {
                overflowWarning.hidden = true;
            }
        }

        bannerShield.addEventListener('error', () => {
            bannerShield.remove();
            updateOverflowState();
        });
        bannerShield.addEventListener('load', updateOverflowState);

        const ttsWrapper = document.createElement('label');
        ttsWrapper.className = 'tga-field';
        const ttsLabel = document.createElement('span');
        ttsLabel.className = 'tga-field-label';
        ttsLabel.textContent = 'TTS';
        const ttsInput = document.createElement('input');
        ttsInput.type = 'text';
        ttsInput.className = 'tga-input';
        ttsWrapper.appendChild(ttsLabel);
        ttsWrapper.appendChild(ttsInput);
        const ttsField = { wrapper: ttsWrapper, input: ttsInput };

        const applyActiveShield = (isInitial = false) => {
            bannerShield.src = getShieldImageUrl(sdk, selectedShield);
            bannerShield.alt = selectedShield.signText;
            if (!bannerShield.isConnected) {
                visualRow.prepend(bannerShield);
            }
            ttsField.input.placeholder = `${selectedShield.signText} > `;

            const activeSug = getSuggestionForShield(selectedShield);
            renderSuggestionBox(activeSug);

            if (isInitial && existingFields) {
                destInput.value = existingFields.destination;
                towardsInput.value = existingFields.towards;
                exitInput.value = existingFields.exitSign;
                exitInput.classList.toggle('has-value', exitInput.value.trim() !== '');
                activeExitSignId = (
                    existingFields.exitSignId ??
                    existingExit?.id ??
                    findDefaultExitSignId(sdk, candidate.fromSegment?.id)
                );
                const defaultTts = formatDefaultTts(selectedShield.signText, destInput.value, exitInput.value);
                ttsField.input.value = existingFields.tts || defaultTts;
                ttsCustom = Boolean(existingFields.tts && existingFields.tts !== defaultTts);
            } else if (!existingFields) {
                if (!edited.dest) {
                    destInput.value = activeSug?.fields?.destination || selectedShield.direction || '';
                }
                if (!edited.towards) {
                    towardsInput.value = activeSug?.fields?.towards || '';
                }
                if (!edited.exit) {
                    exitInput.value = (
                        existingExit?.description?.trim() ||
                        candidate.hintedExitNumber ||
                        activeSug?.fields?.exitSign ||
                        ''
                    );
                    exitInput.classList.toggle('has-value', exitInput.value.trim() !== '');
                    activeExitSignId = (
                        activeSug?.fields?.exitSignId ??
                        existingExit?.id ??
                        findDefaultExitSignId(sdk, candidate.fromSegment?.id)
                    );
                }
                const defaultTts = formatDefaultTts(selectedShield.signText, destInput.value, exitInput.value);
                if (!edited.tts) {
                    ttsField.input.value = activeSug?.fields?.tts || defaultTts;
                    ttsCustom = Boolean(activeSug?.fields?.tts && activeSug.fields.tts !== defaultTts);
                }
            } else if (!edited.tts && !ttsCustom) {
                ttsField.input.value = formatDefaultTts(selectedShield.signText, destInput.value, exitInput.value);
            }

            for (const { btn, shieldOpt } of shieldButtons) {
                btn.classList.toggle(
                    'is-selected',
                    shieldOpt.id === selectedShield.id && shieldOpt.signText === selectedShield.signText
                );
            }
            if (!isInitial) {
                highlightSelectedTarget();
                updateOverflowState();
            }
        };

        let activeSymbolTarget = destInput;
        destInput.addEventListener('focus', () => {
            activeSymbolTarget = destInput;
        });
        towardsInput.addEventListener('focus', () => {
            activeSymbolTarget = towardsInput;
        });
        destInput.addEventListener('blur', () => {
            destInput.scrollLeft = 0;
        });
        towardsInput.addEventListener('blur', () => {
            towardsInput.scrollLeft = 0;
        });

        destInput.addEventListener('input', () => {
            edited.dest = true;
            if (!edited.tts && !ttsCustom) {
                ttsField.input.value = formatDefaultTts(selectedShield.signText, destInput.value, exitInput.value);
            }
            updateOverflowState();
        });
        towardsInput.addEventListener('input', () => {
            edited.towards = true;
            updateOverflowState();
        });
        ttsField.input.addEventListener('input', () => {
            edited.tts = true;
        });

        if (shieldBar) {
            const shieldPicker = shieldBar.querySelector('.tga-shield-picker');
            for (const shieldOpt of availableShields) {
                const optBtn = document.createElement('button');
                optBtn.type = 'button';
                optBtn.className = 'tga-shield-option';
                optBtn.title = `Use ${shieldOpt.signText} shield`;

                const optImg = document.createElement('img');
                optImg.className = 'tga-shield-option-img';
                optImg.src = getShieldImageUrl(sdk, shieldOpt);
                optImg.alt = shieldOpt.signText;
                optImg.addEventListener('error', () => {
                    optImg.remove();
                    optBtn.textContent = shieldOpt.signText;
                });
                optBtn.appendChild(optImg);

                optBtn.addEventListener('mouseenter', () => {
                    highlightTurn(getHighlightCandidateForShield(shieldOpt));
                });
                optBtn.addEventListener('click', () => {
                    selectedShield = shieldOpt;
                    applyActiveShield(false);
                });

                shieldButtons.push({ btn: optBtn, shieldOpt });
                shieldPicker.appendChild(optBtn);
            }
            shieldPicker.addEventListener('mouseleave', highlightSelectedTarget);
        }

        applyActiveShield(true);

        if (SYMBOLS.length > 0) {
            const symbolBar = document.createElement('div');
            symbolBar.className = 'tga-symbol-bar';

            const symbolLabel = document.createElement('span');
            symbolLabel.className = 'tga-symbol-label';
            symbolLabel.textContent = 'Symbols';
            symbolBar.appendChild(symbolLabel);

            const symbolBtns = document.createElement('div');
            symbolBtns.className = 'tga-symbol-buttons';

            for (const entry of SYMBOLS) {
                const symBtn = document.createElement('button');
                symBtn.type = 'button';
                symBtn.className = 'tga-symbol-btn';
                symBtn.textContent = entry.symbol;
                symBtn.title = `Insert ${entry.label} (${entry.symbol})`;
                symBtn.setAttribute('aria-label', `Insert ${entry.label}`);
                symBtn.addEventListener('mousedown', (e) => {
                    // Keep focus in the currently active text input.
                    e.preventDefault();
                });
                symBtn.addEventListener('click', () => {
                    const target = activeSymbolTarget || destInput;
                    const { value, cursorPos } = insertSymbolAtSelection(
                        target.value,
                        target.selectionStart,
                        target.selectionEnd,
                        entry.symbol
                    );
                    target.value = value;
                    target.focus();
                    if (typeof target.setSelectionRange === 'function') {
                        target.setSelectionRange(cursorPos, cursorPos);
                    }
                    target.dispatchEvent(new Event('input', { bubbles: true }));
                });
                symbolBtns.appendChild(symBtn);
            }

            symbolBar.appendChild(symbolBtns);
            form.appendChild(symbolBar);
        }

        form.appendChild(ttsField.wrapper);

        if (hasActualTurn) {
            const targetSection = document.createElement('div');
            targetSection.className = 'tga-target-section';

            const targetLabel = document.createElement('span');
            targetLabel.className = 'tga-field-label';
            targetLabel.textContent = 'Add TIO to';
            targetSection.appendChild(targetLabel);

            const targetToggle = document.createElement('div');
            targetToggle.className = 'tga-target-toggle';

            const primaryBtn = document.createElement('button');
            primaryBtn.type = 'button';
            primaryBtn.className = 'tga-target-opt';
            const primaryBase = getPrimaryTurnOptionLabel(candidate);
            primaryBtn.textContent = primarySelectable ? primaryBase : `${primaryBase} 🔒`;
            primaryBtn.disabled = !primarySelectable;
            primaryBtn.title = 'Apply TIO to the path / entry turn from the selected segment';

            const actualBtn = document.createElement('button');
            actualBtn.type = 'button';
            actualBtn.className = 'tga-target-opt';
            const hopsText = formatHopsAhead(candidate.hopsAhead);
            const actualBase = hopsText
                ? `First turn (${hopsText})`
                : 'First turn (this node)';
            actualBtn.textContent = actualSelectable ? actualBase : `${actualBase} 🔒`;
            actualBtn.disabled = !actualSelectable;
            actualBtn.title = 'Apply TIO directly to the first turn point inside the junction';

            const syncTargetButtons = () => {
                primaryBtn.classList.toggle('is-active', selectedTargetMode === 'primary');
                actualBtn.classList.toggle('is-active', selectedTargetMode === 'actual');
            };

            primaryBtn.addEventListener('click', () => {
                if (!primarySelectable) return;
                selectedTargetMode = 'primary';
                syncTargetButtons();
                highlightSelectedTarget();
            });
            actualBtn.addEventListener('click', () => {
                if (!actualSelectable) return;
                selectedTargetMode = 'actual';
                syncTargetButtons();
                highlightSelectedTarget();
            });
            primaryBtn.addEventListener('mouseenter', () => highlightTurn(candidate));
            actualBtn.addEventListener('mouseenter', highlightActualTurn);
            targetToggle.addEventListener('mouseleave', highlightSelectedTarget);

            syncTargetButtons();
            targetToggle.appendChild(primaryBtn);
            targetToggle.appendChild(actualBtn);
            targetSection.appendChild(targetToggle);
            form.appendChild(targetSection);
        }

        const submitEditor = () => {
            const targetTurnId = getSelectedTargetTurnId();
            try {
                applyTurnAutofill(sdk, targetTurnId, {
                    shield: selectedShield,
                    destination: destInput.value,
                    towards: towardsInput.value,
                    exitSign: exitInput.value,
                    exitSignId: activeExitSignId,
                    tts: ttsField.input.value,
                    allowOverwrite: true,
                });
                clearActiveCandidate();
            } catch (err) {
                console.error(`[${SCRIPT_NAME}] Failed to update turn ${targetTurnId}:`, err);
            }
            scheduleRender();
        };

        const actions = document.createElement('div');
        actions.className = 'tga-actions';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'tga-btn tga-btn-secondary';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', () => {
            clearActiveCandidate();
            scheduleRender();
        });

        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'tga-btn tga-btn-primary';
        saveBtn.textContent = candidate.alreadyFilled ? 'Update turn' : 'Fill turn';
        saveBtn.addEventListener('click', submitEditor);

        actions.appendChild(cancelBtn);
        actions.appendChild(saveBtn);
        form.appendChild(actions);

        form.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                clearActiveCandidate();
                scheduleRender();
            } else if (e.key === 'Enter' && e.target?.tagName === 'INPUT') {
                e.preventDefault();
                submitEditor();
            }
        });

        editor.appendChild(form);
        return {
            editor,
            focusInput: destInput,
            afterMount: () => {
                updateOverflowState();
                highlightSelectedTarget();
            },
        };
    }

    function scheduleRender() {
        if (renderScheduled) {
            return;
        }
        renderScheduled = true;

        const run = () => {
            renderScheduled = false;
            renderPanel();
        };

        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(run);
        } else {
            setTimeout(run, 0);
        }
    }

    function computeSegmentStreetViewTarget(segment, candidates = [], active = null) {
        const coords = segment?.geometry?.coordinates;
        if (!Array.isArray(coords) || coords.length < 2) {
            return null;
        }

        let fwd = true;
        if (active?.turn && active.turn.fromSegmentId === segment.id) {
            fwd = Boolean(active.turn.fromSegmentFwd);
        } else if (segment.isAtoB && !segment.isBtoA) {
            fwd = true;
        } else if (segment.isBtoA && !segment.isAtoB) {
            fwd = false;
        } else if (Array.isArray(candidates) && candidates.length > 0) {
            const dirs = new Set(
                candidates
                    .filter((c) => c?.turn?.fromSegmentId === segment.id)
                    .map((c) => Boolean(c.turn.fromSegmentFwd))
            );
            if (dirs.size === 1) {
                fwd = dirs.values().next().value;
            }
        }

        const ordered = fwd ? coords : [...coords].reverse();
        const endPt = ordered[ordered.length - 1];
        let heading = 0;

        for (let i = ordered.length - 2; i >= 0; i--) {
            const p1 = ordered[i];
            const p2 = ordered[i + 1];
            const avgLatRad = (((p1[1] + p2[1]) / 2) * Math.PI) / 180;
            const dx = (p2[0] - p1[0]) * METERS_PER_DEGREE_LAT * Math.cos(avgLatRad);
            const dy = (p2[1] - p1[1]) * METERS_PER_DEGREE_LAT;
            if (Math.hypot(dx, dy) > 0) {
                heading = (Math.atan2(dx, dy) * (180 / Math.PI) + 360) % 360;
                break;
            }
        }

        return {
            lonLat: { lon: endPt[0], lat: endPt[1] },
            heading,
            fwd,
        };
    }

    async function openStreetViewForSegment(wmeSdk, segment, candidates = [], active = null) {
        if (!segment || typeof wmeSdk?.StreetView?.open !== 'function') {
            return { opened: false, reason: 'unsupported' };
        }
        const target = computeSegmentStreetViewTarget(segment, candidates, active);
        if (!target) {
            return { opened: false, reason: 'no-geometry' };
        }
        await wmeSdk.StreetView.open({
            lonLat: target.lonLat,
            radius: STREET_VIEW_SEARCH_RADIUS_M,
        });
        return { opened: true, ...target };
    }

    function renderPanel() {
        ensureEditPanelObserver();
        const existingPanel = document.getElementById(CONTAINER_ID);
        const selection = sdk?.Editing?.getSelection?.();

        if (!selection || selection.objectType !== 'segment' || !selection.ids?.length) {
            activeCandidateKey = null;
            activeCandidate = null;
            existingPanel?.remove();
            clearMapTioPreview();
            return;
        }

        const segmentIds = selection.ids.map(Number).filter((id) => !Number.isNaN(id));
        const candidates = getOutgoingTurnCandidates(sdk, segmentIds);
        const missingShieldSuggestions = getMissingShieldSuggestions(sdk, segmentIds);

        const matchedActive = candidates.find(
            (c) => c.candidateKey === activeCandidateKey && c.canEdit
        );
        if (!matchedActive) {
            activeCandidateKey = null;
            activeCandidate = null;
        } else {
            activeCandidate = matchedActive;
        }

        renderMapTioPreview(segmentIds, candidates);

        const generalPanel = document.querySelector('#segment-edit-general');
        if (!generalPanel) {
            return;
        }

        if (candidates.length === 0 && missingShieldSuggestions.length === 0) {
            activeCandidateKey = null;
            activeCandidate = null;
            existingPanel?.remove();
            return;
        }

        const panel = document.createElement('div');
        panel.id = CONTAINER_ID;

        if (segmentIds.length === 1 && typeof sdk?.StreetView?.open === 'function') {
            const selectedSegment = sdk.DataModel.Segments.getById({ segmentId: segmentIds[0] });
            if (selectedSegment?.geometry?.coordinates?.length >= 2) {
                const toolbar = document.createElement('div');
                toolbar.className = 'tga-toolbar';

                const svBtn = document.createElement('button');
                svBtn.type = 'button';
                svBtn.className = 'tga-sv-btn';
                svBtn.title = 'Open Street View at end of segment';
                svBtn.setAttribute('aria-label', 'Open Street View');

                const svIcon = document.createElement('i');
                svIcon.className = 'w-icon w-icon-streetview';
                svBtn.appendChild(svIcon);

                svBtn.addEventListener('click', async () => {
                    svBtn.disabled = true;
                    try {
                        const liveSegment = sdk.DataModel.Segments.getById({ segmentId: segmentIds[0] }) || selectedSegment;
                        await openStreetViewForSegment(sdk, liveSegment, candidates, activeCandidate);
                    } catch (err) {
                        console.warn(`[${SCRIPT_NAME}] Could not open Street View:`, err);
                    } finally {
                        svBtn.disabled = false;
                    }
                });

                toolbar.appendChild(svBtn);
                panel.appendChild(toolbar);
            }
        }

        const list = document.createElement('div');
        list.className = 'tga-list';

        for (const shieldItem of missingShieldSuggestions) {
            list.appendChild(buildMissingShieldCard(shieldItem));
        }

        const immediateCandidates = candidates.filter((c) => !c.isFarTurn);
        const farCandidates = candidates.filter((c) => c.isFarTurn);

        let inputToFocus = null;
        let afterEditorMount = null;

        const buildCandidateItem = (candidate) => {
            const item = document.createElement('div');
            item.className = 'tga-item';

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'tga-turn-btn';

            const isDisabled = !candidate.canEdit;
            const isOpen = candidate.candidateKey === activeCandidateKey;
            btn.disabled = isDisabled;
            if (candidate.alreadyFilled) {
                btn.classList.add('is-filled');
            }
            if (isOpen) {
                btn.classList.add('is-open');
            }
            if (!isDisabled && !candidate.alreadyFilled && candidate.suggestion) {
                btn.classList.add('has-suggestion');
            }
            if (candidate.isFarTurn) {
                btn.classList.add('is-far-turn');
            }

            const arrowSpan = document.createElement('span');
            arrowSpan.className = 'tga-arrow';
            arrowSpan.textContent = candidate.direction.arrow;
            arrowSpan.title = candidate.direction.label;
            btn.appendChild(arrowSpan);

            const appliedExitText = (
                (candidate.actualAlreadyFilled && candidate.actualTurn?.turnGuidance?.exitSigns?.[0]?.description?.trim()) ||
                candidate.turn?.turnGuidance?.exitSigns?.[0]?.description?.trim() ||
                candidate.actualTurn?.turnGuidance?.exitSigns?.[0]?.description?.trim() ||
                ''
            );

            const shieldCol = document.createElement('span');
            shieldCol.className = 'tga-shield-col';
            if (appliedExitText) {
                shieldCol.classList.add('has-exit');
            }

            const hasMultipleShields = Array.isArray(candidate.availableShields) && candidate.availableShields.length > 1;
            if (hasMultipleShields) {
                const stack = document.createElement('span');
                stack.className = 'tga-shield-stack';
                for (const shieldOpt of candidate.availableShields.slice(0, 3)) {
                    const stackImg = document.createElement('img');
                    stackImg.className = 'tga-shield-stack-img';
                    stackImg.src = getShieldImageUrl(sdk, shieldOpt);
                    stackImg.alt = shieldOpt.signText;
                    stackImg.addEventListener('error', () => stackImg.remove());
                    stack.appendChild(stackImg);
                }
                shieldCol.appendChild(stack);
            } else {
                const shieldImg = document.createElement('img');
                shieldImg.className = 'tga-shield-img';
                shieldImg.src = getShieldImageUrl(sdk, candidate.shield);
                shieldImg.alt = candidate.shield.signText;
                shieldImg.addEventListener('error', () => shieldImg.remove());
                shieldCol.appendChild(shieldImg);
            }

            if (appliedExitText) {
                const exitPill = document.createElement('span');
                exitPill.className = 'tga-card-exit-sign';
                exitPill.textContent = appliedExitText;
                exitPill.title = `Exit ${appliedExitText}`;
                shieldCol.appendChild(exitPill);
            }
            btn.appendChild(shieldCol);

            const textWrap = document.createElement('span');
            textWrap.className = 'tga-text';

            const primaryRow = document.createElement('span');
            primaryRow.className = 'tga-primary-row';

            const primaryLabel = document.createElement('span');
            primaryLabel.className = 'tga-primary-label';
            if (hasMultipleShields) {
                primaryLabel.textContent = candidate.availableShields.map((s) => s.signText).join(' / ');
            } else {
                const dirSuffix = candidate.shield.direction ? ` (${candidate.shield.direction})` : '';
                primaryLabel.textContent = `${candidate.shield.signText}${dirSuffix}`;
            }
            primaryRow.appendChild(primaryLabel);

            const viaLabelText = (candidate.viaType === 'ramp' || candidate.viaType === 'ramp-roundabout')
                ? 'via ramp'
                : (!candidate.isFarTurn && candidate.viaType === 'unnamed')
                    ? 'via unnamed'
                    : null;
            if (viaLabelText) {
                const viaSpan = document.createElement('span');
                viaSpan.className = 'tga-via-label';
                viaSpan.textContent = viaLabelText;
                primaryRow.appendChild(viaSpan);
            }

            const farBadge = getFarTurnBadgeLabel(candidate);
            if (farBadge) {
                const kindPill = document.createElement('span');
                kindPill.className = 'tga-kind-pill';
                kindPill.textContent = farBadge;
                primaryRow.appendChild(kindPill);
            }
            textWrap.appendChild(primaryRow);

            const subParts = [];
            if ((candidate.viaType === 'ramp' || candidate.viaType === 'ramp-roundabout') && hasMultipleShields) {
                subParts.push('choose shield');
            }
            if (candidate.isFarTurn) {
                const hopsText = formatHopsAhead(candidate.hopsAhead);
                if (hopsText) {
                    subParts.push(hopsText);
                }
            }
            if (
                !hasMultipleShields &&
                candidate.shield.streetName &&
                candidate.shield.streetName.trim() !== candidate.shield.signText
            ) {
                subParts.push(candidate.shield.streetName.trim());
            }
            if (subParts.length > 0) {
                const subLabel = document.createElement('span');
                subLabel.className = 'tga-sub-label';
                subLabel.textContent = subParts.join(' · ');
                textWrap.appendChild(subLabel);
            }

            btn.appendChild(textWrap);

            let badgeText = null;
            if (!candidate.canEdit) {
                badgeText = '🔒';
                btn.title = 'Editing is currently disabled';
            } else if (candidate.alreadyFilled) {
                badgeText = '✎';
                btn.title = 'Turn already has guidance — click to edit';
            } else if (candidate.suggestion) {
                badgeText = '💡';
                btn.title = 'Click to apply or edit the suggested turn instruction from another turn';
            } else {
                btn.title = `Click to enter destination / towards for ${candidate.shield.signText}`;
            }

            if (badgeText) {
                const badge = document.createElement('span');
                badge.className = 'tga-badge';
                badge.textContent = badgeText;
                btn.appendChild(badge);
            }

            btn.addEventListener('mouseenter', () => highlightTurn(candidate));
            btn.addEventListener('mouseleave', restoreOrClearHighlight);

            btn.addEventListener('click', () => {
                if (isDisabled) {
                    return;
                }
                if (activeCandidateKey === candidate.candidateKey) {
                    clearActiveCandidate();
                } else {
                    activeCandidateKey = candidate.candidateKey;
                    activeCandidate = candidate;
                    if (candidate.isFarTurn) {
                        farTurnsExpanded = true;
                    }
                    highlightTurn(candidate);
                }
                scheduleRender();
            });

            item.appendChild(btn);

            if (isOpen) {
                const { editor, focusInput, afterMount } = buildInlineEditor(candidate);
                item.appendChild(editor);
                inputToFocus = focusInput;
                afterEditorMount = afterMount;
            }

            return item;
        };

        for (const candidate of immediateCandidates) {
            list.appendChild(buildCandidateItem(candidate));
        }

        if (farCandidates.length > 0) {
            const accordion = document.createElement('div');
            accordion.className = 'tga-accordion';

            const isExpanded = farTurnsExpanded || farCandidates.some((c) => c.candidateKey === activeCandidateKey);
            const accToggle = document.createElement('button');
            accToggle.type = 'button';
            accToggle.className = `tga-accordion-toggle${isExpanded ? ' is-open' : ''}`;
            accToggle.setAttribute('aria-expanded', String(isExpanded));

            const chevron = document.createElement('span');
            chevron.className = 'tga-accordion-chevron';
            chevron.textContent = isExpanded ? '▾' : '▸';
            accToggle.appendChild(chevron);

            const accLabel = document.createElement('span');
            accLabel.className = 'tga-accordion-label';
            accLabel.textContent = `Path turns (${farCandidates.length})`;
            accToggle.appendChild(accLabel);

            accToggle.addEventListener('click', () => {
                farTurnsExpanded = !isExpanded;
                if (!farTurnsExpanded && farCandidates.some((c) => c.candidateKey === activeCandidateKey)) {
                    clearActiveCandidate();
                }
                scheduleRender();
            });
            accordion.appendChild(accToggle);

            if (isExpanded) {
                const accBody = document.createElement('div');
                accBody.className = 'tga-accordion-body';
                for (const candidate of farCandidates) {
                    accBody.appendChild(buildCandidateItem(candidate));
                }
                accordion.appendChild(accBody);
            }

            list.appendChild(accordion);
        }

        panel.appendChild(list);

        if (existingPanel) {
            existingPanel.replaceWith(panel);
        } else {
            const { parent, before } = findPanelInsertTarget(generalPanel);
            if (before) {
                parent.insertBefore(panel, before);
            } else {
                parent.appendChild(panel);
            }
        }

        if (afterEditorMount) {
            afterEditorMount();
        }
        if (inputToFocus) {
            inputToFocus.focus();
            inputToFocus.select();
        }
    }

    // =========================================================================
    // Styles
    // =========================================================================

    function injectStyles() {
        const existingStyle = document.getElementById(STYLE_ID);
        if (existingStyle) {
            existingStyle.remove();
        }

        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            #tga-panel,
            #tga-panel * {
                box-sizing: border-box;
            }
            #tga-panel {
                margin: 10px 0 12px;
                padding: 0;
                color: var(--content_p1, #202124);
                font-family: inherit;
            }
            #tga-panel .tga-toolbar {
                display: flex;
                align-items: center;
                justify-content: flex-end;
                margin: 0 0 2px;
                padding: 0;
            }
            #tga-panel .tga-sv-btn {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: auto;
                height: auto;
                margin: 0;
                padding: 0 2px;
                border: none;
                border-radius: 4px;
                background: transparent;
                color: var(--content_p1, #202124);
                font-size: 16px;
                line-height: 1;
                cursor: pointer;
                transition: color 0.12s ease;
            }
            #tga-panel .tga-sv-btn:hover:not(:disabled) {
                background: transparent;
                color: #0099ff;
            }
            #tga-panel .tga-sv-btn:disabled {
                opacity: 0.5;
                cursor: default;
            }
            #tga-panel .tga-sv-btn .w-icon {
                font-size: 16px;
                line-height: 1;
            }
            #tga-panel .tga-list {
                display: flex;
                flex-direction: column;
                gap: 8px;
            }
            #tga-panel .tga-item {
                display: flex;
                flex-direction: column;
            }
            #tga-panel .tga-shield-card {
                display: flex;
                flex-direction: column;
                gap: 6px;
                padding: 8px 10px;
                border: 1px dashed #0099ff;
                border-radius: 8px;
                background: #f5faff;
                color: var(--content_p1, #202124);
            }
            #tga-panel .tga-shield-card-row {
                display: flex;
                align-items: center;
                gap: 8px;
                min-width: 0;
            }
            #tga-panel .tga-shield-picker {
                display: flex;
                align-items: center;
                gap: 6px;
                flex-wrap: wrap;
                padding-top: 2px;
            }
            #tga-panel .tga-shield-option {
                height: 34px;
                margin: 0;
                padding: 0 6px;
                border: 1px solid var(--hairline, #d5d7db);
                border-radius: 5px;
                background: #ffffff;
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                justify-content: center;
            }
            #tga-panel .tga-shield-option:hover {
                border-color: #0099ff;
            }
            #tga-panel .tga-shield-option.is-selected {
                border-color: #0099ff;
                box-shadow: 0 0 0 1px #0099ff;
                background: #e8f4fd;
            }
            #tga-panel .tga-shield-option-img {
                height: 32px;
                max-width: 76px;
                object-fit: contain;
                display: block;
            }
            #tga-panel .tga-turn-btn {
                display: flex;
                align-items: center;
                gap: 10px;
                width: 100%;
                height: auto;
                min-height: 44px;
                margin: 0;
                padding: 8px 10px;
                border: 1px solid var(--hairline, #d5d7db);
                border-radius: 8px;
                background: var(--background_default, #ffffff);
                color: var(--content_p1, #202124);
                line-height: 1.3;
                cursor: pointer;
                text-align: left;
                transition: border-color 0.12s ease, background-color 0.12s ease;
            }
            #tga-panel .tga-turn-btn:hover:not(:disabled),
            #tga-panel .tga-turn-btn.is-open {
                border-color: #0099ff;
                background: #f3f9ff;
            }
            #tga-panel .tga-turn-btn.is-open {
                border-bottom-left-radius: 0;
                border-bottom-right-radius: 0;
            }
            #tga-panel .tga-turn-btn.is-filled {
                background: var(--background_variant, #f8f9fa);
            }
            #tga-panel .tga-turn-btn:disabled {
                background: var(--background_variant, #f8f9fa);
                opacity: 0.78;
                cursor: default;
            }
            #tga-panel .tga-arrow {
                flex: 0 0 18px;
                text-align: center;
                font-size: 16px;
                line-height: 1;
            }
            #tga-panel .tga-shield-col {
                position: relative;
                flex: 0 0 auto;
                display: inline-flex;
                align-items: center;
                justify-content: center;
            }
            #tga-panel .tga-shield-col.has-exit {
                padding: 0 6px 5px 0;
            }
            #tga-panel .tga-shield-img {
                flex: 0 0 auto;
                height: 30px;
                max-width: 70px;
                margin: -3px 0;
                object-fit: contain;
                display: block;
            }
            #tga-panel .tga-shield-stack {
                flex: 0 0 auto;
                display: inline-flex;
                align-items: flex-start;
                height: 30px;
                padding-right: 2px;
            }
            #tga-panel .tga-shield-stack-img {
                height: 24px;
                max-width: 56px;
                margin: -2px 0;
                object-fit: contain;
                display: block;
                filter: drop-shadow(0 0 1px rgba(255, 255, 255, 0.95));
            }
            #tga-panel .tga-shield-stack-img:nth-child(2) {
                margin-left: -16px;
                margin-top: 5px;
            }
            #tga-panel .tga-shield-stack-img:nth-child(3) {
                margin-left: -16px;
                margin-top: 10px;
            }
            #tga-panel .tga-card-exit-sign {
                position: absolute;
                right: 0;
                bottom: 0;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                height: 14px;
                min-width: 16px;
                max-width: 36px;
                padding: 0 4px;
                border: 1px solid #d5d7db;
                border-radius: 3px;
                background: #111111;
                color: #ffffff;
                box-shadow: 0 0 0 1.5px var(--background_default, #ffffff);
                font-size: 9.5px;
                font-weight: 700;
                line-height: 1;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            #tga-panel .tga-turn-btn.is-filled .tga-card-exit-sign {
                box-shadow: 0 0 0 1.5px var(--background_variant, #f8f9fa);
            }
            #tga-panel .tga-turn-btn:hover:not(:disabled) .tga-card-exit-sign,
            #tga-panel .tga-turn-btn.is-open .tga-card-exit-sign {
                box-shadow: 0 0 0 1.5px #f3f9ff;
            }
            #tga-panel .tga-text {
                flex: 1 1 auto;
                min-width: 0;
                display: flex;
                flex-direction: column;
                gap: 2px;
            }
            #tga-panel .tga-primary-row {
                display: flex;
                align-items: center;
                gap: 5px;
                min-width: 0;
            }
            #tga-panel .tga-primary-label {
                font-size: 12px;
                font-weight: 700;
                line-height: 1.25;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            #tga-panel .tga-via-label {
                flex: 0 0 auto;
                font-size: 11px;
                font-weight: 400;
                font-style: italic;
                line-height: 1.25;
                color: var(--content_p2, #5f6368);
                white-space: nowrap;
            }
            #tga-panel .tga-kind-pill {
                flex: 0 0 auto;
                font-size: 9.5px;
                font-weight: 700;
                line-height: 1.1;
                padding: 2px 5px;
                border-radius: 4px;
                background: #eef2ff;
                color: #4338ca;
                text-transform: uppercase;
                letter-spacing: 0.02em;
            }
            #tga-panel .tga-accordion {
                display: flex;
                flex-direction: column;
                gap: 6px;
            }
            #tga-panel .tga-accordion-toggle {
                display: flex;
                align-items: center;
                gap: 6px;
                width: 100%;
                height: auto;
                min-height: 30px;
                margin: 0;
                padding: 5px 8px;
                border: 1px solid var(--hairline, #d5d7db);
                border-radius: 6px;
                background: var(--background_variant, #f4f6f8);
                color: var(--content_p2, #4b5563);
                font-size: 11px;
                font-weight: 600;
                line-height: 1.2;
                cursor: pointer;
                text-align: left;
            }
            #tga-panel .tga-accordion-toggle:hover {
                border-color: #0099ff;
                color: var(--content_p1, #202124);
            }
            #tga-panel .tga-accordion-chevron {
                flex: 0 0 12px;
                text-align: center;
                font-size: 11px;
            }
            #tga-panel .tga-accordion-body {
                display: flex;
                flex-direction: column;
                gap: 6px;
                padding-left: 6px;
                border-left: 2px solid #d5e5f7;
            }
            #tga-panel .tga-target-section {
                display: flex;
                flex-direction: column;
                gap: 4px;
            }
            #tga-panel .tga-target-toggle {
                display: grid;
                grid-template-columns: 1fr 1fr;
                gap: 4px;
            }
            #tga-panel .tga-target-opt {
                height: auto;
                min-height: 28px;
                margin: 0;
                padding: 4px 6px;
                border: 1px solid var(--hairline, #cfd4dc);
                border-radius: 6px;
                background: var(--background_default, #ffffff);
                color: var(--content_p1, #202124);
                font-size: 10.5px;
                font-weight: 600;
                line-height: 1.2;
                cursor: pointer;
                text-align: center;
            }
            #tga-panel .tga-target-opt:hover:not(:disabled) {
                border-color: #0099ff;
            }
            #tga-panel .tga-target-opt.is-active {
                border-color: #0099ff;
                background: #e8f4fd;
                color: #0b6bcb;
            }
            #tga-panel .tga-target-opt:disabled {
                opacity: 0.5;
                cursor: default;
            }
            #tga-panel .tga-sub-label {
                font-size: 11px;
                line-height: 1.25;
                color: var(--content_p2, #5f6368);
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            #tga-panel .tga-badge {
                flex: 0 0 auto;
                font-size: 12px;
                line-height: 1;
                padding: 3px 5px;
                border-radius: 999px;
                background: #eef0f3;
                color: #4b5563;
            }
            #tga-panel .tga-turn-btn.has-suggestion .tga-badge {
                background: #e8f4fd;
                color: #0b6bcb;
            }
            #tga-panel .tga-turn-btn.is-filled .tga-badge {
                background: #e6f4ea;
                color: #137333;
            }
            #tga-panel .tga-editor {
                padding: 10px;
                border: 1px solid #0099ff;
                border-top: none;
                border-bottom-left-radius: 8px;
                border-bottom-right-radius: 8px;
                background: #fafcff;
                display: flex;
                flex-direction: column;
                gap: 10px;
            }
            #tga-panel .tga-suggestion-box {
                padding: 8px 10px;
                border: 1px solid #b6dcfe;
                border-radius: 6px;
                background: #eef7ff;
                display: flex;
                flex-direction: column;
                gap: 6px;
            }
            #tga-panel .tga-suggestion-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
            }
            #tga-panel .tga-suggestion-title {
                font-size: 11px;
                font-weight: 700;
                color: #0b6bcb;
            }
            #tga-panel .tga-suggestion-details {
                font-size: 11px;
                line-height: 1.4;
                color: var(--content_p1, #202124);
                display: flex;
                flex-direction: column;
                gap: 2px;
            }
            #tga-panel .tga-form {
                display: flex;
                flex-direction: column;
                gap: 8px;
                margin: 0;
            }
            #tga-panel .tga-banner {
                display: flex;
                align-items: center;
                gap: 10px;
                padding: 10px;
                border-radius: 6px;
                background: #000000;
                color: #ffffff;
                overflow: hidden;
            }
            #tga-panel .tga-banner-icon {
                flex: 0 0 54px;
                width: 54px;
                height: 54px;
                border: 1px solid #6b7280;
                border-radius: 6px;
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                gap: 1px;
                color: #8c9196;
                font-size: 10px;
                font-weight: 600;
                line-height: 1.2;
                text-align: center;
                user-select: none;
            }
            #tga-panel .tga-banner-op-arrow {
                font-size: 20px;
                line-height: 1;
                color: #ffffff;
            }
            #tga-panel .tga-banner-op-label {
                font-size: 9px;
                color: #b0b5ba;
            }
            #tga-panel .tga-banner-body {
                flex: 1 1 auto;
                min-width: 0;
                display: flex;
                flex-direction: column;
                gap: 3px;
                overflow: hidden;
            }
            #tga-panel .tga-banner-top-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 6px;
                min-width: 0;
            }
            #tga-panel .tga-banner-dist {
                font-size: 16px;
                font-weight: 800;
                line-height: 1.15;
                color: #ffffff;
                letter-spacing: -0.01em;
                user-select: none;
                white-space: nowrap;
            }
            #tga-panel .tga-banner-exit-input {
                flex: 0 0 auto;
                width: 40px;
                height: 20px;
                margin: 0;
                padding: 1px 4px;
                border: 1.5px solid rgba(255, 255, 255, 0.35);
                border-radius: 3px;
                background: #000000;
                color: #ffffff;
                caret-color: #ffffff;
                font-size: 11px;
                font-weight: 800;
                line-height: 1.1;
                text-align: center;
                outline: none;
                box-shadow: none;
            }
            #tga-panel .tga-banner-exit-input::placeholder {
                color: rgba(255, 255, 255, 0.42);
                font-weight: 600;
                font-size: 10px;
            }
            #tga-panel .tga-banner-exit-input.has-value,
            #tga-panel .tga-banner-exit-input:focus {
                border-color: #ffffff;
            }
            #tga-panel .tga-banner-visual-row {
                display: flex;
                align-items: center;
                gap: 5px;
                min-width: 0;
            }
            #tga-panel .tga-banner-shield {
                flex: 0 0 auto;
                height: 30px;
                max-width: 68px;
                margin: -4px 0;
                object-fit: contain;
                display: block;
            }
            #tga-panel .tga-banner-dest-input,
            #tga-panel .tga-banner-towards-input {
                width: 100%;
                min-width: 0;
                height: auto;
                margin: 0;
                padding: 0 0 1px 0;
                border: none;
                border-bottom: 1px solid transparent;
                border-radius: 0;
                background: transparent;
                color: #26b8ff;
                caret-color: #ffffff;
                box-shadow: none;
                outline: none;
            }
            #tga-panel .tga-banner-dest-input {
                font-size: 16px;
                font-weight: 800;
                line-height: 1.2;
            }
            #tga-panel .tga-banner-towards-input {
                font-size: 12.5px;
                font-weight: 700;
                line-height: 1.25;
            }
            #tga-panel .tga-banner-dest-input::placeholder,
            #tga-panel .tga-banner-towards-input::placeholder {
                color: rgba(38, 184, 255, 0.42);
                font-weight: 600;
            }
            #tga-panel .tga-banner-dest-input:focus,
            #tga-panel .tga-banner-towards-input:focus {
                border-bottom-color: rgba(38, 184, 255, 0.55);
            }
            #tga-panel .tga-banner-dest-input.is-overflowing,
            #tga-panel .tga-banner-towards-input.is-overflowing {
                border-bottom-color: #ff9800;
            }
            #tga-panel .tga-overflow-warning {
                font-size: 11px;
                font-weight: 600;
                line-height: 1.2;
                color: #b45309;
            }
            #tga-panel .tga-field {
                display: flex;
                flex-direction: column;
                gap: 3px;
                margin: 0;
                font-weight: normal;
            }
            #tga-panel .tga-field-label {
                font-size: 11px;
                font-weight: 600;
                line-height: 1.2;
                color: var(--content_p2, #5f6368);
            }
            #tga-panel .tga-input {
                width: 100%;
                height: 30px;
                margin: 0;
                padding: 4px 8px;
                border: 1px solid var(--hairline, #cfd4dc);
                border-radius: 6px;
                background: var(--background_default, #ffffff);
                color: var(--content_p1, #202124);
                font-size: 12px;
                line-height: 1.3;
            }
            #tga-panel .tga-input:focus {
                outline: none;
                border-color: #0099ff;
                box-shadow: 0 0 0 2px rgba(0, 153, 255, 0.16);
            }
            #tga-panel .tga-symbol-bar {
                display: flex;
                align-items: center;
                gap: 6px;
                flex-wrap: wrap;
            }
            #tga-panel .tga-symbol-label {
                font-size: 11px;
                font-weight: 600;
                line-height: 1.2;
                color: var(--content_p2, #5f6368);
            }
            #tga-panel .tga-symbol-buttons {
                display: flex;
                align-items: center;
                gap: 4px;
                flex-wrap: wrap;
            }
            #tga-panel .tga-symbol-btn {
                height: 24px;
                min-width: 26px;
                margin: 0;
                padding: 0 6px;
                border: 1px solid var(--hairline, #cfd4dc);
                border-radius: 5px;
                background: var(--background_default, #ffffff);
                color: var(--content_p1, #202124);
                font-size: 13px;
                line-height: 1;
                cursor: pointer;
                display: inline-flex;
                align-items: center;
                justify-content: center;
            }
            #tga-panel .tga-symbol-btn:hover {
                border-color: #0099ff;
                background: #e8f4fd;
                color: #0b6bcb;
            }
            #tga-panel .tga-actions {
                display: flex;
                justify-content: flex-end;
                gap: 6px;
                margin-top: 2px;
            }
            #tga-panel .tga-btn {
                height: auto;
                min-height: 0;
                margin: 0;
                padding: 5px 10px;
                border-radius: 6px;
                font-size: 11px;
                font-weight: 600;
                line-height: 1.3;
                cursor: pointer;
                white-space: nowrap;
            }
            #tga-panel .tga-btn-primary {
                border: 1px solid #0099ff;
                background: #0099ff;
                color: #ffffff;
            }
            #tga-panel .tga-btn-primary:hover {
                background: #0082d9;
                border-color: #0082d9;
            }
            #tga-panel .tga-btn-secondary {
                border: 1px solid var(--hairline, #cfd4dc);
                background: var(--background_default, #ffffff);
                color: var(--content_p1, #202124);
            }
            #tga-panel .tga-btn-secondary:hover {
                background: var(--background_variant, #f2f4f7);
            }
            .tga-sidebar {
                padding: 12px;
                display: flex;
                flex-direction: column;
                gap: 10px;
                color: var(--content_p1, #202124);
            }
            .tga-sidebar-heading {
                font-size: 13px;
                font-weight: 700;
                line-height: 1.3;
            }
            .tga-sidebar-toggle {
                display: flex;
                align-items: center;
                gap: 8px;
                margin: 0;
                font-size: 12px;
                font-weight: 600;
                cursor: pointer;
            }
            .tga-sidebar-toggle input[type="checkbox"] {
                margin: 0;
                cursor: pointer;
            }
            .tga-sidebar-suboptions {
                display: flex;
                flex-direction: column;
                gap: 8px;
                padding-left: 20px;
            }
            .tga-sidebar-subtoggle {
                display: flex;
                align-items: center;
                gap: 8px;
                margin: 0;
                font-size: 12px;
                font-weight: 500;
                cursor: pointer;
            }
            .tga-sidebar-subtoggle input[type="checkbox"] {
                margin: 0;
                cursor: pointer;
            }
            .tga-sidebar-subtoggle.is-disabled {
                opacity: 0.5;
                cursor: default;
            }
            .tga-sidebar-subtoggle.is-disabled input[type="checkbox"] {
                cursor: default;
            }
            .tga-pink-swatch {
                display: inline-block;
                width: 10px;
                height: 10px;
                border-radius: 50%;
                background: #ff4da6;
                border: 1.5px solid #ffffff;
                box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.18);
                flex: 0 0 auto;
            }
            .tga-sidebar-hint {
                font-size: 11px;
                line-height: 1.4;
                color: var(--content_p2, #5f6368);
            }
            .tga-sidebar-status {
                font-size: 11px;
                font-weight: 600;
                color: var(--content_p2, #5f6368);
                padding-top: 6px;
                border-top: 1px solid var(--hairline, #e8eaed);
            }
            .tga-sidebar-section {
                display: flex; flex-direction: column; gap: 6px;
                padding-top: 8px; border-top: 1px solid var(--hairline, #e8eaed);
            }
            .tga-exp-pill {
                margin-left: auto; padding: 1px 5px; border-radius: 4px;
                background: #eef2ff; color: #4338ca;
                font-size: 9.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.02em;
            }
            #${MAP_PREVIEW_ID}, #${MAP_PREVIEW_ID} * { box-sizing: border-box; }
            #${MAP_PREVIEW_ID} {
                position: absolute; top: 48px; left: 12px; z-index: 1000;
                display: flex; flex-direction: column; gap: 8px;
                width: 268px; max-height: calc(100% - 96px); overflow-y: auto; padding: 2px;
                pointer-events: none; font-family: inherit;
            }
            #${MAP_PREVIEW_ID} .tga-hud-card {
                pointer-events: auto; border-radius: 10px; overflow: hidden;
                background: #111; color: #fff;
                border: 1px solid rgba(255, 255, 255, 0.14);
                box-shadow: 0 4px 14px rgba(0, 0, 0, 0.42);
                transition: border-color 0.12s ease, box-shadow 0.12s ease;
            }
            #${MAP_PREVIEW_ID} .tga-hud-card.is-clickable { cursor: pointer; }
            #${MAP_PREVIEW_ID} .tga-hud-card:hover, #${MAP_PREVIEW_ID} .tga-hud-card.is-active {
                border-color: #0099ff;
                box-shadow: 0 0 0 1px #0099ff, 0 4px 16px rgba(0, 153, 255, 0.35);
            }
            #${MAP_PREVIEW_ID} .tga-hud-main { display: flex; align-items: center; gap: 10px; padding: 10px 11px; }
            #${MAP_PREVIEW_ID} .tga-hud-icon {
                flex: 0 0 44px; width: 44px; height: 44px; border-radius: 8px; background: #22262b;
                display: flex; align-items: center; justify-content: center;
            }
            #${MAP_PREVIEW_ID} .tga-hud-body { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
            #${MAP_PREVIEW_ID} .tga-hud-top-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
            #${MAP_PREVIEW_ID} .tga-hud-dist { font-size: 15px; font-weight: 800; line-height: 1.15; letter-spacing: -0.01em; }
            #${MAP_PREVIEW_ID} .tga-hud-exit {
                flex: 0 0 auto; padding: 1px 6px; border: 1.5px solid #fff; border-radius: 3px;
                background: #000; color: #fff; font-size: 11px; font-weight: 800; line-height: 1.2;
            }
            #${MAP_PREVIEW_ID} .tga-hud-visual, #${MAP_PREVIEW_ID} .tga-hud-towards {
                display: flex; align-items: center; flex-wrap: wrap; gap: 5px; min-width: 0;
            }
            #${MAP_PREVIEW_ID} .tga-hud-shield, #${MAP_PREVIEW_ID} .tga-hud-towards-shield {
                flex: 0 0 auto; object-fit: contain; display: block;
            }
            #${MAP_PREVIEW_ID} .tga-hud-shield { height: 28px; max-width: 64px; margin: -4px 0; }
            #${MAP_PREVIEW_ID} .tga-hud-towards-shield { height: 20px; max-width: 48px; margin: -2px 0; }
            #${MAP_PREVIEW_ID} .tga-hud-dest, #${MAP_PREVIEW_ID} .tga-hud-towards-text {
                color: #26b8ff; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%;
            }
            #${MAP_PREVIEW_ID} .tga-hud-dest { font-size: 15px; font-weight: 800; line-height: 1.2; }
            #${MAP_PREVIEW_ID} .tga-hud-towards-text { font-size: 12.5px; font-weight: 700; line-height: 1.25; }
            #${MAP_PREVIEW_ID} .tga-hud-tts {
                display: flex; align-items: center; justify-content: center; gap: 6px;
                width: 100%; margin: 0; padding: 6px 10px; border: none;
                border-top: 1px solid rgba(255, 255, 255, 0.08);
                background: #1c1f24; color: #c2c7ce;
                font-size: 11px; font-weight: 500; line-height: 1.25; cursor: default;
            }
            #${MAP_PREVIEW_ID} .tga-hud-tts svg { flex: 0 0 auto; opacity: 0.8; }
            #${MAP_PREVIEW_ID} .tga-hud-tts-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        `;
        document.head.appendChild(style);
    }

    // =========================================================================
    // Node Test Exports
    // =========================================================================

    if (typeof process !== 'undefined' && process.release?.name === 'node' && typeof module !== 'undefined' && module.exports) {
        module.exports = {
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
        };
    }
})();
