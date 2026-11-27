import type {
	EntityType,
	GraphNode,
	IntentClassification,
	RetrievalMode,
} from '../types';
import { cosineSimilarity } from './bm25';
import { detectEntityMentionsInText } from './entityMatcher';
import { normalizeText } from './statusRules';

const DEFAULT_LLM_FALLBACK_THRESHOLD = 0.55;

// Exact word/token mechanics triggers (matched on normalized word tokens to prevent substring false positives)
const MECHANICS_EXACT_TOKENS = new Set<string>([
	'cr',
	'ac',
	'dc',
	'hp',
	'xp',
	'кб',
	'кд',
	'хп',
	'опыт',
	'досвід',
	'лут',
	'loot',
	'статблок',
]);

// Multi-word phrases / unambiguous Cyrillic or English mechanics stems
const MECHANICS_SUBSTRINGS: readonly string[] = [
	'стат-блок',
	'стат блок',
	'statblock',
	'stat block',
	'рівень небезпек',
	'уровень опасност',
	'challenge rating',
	'баланс бо',
	'баланс зіткн',
	'баланс столкновен',
	'encounter balance',
	'action economy',
	'економія дій',
	'экономия действий',
	'рятівний кид',
	'спасброс',
	'saving throw',
	'armor class',
	'клас броні',
	'класс брони',
	'hit points',
	'ворог для',
	'враг для',
	'ініціатив',
	'инициатив',
	'initiative',
];

const DICE_NOTATION_REGEX = /\b\d*d(?:4|6|8|10|12|20|100)\b/i;

const PLOT_DEEP_SUBSTRINGS: readonly string[] = [
	'що буде якщо',
	'що буде, якщо',
	'что будет если',
	'что будет, если',
	'what if',
	'як вплин',
	'как повлия',
	'how will it affect',
	'how would',
	'сюжетні ліні',
	'сюжетные лини',
	'plotline',
	'plot lines',
	'наслідк',
	'последств',
	'consequence',
	"зв'язок між",
	'связь между',
	'connection between',
	'relationship between',
	'інтриг',
	'интриг',
	'мотивац',
	'конфлікт між',
	'конфликт между',
	'змов',
	'заговор',
	'політич',
	'политич',
	'план дій',
	'план действий',
	'історія відносин',
	'история отношений',
];

const PLOT_LIGHT_SUBSTRINGS: readonly string[] = [
	'хто так',
	'кто так',
	'who is',
	'who was',
	'де знаход',
	'где наход',
	'where is',
	'що відомо про',
	'что известно о',
	'tell me about',
	'опиши',
	'нагадай про',
	'напомни о',
	'який статус',
	'какой статус',
];

export interface IntentTypeHintRule {
	id: string;
	stems: readonly string[];
	types: readonly EntityType[];
}

/**
 * Configurable mapping from query domain hints (uk/ru/en) to prioritized EntityTypes.
 */
export const INTENT_TYPE_HINTS: readonly IntentTypeHintRule[] = [
	{
		id: 'politics_and_power',
		stems: [
			'політик',
			'политик',
			'влад',
			'власт',
			'переворот',
			'заколот',
			'мятеж',
			'гільді',
			'гильди',
			'фракц',
			'корон',
			'війн',
			'войн',
			'союз',
			'змов',
			'заговор',
			'уряд',
			'орден',
			'рада',
			'совет',
			'politic',
			'faction',
			'guild',
			'war',
			'council',
			'order',
		],
		types: ['FACTION', 'NPC'],
	},
	{
		id: 'travel_and_places',
		stems: [
			'подорож',
			'путешеств',
			'маршрут',
			'шлях',
			'локац',
			'місце',
			'место',
			'підземел',
			'подземел',
			'вежа',
			'башн',
			'таверн',
			'цитадел',
			'фортец',
			'крепост',
			'замок',
			'замк',
			'храм',
			'село',
			'деревн',
			'крамниц',
			'магазин',
			'лавк',
			'північ',
			'север',
			'travel',
			'location',
			'city',
			'town',
			'tower',
			'tavern',
			'castle',
			'shop',
		],
		types: ['LOCATION', 'QUEST'],
	},
	{
		id: 'items_and_relics',
		stems: [
			'асортимент',
			'ассортимент',
			'товар',
			'крам',
			'предмет',
			'артефакт',
			'релікв',
			'реликв',
			'збро',
			'оружи',
			'меч',
			'клинок',
			'зілл',
			'зель',
			'обладун',
			'доспех',
			'спорядж',
			'снаряж',
			'скарб',
			'сокровищ',
			'цін',
			'цен',
			'купит',
			'прода',
			'кошту',
			'стоит',
			'лут',
			'artifact',
			'weapon',
			'sword',
			'item',
			'relic',
			'potion',
			'armor',
			'inventory',
			'price',
			'loot',
		],
		types: ['ITEM', 'NPC'],
	},
	{
		id: 'monsters_and_creatures',
		stems: [
			'монстр',
			'бестіар',
			'бестиар',
			'чудовиськ',
			'чудовищ',
			'істот',
			'существ',
			'бос',
			'босс',
			'дракон',
			'гоблін',
			'гоблин',
			'нежит',
			'звір',
			'звер',
			'слабк',
			'слабост',
			'уразлив',
			'уязвим',
			'monster',
			'beast',
			'creature',
			'dragon',
			'undead',
			'boss',
			'weakness',
		],
		types: ['MONSTER', 'LORE'],
	},
	{
		id: 'characters_and_motives',
		stems: [
			'хто',
			'кто',
			'характер',
			'мотивац',
			'персонаж',
			'торгов',
			'продав',
			'ковал',
			'кузнец',
			'союзник',
			'ворог',
			'враг',
			'ставлен',
			'отношен',
			'довір',
			'довери',
			'настро',
			'особист',
			'личност',
			'жив',
			'мертв',
			'character',
			'npc',
			'motive',
			'merchant',
			'ally',
			'relationship',
		],
		types: ['NPC', 'FACTION'],
	},
	{
		id: 'quests_and_objectives',
		stems: [
			'квест',
			'завдан',
			'задан',
			'місі',
			'мисси',
			'пошук',
			'поиск',
			'облог',
			'осад',
			'експедиц',
			'экспедиц',
			'нагород',
			'наград',
			'контракт',
			'доручен',
			'поручен',
			'quest',
			'mission',
			'siege',
			'reward',
			'contract',
		],
		types: ['QUEST', 'NPC', 'LOCATION'],
	},
	{
		id: 'lore_and_history',
		stems: [
			'лор',
			'міф',
			'миф',
			'легенд',
			'історі',
			'истори',
			'ритуал',
			'магі',
			'маги',
			'древн',
			'пророцтв',
			'пророчеств',
			'культ',
			'божеств',
			'переказ',
			'lore',
			'myth',
			'legend',
			'history',
			'prophecy',
			'ritual',
			'magic',
		],
		types: ['LORE', 'ITEM'],
	},
];

export const TYPE_PROTOTYPE_DESCRIPTIONS: ReadonlyArray<{
	type: EntityType;
	text: string;
}> = [
	{
		type: 'NPC',
		text: 'Персонажі, НІП, NPC, торговці, продавці, союзники, вороги, мотиви, характер, відносини, біографія, живий чи мертвий. Characters, merchants, allies, motives, relationships.',
	},
	{
		type: 'LOCATION',
		text: 'Локації, місця, міста, села, таверни, фортеці, замки, підземелля, маршрути, архітектура, атмосфера. Locations, cities, dungeons, shops, taverns, travel routes.',
	},
	{
		type: 'FACTION',
		text: 'Фракції, гільдії, ордени, культи, політичні сили, інтриги, влада, союзи, ворожнеча. Factions, guilds, organizations, politics, power struggles.',
	},
	{
		type: 'QUEST',
		text: 'Квести, завдання, контракти, місії, цілі, розслідування, нагорода, прогрес виконання. Quests, missions, objectives, contracts, rewards.',
	},
	{
		type: 'ITEM',
		text: 'Предмети, товари, асортимент крамниці, лут, артефакти, зброя, зілля, спорядження, ціни, магічні реліквії. Items, shop inventory, assortment, goods, weapons, potions, relics.',
	},
	{
		type: 'MONSTER',
		text: 'Монстри, вороги, істоти, бестіарій, боси, вразливості, тактика бою, атаки. Monsters, creatures, bestiary, bosses, weaknesses, combat.',
	},
	{
		type: 'LORE',
		text: 'Лор, історія світу, міфи, легенди, пророцтва, релігія, божества, ритуали, закони магії. World lore, history, myths, prophecies, rituals, magic.',
	},
];

function tokenizeWords(normalized: string): string[] {
	return normalized
		.split(/[^a-zа-яіїєґ0-9-]+/)
		.map((token) => token.replace(/^-+|-+$/g, ''))
		.filter((token) => token.length > 0);
}

function matchesStemBoundary(words: readonly string[], stem: string): boolean {
	if (stem.length >= 4) {
		return words.some((w) => w.startsWith(stem));
	}
	return words.some((w) => w === stem);
}

function addTypeWeight(
	map: Map<EntityType, number>,
	entityType: EntityType,
	weight: number,
): void {
	if (
		entityType === 'SESSION_LOG' ||
		entityType === 'META' ||
		entityType === 'UNTYPED'
	) {
		return;
	}
	map.set(entityType, (map.get(entityType) ?? 0) + weight);
}

function normalizeWeightRecord(
	entries: Iterable<[EntityType, number]>,
	minOutput = 0,
): Partial<Record<EntityType, number>> {
	const list = Array.from(entries).filter(([, w]) => w > 0);
	if (list.length === 0) {
		return {};
	}
	const maxVal = Math.max(...list.map(([, w]) => w));
	const divisor = Math.max(maxVal, 1);
	const out: Partial<Record<EntityType, number>> = {};
	for (const [entityType, raw] of list) {
		const norm = Number(Math.min(1, Math.max(0, raw / divisor)).toFixed(4));
		if (norm >= minOutput) {
			out[entityType] = norm;
		}
	}
	return out;
}

export function sortTypesByWeight(
	typeWeights: Partial<Record<EntityType, number>>,
	minWeight = 0.25,
): EntityType[] {
	return (Object.entries(typeWeights) as Array<[EntityType, number]>)
		.filter(([, weight]) => typeof weight === 'number' && weight >= minWeight)
		.sort((a, b) => {
			if (b[1] !== a[1]) {
				return b[1] - a[1];
			}
			return a[0].localeCompare(b[0]);
		})
		.map(([entityType]) => entityType);
}

/**
 * Zero-shot vector classification of query focus against cached entity-type
 * prototype embeddings. Returns `{}` when similarities are flat/unfocused.
 */
export function scoreTypePrototypesFromVector(
	queryVector: Float32Array,
	prototypeVectors: ReadonlyMap<EntityType, Float32Array>,
): Partial<Record<EntityType, number>> {
	if (queryVector.length === 0 || prototypeVectors.size === 0) {
		return {};
	}

	const sims: Array<[EntityType, number]> = [];
	for (const [entityType, protoVec] of prototypeVectors.entries()) {
		if (protoVec.length !== queryVector.length) {
			continue;
		}
		sims.push([entityType, cosineSimilarity(queryVector, protoVec)]);
	}
	if (sims.length < 2) {
		return {};
	}

	sims.sort((a, b) => b[1] - a[1]);
	const mean = sims.reduce((sum, [, s]) => sum + s, 0) / sims.length;
	const maxSim = sims[0]![1];
	const secondSim = sims[1]![1];
	const spread = maxSim - mean;
	const margin = maxSim - secondSim;
	if (spread < 0.055 || margin < 0.02) {
		return {};
	}

	const out: Partial<Record<EntityType, number>> = {};
	for (const [entityType, sim] of sims) {
		if (sim >= mean + 0.055 && sim >= maxSim - 0.04) {
			out[entityType] = Number(
				Math.min(1, Math.max(0, (sim - mean) / spread)).toFixed(4),
			);
		}
	}
	return out;
}

/**
 * Blends rule-based and zero-shot vector type weights into a unified `[0, 1]` map.
 */
export function mergeTypeWeights(
	ruleWeights?: Partial<Record<EntityType, number>>,
	vectorWeights?: Partial<Record<EntityType, number>>,
): Partial<Record<EntityType, number>> {
	const vecEntries = Object.entries(vectorWeights ?? {}).filter(
		([, v]) => typeof v === 'number' && v > 0,
	) as Array<[EntityType, number]>;
	if (vecEntries.length === 0) {
		return { ...(ruleWeights ?? {}) };
	}

	const combined = new Map<EntityType, number>();
	const keys = new Set<EntityType>([
		...(Object.keys(ruleWeights ?? {}) as EntityType[]),
		...vecEntries.map(([t]) => t),
	]);

	for (const entityType of keys) {
		const rule = ruleWeights?.[entityType] ?? 0;
		const vec = vectorWeights?.[entityType] ?? 0;
		const blended =
			vec > 0 && rule > 0
				? 0.65 * vec + 0.35 * rule
				: vec > 0
					? vec
					: 0.55 * rule;
		if (blended >= 0.2) {
			combined.set(entityType, blended);
		}
	}

	return normalizeWeightRecord(combined.entries(), 0.2);
}

function collectMentionWordTokens(
	mentionedIds: readonly string[],
	nodes: readonly GraphNode[],
): string[] {
	if (mentionedIds.length === 0 || nodes.length === 0) {
		return [];
	}
	const mentionedSet = new Set(mentionedIds);
	const entityWords: string[] = [];
	for (const node of nodes) {
		if (!mentionedSet.has(node.id)) {
			continue;
		}
		for (const label of [node.title, ...node.aliases]) {
			const norm = normalizeText(label);
			if (!norm) {
				continue;
			}
			for (const tok of tokenizeWords(norm)) {
				const clean = tok.replace(/^'+|'+$/g, '');
				if (clean.length >= 3) {
					entityWords.push(clean);
				}
			}
		}
	}
	return entityWords;
}

function filterFocusWordsOutsideMentions(
	words: readonly string[],
	mentionedIds: readonly string[],
	nodes: readonly GraphNode[],
): string[] {
	const entityWords = collectMentionWordTokens(mentionedIds, nodes);
	if (entityWords.length === 0) {
		return [...words];
	}

	const focusWords = words.filter((word) => {
		const isInsideMention = entityWords.some((ew) => {
			if (word === ew) {
				return true;
			}
			if (word.length >= 4 && ew.length >= 4) {
				const minStem = Math.min(4, word.length, ew.length);
				return (
					word.startsWith(ew.slice(0, minStem)) &&
					(word.startsWith(ew.slice(0, Math.max(4, ew.length - 2))) ||
						ew.startsWith(word.slice(0, Math.max(4, word.length - 2))))
				);
			}
			return false;
		});
		return !isInsideMention;
	});

	return focusWords.length > 0 ? focusWords : [...words];
}

function collectRuleTypeWeights(
	words: readonly string[],
	mentionedIds: readonly string[],
	nodes: readonly GraphNode[],
): {
	typeWeights: Partial<Record<EntityType, number>>;
	preferredTypes: EntityType[];
} {
	const focusWords = filterFocusWordsOutsideMentions(words, mentionedIds, nodes);
	const typeCounts = new Map<EntityType, number>();

	for (const rule of INTENT_TYPE_HINTS) {
		let matchedCount = 0;
		for (const stem of rule.stems) {
			if (matchesStemBoundary(focusWords, stem)) {
				matchedCount += 1;
				if (matchedCount >= 2) {
					break;
				}
			}
		}
		if (matchedCount > 0) {
			const primaryBoost = 0.5 * matchedCount;
			const secondaryBoost = 0.25 * matchedCount;
			rule.types.forEach((entityType, idx) => {
				addTypeWeight(
					typeCounts,
					entityType,
					idx === 0 ? primaryBoost : secondaryBoost,
				);
			});
		}
	}

	const maxRaw = Math.max(0, ...typeCounts.values());
	if (maxRaw <= 0) {
		return { typeWeights: {}, preferredTypes: [] };
	}

	const denom = Math.max(maxRaw, 1.0);
	const typeWeights: Partial<Record<EntityType, number>> = {};
	for (const [entityType, raw] of typeCounts.entries()) {
		typeWeights[entityType] = Number(
			Math.min(1, Math.max(0, raw / denom)).toFixed(4),
		);
	}

	return {
		typeWeights,
		preferredTypes: sortTypesByWeight(typeWeights, 0.25),
	};
}

/**
 * Deterministic rule-based intent router (`uk`/`ru`/`en`) deciding between
 * `MECHANICS`, `PLOT_LIGHT`, and `PLOT_DEEP` plus preferred entity types.
 * Uses `entityMatcher` to detect multi-entity references in the query.
 */
export function classifyIntent(
	query: string,
	nodes: GraphNode[] = [],
): IntentClassification {
	const normalized = normalizeText(query);
	if (!normalized) {
		return {
			mode: 'PLOT_LIGHT',
			preferredTypes: [],
			confidence: 0.4,
			matchedKeywords: [],
		};
	}

	const words = tokenizeWords(normalized);
	const wordSet = new Set(words);
	const matchedKeywords: string[] = [];

	const mechMatches: string[] = [];
	for (const token of MECHANICS_EXACT_TOKENS) {
		if (wordSet.has(token)) {
			mechMatches.push(token);
		}
	}
	for (const phrase of MECHANICS_SUBSTRINGS) {
		if (normalized.includes(phrase)) {
			mechMatches.push(phrase);
		}
	}
	if (DICE_NOTATION_REGEX.test(query)) {
		mechMatches.push('dice');
	}

	const deepMatches: string[] = [];
	for (const phrase of PLOT_DEEP_SUBSTRINGS) {
		if (normalized.includes(phrase)) {
			deepMatches.push(phrase);
		}
	}

	const lightMatches: string[] = [];
	for (const phrase of PLOT_LIGHT_SUBSTRINGS) {
		if (normalized.includes(phrase)) {
			lightMatches.push(phrase);
		}
	}

	const mentionedIds = detectEntityMentionsInText(query, nodes);
	const { typeWeights, preferredTypes } = collectRuleTypeWeights(
		words,
		mentionedIds,
		nodes,
	);

	if (mechMatches.length > 0 && deepMatches.length === 0 && mentionedIds.length < 2) {
		matchedKeywords.push(...mechMatches);
		return {
			mode: 'MECHANICS',
			preferredTypes: [],
			typeWeights: {},
			confidence: Number(
				Math.min(0.95, 0.75 + 0.1 * mechMatches.length).toFixed(2),
			),
			matchedKeywords,
		};
	}

	if (deepMatches.length > 0 || mentionedIds.length >= 2) {
		matchedKeywords.push(...deepMatches);
		if (mentionedIds.length >= 2) {
			matchedKeywords.push(`entities:${mentionedIds.length}`);
		}
		return {
			mode: 'PLOT_DEEP',
			preferredTypes,
			typeWeights,
			confidence: Number(
				Math.min(
					0.95,
					0.7 + 0.08 * (deepMatches.length + mentionedIds.length),
				).toFixed(2),
			),
			matchedKeywords,
		};
	}

	if (lightMatches.length > 0 || mentionedIds.length === 1) {
		matchedKeywords.push(...lightMatches);
		if (mentionedIds.length === 1) {
			matchedKeywords.push('entities:1');
		}
		return {
			mode: 'PLOT_LIGHT',
			preferredTypes,
			typeWeights,
			confidence: 0.75,
			matchedKeywords,
		};
	}

	return {
		mode: 'PLOT_LIGHT',
		preferredTypes,
		typeWeights,
		confidence: 0.4,
		matchedKeywords,
	};
}

export type LlmIntentClassifierCallback = (query: string) => Promise<{
	mode?: Exclude<RetrievalMode, 'AUTO'>;
	preferredTypes?: EntityType[];
	confidence?: number;
} | null>;

const VALID_RESOLVED_MODES = new Set<string>([
	'PLOT_DEEP',
	'PLOT_LIGHT',
	'MECHANICS',
]);

/**
 * Runs deterministic `classifyIntent` first and optionally invokes an injected
 * LLM classifier when confidence falls below `confidenceThreshold`.
 */
export async function classifyIntentWithLlmFallback(params: {
	query: string;
	nodes?: GraphNode[];
	confidenceThreshold?: number;
	llmClassifier?: LlmIntentClassifierCallback;
}): Promise<IntentClassification> {
	const threshold = params.confidenceThreshold ?? DEFAULT_LLM_FALLBACK_THRESHOLD;
	const base = classifyIntent(params.query, params.nodes ?? []);

	if (base.confidence >= threshold || !params.llmClassifier) {
		return base;
	}

	try {
		const fallback = await params.llmClassifier(params.query);
		if (!fallback || !fallback.mode || !VALID_RESOLVED_MODES.has(fallback.mode)) {
			return base;
		}
		const resolvedMode = fallback.mode;
		const preferredTypes =
			fallback.preferredTypes && fallback.preferredTypes.length > 0
				? fallback.preferredTypes
				: base.preferredTypes;
		const confidence =
			typeof fallback.confidence === 'number' &&
			Number.isFinite(fallback.confidence)
				? Math.min(1, Math.max(0, Number(fallback.confidence.toFixed(2))))
				: 0.7;

		return {
			mode: resolvedMode,
			preferredTypes: resolvedMode === 'MECHANICS' ? [] : preferredTypes,
			confidence,
			matchedKeywords: [...base.matchedKeywords, 'llm_fallback'],
		};
	} catch {
		return base;
	}
}
