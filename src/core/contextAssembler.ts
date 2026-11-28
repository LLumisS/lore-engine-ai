import type {
	AssembledContext,
	CandidateExclusionReason,
	CandidateInclusionReason,
	EntityState,
	EntityType,
	GraphEdge,
	GraphNode,
	IntentClassification,
	PersistedChatTurn,
	PluginSettings,
	RetrievalMode,
	SessionEvent,
	TracedCandidate,
	UiLanguage,
} from '../types';
import {
	DEFAULT_ANCHOR_EXCLUDED_TYPES,
	fuseHybridRankings,
	normalizeBm25Scores,
	rankSectionsByBm25,
	searchBm25,
	type HybridAnchorMatch,
} from './bm25';
import { detectEntityMentionsInText } from './entityMatcher';
import { filterIgnoredGraph, traverseGraph, type TraversalVisit } from './graphAlgo';
import {
	classifyIntent,
	mergeTypeWeights,
	sortTypesByWeight,
} from './intentRouter';
import { scoreCandidate } from './scoring';
import { resolveEffectiveState } from './stateResolver';
import { estimateTokens } from './tokenizer';

const TOKEN_SAFETY_FACTOR = 0.9;
const LIGHT_ANCHOR_LIMIT = 1;
const DEEP_ANCHOR_LIMIT = 3;
const DIRECT_MENTION_MIN_SEMANTIC = 1.0;

interface ContextLabels {
	baseLore: string;
	recentEvents: string;
	status: string;
	override: string;
	sessionPrefix: string;
	subjects: string;
	stateLabel: string;
}

const CONTEXT_LABELS: Record<UiLanguage, ContextLabels> = {
	uk: {
		baseLore: '[БАЗОВИЙ ЛОР]',
		recentEvents: '[АКТУАЛЬНІ ПОДІЇ]',
		status: 'стан',
		override: 'Станом на сесію',
		sessionPrefix: 'Сесія',
		subjects: "суб'єкти",
		stateLabel: 'Стан',
	},
	ru: {
		baseLore: '[БАЗОВЫЙ ЛОР]',
		recentEvents: '[АКТУАЛЬНЫЕ СОБЫТИЯ]',
		status: 'состояние',
		override: 'По состоянию на сессию',
		sessionPrefix: 'Сессия',
		subjects: 'субъекты',
		stateLabel: 'Состояние',
	},
	en: {
		baseLore: '[BASE LORE]',
		recentEvents: '[RECENT EVENTS]',
		status: 'status',
		override: 'As of session',
		sessionPrefix: 'Session',
		subjects: 'subjects',
		stateLabel: 'State',
	},
};

export interface AssembleContextParams {
	query: string;
	requestedMode: RetrievalMode;
	nodes: GraphNode[];
	edges: GraphEdge[];
	events: SessionEvent[];
	settings: PluginSettings;
	anchorMatches?: HybridAnchorMatch[];
	vectorTypeWeights?: Partial<Record<EntityType, number>>;
	activePoolIds?: string[];
	customNodeIds?: string[];
	deliveredNoteSignatures?: ReadonlyMap<string, string>;
	deliveredEventSignatures?: ReadonlyMap<string, string>;
	mechanicsRulesText?: string;
	intentOverride?: IntentClassification;
	now?: number;
}

/**
 * Computes a deterministic fingerprint (`length:fnv1aHex`) for an exact rendered
 * context block so follow-up turns can omit unchanged notes/events while
 * automatically refreshing modified content or evicted turns.
 */
export function computeContextBlockSignature(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return `${text.length}:${hash.toString(16).padStart(8, '0')}`;
}

/**
 * Collects the active context signatures still present inside the trimmed chat
 * history window so Delta-RAG can keep KV-cache prefixes append-only.
 */
export function collectDeliveredContextFromHistory(
	history: readonly PersistedChatTurn[],
): {
	noteSignatures: Map<string, string>;
	eventSignatures: Map<string, string>;
} {
	const noteSignatures = new Map<string, string>();
	const eventSignatures = new Map<string, string>();

	for (const turn of history) {
		if (turn.role !== 'user') {
			continue;
		}
		if (turn.deliveredNoteSignatures) {
			for (const [id, sig] of Object.entries(
				turn.deliveredNoteSignatures,
			)) {
				if (sig) {
					noteSignatures.set(id, sig);
				}
			}
		}
		if (turn.deliveredEventSignatures) {
			for (const [id, sig] of Object.entries(
				turn.deliveredEventSignatures,
			)) {
				if (sig) {
					eventSignatures.set(id, sig);
				}
			}
		}
	}

	return { noteSignatures, eventSignatures };
}

function isNodeIgnored(node: GraphNode): boolean {
	return node.metadata?.ai_ignore === true;
}

function formatStateNoteSuffix(statusNote: string): string {
	const clean = statusNote.trim();
	return clean ? ` — ${clean}` : '';
}

function formatNodeHeader(
	node: GraphNode,
	effectiveState: EntityState,
	labels: ContextLabels,
	disableTemporalStratification: boolean,
): string {
	const hasEventOverride =
		!disableTemporalStratification &&
		effectiveState.source === 'EVENT' &&
		effectiveState.sessionUpdated !== null &&
		(effectiveState.statusType !== node.staticState.statusType ||
			effectiveState.statusNote !== node.staticState.statusNote);

	const noteSuffix = formatStateNoteSuffix(effectiveState.statusNote);
	const baseHeader = `### [[${node.title}]] (${node.type}; ${labels.status}: ${effectiveState.statusType}${noteSuffix})`;

	if (!hasEventOverride || effectiveState.sessionUpdated === null) {
		return baseHeader;
	}

	return `${baseHeader} ⚠ ${labels.override} #${effectiveState.sessionUpdated}`;
}

function formatEventLine(
	event: SessionEvent,
	nodeById: Map<string, GraphNode>,
	labels: ContextLabels,
): string {
	const resolvedNames =
		event.subjectIds.length > 0
			? event.subjectIds.map((id) => nodeById.get(id)?.title ?? id)
			: event.subjects;

	const uniqueNames = Array.from(
		new Set(resolvedNames.map((n) => n.trim()).filter((n) => n.length > 0)),
	);
	const subjectsText =
		uniqueNames.length > 0
			? ` (${labels.subjects}: ${uniqueNames.map((n) => `[[${n}]]`).join(', ')})`
			: '';

	const stateChangeText =
		event.stateChanges.length > 0
			? ' ' +
			event.stateChanges
				.map((sc) => {
					const scTitle = sc.subjectId
						? (nodeById.get(sc.subjectId)?.title ?? sc.subject)
						: sc.subject;
					const noteSuffix = formatStateNoteSuffix(
						sc.newStatusNote,
					);
					return `⚠ ${labels.stateLabel} [[${scTitle}]]: ${sc.newStatusType}${noteSuffix}`;
				})
				.join('; ')
			: '';

	const summaryParts = [event.action.trim(), event.details.trim()].filter(
		(part) => part.length > 0,
	);
	const summary = summaryParts.join(': ');

	return `- ${labels.sessionPrefix} ${event.sessionId}: ${summary}${subjectsText}${stateChangeText}`;
}

function eventTouchesCandidate(
	event: SessionEvent,
	relevantIds: Set<string>,
): boolean {
	for (const id of event.subjectIds) {
		if (relevantIds.has(id)) {
			return true;
		}
	}
	for (const sc of event.stateChanges) {
		if (sc.subjectId && relevantIds.has(sc.subjectId)) {
			return true;
		}
	}
	return false;
}

function buildSectionFitBlock(
	node: GraphNode,
	header: string,
	query: string,
	remainingBudget: number,
): { text: string; tokens: number; includedSections: string[] } | null {
	const fullBlock = `${header}\n${node.content}`.trim();
	const fullTokens = estimateTokens(`${fullBlock}\n\n`);
	if (fullTokens <= remainingBudget) {
		return {
			text: fullBlock,
			tokens: fullTokens,
			includedSections: node.sections.map((s) => s.heading),
		};
	}

	if (node.sections.length > 1) {
		const rankedSections = rankSectionsByBm25(node.sections, query);
		const pickedIndices: number[] = [];
		let headerAndGapTokens = estimateTokens(`${header}\n`);

		const buildTextFromIndices = (indices: number[]): string => {
			const ordered = [...indices].sort((a, b) => a - b);
			const body = ordered
				.map((idx) => {
					const sec = node.sections[idx]!;
					return sec.heading
						? `#### ${sec.heading}\n${sec.content}`
						: sec.content;
				})
				.join('\n\n');
			return `${header}\n${body}`.trim();
		};

		for (const ranked of rankedSections) {
			const nextIndices = [...pickedIndices, ranked.index];
			const candidateText = buildTextFromIndices(nextIndices);
			const candidateTokens = estimateTokens(`${candidateText}\n\n`);
			if (candidateTokens <= remainingBudget) {
				pickedIndices.push(ranked.index);
				headerAndGapTokens = candidateTokens;
			}
		}

		if (pickedIndices.length > 0 && headerAndGapTokens <= remainingBudget) {
			const finalOrdered = [...pickedIndices].sort((a, b) => a - b);
			return {
				text: buildTextFromIndices(finalOrdered),
				tokens: headerAndGapTokens,
				includedSections: finalOrdered.map(
					(idx) => node.sections[idx]!.heading,
				),
			};
		}
	}

	const firstParagraph = node.content
		.split(/\r?\n\r?\n/)
		.map((p) => p.trim())
		.find((p) => p.length > 0);
	if (firstParagraph) {
		const truncatedBlock = `${header}\n${firstParagraph}…`.trim();
		const truncatedTokens = estimateTokens(`${truncatedBlock}\n\n`);
		if (truncatedTokens <= remainingBudget) {
			return {
				text: truncatedBlock,
				tokens: truncatedTokens,
				includedSections: node.sections[0]
					? [node.sections[0].heading]
					: [],
			};
		}
	}

	return null;
}

function buildManualCustomSelection(params: {
	customIds: string[];
	nodeById: Map<string, GraphNode>;
	verifiedEvents: SessionEvent[];
	disableTemporalStratification: boolean;
	labels: ContextLabels;
	deliveredNoteSignatures?: ReadonlyMap<string, string>;
	deliveredEventSignatures?: ReadonlyMap<string, string>;
}): {
	loreBlocks: string[];
	candidates: TracedCandidate[];
	eventLines: string[];
	includedEventIds: string[];
	emittedNoteSignatures: Record<string, string>;
	emittedEventSignatures: Record<string, string>;
} {
	const loreBlocks: string[] = [];
	const candidates: TracedCandidate[] = [];
	const emittedNoteSignatures: Record<string, string> = {};
	const emittedEventSignatures: Record<string, string> = {};

	for (const id of params.customIds) {
		const node = params.nodeById.get(id);
		if (!node) {
			continue;
		}
		const effectiveState = params.disableTemporalStratification
			? { ...node.staticState }
			: resolveEffectiveState(node, params.verifiedEvents);
		const header = formatNodeHeader(
			node,
			effectiveState,
			params.labels,
			params.disableTemporalStratification,
		);
		const block = `${header}\n${node.content}`.trim();
		const blockSig = computeContextBlockSignature(block);
		const isCachedInHistory =
			params.deliveredNoteSignatures?.get(node.id) === blockSig;

		if (isCachedInHistory) {
			candidates.push({
				nodeId: node.id,
				title: node.title,
				type: node.type,
				effectiveState,
				hopDistance: 0,
				path: [node.id],
				scoreBreakdown: {
					semantic: 1,
					proximity: 1,
					typeBoost: 0,
					degree: 0,
					recency: 0,
					total: 1,
				},
				included: true,
				inclusionReason: 'cached_in_history',
				includedSections: node.sections.map((s) => s.heading),
				tokenCount: 0,
			});
			continue;
		}

		const blockTokens = estimateTokens(`${block}\n\n`);
		loreBlocks.push(block);
		emittedNoteSignatures[node.id] = blockSig;

		candidates.push({
			nodeId: node.id,
			title: node.title,
			type: node.type,
			effectiveState,
			hopDistance: 0,
			path: [node.id],
			scoreBreakdown: {
				semantic: 1,
				proximity: 1,
				typeBoost: 0,
				degree: 0,
				recency: 0,
				total: 1,
			},
			included: true,
			inclusionReason: 'custom_selection',
			includedSections: node.sections.map((s) => s.heading),
			tokenCount: blockTokens,
		});
	}

	const selectedSet = new Set(params.customIds);
	const eventLines: string[] = [];
	const includedEventIds: string[] = [];
	if (!params.disableTemporalStratification) {
		for (const evt of params.verifiedEvents) {
			if (evt.subjectIds.some((id) => selectedSet.has(id))) {
				const line = formatEventLine(evt, params.nodeById, params.labels);
				const evtSig = computeContextBlockSignature(line);
				includedEventIds.push(evt.id);
				eventLines.push(line);
				emittedEventSignatures[evt.id] = evtSig;
			}
		}
	}

	return {
		loreBlocks,
		candidates,
		eventLines,
		includedEventIds,
		emittedNoteSignatures,
		emittedEventSignatures,
	};
}

/**
 * Pure, deterministic GraphRAG context assembler.
 * Performs intent routing, anchor selection, depth-limited graph traversal,
 * multi-factor scoring with hub damping, temporal event stratification,
 * single-pass token budget packing, manual attachment across all modes,
 * and full `RetrievalTrace` emission.
 */
export function assembleContext(params: AssembleContextParams): AssembledContext {
	const now = params.now ?? Date.now();
	const settings = params.settings;
	const labels = CONTEXT_LABELS[settings.uiLanguage] ?? CONTEXT_LABELS.uk;
	const excludedTypeSet = new Set(DEFAULT_ANCHOR_EXCLUDED_TYPES);

	const ignoredNodes = params.nodes.filter(isNodeIgnored);
	const ignoredIdSet = new Set(ignoredNodes.map((n) => n.id));
	const { nodes: activeNodes, edges: activeEdges } = filterIgnoredGraph(
		params.nodes,
		params.edges,
		ignoredIdSet,
	);
	const nodeById = new Map(activeNodes.map((node) => [node.id, node]));
	const eligibleAnchorNodes = activeNodes.filter(
		(node) => !excludedTypeSet.has(node.type),
	);

	// 1. Intent classification (or explicit mode override)
	const inferredIntent =
		params.intentOverride ?? classifyIntent(params.query, eligibleAnchorNodes);
	const resolvedMode: Exclude<RetrievalMode, 'AUTO'> =
		params.requestedMode === 'AUTO'
			? inferredIntent.mode
			: params.requestedMode;
	const intentConfidence =
		params.requestedMode === 'AUTO' ? inferredIntent.confidence : 1;
	const effectiveTypeWeights =
		resolvedMode === 'MECHANICS'
			? {}
			: mergeTypeWeights(
				inferredIntent.typeWeights,
				params.vectorTypeWeights,
			);
	const mergedPreferredTypes =
		resolvedMode === 'MECHANICS'
			? []
			: sortTypesByWeight(effectiveTypeWeights, 0.25);
	const preferredTypes =
		resolvedMode === 'MECHANICS'
			? []
			: mergedPreferredTypes.length > 0
				? mergedPreferredTypes
				: inferredIntent.preferredTypes;

	const verifiedEvents = params.events
		.filter((event) => event.userVerified === true)
		.sort((a, b) => {
			if (b.sessionId !== a.sessionId) {
				return b.sessionId - a.sessionId;
			}
			if (b.createdAt !== a.createdAt) {
				return b.createdAt - a.createdAt;
			}
			return a.id.localeCompare(b.id);
		});

	const manualCustomIds = Array.from(
		new Set((params.customNodeIds ?? []).filter((id) => nodeById.has(id))),
	).sort((a, b) => a.localeCompare(b));
	const manualCustomSet = new Set(manualCustomIds);

	// 2. MECHANICS mode: 0 vault tokens unless manual notes are pinned separately
	if (resolvedMode === 'MECHANICS') {
		const rulesText = (params.mechanicsRulesText ?? '').trim();
		if (manualCustomIds.length === 0) {
			return {
				contextText: rulesText,
				trace: {
					query: params.query,
					requestedMode: params.requestedMode,
					resolvedMode: 'MECHANICS',
					intentConfidence,
					preferredTypes: [],
					anchorIds: [],
					activeEntityPoolIds: [],
					candidates: [],
					includedEventIds: [],
					eventsTokens: 0,
					baseLoreTokens: 0,
					totalTokensUsed: 0,
					tokenBudget: 0,
					timestamp: now,
				},
			};
		}

		const manual = buildManualCustomSelection({
			customIds: manualCustomIds,
			nodeById,
			verifiedEvents,
			disableTemporalStratification:
				settings.experiment.disableTemporalStratification,
			labels,
		});
		const baseLoreText =
			manual.loreBlocks.length > 0
				? `${labels.baseLore}\n\n${manual.loreBlocks.join('\n\n')}`
				: '';
		const eventsText =
			manual.eventLines.length > 0
				? `${labels.recentEvents}\n${manual.eventLines.join('\n')}`
				: '';
		const baseLoreTokens = baseLoreText ? estimateTokens(baseLoreText) : 0;
		const eventsTokens = eventsText ? estimateTokens(eventsText) : 0;
		const contextText = [rulesText, baseLoreText, eventsText]
			.filter((part) => part.length > 0)
			.join('\n\n');

		return {
			contextText,
			trace: {
				query: params.query,
				requestedMode: params.requestedMode,
				resolvedMode: 'MECHANICS',
				intentConfidence,
				preferredTypes: [],
				anchorIds: [],
				activeEntityPoolIds: [],
				candidates: manual.candidates,
				includedEventIds: manual.includedEventIds,
				eventsTokens,
				baseLoreTokens,
				totalTokensUsed: baseLoreTokens + eventsTokens,
				tokenBudget: 0,
				timestamp: now,
			},
		};
	}

	// 3. CUSTOM mode: selected notes verbatim, no traversal, no budget truncation
	if (resolvedMode === 'CUSTOM') {
		const manual = buildManualCustomSelection({
			customIds: manualCustomIds,
			nodeById,
			verifiedEvents,
			disableTemporalStratification:
				settings.experiment.disableTemporalStratification,
			labels,
			deliveredNoteSignatures: params.deliveredNoteSignatures,
			deliveredEventSignatures: params.deliveredEventSignatures,
		});

		const sectionsOut: string[] = [];
		const baseLoreText =
			manual.loreBlocks.length > 0
				? `${labels.baseLore}\n\n${manual.loreBlocks.join('\n\n')}`
				: '';
		const eventsText =
			manual.eventLines.length > 0
				? `${labels.recentEvents}\n${manual.eventLines.join('\n')}`
				: '';

		if (baseLoreText) {
			sectionsOut.push(baseLoreText);
		}
		if (eventsText) {
			sectionsOut.push(eventsText);
		}

		const baseLoreTokens = baseLoreText ? estimateTokens(baseLoreText) : 0;
		const eventsTokens = eventsText ? estimateTokens(eventsText) : 0;
		const contextText = sectionsOut.join('\n\n');

		return {
			contextText,
			deliveredNoteSignatures: manual.emittedNoteSignatures,
			deliveredEventSignatures: manual.emittedEventSignatures,
			trace: {
				query: params.query,
				requestedMode: params.requestedMode,
				resolvedMode: 'CUSTOM',
				intentConfidence: 1,
				preferredTypes: [],
				anchorIds: [],
				activeEntityPoolIds: [],
				candidates: manual.candidates,
				includedEventIds: manual.includedEventIds,
				eventsTokens,
				baseLoreTokens,
				totalTokensUsed: baseLoreTokens + eventsTokens,
				tokenBudget: settings.tokenBudgetDeep,
				timestamp: now,
			},
		};
	}

	// 4. PLOT_LIGHT / PLOT_DEEP setup & single safety-margin calculation
	const rawTokenBudget =
		resolvedMode === 'PLOT_LIGHT'
			? settings.tokenBudgetLight
			: settings.tokenBudgetDeep;
	const effectiveBudget = Math.max(
		0,
		Math.floor(rawTokenBudget * TOKEN_SAFETY_FACTOR),
	);

	const activePoolIds = Array.from(
		new Set((params.activePoolIds ?? []).filter((id) => nodeById.has(id))),
	);
	const activePoolSet = new Set(activePoolIds);

	// Empty graph quick return
	if (activeNodes.length === 0) {
		return {
			contextText: '',
			trace: {
				query: params.query,
				requestedMode: params.requestedMode,
				resolvedMode,
				intentConfidence,
				preferredTypes,
				anchorIds: [],
				activeEntityPoolIds: [],
				candidates: [],
				includedEventIds: [],
				eventsTokens: 0,
				baseLoreTokens: 0,
				totalTokensUsed: 0,
				tokenBudget: effectiveBudget,
				timestamp: now,
			},
		};
	}

	// Semantic & lexical scores across eligible nodes
	const rawBm25All = searchBm25(
		eligibleAnchorNodes,
		params.query,
		Math.max(50, eligibleAnchorNodes.length),
	);
	const normBm25All = normalizeBm25Scores(rawBm25All);
	const bm25NormMap = new Map(normBm25All.map((r) => [r.nodeId, r.score]));

	const baseHybridMatches =
		params.anchorMatches ??
		fuseHybridRankings(
			rawBm25All,
			[],
			Math.max(50, eligibleAnchorNodes.length),
		);

	const semanticByNodeId = new Map<string, number>();
	for (const match of baseHybridMatches) {
		const node = nodeById.get(match.nodeId);
		if (!node || excludedTypeSet.has(node.type)) {
			continue;
		}
		const prev = semanticByNodeId.get(match.nodeId) ?? 0;
		if (match.score > prev) {
			semanticByNodeId.set(match.nodeId, match.score);
		}
	}
	for (const [nodeId, score] of bm25NormMap.entries()) {
		if (!semanticByNodeId.has(nodeId)) {
			semanticByNodeId.set(nodeId, score);
		}
	}

	const mentionedIds = detectEntityMentionsInText(
		params.query,
		eligibleAnchorNodes,
	);
	const mentionedSet = new Set(mentionedIds);
	for (const id of mentionedIds) {
		const prev = semanticByNodeId.get(id) ?? 0;
		semanticByNodeId.set(id, Math.max(prev, DIRECT_MENTION_MIN_SEMANTIC));
	}

	const rankedSemanticIds = Array.from(semanticByNodeId.entries())
		.filter(([, score]) => score > 0)
		.sort((a, b) => {
			if (b[1] !== a[1]) {
				return b[1] - a[1];
			}
			return a[0].localeCompare(b[0]);
		})
		.map(([id]) => id);

	// 5. Anchor selection & traversal (or vector-RAG baseline)
	const disableGraphTraversal = settings.experiment.disableGraphTraversal;
	const anchorLimit =
		resolvedMode === 'PLOT_LIGHT' ? LIGHT_ANCHOR_LIMIT : DEEP_ANCHOR_LIMIT;

	// Include ALL explicitly mentioned entities as anchors without cutting off at 1 or 3,
	// then fill any remaining anchor slots up to `anchorLimit` from hybrid ranking.
	const anchorIds: string[] = [...mentionedIds];
	const anchorSeen = new Set(anchorIds);
	for (const id of rankedSemanticIds) {
		if (anchorIds.length >= anchorLimit) {
			break;
		}
		if (!anchorSeen.has(id)) {
			anchorSeen.add(id);
			anchorIds.push(id);
		}
	}

	const visitById = new Map<string, TraversalVisit>();

	if (disableGraphTraversal) {
		// Fair vector-RAG baseline: active pool, explicit mentions, and ranked semantic matches fill the budget
		for (const id of activePoolIds) {
			visitById.set(id, { nodeId: id, hopDistance: 0, path: [id] });
		}
		for (const id of anchorIds) {
			if (!visitById.has(id)) {
				visitById.set(id, { nodeId: id, hopDistance: 0, path: [id] });
			}
		}
		for (const id of rankedSemanticIds) {
			if (!visitById.has(id)) {
				visitById.set(id, { nodeId: id, hopDistance: 0, path: [id] });
			}
		}
	} else {
		const seedIds = Array.from(new Set([...activePoolIds, ...anchorIds]));

		// Traverse only non-SESSION_LOG, non-META nodes so hub indexes never bridge unrelated subgraphs
		const traversalNodes = eligibleAnchorNodes;
		const traversalEdges = activeEdges.filter((edge) => {
			const src = nodeById.get(edge.sourceId);
			const dst = nodeById.get(edge.targetId);
			return (
				src !== undefined &&
				dst !== undefined &&
				!excludedTypeSet.has(src.type) &&
				!excludedTypeSet.has(dst.type)
			);
		});

		const firstHopVisits = traverseGraph(
			traversalNodes,
			traversalEdges,
			seedIds,
			1,
		);
		for (const visit of firstHopVisits) {
			visitById.set(visit.nodeId, visit);
		}

		// Compute degree / session normalization constants for scoring before 2-hop pruning
		let maxTotalDegree = 0;
		for (const node of eligibleAnchorNodes) {
			const deg = Math.max(0, node.inDegree) + Math.max(0, node.outDegree);
			if (deg > maxTotalDegree) {
				maxTotalDegree = deg;
			}
		}
		const maxSessionId = verifiedEvents.reduce(
			(max, evt) => (evt.sessionId > max ? evt.sessionId : max),
			0,
		);

		if (resolvedMode === 'PLOT_DEEP' && firstHopVisits.length > 0) {
			const hop1Scored = firstHopVisits
				.filter((visit) => visit.hopDistance === 1)
				.map((visit) => {
					const node = nodeById.get(visit.nodeId)!;
					const score = scoreCandidate({
						node,
						semanticScore: semanticByNodeId.get(visit.nodeId) ?? 0,
						hopDistance: 1,
						preferredTypes,
						typeWeights: effectiveTypeWeights,
						maxTotalDegree,
						maxSessionId,
						verifiedEvents,
						weights: settings.scoringWeights,
						disableTypePriority:
							settings.experiment.disableTypePriority,
					});
					return { visit, score: score.total };
				})
				.sort((a, b) => {
					if (b.score !== a.score) {
						return b.score - a.score;
					}
					return a.visit.nodeId.localeCompare(b.visit.nodeId);
				});

			const topHop1Limit = Math.max(
				0,
				settings.firstHopMaxCandidates ?? 8,
			);
			const topHop1 = hop1Scored.slice(0, topHop1Limit);
			const topHop1Ids = topHop1.map((item) => item.visit.nodeId);
			const hop1ParentById = new Map(
				topHop1.map((item) => [item.visit.nodeId, item.visit]),
			);

			if (topHop1Ids.length > 0) {
				const secondStepVisits = traverseGraph(
					traversalNodes,
					traversalEdges,
					topHop1Ids,
					1,
				);
				for (const subVisit of secondStepVisits) {
					if (subVisit.hopDistance !== 1) {
						continue;
					}
					if (visitById.has(subVisit.nodeId)) {
						continue;
					}
					const hop1SourceId = subVisit.path[0]!;
					const parentVisit = hop1ParentById.get(hop1SourceId);
					visitById.set(subVisit.nodeId, {
						nodeId: subVisit.nodeId,
						hopDistance: 2,
						path: parentVisit
							? [...parentVisit.path, subVisit.nodeId]
							: [hop1SourceId, subVisit.nodeId],
					});
				}
			}
		}
	}

	// 6. Score all reached candidates (plus record ignored nodes that matched query/pool)
	const anchorSet = new Set(anchorIds);
	let maxTotalDegree = 0;
	for (const node of eligibleAnchorNodes) {
		const deg = Math.max(0, node.inDegree) + Math.max(0, node.outDegree);
		if (deg > maxTotalDegree) {
			maxTotalDegree = deg;
		}
	}
	const maxSessionId = verifiedEvents.reduce(
		(max, evt) => (evt.sessionId > max ? evt.sessionId : max),
		0,
	);

	interface ScoredEntry {
		node: GraphNode;
		visit: TraversalVisit;
		candidate: TracedCandidate;
		priorityGroup: number; // 0 = activePool, 1 = mentioned, 2 = anchor, 3 = neighbor/other
	}

	const scoredEntries: ScoredEntry[] = [];
	for (const visit of visitById.values()) {
		const node = nodeById.get(visit.nodeId);
		if (!node) {
			continue;
		}
		const semanticScore = semanticByNodeId.get(node.id) ?? 0;
		const breakdown = scoreCandidate({
			node,
			semanticScore,
			hopDistance: visit.hopDistance,
			preferredTypes,
			typeWeights: effectiveTypeWeights,
			maxTotalDegree,
			maxSessionId,
			verifiedEvents,
			weights: settings.scoringWeights,
			disableTypePriority: settings.experiment.disableTypePriority,
		});

		const effectiveState = settings.experiment.disableTemporalStratification
			? { ...node.staticState }
			: resolveEffectiveState(node, verifiedEvents);

		const isPool = activePoolSet.has(node.id);
		const isMentioned = mentionedSet.has(node.id);
		const isAnchor = anchorSet.has(node.id);
		const priorityGroup = isPool
			? 0
			: isMentioned
				? 1
				: isAnchor
					? 2
					: 3;

		scoredEntries.push({
			node,
			visit,
			priorityGroup,
			candidate: {
				nodeId: node.id,
				title: node.title,
				type: node.type,
				effectiveState,
				hopDistance: visit.hopDistance,
				path: visit.path,
				scoreBreakdown: breakdown,
				included: false,
				tokenCount: 0,
			},
		});
	}

	// Sort deterministically: in baseline (disableGraphTraversal), pack activePool -> mentioned -> ranked semantic;
	// in GraphRAG mode, pack activePool -> mentioned -> anchors -> scored neighbors.
	scoredEntries.sort((a, b) => {
		if (disableGraphTraversal) {
			const groupA = a.priorityGroup <= 1 ? a.priorityGroup : 2;
			const groupB = b.priorityGroup <= 1 ? b.priorityGroup : 2;
			if (groupA !== groupB) {
				return groupA - groupB;
			}
		} else if (a.priorityGroup !== b.priorityGroup) {
			return a.priorityGroup - b.priorityGroup;
		}

		if (b.candidate.scoreBreakdown.total !== a.candidate.scoreBreakdown.total) {
			return b.candidate.scoreBreakdown.total - a.candidate.scoreBreakdown.total;
		}
		if (a.visit.hopDistance !== b.visit.hopDistance) {
			return a.visit.hopDistance - b.visit.hopDistance;
		}
		return a.node.id.localeCompare(b.node.id);
	});

	// 7. Reserve events budget first (only userVerified=true, newest sessions first)
	const maxEventsShare = Math.min(
		0.8,
		Math.max(0, settings.eventsBudgetShare ?? 0.4),
	);
	const maxEventsTokens = settings.experiment.disableTemporalStratification
		? 0
		: Math.floor(effectiveBudget * maxEventsShare);

	const eventCandidatePool = scoredEntries
		.filter(
			(entry) =>
				entry.priorityGroup <= 2 ||
				entry.visit.hopDistance === 1 ||
				entry.candidate.scoreBreakdown.total > 0,
		)
		.slice(0, Math.max(8, (settings.firstHopMaxCandidates ?? 8) * 2));
	const relevantEntityIdSet = new Set(
		eventCandidatePool.map((entry) => entry.node.id),
	);

	const eventLines: string[] = [];
	const includedEventIds: string[] = [];
	const emittedNoteSignatures: Record<string, string> = {};
	const emittedEventSignatures: Record<string, string> = {};
	let eventsTokens = 0;

	if (!settings.experiment.disableTemporalStratification && maxEventsTokens > 0 && relevantEntityIdSet.size > 0) {
		const matchingEvents = verifiedEvents.filter((evt) =>
			eventTouchesCandidate(evt, relevantEntityIdSet),
		);

		const eventsHeaderOverhead = estimateTokens(`${labels.recentEvents}\n`);
		for (const evt of matchingEvents) {
			const line = formatEventLine(evt, nodeById, labels);
			const evtSig = computeContextBlockSignature(line);
			const nextJoined =
				eventLines.length === 0
					? `${labels.recentEvents}\n${line}`
					: `${labels.recentEvents}\n${eventLines.join('\n')}\n${line}`;
			const nextTokens = estimateTokens(nextJoined);
			if (
				nextTokens <= maxEventsTokens &&
				(eventLines.length > 0 || eventsHeaderOverhead <= maxEventsTokens)
			) {
				eventLines.push(line);
				includedEventIds.push(evt.id);
				emittedEventSignatures[evt.id] = evtSig;
				eventsTokens = nextTokens;
			}
		}
	}

	// 8. Greedy base lore packing within remaining algorithmic budget
	let remainingLoreBudget = Math.max(0, effectiveBudget - eventsTokens);
	const baseLoreHeaderCost = estimateTokens(`${labels.baseLore}\n\n`);
	let headerPaid = false;
	const loreBlocks: string[] = [];
	const packedCandidates: TracedCandidate[] = [];

	for (const entry of scoredEntries) {
		if (manualCustomSet.has(entry.node.id)) {
			// Manual attachments are appended verbatim below outside algorithmic token budget
			continue;
		}
		const header = formatNodeHeader(
			entry.node,
			entry.candidate.effectiveState,
			labels,
			settings.experiment.disableTemporalStratification,
		);
		const fullBlockText = `${header}\n${entry.node.content}`.trim();
		const fullBlockSig = computeContextBlockSignature(fullBlockText);
		if (params.deliveredNoteSignatures?.get(entry.node.id) === fullBlockSig) {
			entry.candidate.included = true;
			entry.candidate.inclusionReason = 'cached_in_history';
			entry.candidate.includedSections = entry.node.sections.map(
				(s) => s.heading,
			);
			entry.candidate.tokenCount = 0;
			packedCandidates.push(entry.candidate);
			continue;
		}

		const effectiveHeaderCost = headerPaid ? 0 : baseLoreHeaderCost;
		const availableForBlock = remainingLoreBudget - effectiveHeaderCost;
		if (availableForBlock <= 0) {
			entry.candidate.included = false;
			entry.candidate.exclusionReason = 'over_budget';
			entry.candidate.tokenCount = 0;
			packedCandidates.push(entry.candidate);
			continue;
		}

		const fit = buildSectionFitBlock(
			entry.node,
			header,
			params.query,
			availableForBlock,
		);

		if (!fit) {
			entry.candidate.included = false;
			entry.candidate.exclusionReason = 'over_budget';
			entry.candidate.tokenCount = 0;
			packedCandidates.push(entry.candidate);
			continue;
		}

		const fitSig = computeContextBlockSignature(fit.text);
		if (params.deliveredNoteSignatures?.get(entry.node.id) === fitSig) {
			entry.candidate.included = true;
			entry.candidate.inclusionReason = 'cached_in_history';
			entry.candidate.includedSections = fit.includedSections;
			entry.candidate.tokenCount = 0;
			packedCandidates.push(entry.candidate);
			continue;
		}

		const reason: CandidateInclusionReason =
			entry.priorityGroup === 0
				? 'entity_pool'
				: anchorSet.has(entry.node.id)
					? 'anchor'
					: 'graph_neighbor';

		loreBlocks.push(fit.text);
		emittedNoteSignatures[entry.node.id] = fitSig;
		const spent = effectiveHeaderCost + fit.tokens;
		remainingLoreBudget = Math.max(0, remainingLoreBudget - spent);
		headerPaid = true;

		entry.candidate.included = true;
		entry.candidate.inclusionReason = reason;
		entry.candidate.includedSections = fit.includedSections;
		entry.candidate.tokenCount = fit.tokens;
		packedCandidates.push(entry.candidate);
	}

	// Append manually attached notes across PLOT_LIGHT/PLOT_DEEP separately from algorithmic token limit
	if (manualCustomIds.length > 0) {
		const manual = buildManualCustomSelection({
			customIds: manualCustomIds,
			nodeById,
			verifiedEvents,
			disableTemporalStratification:
				settings.experiment.disableTemporalStratification,
			labels,
			deliveredNoteSignatures: params.deliveredNoteSignatures,
			deliveredEventSignatures: params.deliveredEventSignatures,
		});
		loreBlocks.push(...manual.loreBlocks);
		packedCandidates.push(...manual.candidates);
		Object.assign(emittedNoteSignatures, manual.emittedNoteSignatures);
		Object.assign(emittedEventSignatures, manual.emittedEventSignatures);
		const existingEventIdSet = new Set(includedEventIds);
		for (let i = 0; i < manual.includedEventIds.length; i++) {
			const evtId = manual.includedEventIds[i]!;
			if (!existingEventIdSet.has(evtId)) {
				existingEventIdSet.add(evtId);
				includedEventIds.push(evtId);
				eventLines.push(manual.eventLines[i]!);
			}
		}
	}

	// Record any ai_ignore nodes that came in via activePoolIds in trace for full explainability
	const poolIgnoredTraces: TracedCandidate[] = [];
	const requestedPoolSet = new Set(params.activePoolIds ?? []);
	for (const ign of ignoredNodes) {
		if (!requestedPoolSet.has(ign.id)) {
			continue;
		}
		const reason: CandidateExclusionReason = 'ignored';
		poolIgnoredTraces.push({
			nodeId: ign.id,
			title: ign.title,
			type: ign.type,
			effectiveState: ign.staticState,
			hopDistance: 0,
			path: [ign.id],
			scoreBreakdown: {
				semantic: 0,
				proximity: 0,
				typeBoost: 0,
				degree: 0,
				recency: 0,
				total: 0,
			},
			included: false,
			exclusionReason: reason,
			tokenCount: 0,
		});
	}

	const baseLoreText =
		loreBlocks.length > 0
			? `${labels.baseLore}\n\n${loreBlocks.join('\n\n')}`
			: '';
	const eventsText =
		eventLines.length > 0
			? `${labels.recentEvents}\n${eventLines.join('\n')}`
			: '';

	const finalBaseLoreTokens = baseLoreText ? estimateTokens(baseLoreText) : 0;
	const finalEventsTokens = eventsText ? estimateTokens(eventsText) : 0;
	const contextText = [baseLoreText, eventsText]
		.filter((part) => part.length > 0)
		.join('\n\n');

	return {
		contextText,
		deliveredNoteSignatures: emittedNoteSignatures,
		deliveredEventSignatures: emittedEventSignatures,
		trace: {
			query: params.query,
			requestedMode: params.requestedMode,
			resolvedMode,
			intentConfidence,
			preferredTypes,
			anchorIds,
			activeEntityPoolIds: activePoolIds,
			candidates: [...packedCandidates, ...poolIgnoredTraces],
			includedEventIds,
			eventsTokens: finalEventsTokens,
			baseLoreTokens: finalBaseLoreTokens,
			totalTokensUsed: finalBaseLoreTokens + finalEventsTokens,
			tokenBudget: effectiveBudget,
			timestamp: now,
		},
	};
}
