import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
	normalizeBm25Scores,
	rankSectionsByBm25,
	searchBm25,
} from '../src/core/bm25';
import {
	assembleContext,
	collectDeliveredContextFromHistory,
} from '../src/core/contextAssembler';
import { trimChatHistory } from '../src/core/entityPool';
import type { PersistedChatTurn } from '../src/types';
import { detectEntityMentionsInText } from '../src/core/entityMatcher';
import {
	classifyIntent,
	classifyIntentWithLlmFallback,
	mergeTypeWeights,
	scoreTypePrototypesFromVector,
} from '../src/core/intentRouter';
import {
	computeDampedDegree,
	computeNodeRecency,
	computeTypeBoost,
	scoreCandidate,
} from '../src/core/scoring';
import { DEFAULT_SETTINGS, deepMergeSettings } from '../src/settings';
import { formatUserMessageWithContext } from '../src/llm/prompts';
import type {
	GraphEdge,
	GraphNode,
	PluginSettings,
	SessionEvent,
} from '../src/types';

interface MiniVaultFixture {
	nodes: GraphNode[];
	edges: GraphEdge[];
	events: SessionEvent[];
}

function loadMiniVault(): MiniVaultFixture {
	const currentDir = dirname(fileURLToPath(import.meta.url));
	const raw = readFileSync(
		resolve(currentDir, 'fixtures/mini-vault.json'),
		'utf8',
	);
	return JSON.parse(raw) as MiniVaultFixture;
}

function makeSettings(overrides?: Partial<PluginSettings>): PluginSettings {
	return deepMergeSettings(DEFAULT_SETTINGS, {
		uiLanguage: 'uk',
		...overrides,
	});
}

describe('intentRouter & entity mention detection', () => {
	const fixture = loadMiniVault();

	it('classifies MECHANICS, PLOT_LIGHT, and PLOT_DEEP queries in uk, ru, and en', () => {
		const mechUk = classifyIntent(
			'Зроби стат-блок ворога CR 5 з балансом бою',
			fixture.nodes,
		);
		expect(mechUk.mode).toBe('MECHANICS');

		const mechRu = classifyIntent(
			'Помоги рассчитать баланс столкновения, КБ 16 и спасбросок',
			fixture.nodes,
		);
		expect(mechRu.mode).toBe('MECHANICS');

		const mechEn = classifyIntent(
			'Build an encounter balance with CR 4 and AC 17',
			fixture.nodes,
		);
		expect(mechEn.mode).toBe('MECHANICS');

		const lightRu = classifyIntent(
			'Кто такой Архіваріус Ворн?',
			fixture.nodes,
		);
		expect(lightRu.mode).toBe('PLOT_LIGHT');
		expect(lightRu.preferredTypes).toContain('NPC');

		const deepUk = classifyIntent(
			'Що буде, якщо Гільдія Тіней влаштує переворот за владу в Окхейвені?',
			fixture.nodes,
		);
		expect(deepUk.mode).toBe('PLOT_DEEP');
		expect(deepUk.preferredTypes).toContain('FACTION');
	});

	it('detects multiple campaign entity mentions via entityMatcher and routes to PLOT_DEEP', () => {
		const mentions = detectEntityMentionsInText(
			'Який звязок між Срібна Корона та Гільдія Тіней?',
			fixture.nodes,
		);
		expect(mentions).toContain('World/Factions/Silver Crown.md');
		expect(mentions).toContain('World/Factions/Shadow Guild.md');

		const multiIntent = classifyIntent(
			'Порівняй Срібна Корона і Гільдія Тіней',
			fixture.nodes,
		);
		expect(multiIntent.mode).toBe('PLOT_DEEP');
		expect(multiIntent.confidence).toBeGreaterThanOrEqual(0.7);
	});

	it('invokes injected LLM fallback only when rule confidence is low', async () => {
		const llmSpy = vi.fn(async () => ({
			mode: 'PLOT_DEEP' as const,
			preferredTypes: ['FACTION' as const],
			confidence: 0.88,
		}));

		const clearRes = await classifyIntentWithLlmFallback({
			query: 'Зроби стат-блок CR 3',
			nodes: fixture.nodes,
			llmClassifier: llmSpy,
		});
		expect(clearRes.mode).toBe('MECHANICS');
		expect(llmSpy).not.toHaveBeenCalled();

		const ambiguousRes = await classifyIntentWithLlmFallback({
			query: 'Що далі робити?',
			nodes: fixture.nodes,
			llmClassifier: llmSpy,
		});
		expect(llmSpy).toHaveBeenCalledTimes(1);
		expect(ambiguousRes.mode).toBe('PLOT_DEEP');
		expect(ambiguousRes.matchedKeywords).toContain('llm_fallback');
	});

	it('avoids substring false positives and prioritizes target types over mentioned entity types', () => {
		const falseSubstrings = classifyIntent(
			'Где міститься дорогой портрет про телепорт?',
			fixture.nodes,
		);
		expect(falseSubstrings.preferredTypes).not.toContain('LOCATION');

		const shopNode: GraphNode = {
			...fixture.nodes[0]!,
			id: "World/Locations/Магазин 'Лисы'.md",
			title: "Магазин 'Лисы'",
			aliases: [],
			type: 'LOCATION',
		};
		const shopQuery = classifyIntent(
			'С Магазином Лисы все в порядке? Ассортимент чем может похвастаться?',
			[...fixture.nodes, shopNode],
		);
		expect(shopQuery.preferredTypes[0]).toBe('ITEM');
		expect(shopQuery.typeWeights?.ITEM ?? 0).toBeGreaterThan(
			shopQuery.typeWeights?.LOCATION ?? 0,
		);
	});

	it('scores zero-shot type prototypes with contrast gating and merges rule/vector weights', () => {
		const queryVec = new Float32Array([1, 0, 0]);
		const flatProtos = new Map<GraphNode['type'], Float32Array>([
			['NPC', new Float32Array([0.5, 0.866, 0])],
			['LOCATION', new Float32Array([0.51, 0.86, 0])],
			['ITEM', new Float32Array([0.505, 0.863, 0])],
		]);
		expect(scoreTypePrototypesFromVector(queryVec, flatProtos)).toEqual({});

		const nearTieProtos = new Map<GraphNode['type'], Float32Array>([
			['NPC', new Float32Array([0.71, 0.704, 0])],
			['QUEST', new Float32Array([0.7, 0.714, 0])],
			['LOCATION', new Float32Array([0.2, 0.98, 0])],
		]);
		expect(scoreTypePrototypesFromVector(queryVec, nearTieProtos)).toEqual({});

		const focusedProtos = new Map<GraphNode['type'], Float32Array>([
			['ITEM', new Float32Array([0.92, 0.39, 0])],
			['NPC', new Float32Array([0.45, 0.89, 0])],
			['LOCATION', new Float32Array([0.2, 0.98, 0])],
		]);
		const scored = scoreTypePrototypesFromVector(queryVec, focusedProtos);
		expect(scored.ITEM).toBe(1);
		expect(scored.LOCATION).toBeUndefined();

		const blended = mergeTypeWeights({ LOCATION: 0.4, NPC: 0.5 }, scored);
		expect(blended.ITEM).toBeGreaterThan(blended.NPC ?? 0);
		expect(blended.LOCATION).toBeLessThan(blended.ITEM ?? 0);
	});
});

describe('BM25 min-max normalization, sections & scoring', () => {
	const fixture = loadMiniVault();

	it('min-max normalizes BM25 scores within a query into [0, 1]', () => {
		const raw = searchBm25(fixture.nodes, 'Окхейвен Барон', 10);
		expect(raw.length).toBeGreaterThan(1);

		const norm = normalizeBm25Scores(raw);
		expect(norm[0]?.score).toBe(1);
		expect(norm[norm.length - 1]?.score).toBeCloseTo(0.05, 5);
		for (const item of norm) {
			expect(item.score).toBeGreaterThanOrEqual(0);
			expect(item.score).toBeLessThanOrEqual(1);
		}
	});

	it('ranks relevant sections of a long note higher via BM25', () => {
		const sections = [
			{
				heading: '',
				content: 'Короткий загальний вступ про стародавній рід.',
				tokenCount: 15,
			},
			{
				heading: 'Підземелля та пастки',
				content:
					'Глибоко під вежею сховано таємний ритуальний вівтар некроманта.',
				tokenCount: 22,
			},
			{
				heading: 'Торгівля',
				content: 'Місцеві купці торгують сіллю та рибою.',
				tokenCount: 14,
			},
		];

		const ranked = rankSectionsByBm25(sections, 'таємний вівтар некроманта');
		expect(ranked[0]?.index).toBe(1);
		expect(ranked[0]?.score).toBe(1);
	});

	it('dampens META hub nodes and respects disableTypePriority & recency', () => {
		const metaNode = fixture.nodes.find(
			(n) => n.id === 'Meta/World Index.md',
		)!;
		const baronNode = fixture.nodes.find(
			(n) => n.id === 'World/NPC/Baron Keld.md',
		)!;

		const metaDeg = computeDampedDegree(metaNode, 10);
		const baronDeg = computeDampedDegree(baronNode, 10);
		expect(metaDeg).toBeLessThan(baronDeg);

		expect(computeTypeBoost('FACTION', ['FACTION', 'NPC'], false)).toBe(1);
		expect(computeTypeBoost('FACTION', ['FACTION', 'NPC'], true)).toBe(0);

		const unverifiedOnly: SessionEvent[] = [
			{
				...fixture.events[0]!,
				userVerified: false,
			},
		];
		expect(computeNodeRecency(baronNode.id, fixture.events, 2)).toBe(1);
		expect(computeNodeRecency(baronNode.id, unverifiedOnly, 2)).toBe(0);

		const distantItem: GraphNode = {
			...baronNode,
			id: 'World/Items/Random Mug.md',
			title: 'Звичайний кухоль',
			type: 'ITEM',
		};
		const boostedNear = scoreCandidate({
			node: distantItem,
			semanticScore: 0.8,
			hopDistance: 1,
			preferredTypes: ['ITEM'],
			typeWeights: { ITEM: 1 },
			maxTotalDegree: 10,
			maxSessionId: 2,
			verifiedEvents: [],
			weights: DEFAULT_SETTINGS.scoringWeights,
			disableTypePriority: false,
		});
		const boostedFar = scoreCandidate({
			node: distantItem,
			semanticScore: 0,
			hopDistance: 3,
			preferredTypes: ['ITEM'],
			typeWeights: { ITEM: 1 },
			maxTotalDegree: 10,
			maxSessionId: 2,
			verifiedEvents: [],
			weights: DEFAULT_SETTINGS.scoringWeights,
			disableTypePriority: false,
		});
		expect(boostedNear.typeBoost).toBeGreaterThan(boostedFar.typeBoost);
		expect(boostedFar.typeBoost).toBeLessThan(0.4);
	});
});

describe('contextAssembler (Stage 5 core)', () => {
	const fixture = loadMiniVault();

	it('uses 0 vault tokens in MECHANICS mode and returns injected rules text', () => {
		const rules = 'Custom TTRPG Combat Rules: AC and CR guide.';
		const res = assembleContext({
			query: 'Зроби стат-блок CR 5',
			requestedMode: 'AUTO',
			nodes: fixture.nodes,
			edges: fixture.edges,
			events: fixture.events,
			settings: makeSettings(),
			mechanicsRulesText: rules,
		});

		expect(res.trace.resolvedMode).toBe('MECHANICS');
		expect(res.trace.baseLoreTokens).toBe(0);
		expect(res.trace.eventsTokens).toBe(0);
		expect(res.trace.totalTokensUsed).toBe(0);
		expect(res.trace.candidates).toEqual([]);
		expect(res.contextText).toBe(rules);
	});

	it('includes CUSTOM selected notes verbatim with no neighbor traversal or budget cap', () => {
		const tinyBudgetSettings = makeSettings({
			tokenBudgetDeep: 5,
		});

		const res = assembleContext({
			query: 'custom',
			requestedMode: 'CUSTOM',
			nodes: fixture.nodes,
			edges: fixture.edges,
			events: fixture.events,
			settings: tinyBudgetSettings,
			customNodeIds: [
				'Lore/Ancient Myth.md',
				'World/Items/Sunblade.md',
			],
		});

		expect(res.trace.resolvedMode).toBe('CUSTOM');
		expect(res.trace.candidates).toHaveLength(2);
		expect(res.trace.candidates.every((c) => c.included)).toBe(true);
		expect(res.trace.candidates.every((c) => c.inclusionReason === 'custom_selection')).toBe(true);
		expect(res.trace.totalTokensUsed).toBeGreaterThan(tinyBudgetSettings.tokenBudgetDeep);
		expect(res.contextText).toContain('Ancient Myth');
		expect(res.contextText).toContain('Sunblade');
	});

	it('handles empty graph and queries with no anchors gracefully', () => {
		const emptyRes = assembleContext({
			query: 'Барон Келд',
			requestedMode: 'PLOT_DEEP',
			nodes: [],
			edges: [],
			events: [],
			settings: makeSettings(),
		});
		expect(emptyRes.contextText).toBe('');
		expect(emptyRes.trace.totalTokensUsed).toBe(0);
		expect(emptyRes.trace.candidates).toEqual([]);

		const noAnchorRes = assembleContext({
			query: 'zzzzqxxxyyyunrelatedtoken',
			requestedMode: 'PLOT_DEEP',
			nodes: fixture.nodes,
			edges: fixture.edges,
			events: fixture.events,
			settings: makeSettings(),
			anchorMatches: [],
		});
		expect(noAnchorRes.contextText).toBe('');
		expect(noAnchorRes.trace.anchorIds).toEqual([]);
		expect(noAnchorRes.trace.candidates).toEqual([]);
	});

	it('caps events block by eventsBudgetShare and excludes unverified events', () => {
		const manyEvents: SessionEvent[] = [
			...fixture.events,
			{
				id: 'evt-unverified-spoiler',
				sessionId: 99,
				sourceNoteId: 'Sessions/Session 99.md',
				subjects: ['Барон Келд'],
				subjectIds: ['World/NPC/Baron Keld.md'],
				action: 'воскресіння (неперевірено)',
				details: 'Барон Келд нібито воскрес (чернетка без підтвердження).',
				stateChanges: [
					{
						subject: 'Барон Келд',
						subjectId: 'World/NPC/Baron Keld.md',
						newStatusType: 'ACTIVE',
						newStatusNote: 'живий знову',
					},
				],
				userVerified: false,
				createdAt: 9999999999,
			},
			...Array.from({ length: 12 }, (_, idx) => ({
				id: `evt-bulk-${idx}`,
				sessionId: 10 + idx,
				sourceNoteId: `Sessions/Session ${10 + idx}.md`,
				subjects: ['Окхейвен', 'Барон Келд'],
				subjectIds: [
					'World/Locations/Oakhaven.md',
					'World/NPC/Baron Keld.md',
				],
				action: `подія ${idx}`,
				details:
					'Дуже детальний опис наслідків політичної кризи у портовому місті Окхейвен та переговорів між фракціями.',
				stateChanges: [],
				userVerified: true,
				createdAt: 1700001000 + idx,
			})),
		];

		const settings = makeSettings({
			tokenBudgetLight: 450,
			eventsBudgetShare: 0.35,
		});

		const res = assembleContext({
			query: 'Торгівля в Окхейвені',
			requestedMode: 'PLOT_LIGHT',
			nodes: fixture.nodes,
			edges: fixture.edges,
			events: manyEvents,
			settings,
			anchorMatches: [
				{
					nodeId: 'World/Locations/Oakhaven.md',
					score: 1,
					lexicalScore: 5,
					vectorScore: 0,
				},
			],
		});

		const maxAllowedEventsTokens = Math.floor(res.trace.tokenBudget * 0.35);
		expect(res.trace.eventsTokens).toBeLessThanOrEqual(maxAllowedEventsTokens);
		expect(res.trace.includedEventIds).not.toContain('evt-unverified-spoiler');
		expect(res.contextText).not.toContain('воскресіння (неперевірено)');
		// Newest verified event must come first
		expect(res.trace.includedEventIds[0]).toBe('evt-bulk-11');
	});

	it('marks state-override warning on 1-hop neighbor and disables it under disableTemporalStratification', () => {
		// Anchor is Oakhaven (hop 0); Baron Keld is reached as 1-hop neighbor (hop 1)
		const params = {
			query: 'Портовий торг',
			requestedMode: 'PLOT_LIGHT' as const,
			nodes: fixture.nodes,
			edges: fixture.edges,
			events: fixture.events,
			anchorMatches: [
				{
					nodeId: 'World/Locations/Oakhaven.md',
					score: 1,
					lexicalScore: 4,
					vectorScore: 0,
				},
			],
		};

		const fullRes = assembleContext({
			...params,
			settings: makeSettings(),
		});

		const baronCandidate = fullRes.trace.candidates.find(
			(c) => c.nodeId === 'World/NPC/Baron Keld.md',
		);
		expect(baronCandidate).toBeDefined();
		expect(baronCandidate?.hopDistance).toBe(1);
		expect(baronCandidate?.inclusionReason).toBe('graph_neighbor');
		expect(baronCandidate?.effectiveState.statusType).toBe('TERMINATED');
		expect(fullRes.contextText).toContain(
			'### [[Baron Keld]] (NPC; стан: TERMINATED — вбитий під час заколоту) ⚠ Станом на сесію #2',
		);

		const noTemporalRes = assembleContext({
			...params,
			settings: makeSettings({
				experiment: {
					disableGraphTraversal: false,
					disableTemporalStratification: true,
					disableTypePriority: false,
					logRetrievalTraces: false,
				},
			}),
		});

		expect(noTemporalRes.trace.eventsTokens).toBe(0);
		expect(noTemporalRes.trace.includedEventIds).toEqual([]);
		expect(noTemporalRes.contextText).not.toContain('[АКТУАЛЬНІ ПОДІЇ]');
		expect(noTemporalRes.contextText).not.toContain('⚠');
	});

	it('prevents hub flooding, excludes ignored nodes, limits 1-hop expansion, and fills baseline budget under disableGraphTraversal', () => {
		// GraphRAG PLOT_DEEP: hub Meta/World Index.md & Archive/Old Draft.md must stay out
		const graphRes = assembleContext({
			query: 'Що буде з Окхейвеном?',
			requestedMode: 'PLOT_DEEP',
			nodes: fixture.nodes,
			edges: fixture.edges,
			events: fixture.events,
			settings: makeSettings({ firstHopMaxCandidates: 2 }),
			activePoolIds: ['Archive/Old Draft.md', 'World/Items/Sunblade.md'],
		});

		const candidateIds = new Set(graphRes.trace.candidates.map((c) => c.nodeId));
		expect(candidateIds.has('Meta/World Index.md')).toBe(false);
		expect(candidateIds.has('Sessions/Session 1.md')).toBe(false);

		const ignoredTrace = graphRes.trace.candidates.find(
			(c) => c.nodeId === 'Archive/Old Draft.md',
		);
		expect(ignoredTrace?.included).toBe(false);
		expect(ignoredTrace?.exclusionReason).toBe('ignored');

		const poolTrace = graphRes.trace.candidates.find(
			(c) => c.nodeId === 'World/Items/Sunblade.md',
		);
		expect(poolTrace?.included).toBe(true);
		expect(poolTrace?.inclusionReason).toBe('entity_pool');

		// Fair Vector-RAG baseline: disableGraphTraversal packs top-N semantic matches (> 3)
		const manyMatches = fixture.nodes
			.filter((n) => n.type !== 'SESSION_LOG' && n.type !== 'META' && !n.metadata?.ai_ignore)
			.map((n, idx) => ({
				nodeId: n.id,
				score: Number((1 - idx * 0.05).toFixed(2)),
				lexicalScore: 1,
				vectorScore: Number((1 - idx * 0.05).toFixed(2)),
			}));

		const baselineRes = assembleContext({
			query: 'Велика кампанія Окхейвен',
			requestedMode: 'PLOT_DEEP',
			nodes: fixture.nodes,
			edges: fixture.edges,
			events: fixture.events,
			settings: makeSettings({
				experiment: {
					disableGraphTraversal: true,
					disableTemporalStratification: false,
					disableTypePriority: false,
					logRetrievalTraces: false,
				},
			}),
			anchorMatches: manyMatches,
		});

		const includedBaseline = baselineRes.trace.candidates.filter((c) => c.included);
		expect(includedBaseline.length).toBeGreaterThan(3);
		expect(includedBaseline.every((c) => c.hopDistance === 0)).toBe(true);
	});

	it('is strictly deterministic and matches golden contextText format snapshot', () => {
		const baron = fixture.nodes.find(
			(n) => n.id === 'World/NPC/Baron Keld.md',
		)!;
		const oakhaven = fixture.nodes.find(
			(n) => n.id === 'World/Locations/Oakhaven.md',
		)!;
		const miniEdges: GraphEdge[] = [
			{
				sourceId: baron.id,
				targetId: oakhaven.id,
				kind: 'LINK',
			},
		];

		const input = {
			query: 'Барон Келд',
			requestedMode: 'PLOT_LIGHT' as const,
			nodes: [baron, oakhaven],
			edges: miniEdges,
			events: fixture.events,
			settings: makeSettings(),
			anchorMatches: [
				{
					nodeId: baron.id,
					score: 1,
					lexicalScore: 3,
					vectorScore: 0,
				},
			],
			now: 1700009999,
		};

		const run1 = assembleContext(input);
		const run2 = assembleContext(input);
		expect(run1).toEqual(run2);

		expect(run1.contextText).toBe(
			[
				'[БАЗОВИЙ ЛОР]',
				'',
				'### [[Baron Keld]] (NPC; стан: TERMINATED — вбитий під час заколоту) ⚠ Станом на сесію #2',
				'Барон Келд — правитель [[World/Locations/Oakhaven.md|Окхейвена]], союзник [[World/Factions/Silver Crown.md|Срібної Корони]].',
				'',
				'### [[Oakhaven]] (LOCATION; стан: ACTIVE — відвідано)',
				'Портове місто на перехресті торгових шляхів.',
				'',
				'[АКТУАЛЬНІ ПОДІЇ]',
				'- Сесія 2: вбивство: Агенти Гільдії Тіней вбили Барона Келда під час перевороту в Окхейвені. (суб\'єкти: [[Baron Keld]], [[World/Factions/Shadow Guild.md]]) ⚠ Стан [[Baron Keld]]: TERMINATED — вбитий під час заколоту',
			].join('\n'),
		);
	});

	it('prioritizes ALL strictly mentioned NPCs beyond anchorLimit=3 across inflections and avoids false positives', () => {
		// Mention 4 distinct NPCs in oblique cases: must all 4 be in anchorIds & included!
		const fourNpcRes = assembleContext({
			query: 'Що станеться, якщо зустрінуться Бароном Келдом, Капітаном Мірою, Архіваріусом Ворном та Ковалем Торіном?',
			requestedMode: 'AUTO',
			nodes: fixture.nodes,
			edges: fixture.edges,
			events: fixture.events,
			settings: makeSettings(),
			// Competing high-scoring non-mentioned note from vector search:
			anchorMatches: [
				{
					nodeId: 'World/Locations/Rusty Anchor Tavern.md',
					score: 1,
					lexicalScore: 0,
					vectorScore: 1,
				},
			],
		});

		expect(fourNpcRes.trace.resolvedMode).toBe('PLOT_DEEP');
		expect(fourNpcRes.trace.anchorIds).toContain('World/NPC/Baron Keld.md');
		expect(fourNpcRes.trace.anchorIds).toContain('World/NPC/Captain Mira.md');
		expect(fourNpcRes.trace.anchorIds).toContain('World/NPC/Archivist Vorn.md');
		expect(fourNpcRes.trace.anchorIds).toContain('World/NPC/Blacksmith Torin.md');

		const includedIds = new Set(
			fourNpcRes.trace.candidates.filter((c) => c.included).map((c) => c.nodeId),
		);
		expect(includedIds.has('World/NPC/Baron Keld.md')).toBe(true);
		expect(includedIds.has('World/NPC/Captain Mira.md')).toBe(true);
		expect(includedIds.has('World/NPC/Archivist Vorn.md')).toBe(true);
		expect(includedIds.has('World/NPC/Blacksmith Torin.md')).toBe(true);

		// Also verify 1-word capitalized inflected aliases ("Келдом", "Мірою") + [[wikilink]]
		const singleWordAliasMentions = detectEntityMentionsInText(
			'Куда ушли Келдом с [[Archivist Vorn]] и Мірою?',
			fixture.nodes,
		);
		expect(singleWordAliasMentions).toEqual([
			'World/NPC/Archivist Vorn.md',
			'World/NPC/Baron Keld.md',
			'World/NPC/Captain Mira.md',
		]);

		// False-positive protection: lowercase verbs/nouns and stopword quest/city titles must NOT trigger
		const trapNodes: GraphNode[] = [
			...fixture.nodes,
			{
				...fixture.nodes[0]!,
				id: 'World/Quests/Вернулись.md',
				title: 'Вернулись',
				aliases: [],
				type: 'QUEST',
				content: 'Квест со случайным названием.',
			},
			{
				...fixture.nodes[0]!,
				id: 'World/Quests/Когда герои вернулись.md',
				title: 'Когда герои вернулись',
				aliases: [],
				type: 'QUEST',
				content: 'Длинный заголовок квеста.',
			},
			{
				...fixture.nodes[0]!,
				id: 'World/Locations/Город.md',
				title: 'Город',
				aliases: [],
				type: 'LOCATION',
				content: 'Общая локация.',
			},
		];

		expect(
			detectEntityMentionsInText(
				'Игроки вернулись с задания в город',
				trapNodes,
			),
		).toEqual([]);
		expect(
			detectEntityMentionsInText(
				'Вернулись с задания без упомянутых имён',
				trapNodes,
			),
		).toEqual([]);
		// Fuzzy typo should NOT match in strict free-text query scanning
		expect(
			detectEntityMentionsInText('Что делал Барон Кедл в таверне?', trapNodes),
		).toEqual([]);
	});

	it('appends manual customNodeIds across PLOT_LIGHT, PLOT_DEEP, and MECHANICS separately from algorithmic budget', () => {
		const rules = 'D&D 5e Rules';
		const manualId = 'Lore/Ancient Myth.md';

		// MECHANICS with manual attachment keeps rules and appends manual note
		const mechWithManual = assembleContext({
			query: 'Сделай стат-блок CR 5',
			requestedMode: 'MECHANICS',
			nodes: fixture.nodes,
			edges: fixture.edges,
			events: fixture.events,
			settings: makeSettings(),
			customNodeIds: [manualId],
			mechanicsRulesText: rules,
		});
		expect(mechWithManual.contextText).toContain(rules);
		expect(mechWithManual.contextText).toContain('Ancient Myth');
		expect(mechWithManual.trace.candidates[0]?.inclusionReason).toBe(
			'custom_selection',
		);

		// PLOT_LIGHT with tight budget: algorithmic node packs within budget, manual note still attached separately
		const tightSettings = makeSettings({ tokenBudgetLight: 120 });
		const lightWithManual = assembleContext({
			query: 'Барон Келд',
			requestedMode: 'PLOT_LIGHT',
			nodes: fixture.nodes,
			edges: fixture.edges,
			events: fixture.events,
			settings: tightSettings,
			customNodeIds: [manualId],
		});
		expect(lightWithManual.contextText).toContain('Baron Keld');
		expect(lightWithManual.contextText).toContain('Ancient Myth');
		const manualTrace = lightWithManual.trace.candidates.find(
			(c) => c.nodeId === manualId,
		);
		expect(manualTrace?.included).toBe(true);
		expect(manualTrace?.inclusionReason).toBe('custom_selection');
	});

	it('deduplicates unchanged notes via Delta-RAG history signatures while always emitting recent events and refreshing on edits or eviction', () => {
		const baronId = 'World/NPC/Baron Keld.md';
		const sunbladeId = 'World/Items/Sunblade.md';
		const mythId = 'Lore/Ancient Myth.md';

		// Turn 1: initial query delivers full context + events and emits note signatures
		const turn1 = assembleContext({
			query: 'Барон Келд',
			requestedMode: 'PLOT_LIGHT',
			nodes: fixture.nodes,
			edges: fixture.edges,
			events: fixture.events,
			settings: makeSettings(),
		});
		expect(turn1.contextText).toContain('Baron Keld');
		expect(turn1.contextText).toContain('[АКТУАЛЬНІ ПОДІЇ]');
		expect(turn1.contextText).toContain('вбили Барона Келда');
		expect(turn1.deliveredNoteSignatures?.[baronId]).toBeTruthy();

		const history: PersistedChatTurn[] = [
			{
				role: 'user',
				content: 'Барон Келд',
				llmContent: turn1.contextText,
				deliveredNoteSignatures: turn1.deliveredNoteSignatures,
				deliveredEventSignatures: turn1.deliveredEventSignatures,
			},
			{ role: 'assistant', content: 'Відповідь 1' },
		];

		// Turn 2: identical query -> notes cached_in_history (0 lore tokens), while [АКТУАЛЬНІ ПОДІЇ] is STILL emitted
		const delivered2 = collectDeliveredContextFromHistory(
			trimChatHistory(history, 6),
		);
		const turn2 = assembleContext({
			query: 'Барон Келд',
			requestedMode: 'PLOT_LIGHT',
			nodes: fixture.nodes,
			edges: fixture.edges,
			events: fixture.events,
			settings: makeSettings(),
			deliveredNoteSignatures: delivered2.noteSignatures,
			deliveredEventSignatures: delivered2.eventSignatures,
		});
		expect(turn2.contextText).not.toContain('### [[Baron Keld]]');
		expect(turn2.contextText).toContain('[АКТУАЛЬНІ ПОДІЇ]');
		expect(turn2.contextText).toContain('вбили Барона Келда');
		expect(turn2.trace.baseLoreTokens).toBe(0);
		expect(turn2.trace.eventsTokens).toBeGreaterThan(0);
		expect(turn2.trace.includedEventIds).toContain('evt-session2-keld');
		const cachedBaron = turn2.trace.candidates.find(
			(c) => c.nodeId === baronId,
		);
		expect(cachedBaron?.included).toBe(true);
		expect(cachedBaron?.inclusionReason).toBe('cached_in_history');
		expect(cachedBaron?.tokenCount).toBe(0);

		// Turn 3: querying another unseen entity emits only the delta note
		const turn3 = assembleContext({
			query: 'Сонячний клинок',
			requestedMode: 'PLOT_LIGHT',
			nodes: fixture.nodes,
			edges: fixture.edges,
			events: fixture.events,
			settings: makeSettings(),
			deliveredNoteSignatures: delivered2.noteSignatures,
			deliveredEventSignatures: delivered2.eventSignatures,
		});
		expect(turn3.contextText).toContain('Sunblade');
		expect(turn3.contextText).not.toContain('### [[Baron Keld]]');
		expect(turn3.deliveredNoteSignatures?.[sunbladeId]).toBeTruthy();

		// Modifying Baron Keld's content invalidates its signature and refreshes the block
		const editedNodes = fixture.nodes.map((n) =>
			n.id === baronId
				? { ...n, content: `${n.content}\nНовий факт про Келда.` }
				: n,
		);
		const turnEdited = assembleContext({
			query: 'Барон Келд',
			requestedMode: 'PLOT_LIGHT',
			nodes: editedNodes,
			edges: fixture.edges,
			events: fixture.events,
			settings: makeSettings(),
			deliveredNoteSignatures: delivered2.noteSignatures,
			deliveredEventSignatures: delivered2.eventSignatures,
		});
		expect(turnEdited.contextText).toContain('Новий факт про Келда.');

		// Evicting Turn 1 from trimmed history (historyTurns = 1 after adding Turn 3's Q/A) triggers re-delivery
		history.push(
			{
				role: 'user',
				content: 'Сонячний клинок',
				llmContent: turn3.contextText,
				deliveredNoteSignatures: turn3.deliveredNoteSignatures,
				deliveredEventSignatures: turn3.deliveredEventSignatures,
			},
			{ role: 'assistant', content: 'Відповідь 2' },
		);
		const deliveredAfterEviction = collectDeliveredContextFromHistory(
			trimChatHistory(history, 1),
		);
		expect(deliveredAfterEviction.noteSignatures.has(baronId)).toBe(false);
		expect(deliveredAfterEviction.noteSignatures.has(sunbladeId)).toBe(
			true,
		);

		const turnAfterEviction = assembleContext({
			query: 'Барон Келд',
			requestedMode: 'PLOT_LIGHT',
			nodes: fixture.nodes,
			edges: fixture.edges,
			events: fixture.events,
			settings: makeSettings(),
			deliveredNoteSignatures: deliveredAfterEviction.noteSignatures,
			deliveredEventSignatures: deliveredAfterEviction.eventSignatures,
		});
		expect(turnAfterEviction.contextText).toContain('Baron Keld');

		// CUSTOM mode also deduplicates unchanged pinned notes across turns while still emitting recent events
		const custom1 = assembleContext({
			query: 'custom 1',
			requestedMode: 'CUSTOM',
			nodes: fixture.nodes,
			edges: fixture.edges,
			events: fixture.events,
			settings: makeSettings(),
			customNodeIds: [mythId, baronId],
		});
		expect(custom1.contextText).toContain('Ancient Myth');
		expect(custom1.contextText).toContain('Baron Keld');
		expect(custom1.contextText).toContain('[АКТУАЛЬНІ ПОДІЇ]');

		const custom2 = assembleContext({
			query: 'custom 2',
			requestedMode: 'CUSTOM',
			nodes: fixture.nodes,
			edges: fixture.edges,
			events: fixture.events,
			settings: makeSettings(),
			customNodeIds: [mythId, baronId],
			deliveredNoteSignatures: new Map(
				Object.entries(custom1.deliveredNoteSignatures ?? {}),
			),
			deliveredEventSignatures: new Map(
				Object.entries(custom1.deliveredEventSignatures ?? {}),
			),
		});
		expect(custom2.contextText).not.toContain('[БАЗОВИЙ ЛОР]');
		expect(custom2.contextText).toContain('[АКТУАЛЬНІ ПОДІЇ]');
		expect(custom2.contextText).toContain('вбили Барона Келда');
		expect(custom2.trace.includedEventIds).toContain('evt-session2-keld');
		expect(
			custom2.trace.candidates.every(
				(c) => c.inclusionReason === 'cached_in_history' && c.tokenCount === 0,
			),
		).toBe(true);
	});

	it('preserves Delta-RAG savedChatHistory fields across deepMergeSettings reload', () => {
		const reloaded = deepMergeSettings(DEFAULT_SETTINGS, {
			savedChatHistory: [
				{
					role: 'user',
					content: 'Хто такий Барон Келд?',
					llmContent: '<campaign_context>\n...\n</campaign_context>',
					deliveredNoteSignatures: {
						'World/NPC/Baron Keld.md': '123:abcd1234',
					},
					deliveredEventSignatures: {
						'evt-session2-keld': '45:deadbeef',
					},
				},
				{
					role: 'assistant',
					content: 'Відповідь моделі.',
				},
			],
		});

		expect(reloaded.savedChatHistory).toHaveLength(2);
		expect(reloaded.savedChatHistory[0]).toEqual({
			role: 'user',
			content: 'Хто такий Барон Келд?',
			llmContent: '<campaign_context>\n...\n</campaign_context>',
			deliveredNoteSignatures: {
				'World/NPC/Baron Keld.md': '123:abcd1234',
			},
			deliveredEventSignatures: {
				'evt-session2-keld': '45:deadbeef',
			},
		});
		expect(reloaded.savedChatHistory[1]).toEqual({
			role: 'assistant',
			content: 'Відповідь моделі.',
		});
	});

	it('surfaces cached-in-history note titles and delta directives in formatUserMessageWithContext', () => {
		// Turn 1 / no cached notes -> exact original layout, or raw query if empty
		expect(formatUserMessageWithContext('Привіт', '', 'uk')).toBe('Привіт');
		const turn1Msg = formatUserMessageWithContext(
			'Що в Окхейвені?',
			'[БАЗОВИЙ ЛОР]\nТекст',
			'uk',
			[],
		);
		expect(turn1Msg).toContain('<campaign_context>\n[БАЗОВИЙ ЛОР]\nТекст\n</campaign_context>');
		expect(turn1Msg).not.toContain('вже передано без змін');

		// Delta turn with cached titles + new context
		const deltaMsg = formatUserMessageWithContext(
			'Що про меч?',
			'[БАЗОВИЙ ЛОР]\n[[Сонячний клинок]]',
			'uk',
			['Барон Келд', 'Окхейвен', 'Барон Келд'],
		);
		expect(deltaMsg).toContain(
			'(У попередніх повідомленнях діалогу вже передано без змін: [[Барон Келд]], [[Окхейвен]])',
		);
		expect(deltaMsg).toContain('[БАЗОВИЙ ЛОР]\n[[Сонячний клинок]]');
		expect(deltaMsg).toContain('також залишаються активними');
		expect(deltaMsg).toContain('<user_query>\nЩо про меч?\n</user_query>');

		// Cached-only turn (no new notes/events)
		const cachedOnlyMsg = formatUserMessageWithContext(
			'Нагадай про них',
			'',
			'ru',
			['Барон Келд'],
		);
		expect(cachedOnlyMsg).toContain(
			'<campaign_context>\n(В предыдущих сообщениях диалога уже переданы без изменений: [[Барон Келд]])\n</campaign_context>',
		);
		expect(cachedOnlyMsg).toContain('полный текст которых уже приведён');
		expect(cachedOnlyMsg).toContain('<user_query>\nНагадай про них\n</user_query>');
	});
});
